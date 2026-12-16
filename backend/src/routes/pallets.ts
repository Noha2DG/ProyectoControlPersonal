import { Router, Request, Response } from "express";
import jwt from "jsonwebtoken";
import prisma from "../lib/prisma.ts";
import { requireAuth, requirePerm, tienePermiso, AuthRequest } from "../middleware/auth.ts";
import { buscarMasterPorEtiqueta, calcularTechoLinea, MASTER_SELECT, formatearMaster } from "../lib/masters.ts";
import { normalizarCorrelativo, resolverEtiqueta } from "../lib/correlativo.ts";
import { contenedorSinLiberarDeOrden, mensajeSoloPolinMP, TIPOS_PRODUCTO } from "../lib/liberacionMP.ts";
import { cerrarPolinSiVacio, regresarDeAjuste } from "../lib/inventario.ts";

const router = Router();

// Error de negocio lanzado DENTRO de una transacción — el catch de la ruta lo traduce a su
// status HTTP en vez de un 500 genérico (mismo patrón que etiquetaImpresa.ts).
class ErrorNegocio extends Error {
  status: number;
  constructor(status: number, mensaje: string) {
    super(mensaje);
    this.status = status;
  }
}

function getOperador(req: Request): string {
  try {
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer ")) return "Sistema";
    const payload: any = jwt.verify(header.slice(7), process.env.JWT_SECRET!);
    return payload.nombre ?? payload.username ?? "Sistema";
  } catch {
    return "Sistema";
  }
}

// Cuadre = meta de referencia, no bloquea el escaneo (decisión jul 2026): compara lo realmente
// escaneado contra CantidadMaster (la cantidad que se planeó que llevaría el polín al crearlo).
// Mismo patrón que el cierre de captura de Etiquetado. Si el pallet no tiene CantidadMaster (los
// creados antes de esta decisión) no aplica.
function calcularCuadre(cantidadMaster: number | null, escaneados: number): string | null {
  if (cantidadMaster == null) return null;
  if (escaneados === cantidadMaster) return "Completo";
  return escaneados < cantidadMaster ? "Incompleto" : "Sobrante";
}

async function obtenerMastersDePallet(palletId: number) {
  const rows: any[] = await prisma.$queryRawUnsafe(`${MASTER_SELECT} WHERE m.PalletId = ? ORDER BY m.MasterId ASC`, palletId);
  return rows.map(formatearMaster);
}

// Quitar masters solo tiene sentido con el polín Abierto: uno Cerrado está sellado (y si además está
// posicionado, ni siquiera se puede reabrir). Bloquea la fila para serializar contra otro escaneo
// simultáneo al mismo polín, igual que /escanear.
export async function bloquearPalletAbierto(tx: any, palletId: number) {
  const rows: any[] = await tx.$queryRaw`SELECT Codigo, Estatus FROM Pallets WHERE PalletId = ${palletId} LIMIT 1 FOR UPDATE`;
  if (!rows.length) throw new ErrorNegocio(404, "Pallet no encontrado");
  if (rows[0].Estatus !== "Abierto") throw new ErrorNegocio(400, "Este pallet no está abierto, no se pueden quitar masters");
  return rows[0] as { Codigo: string; Estatus: string };
}

// Saca un master del pallet. Hay DOS casos distintos según cómo llegó aquí:
//   - Escaneado directo (ingreso normal): se BORRA la fila de Masters, queda un RETIRO en el kardex y
//     el correlativo queda libre para re-escanearse.
//   - Llegado por TRASLADO (consolidación de sobrantes): NO se puede borrar — ese master sí existe
//     en bodega desde antes, borrarlo lo haría desaparecer del inventario. Se DESHACE el traslado:
//     vuelve a su polín de origen, que es de donde salió.
//     Además la fila de Masters está referenciada por el kardex (fk_movbodega_master), así que un
//     DELETE reventaba con error de llave foránea — que es como se detectó este caso.
// Compartida por las dos formas de quitar (el botón de cada fila y el escaneo en tanda): son la
// misma operación, lo único que cambia es cómo se identificó el master.
export async function quitarMasterDePallet(tx: any, palletId: number, masterId: number, operador: string) {
  const masterRows: any[] = await tx.$queryRaw`
    SELECT MasterId, Estatus FROM Masters WHERE MasterId = ${masterId} AND PalletId = ${palletId} LIMIT 1 FOR UPDATE
  `;
  if (!masterRows.length) throw new ErrorNegocio(404, "Master no encontrado en este pallet");

  // Un master tomado por una remisión no se puede quitar por aquí: su fila está referenciada desde
  // RemisionDetalle, así que el DELETE reventaría con llave foránea y el traslado deshecho lo sacaría
  // de debajo de una salida ya registrada. Se saca primero de la remisión (mismo criterio que usa
  // /escanear para no dejar mover una caja comprometida).
  const remisionRows: any[] = await tx.$queryRaw`
    SELECT r.Folio FROM RemisionDetalle rd
    JOIN Remisiones r ON rd.RemisionId = r.RemisionId
    WHERE rd.MasterId = ${masterId} AND rd.Vigente = 1 LIMIT 1
  `;
  if (remisionRows.length) {
    throw new ErrorNegocio(400, masterRows[0].Estatus === "Salido"
      ? `Este master ya salió de bodega en la remisión ${remisionRows[0].Folio} — no se puede quitar del polín.`
      : `Este master está comprometido en la remisión ${remisionRows[0].Folio} — quítalo de ahí antes de sacarlo del polín.`);
  }
  if (masterRows[0].Estatus === "Salido") {
    throw new ErrorNegocio(400, "Este master ya salió de bodega — no se puede quitar del polín.");
  }

  // El último traslado hacia ESTE pallet dice de dónde vino. Si no hay ninguno, el master
  // entró por escaneo normal y se puede borrar.
  const trasladoRows: any[] = await tx.$queryRaw`
    SELECT mb.PalletOrigenId, po.Codigo AS PalletOrigenCodigo, po.Estatus AS PalletOrigenEstatus
    FROM MovimientosBodega mb
    LEFT JOIN Pallets po ON mb.PalletOrigenId = po.PalletId
    WHERE mb.MasterId = ${masterId} AND mb.Tipo = 'TRASLADO' AND mb.PalletId = ${palletId}
    ORDER BY mb.MovimientoId DESC LIMIT 1
  `;

  if (!trasladoRows.length || trasladoRows[0].PalletOrigenId == null) {
    // El borrado no dejaba rastro: no había cómo saber quién bajó una caja ni de qué polín. Va sin
    // MasterId (se borra en la línea siguiente) y por eso el correlativo viaja en el Motivo.
    const etqRows: any[] = await tx.$queryRaw`
      SELECT ei.Correlativo FROM Masters m JOIN EtiquetaImpresa ei ON m.EtiquetaId = ei.EtiquetaId
      WHERE m.MasterId = ${masterId} LIMIT 1
    `;
    await tx.$executeRaw`
      INSERT INTO MovimientosBodega (PalletId, PalletOrigenId, MasterId, Tipo, PosicionOrigenId, PosicionDestinoId, Usuario, Motivo)
      VALUES (${palletId}, NULL, NULL, 'RETIRO', NULL, NULL, ${operador},
              ${`Caja ${etqRows[0].Correlativo} bajada del polín`})
    `;
    await tx.$executeRaw`DELETE FROM Masters WHERE MasterId = ${masterId} AND PalletId = ${palletId}`;
    return { ok: true, Accion: "Eliminado", MasterId: masterId, PalletOrigen: null as string | null };
  }

  // Vuelve como EnBodega, pero SOLO a un origen que siga Abierto. Antes se suponía que siempre lo
  // estaba, y no es así: el origen pudo vaciarse con el traslado y después cancelarse, cerrarse,
  // ubicarse o despacharse. El 11 dic 2026, E124583 volvió así a T0461, que estaba Cancelado, y quedó
  // una caja en un polín que no se puede tocar. Si el origen ya no está abierto, la caja se pasa con
  // "+ Master de otro Pallet" al polín donde de verdad va.
  if (trasladoRows[0].PalletOrigenEstatus !== "Abierto") {
    throw new ErrorNegocio(400,
      `Esta caja vino del polín ${trasladoRows[0].PalletOrigenCodigo}, que ya está ${String(trasladoRows[0].PalletOrigenEstatus).toLowerCase()}: no puede volver ahí. ` +
      `Pásala al polín donde va con "+ Master de otro Pallet" desde ese polín.`);
  }
  const origenId = Number(trasladoRows[0].PalletOrigenId);
  await tx.$executeRaw`UPDATE Masters SET PalletId = ${origenId}, Estatus = 'EnBodega' WHERE MasterId = ${masterId}`;
  await tx.$executeRaw`
    INSERT INTO MovimientosBodega (PalletId, PalletOrigenId, MasterId, Tipo, PosicionOrigenId, PosicionDestinoId, Usuario, Motivo)
    VALUES (${origenId}, ${palletId}, ${masterId}, 'TRASLADO', NULL, NULL, ${operador},
            ${`Traslado deshecho: vuelve al polín ${trasladoRows[0].PalletOrigenCodigo}`})
  `;
  return { ok: true, Accion: "TrasladoDeshecho", MasterId: masterId, PalletOrigen: trasladoRows[0].PalletOrigenCodigo as string };
}

// Quitar un master identificándolo por el QR que se acaba de leer, en vez de por su fila en la
// tabla. Todo el criterio vive aquí (y no en el handler) para que la ruta quede de una línea y esta
// operación se pueda ejercitar contra la base real sin levantar el servidor.
export async function quitarMasterEscaneado(tx: any, palletId: number, correlativo: any, operador: string) {
  const etiqueta = await resolverEtiqueta(tx, correlativo);
  if (!etiqueta) throw new ErrorNegocio(404, "QR no reconocido");

  await bloquearPalletAbierto(tx, palletId);

  const master = await buscarMasterPorEtiqueta(tx, etiqueta.EtiquetaId);
  if (!master) throw new ErrorNegocio(404, "Este master no está escaneado en ningún polín");
  // Escanear la caja equivocada es el error que este flujo tiene que atajar: si el QR es de otro
  // polín no se toca nada, se dice dónde está y el operador la devuelve a su lugar.
  if (master.PalletId !== palletId) {
    throw new ErrorNegocio(400, `Este master no está en este polín, está en el ${master.PalletCodigo}`);
  }

  const resultado = await quitarMasterDePallet(tx, palletId, master.MasterId, operador);
  // Correlativo de vuelta para que la pantalla arme el renglón del historial de la tanda con lo que
  // ya tiene cargado del master — sin repetir aquí el join de 10 tablas por cada escaneo.
  return { ...resultado, Correlativo: etiqueta.Correlativo };
}

// GET /api/pallets?estatus=Abierto&fecha=2026-07-14&q=T0385
router.get("/", requireAuth, requirePerm("bodega", "ver"), async (req: Request, res: Response) => {
  try {
    const estatus = req.query.estatus as string | undefined;
    const fecha = req.query.fecha as string | undefined;
    const condiciones: string[] = [];
    const params: any[] = [];
    if (estatus) { condiciones.push("p.Estatus = ?"); params.push(estatus); }
    // Rango y no DATE(p.CreadoEn): la función sobre la columna impide usar un índice si se agrega.
    if (fecha) { condiciones.push("p.CreadoEn >= ? AND p.CreadoEn < ? + INTERVAL 1 DAY"); params.push(fecha, fecha); }
    // Buscar un polín no debe depender de la fecha: el operador tiene el código de la hoja, casi
    // nunca el día en que se armó. La pantalla no manda `fecha` mientras hay búsqueda.
    const busqueda = String(req.query.q ?? "").trim();
    if (busqueda) {
      condiciones.push("(p.Codigo LIKE ? OR org.Descripcion LIKE ? OR bv.Nombre LIKE ?)");
      params.push(...Array(3).fill(`%${busqueda}%`));
    }
    const where = condiciones.length ? `WHERE ${condiciones.join(" AND ")}` : "";
    const rows: any[] = await prisma.$queryRawUnsafe(`
      SELECT p.PalletId, p.Codigo, p.Estatus, p.Origen, org.Descripcion AS DescripcionOrigen, p.TipoProducto, p.CantidadMaster,
             p.BodegaVirtualCodigo, bv.Nombre AS NombreBodegaVirtual,
             p.PosicionId, po.Codigo AS PosicionCodigo,
             p.CreadoPor, p.CreadoEn, p.CerradoPor, p.CerradoEn,
             -- Lo que SIGUE en el polín vs. lo que ya se despachó. Antes se contaba todo junto, así
             -- que un polín al que una remisión le sacó la mitad seguía mostrándose lleno y no había
             -- cómo detectar los que quedaron a medias ocupando una posición entera.
             (SELECT COUNT(*) FROM Masters m WHERE m.PalletId = p.PalletId AND m.Estatus = 'EnBodega') AS CantidadMasters,
             (SELECT COUNT(*) FROM Masters m WHERE m.PalletId = p.PalletId AND m.Estatus = 'Salido') AS CantidadSalidos,
             -- Un polín puede juntar masters de varios días de producción: se manda el rango y la
             -- pantalla muestra un solo día cuando coinciden.
             (SELECT MIN(oe.FechaProduccion) FROM Masters m JOIN EtiquetaImpresa ei ON m.EtiquetaId = ei.EtiquetaId
                JOIN OrdenEtiquetado oe ON ei.OrdenId = oe.OrdenId WHERE m.PalletId = p.PalletId) AS FechaProduccionMin,
             (SELECT MAX(oe.FechaProduccion) FROM Masters m JOIN EtiquetaImpresa ei ON m.EtiquetaId = ei.EtiquetaId
                JOIN OrdenEtiquetado oe ON ei.OrdenId = oe.OrdenId WHERE m.PalletId = p.PalletId) AS FechaProduccionMax
      FROM Pallets p
      LEFT JOIN Origen org ON p.Origen = org.Codigo
      LEFT JOIN BodegaVirtual bv ON p.BodegaVirtualCodigo = bv.Codigo
      LEFT JOIN Posiciones po ON p.PosicionId = po.PosicionId
      ${where} ORDER BY p.PalletId DESC LIMIT 500
    `, ...params);
    res.json(rows.map(r => {
      const cantidadMaster = r.CantidadMaster == null ? null : Number(r.CantidadMaster);
      const cantidadMasters = Number(r.CantidadMasters);
      const cantidadSalidos = Number(r.CantidadSalidos);
      return {
        ...r, PalletId: Number(r.PalletId), CantidadMaster: cantidadMaster,
        CantidadMasters: cantidadMasters, CantidadSalidos: cantidadSalidos,
        // El Cuadre sigue midiendo lo que se ARMÓ (meta vs. total escaneado alguna vez), no lo que
        // queda: un polín que se armó completo y después despachó la mitad no fue "incompleto" al
        // armarlo. Lo que quedó a medias se ve en CantidadMasters/CantidadSalidos.
        Cuadre: calcularCuadre(cantidadMaster, cantidadMasters + cantidadSalidos),
      };
    }));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/pallets/:id — cabecera + sus masters (con datos derivados)
// GET /api/pallets/codigo/:codigo — el mismo detalle, pero resolviendo por el código que trae el QR
// de la hoja del polín ("T0010"). Existe para que la consulta de la pantalla de Bodega acepte tanto
// un correlativo de master como un código de polín: quien está en piso lee lo que tiene enfrente y
// no sabe (ni tiene por qué) qué tipo de código es cada uno.
router.get("/codigo/:codigo", requireAuth, requirePerm("bodega", "ver"), async (req: Request, res: Response) => {
  try {
    const codigo = String(req.params.codigo ?? "").trim().toUpperCase();
    if (!codigo) { res.status(400).json({ error: "Código de polín requerido" }); return; }
    const rows: any[] = await prisma.$queryRaw`SELECT PalletId FROM Pallets WHERE Codigo = ${codigo} LIMIT 1`;
    if (!rows.length) { res.status(404).json({ error: `No existe ningún polín con el código ${codigo}` }); return; }
    res.json(await detallePallet(Number(rows[0].PalletId)));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/:id", requireAuth, requirePerm("bodega", "ver"), async (req: Request, res: Response) => {
  try {
    const palletId = Number(req.params.id);
    const detalle = await detallePallet(palletId);
    if (!detalle) { res.status(404).json({ error: "Pallet no encontrado" }); return; }
    res.json(detalle);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/pallets/:id/movimientos — trazabilidad completa del polín: TODO lo que el kardex
// (MovimientosBodega) registró para él, del más viejo al más nuevo. A diferencia de
// /bodega-fisica/movimientos (reciente y global, para el panel de la bodega física), esto es
// histórico completo y acotado a un solo pallet — pensado para el panel "Ver" de Pallets.
// Incluye también lo que SALIÓ del polín hacia otro (PalletOrigenId = este): antes solo se veía lo que
// llegaba, y un polín vaciado por consolidación salía "Sin movimientos" aunque /DELETE lo frenara por
// tener kardex (usuario, 11 dic 2026, RP0197 → T0781). Sale = la caja se fue de este polín a otro.
// Dos consultas con UNION y no un OR: con el OR MariaDB no usa índice y recorre el kardex entero.
router.get("/:id/movimientos", requireAuth, requirePerm("bodega", "ver"), async (req: Request, res: Response) => {
  try {
    const palletId = Number(req.params.id);
    const rows: any[] = await prisma.$queryRaw`
      SELECT mb.MovimientoId, mb.Tipo, mb.Fecha, mb.Usuario, mb.Motivo,
             poO.Codigo AS PosicionOrigen, poD.Codigo AS PosicionDestino,
             po2.Codigo AS PalletOrigenCodigo, pd.Codigo AS PalletDestinoCodigo, r.Folio AS RemisionFolio,
             CONCAT('E', m.EtiquetaId) AS Correlativo,
             (mb.PalletId <> ${palletId}) AS Sale
      FROM (
        SELECT MovimientoId FROM MovimientosBodega WHERE PalletId = ${palletId}
        UNION
        SELECT MovimientoId FROM MovimientosBodega WHERE PalletOrigenId = ${palletId}
      ) ids
      JOIN MovimientosBodega mb ON mb.MovimientoId = ids.MovimientoId
      LEFT JOIN Masters m ON mb.MasterId = m.MasterId
      LEFT JOIN Remisiones r ON mb.RemisionId = r.RemisionId
      LEFT JOIN Posiciones poO ON mb.PosicionOrigenId = poO.PosicionId
      LEFT JOIN Posiciones poD ON mb.PosicionDestinoId = poD.PosicionId
      LEFT JOIN Pallets po2 ON mb.PalletOrigenId = po2.PalletId
      LEFT JOIN Pallets pd ON mb.PalletId = pd.PalletId
      ORDER BY mb.MovimientoId ASC
    `;
    res.json(rows.map(r => ({ ...r, MovimientoId: Number(r.MovimientoId), Sale: Boolean(Number(r.Sale)) })));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Cabecera + masters de un polín. Compartida por las dos formas de pedirlo (por id y por código)
// para que las dos devuelvan exactamente la misma forma.
async function detallePallet(palletId: number) {
  {
    const rows: any[] = await prisma.$queryRaw`
      SELECT p.*, org.Descripcion AS DescripcionOrigen, bv.Nombre AS NombreBodegaVirtual,
             po.Codigo AS PosicionCodigo
      FROM Pallets p
      LEFT JOIN Origen org ON p.Origen = org.Codigo
      LEFT JOIN BodegaVirtual bv ON p.BodegaVirtualCodigo = bv.Codigo
      LEFT JOIN Posiciones po ON p.PosicionId = po.PosicionId
      WHERE p.PalletId = ${palletId} LIMIT 1
    `;
    if (!rows.length) return null;
    // Se devuelven TODOS los masters, incluidos los ya despachados: el polín es también un registro
    // histórico. Los conteos sí separan, para que la pantalla pueda mostrar qué queda de verdad.
    const masters = await obtenerMastersDePallet(palletId);
    const cantidadMaster = rows[0].CantidadMaster == null ? null : Number(rows[0].CantidadMaster);
    const salidos = masters.filter((m: any) => m.Estatus === "Salido").length;
    const enBodega = masters.filter((m: any) => m.Estatus === "EnBodega").length;
    // Quién lo subió al rack: último 'INGRESO' del kardex (un polín puede haberse des-ubicado y
    // vuelto a ubicar, así que vale el vigente). Mismo criterio que el mapa de la bodega física.
    const ubic: any[] = rows[0].PosicionId == null ? [] : await prisma.$queryRaw`
      SELECT Usuario, Fecha FROM MovimientosBodega
      WHERE PalletId = ${palletId} AND Tipo = 'INGRESO' ORDER BY MovimientoId DESC LIMIT 1
    `;
    // Por qué remisión(es) salió lo despachado: un polín se va vaciando en varias salidas, así que
    // se agrupa por remisión con cuántos masters se llevó cada una. Solo las líneas vigentes — una
    // devuelta (Vigente = 0) ya no salió por ahí, el master volvió a bodega.
    const remisiones: any[] = salidos === 0 ? [] : await prisma.$queryRaw`
      SELECT r.Folio, r.Tipo, r.Estatus, r.Fecha, COUNT(*) AS Masters
      FROM Masters m
      JOIN RemisionDetalle rd ON rd.MasterId = m.MasterId AND rd.Vigente = 1
      JOIN Remisiones r ON rd.RemisionId = r.RemisionId
      WHERE m.PalletId = ${palletId} AND m.Estatus = 'Salido'
      GROUP BY r.RemisionId, r.Folio, r.Tipo, r.Estatus, r.Fecha
      ORDER BY r.Fecha, r.Folio
    `;
    // Control de calidad del polín: quien estuvo marcado en el área QC DE LA BODEGA DEL POLÍN
    // mientras se armaba — de que se creó a que se cerró (o hasta ahora, si sigue abierto). Cada
    // área QC tiene su bodega virtual en Areas.BodegaVirtualCodigo (QC TUNEL→TUNEL, QC EMPAQUE→
    // EMPAQUE_IQF, …); si la bodega no tiene QC propio (BODEGA, REETIQUETADO) se cae a QC TÚNEL (EM),
    // que era la regla única antes del 4 dic 2026. Se saca de las Transferencias, no se guarda en
    // el polín: no hay que pedirle a nadie que lo escriba. Traslape de rangos, nunca igualdad (un
    // marcaje abierto cuenta hasta NOW()). El corte de FechaHora 2 días antes acota el barrido por
    // idx_fechahora; ningún tramo de marcaje dura tanto.
    const areaQc: any[] = await prisma.$queryRaw`
      SELECT Codigo, Nombre FROM Areas
      WHERE Nombre LIKE 'QC %' AND BodegaVirtualCodigo = ${rows[0].BodegaVirtualCodigo ?? ""}
      ORDER BY Codigo LIMIT 1
    `;
    const qc = areaQc[0] ?? { Codigo: "EM", Nombre: "QC TUNEL" };
    const calidad: any[] = await prisma.$queryRaw`
      SELECT CONCAT_WS(' ', e.PrimerNombre, e.PrimerApellido) AS Nombre, MIN(t.FechaHora) AS Desde
      FROM Pallets p
      JOIN Transferencias t ON t.CodigoArea = ${qc.Codigo}
        AND t.FechaHora >= p.CreadoEn - INTERVAL 2 DAY
        AND t.FechaHora <= COALESCE(p.CerradoEn, NOW())
        AND COALESCE(t.FechaSalida, NOW()) >= p.CreadoEn
      JOIN Empleados e ON e.Codigo = t.Codigo
      WHERE p.PalletId = ${palletId}
      GROUP BY e.Codigo, e.PrimerNombre, e.PrimerApellido
      ORDER BY Desde
    `;
    return {
      ...rows[0], PalletId: Number(rows[0].PalletId), CantidadMaster: cantidadMaster,
      ControlCalidad: calidad.map(c => String(c.Nombre).trim()), AreaControlCalidad: qc.Nombre,
      UbicadoPor: ubic[0]?.Usuario ?? null, UbicadoEn: ubic[0]?.Fecha ?? null,
      Remisiones: remisiones.map(r => ({ ...r, Masters: Number(r.Masters) })),
      Masters: masters,
      CantidadMasters: enBodega, CantidadSalidos: salidos,
      Cuadre: calcularCuadre(cantidadMaster, masters.length),
    };
  }
}

// POST /api/pallets  { Origen, TipoProducto, CantidadMaster, BodegaCodigo, Motivo }
// TipoProducto (PT producto terminado / MP materia prima / PE producto para empacar) es obligatorio
// desde el 11 nov 2026; los polines de antes quedan sin tipo. Lo de un contenedor importado sin
// liberar solo se escanea a un polín MP (ver lib/liberacionMP.ts).
// Crea un pallet vacío y Abierto. Sin Pedido/Cliente/línea de pedido: se arma solo con lo que se
// escanee después — pero SÍ requiere Origen (informativo, no filtra qué se puede escanear ahí),
// CantidadMaster (meta de referencia, no bloquea el escaneo) y BodegaCodigo — la bodega donde se
// está trabajando (Túnel, Masterizado...), de donde sale la letra del código (ej. "T0001" para
// Túnel). El pallet queda en esa bodega antes de pasar a la bodega física real (asignación de
// posición + hoja física impresa).
//
// Antes esto pedía un AreaCodigo y de ahí rebotaba a BodegaVirtual.AreaCodigo. El rodeo se fue con
// la fusión de las dos tablas de bodegas (scripts/fusionarBodegas.ts): el selector de la pantalla
// siempre listó bodegas, no áreas, aunque la etiqueta dijera "área".
//
// Motivo solo se exige cuando Origen = DEVOLUCION (ver project_devoluciones_design): un pallet de
// devolución es un caso de negocio que necesita quedar explicado, el resto de orígenes no.
router.post("/", requireAuth, requirePerm("bodega", "escanear"), async (req: Request, res: Response) => {
  try {
    const { Origen, CantidadMaster } = req.body;
    // AreaCodigo es el nombre viejo del campo. Una pestaña cargada antes del despliegue lo sigue
    // mandando, y trae el mismo valor, porque /api/bodegas lo repite en esa llave.
    const BodegaCodigo = String(req.body.BodegaCodigo ?? req.body.AreaCodigo ?? "").trim();
    const motivo = String(req.body.Motivo ?? "").trim();
    if (!Origen) { res.status(400).json({ error: "El origen es requerido" }); return; }
    const tipoProducto = String(req.body.TipoProducto ?? "").trim().toUpperCase();
    if (!(TIPOS_PRODUCTO as readonly string[]).includes(tipoProducto)) {
      res.status(400).json({ error: "El tipo de producto es requerido: PT, MP o PE" }); return;
    }
    if (!BodegaCodigo) { res.status(400).json({ error: "La bodega es requerida" }); return; }
    if (Origen === "DEVOLUCION" && !motivo) { res.status(400).json({ error: "El motivo de la devolución es requerido" }); return; }
    const cantidad = Number(CantidadMaster);
    if (!Number.isInteger(cantidad) || cantidad <= 0) {
      res.status(400).json({ error: "La cantidad de masters del pallet debe ser un entero positivo" });
      return;
    }

    const operador = getOperador(req);
    let nuevoPalletId = 0;
    let codigo = "";
    // El secuencial de la bodega se incrementa dentro de la transacción (UPDATE ... SET x = x + 1
    // bloquea la fila hasta el commit) — dos pallets creados a la vez en la misma bodega no pueden
    // terminar con el mismo código.
    await prisma.$transaction(async (tx) => {
      const bvRows: any[] = await tx.$queryRaw`SELECT Codigo, Letra, Activo FROM BodegaVirtual WHERE Codigo = ${BodegaCodigo} FOR UPDATE`;
      if (!bvRows.length) throw new ErrorNegocio(404, "Esta bodega no existe. Recargue la página (F5).");
      // Sin letra no hay código de polín que formar: es una bodega de piso (Descongelado, un Blast)
      // que existe en el flujo pero no arma pallets.
      if (!bvRows[0].Letra) throw new ErrorNegocio(400, "Esta bodega no genera pallets");
      if (!Number(bvRows[0].Activo)) throw new ErrorNegocio(400, "Esta bodega está inactiva");
      const bodegaCodigo = String(bvRows[0].Codigo);

      await tx.$executeRaw`UPDATE BodegaVirtual SET UltimoSecuencial = UltimoSecuencial + 1 WHERE Codigo = ${bodegaCodigo}`;
      const secRows: any[] = await tx.$queryRaw`SELECT UltimoSecuencial FROM BodegaVirtual WHERE Codigo = ${bodegaCodigo}`;
      codigo = String(bvRows[0].Letra) + String(Number(secRows[0].UltimoSecuencial)).padStart(4, "0");

      await tx.$executeRaw`
        INSERT INTO Pallets (Codigo, Origen, TipoProducto, Motivo, CantidadMaster, BodegaVirtualCodigo, CreadoPor)
        VALUES (${codigo}, ${Origen}, ${tipoProducto}, ${motivo || null}, ${cantidad}, ${bodegaCodigo}, ${operador})
      `;
      const fila: any[] = await tx.$queryRaw`SELECT LAST_INSERT_ID() AS id`;
      nuevoPalletId = Number(fila[0].id);
    }, { timeout: 30_000 });

    res.status(201).json({ ok: true, PalletId: nuevoPalletId, Codigo: codigo });
  } catch (err: any) {
    if (err instanceof ErrorNegocio) { res.status(err.status).json({ error: err.message }); return; }
    if (err.message?.includes("foreign key")) { res.status(400).json({ error: "El origen no existe" }); return; }
    res.status(500).json({ error: err.message });
  }
});

// POST /api/pallets/:id/escanear  { Correlativo }
// Ingresa un master físico a este pallet. Válido solo si: el correlativo existe, su EtiquetaImpresa
// no está Anulada, no fue escaneado antes (candado real = UNIQUE en Masters.EtiquetaId, no solo la
// verificación previa) y no rompe el techo de su línea de pedido.
router.post("/:id/escanear", requireAuth, requirePerm("bodega", "escanear"), async (req: AuthRequest, res: Response) => {
  try {
    const palletId = Number(req.params.id);
    const codigo = normalizarCorrelativo(req.body.Correlativo);
    if (!codigo) { res.status(400).json({ error: "Correlativo inválido" }); return; }
    const operador = getOperador(req);
    // Se resuelve DENTRO de la transacción (el correlativo puede ser nuestro o migrado, ambos viven
    // en EtiquetaImpresa.Correlativo), pero se usa después de ella para releer el master ya creado.
    let etiquetaId = 0;
    // Mover cajas desde un polín SELLADO (Cerrado, con o sin posición) es deliberado y viaja aparte:
    // lo manda en true el botón "+ Master de otro Pallet". Sin esta bandera el escaneo normal se
    // comporta igual que siempre y sigue exigiendo que el polín de origen esté Abierto.
    const desdeSellado = req.body.DesdeSellado === true;
    // `as` y no anotación a secas: se asigna DENTRO del callback de la transacción, que TypeScript no
    // sigue, y con la anotación normal lo estrecha a null y marca error al leerlo después.
    let traslado = null as { PalletOrigen: string; PosicionOrigen: string | null; DesdeSellado: boolean; PosicionLiberada: string | null; OrigenTerminado: string | null; RegresoDeAjuste?: boolean } | null;

    await prisma.$transaction(async (tx) => {
      const palletRows: any[] = await tx.$queryRaw`
        SELECT Codigo, Estatus, CantidadMaster, TipoProducto FROM Pallets WHERE PalletId = ${palletId} FOR UPDATE
      `;
      if (!palletRows.length) throw new ErrorNegocio(404, "Pallet no encontrado");
      if (palletRows[0].Estatus !== "Abierto") throw new ErrorNegocio(400, "Este pallet no está abierto");

      // CantidadMaster es la CAPACIDAD del polín y sí frena el escaneo (decisión del usuario, 8 ago
      // 2026 — antes era solo una meta de referencia que se informaba como "Sobrante"): si se pide
      // el número al crearlo, es porque define cuánto cabe.
      // Se cuenta lo que está FÍSICAMENTE encima (Estatus = 'EnBodega'): si a un polín le despacharon
      // 2 cajas, vuelve a haber lugar para 2. Los polines viejos sin cantidad declarada no tienen tope.
      // El FOR UPDATE de arriba serializa este chequeo contra dos escaneos simultáneos al mismo polín.
      const capacidad = palletRows[0].CantidadMaster == null ? null : Number(palletRows[0].CantidadMaster);
      if (capacidad != null) {
        const carga: any[] = await tx.$queryRaw`
          SELECT COUNT(*) AS n FROM Masters WHERE PalletId = ${palletId} AND Estatus = 'EnBodega'
        `;
        if (Number(carga[0].n) >= capacidad) {
          throw new ErrorNegocio(400,
            `El polín ${palletRows[0].Codigo} ya llegó a su capacidad de ${capacidad} master(s). Ciérralo y abre otro, o ajusta su capacidad si se declaró mal.`);
        }
      }

      const etiquetaRows: any[] = await tx.$queryRaw`
        SELECT EtiquetaId, OrdenId, Estatus FROM EtiquetaImpresa WHERE Correlativo = ${codigo} LIMIT 1
      `;
      if (!etiquetaRows.length) throw new ErrorNegocio(404, "QR no reconocido");
      etiquetaId = Number(etiquetaRows[0].EtiquetaId);
      if (etiquetaRows[0].Estatus !== "Activa") throw new ErrorNegocio(400, "Esta etiqueta está anulada, no se puede ingresar a bodega");

      // Contenedor importado sin liberar: entra y se mueve en bodega, pero solo en polines de materia
      // prima. Vale tanto para el ingreso como para el traslado desde otro polín.
      const sinLiberar = await contenedorSinLiberarDeOrden(tx, Number(etiquetaRows[0].OrdenId));
      if (sinLiberar && palletRows[0].TipoProducto !== "MP") {
        throw new ErrorNegocio(400, mensajeSoloPolinMP(sinLiberar, String(palletRows[0].Codigo)));
      }

      // Un master ya escaneado puede ser un doble-escaneo (error) o una CONSOLIDACIÓN de sobrantes
      // (legítima): quedaron 5 cajas de un polín y se pasan a otro para no dejar media posición de
      // rack ocupada. Lo que distingue un caso del otro es que el polín de ORIGEN esté Abierto: un
      // polín abierto se está trabajando, sus cajas están accesibles; uno Cerrado está sellado.
      // (Antes esto exigía "desarmar" el polín origen; esa operación se eliminó el 8 ago 2026 por
      // redundante — reabrir ya deja el polín en condiciones de dar y recibir cajas.)
      const yaEscaneado = await buscarMasterPorEtiqueta(tx, etiquetaId);
      if (yaEscaneado) {
        // Una caja que el inventario físico dio por faltante (en el polín AJ, EnAjuste) o de baja
        // apareció: regresa a bodega en este polín, sin permisos especiales ni pasar por Ajustes.
        if (yaEscaneado.Estatus === "EnAjuste" || yaEscaneado.Estatus === "Baja") {
          await regresarDeAjuste(tx, {
            masterId: yaEscaneado.MasterId, palletOrigenId: yaEscaneado.PalletId, palletDestinoId: palletId, operador,
            motivo: `Apareció: escaneado en el polín ${palletRows[0].Codigo}`,
          });
          traslado = { PalletOrigen: yaEscaneado.PalletCodigo, PosicionOrigen: null, DesdeSellado: false,
                       PosicionLiberada: null, OrigenTerminado: null, RegresoDeAjuste: true };
          return;
        }
        if (yaEscaneado.Estatus === "Salido") {
          throw new ErrorNegocio(400,
            `Este master ya salió de bodega${yaEscaneado.RemisionFolio ? ` en la remisión ${yaEscaneado.RemisionFolio}` : ""} — no puede volver a escanearse.`);
        }
        if (yaEscaneado.RemisionFolio) {
          throw new ErrorNegocio(400, `Este master está comprometido en la remisión ${yaEscaneado.RemisionFolio} — quítalo de ahí antes de moverlo.`);
        }
        if (yaEscaneado.PalletId === palletId) {
          throw new ErrorNegocio(400, "Este master ya está en este mismo pallet");
        }
        // Un polín Cerrado (y más si está ubicado) está sellado: su contenido es definitivo y por eso
        // el escaneo normal no lo toca. Pero en piso la gente sí toma cajas de un polín ubicado para
        // completar otro, y obligarlos a des-ubicar → reabrir → mover → cerrar → volver a ubicar por
        // tres cajas hacía que el movimiento no se registrara. Con `DesdeSellado` se permite el mismo
        // movimiento que ya hace una remisión —sacar masters de un polín sellado sin des-ubicarlo—
        // pero como acción DELIBERADA y con permiso aparte: 'bodega:editar', el mismo que exige
        // des-ubicar, no el de escanear que tiene cualquier operador de bodega.
        if (yaEscaneado.PalletEstatus !== "Abierto") {
          const fecha = new Date(yaEscaneado.FechaIngreso).toLocaleString("es-GT");
          if (!desdeSellado) {
            throw new ErrorNegocio(400,
              `Este master está en el polín ${yaEscaneado.PalletCodigo} (${fecha}), que está ${String(yaEscaneado.PalletEstatus).toLowerCase()}. Usa "+ Master de otro Pallet" para moverlo sin des-ubicarlo, o reabre ese polín.`);
          }
          // Permiso propio, no 'editar': editar lo tiene toda la cuadrilla de bodega para armar y
          // corregir polines abiertos, y romper el sello de uno ya posicionado es de unos pocos.
          if (!tienePermiso(req, "bodega", "trasladar")) {
            throw new ErrorNegocio(403,
              `El polín ${yaEscaneado.PalletCodigo} está ${String(yaEscaneado.PalletEstatus).toLowerCase()} — mover cajas de un polín sellado requiere el permiso "trasladar" de Bodega.`);
          }
          // Un polín Cancelado no debería tener cajas. Si alguna quedó ahí (11 dic 2026: un traslado
          // deshecho regresó E124583 a T0461 cancelado), sacarla es justo la corrección, así que se
          // permite. Antes se bloqueaba y la caja quedaba atrapada.
        }

        // Traslado: se MUEVE la fila, no se inserta una nueva. El master ya está contado en el techo
        // de su línea de pedido — un INSERT inflaría ese conteo y terminaría bloqueando producción
        // legítima de la línea. Por lo mismo, aquí NO se revalida el techo: el total no cambia.
        // FechaIngreso/IngresadoPor se conservan: son su entrada original a bodega, y el traslado
        // queda registrado aparte en el kardex.
        await tx.$executeRaw`UPDATE Masters SET PalletId = ${palletId}, Estatus = 'EnBodega' WHERE MasterId = ${yaEscaneado.MasterId}`;
        // La posición de ORIGEN sí se anota cuando el polín estaba ubicado: es lo que después
        // permite reconstruir de qué casilla del rack salió la caja, igual que hace una remisión.
        await tx.$executeRaw`
          INSERT INTO MovimientosBodega (PalletId, PalletOrigenId, MasterId, Tipo, PosicionOrigenId, PosicionDestinoId, Usuario, Motivo)
          VALUES (${palletId}, ${yaEscaneado.PalletId}, ${yaEscaneado.MasterId}, 'TRASLADO', ${yaEscaneado.PosicionId}, NULL, ${operador},
                  ${yaEscaneado.PosicionCodigo
                    ? `Tomado del polín ${yaEscaneado.PalletCodigo} en ${yaEscaneado.PosicionCodigo}`
                    : `Consolidado desde el polín ${yaEscaneado.PalletCodigo}`})
        `;

        // Si a un origen SELLADO no le quedó ni una caja, se da por terminado — misma regla que al
        // confirmar una remisión: suelta su casilla del rack y deja de ser "Cerrado" (Despachado si
        // alguna caja salió, Cancelado si no; ver cerrarPolinSiVacio). Antes solo se liberaba la
        // posición y el polín seguía Cerrado y vacío para siempre: el 16 dic 2026 había 187 así
        // inflando "por ubicar". Un origen Abierto se queda como está: se está armando.
        let posicionLiberada: string | null = null;
        let origenTerminado: string | null = null;
        if (yaEscaneado.PalletEstatus === "Cerrado") {
          origenTerminado = await cerrarPolinSiVacio(tx, yaEscaneado.PalletId);
          if (origenTerminado && yaEscaneado.PosicionId != null) posicionLiberada = yaEscaneado.PosicionCodigo;
        }

        traslado = {
          PalletOrigen: yaEscaneado.PalletCodigo,
          PosicionOrigen: yaEscaneado.PosicionCodigo,
          DesdeSellado: yaEscaneado.PalletEstatus !== "Abierto",
          PosicionLiberada: posicionLiberada,
          OrigenTerminado: origenTerminado,
        };
        return;
      }

      const ordenRows: any[] = await tx.$queryRaw`SELECT DetalleId FROM OrdenEtiquetado WHERE OrdenId = ${Number(etiquetaRows[0].OrdenId)} LIMIT 1`;
      if (!ordenRows.length) throw new ErrorNegocio(404, "Orden de etiquetado no encontrada");
      const detalleId = Number(ordenRows[0].DetalleId);

      // Bloquea las filas de OrdenEtiquetado de esta línea para serializar el techo contra
      // escaneos concurrentes de otros masters de la misma línea (mismo patrón de candado que ya
      // usa etiquetaImpresa.ts para el cupo de impresión).
      await tx.$queryRaw`SELECT OrdenId FROM OrdenEtiquetado WHERE DetalleId = ${detalleId} FOR UPDATE`;
      const techo = await calcularTechoLinea(tx, detalleId);
      if (!techo) throw new ErrorNegocio(404, "Línea de pedido no encontrada");
      // Objetivo null = pedido general/de almacenaje: no hay cantidad comprometida, así que no hay
      // techo que romper y el pallet recibe cuanto se produzca (ver project_pedido_general_design).
      // Este es el único punto de bodega que cambia; el flujo de entrada es el mismo de siempre.
      if (techo.Objetivo !== null && techo.Escaneado + 1 > techo.Objetivo) {
        throw new ErrorNegocio(400, `Esta línea de pedido ya tiene ${techo.Escaneado} de ${techo.Objetivo} masters escaneados en bodega — no se puede escanear otro más.`);
      }

      await tx.$executeRaw`INSERT INTO Masters (PalletId, EtiquetaId, IngresadoPor) VALUES (${palletId}, ${etiquetaId}, ${operador})`;
      // Solo la primera vez: es lo que le dice al barrido de vencidas que esta caja ya estuvo en
      // bodega, aunque después la bajen del polín y el master desaparezca.
      await tx.$executeRaw`
        UPDATE EtiquetaImpresa SET PrimerIngresoBodega = NOW()
        WHERE EtiquetaId = ${etiquetaId} AND PrimerIngresoBodega IS NULL
      `;
    }, { timeout: 30_000 });

    const masterRows: any[] = await prisma.$queryRawUnsafe(`${MASTER_SELECT} WHERE m.PalletId = ? AND m.EtiquetaId = ? LIMIT 1`, palletId, etiquetaId);
    const cantidadRows: any[] = await prisma.$queryRaw`SELECT COUNT(*) AS n FROM Masters WHERE PalletId = ${palletId}`;
    res.status(201).json({
      ok: true, Master: formatearMaster(masterRows[0]), CantidadMasters: Number(cantidadRows[0].n),
      // El frontend lo usa para avisar que la caja vino de otro polín y no es un ingreso nuevo.
      Traslado: traslado != null, PalletOrigen: traslado?.PalletOrigen ?? null,
      PosicionOrigen: traslado?.PosicionOrigen ?? null,
      DesdeSellado: traslado?.DesdeSellado ?? false,
      PosicionLiberada: traslado?.PosicionLiberada ?? null,
      OrigenTerminado: traslado?.OrigenTerminado ?? null,
      RegresoDeAjuste: traslado?.RegresoDeAjuste ?? false,
    });
  } catch (err: any) {
    if (err instanceof ErrorNegocio) { res.status(err.status).json({ error: err.message }); return; }
    if (err.message?.includes("Duplicate")) { res.status(400).json({ error: "Este master ya fue escaneado" }); return; }
    res.status(500).json({ error: err.message });
  }
});

// POST /api/pallets/:id/cerrar — congela el conteo, bloquea más escaneos en este pallet.
router.post("/:id/cerrar", requireAuth, requirePerm("bodega", "escanear"), async (req: Request, res: Response) => {
  try {
    const palletId = Number(req.params.id);
    const rows: any[] = await prisma.$queryRaw`
      SELECT p.Codigo, p.Estatus,
             (SELECT COUNT(*) FROM Masters m WHERE m.PalletId = p.PalletId AND m.Estatus = 'EnBodega') AS enBodega
      FROM Pallets p WHERE p.PalletId = ${palletId} LIMIT 1
    `;
    if (!rows.length) { res.status(404).json({ error: "Pallet no encontrado" }); return; }
    if (rows[0].Estatus !== "Abierto") { res.status(400).json({ error: "Este pallet no está abierto" }); return; }
    // Un polín Cerrado sin cajas queda colgado en "Sin posición" para siempre: no hay nada que
    // ubicar y nadie lo despacha (16 dic 2026: 195 así). Vacío no se cierra: se elimina o se cancela.
    if (Number(rows[0].enBodega) === 0) {
      res.status(400).json({ error: `El polín ${rows[0].Codigo} está vacío: no hay nada que cerrar. Elimínalo (o cancélalo si ya tuvo movimientos).` });
      return;
    }

    const operador = getOperador(req);
    await prisma.$executeRaw`
      UPDATE Pallets SET Estatus = 'Cerrado', CerradoPor = ${operador}, CerradoEn = NOW() WHERE PalletId = ${palletId}
    `;
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/pallets/:id/reabrir — corrección administrativa (ej. se cerró por error).
// Este es el cerrojo maestro del candado de posicionamiento: un pallet con posición física NUNCA
// se reabre — al quedar Cerrado para siempre, quitar/escanear masters y (transitivamente) anular
// sus etiquetas quedan sellados. La única salida es la des-ubicación administrativa en Bodega.
router.put("/:id/reabrir", requireAuth, requirePerm("bodega", "editar"), async (req: Request, res: Response) => {
  try {
    const palletId = Number(req.params.id);
    const rows: any[] = await prisma.$queryRaw`
      SELECT p.Estatus, p.PosicionId, po.Codigo AS PosicionCodigo
      FROM Pallets p LEFT JOIN Posiciones po ON p.PosicionId = po.PosicionId
      WHERE p.PalletId = ${palletId} LIMIT 1
    `;
    if (!rows.length) { res.status(404).json({ error: "Pallet no encontrado" }); return; }
    if (rows[0].PosicionId != null) {
      res.status(400).json({
        error: `Este pallet ya está posicionado en la bodega física (${rows[0].PosicionCodigo}) — su contenido está sellado y no se puede reabrir. Si es una corrección, primero des-ubícalo desde Bodega — Ubicaciones.`,
      });
      return;
    }
    if (rows[0].Estatus !== "Cerrado") { res.status(400).json({ error: "Este pallet no está cerrado" }); return; }

    await prisma.$executeRaw`
      UPDATE Pallets SET Estatus = 'Abierto', CerradoPor = NULL, CerradoEn = NULL WHERE PalletId = ${palletId}
    `;
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/pallets/:id/capacidad  { CantidadMaster } — corrige la capacidad declarada.
// Existe porque desde que la capacidad FRENA el escaneo, un número mal tecleado al crear el polín
// dejaría al operador trabado sin salida: no podría meter la caja 51 en un polín donde sí cabe.
// Solo con el polín Abierto, y nunca por debajo de lo que ya tiene encima (eso lo dejaría en un
// estado imposible: más carga que capacidad).
router.put("/:id/capacidad", requireAuth, requirePerm("bodega", "escanear"), async (req: Request, res: Response) => {
  try {
    const palletId = Number(req.params.id);
    const nueva = Number(req.body.CantidadMaster);
    if (!Number.isInteger(nueva) || nueva <= 0) {
      res.status(400).json({ error: "La capacidad debe ser un entero positivo" });
      return;
    }

    await prisma.$transaction(async (tx) => {
      const rows: any[] = await tx.$queryRaw`
        SELECT Codigo, Estatus FROM Pallets WHERE PalletId = ${palletId} LIMIT 1 FOR UPDATE
      `;
      if (!rows.length) throw new ErrorNegocio(404, "Pallet no encontrado");
      if (rows[0].Estatus !== "Abierto") throw new ErrorNegocio(400, "Solo se puede ajustar la capacidad de un polín Abierto");

      const carga: any[] = await tx.$queryRaw`
        SELECT COUNT(*) AS n FROM Masters WHERE PalletId = ${palletId} AND Estatus = 'EnBodega'
      `;
      if (nueva < Number(carga[0].n)) {
        throw new ErrorNegocio(400, `El polín ${rows[0].Codigo} ya tiene ${Number(carga[0].n)} master(s) encima — la capacidad no puede quedar por debajo de eso.`);
      }
      await tx.$executeRaw`UPDATE Pallets SET CantidadMaster = ${nueva} WHERE PalletId = ${palletId}`;
    }, { timeout: 30_000 });

    res.json({ ok: true, CantidadMaster: nueva });
  } catch (err: any) {
    if (err instanceof ErrorNegocio) { res.status(err.status).json({ error: err.message }); return; }
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/pallets/:id/masters/:masterId — saca un master del pallet, identificado desde su fila
// en la tabla. Solo con el pallet Abierto. La lógica real está en quitarMasterDePallet.
router.delete("/:id/masters/:masterId", requireAuth, requirePerm("bodega", "editar"), async (req: Request, res: Response) => {
  try {
    const palletId = Number(req.params.id);
    const masterId = Number(req.params.masterId);
    const operador = getOperador(req);
    let respuesta: any = { ok: true };

    await prisma.$transaction(async (tx) => {
      await bloquearPalletAbierto(tx, palletId);
      respuesta = await quitarMasterDePallet(tx, palletId, masterId, operador);
    }, { timeout: 30_000 });

    res.json(respuesta);
  } catch (err: any) {
    if (err instanceof ErrorNegocio) { res.status(err.status).json({ error: err.message }); return; }
    res.status(500).json({ error: err.message });
  }
});

// POST /api/pallets/:id/quitar  { Correlativo } — el espejo de /escanear: saca del polín el master
// del QR que se acaba de leer. Existe porque corregir con el botón de cada fila obliga a BUSCAR la
// caja en la tabla y confirmar una por una, y cuando hay que bajar 20 cajas de un polín mal armado
// eso es justamente donde se quita la que no era. Con el lector, la caja que se baja es la que se
// quita — el mismo criterio de "se escanea, no se elige de una lista" del resto de bodega.
router.post("/:id/quitar", requireAuth, requirePerm("bodega", "editar"), async (req: Request, res: Response) => {
  try {
    const palletId = Number(req.params.id);
    const operador = getOperador(req);
    const respuesta = await prisma.$transaction(
      (tx) => quitarMasterEscaneado(tx, palletId, req.body.Correlativo, operador),
      { timeout: 30_000 },
    );
    res.json(respuesta);
  } catch (err: any) {
    if (err instanceof ErrorNegocio) { res.status(err.status).json({ error: err.message }); return; }
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/pallets/:id — solo si está Abierto, sin masters y SIN historia en el kardex.
// Lo del kardex es nuevo (8 ago 2026): desde que existen los traslados, un polín puede quedar vacío
// pero haber participado en movimientos (recibió cajas y se las quitaron). Borrarlo destruiría ese
// registro — y el kardex es inmutable por diseño, de ahí el error de llave foránea que aparecía.
// La salida para ese caso es cancelarlo, no borrarlo: conserva la historia y lo saca de la operación.
router.delete("/:id", requireAuth, requirePerm("bodega", "eliminar"), async (req: Request, res: Response) => {
  try {
    const palletId = Number(req.params.id);
    const rows: any[] = await prisma.$queryRaw`
      SELECT p.Codigo, p.Estatus, (SELECT COUNT(*) FROM Masters m WHERE m.PalletId = p.PalletId) AS n,
             (SELECT COUNT(*) FROM MovimientosBodega mb
              WHERE mb.PalletId = p.PalletId OR mb.PalletOrigenId = p.PalletId) AS movimientos
      FROM Pallets p WHERE p.PalletId = ${palletId} LIMIT 1
    `;
    if (!rows.length) { res.status(404).json({ error: "Pallet no encontrado" }); return; }
    if (rows[0].Estatus !== "Abierto") { res.status(400).json({ error: "Solo se puede eliminar un pallet Abierto" }); return; }
    if (Number(rows[0].n) > 0) { res.status(400).json({ error: "Este pallet ya tiene masters escaneados, no se puede eliminar" }); return; }
    if (Number(rows[0].movimientos) > 0) {
      res.status(400).json({
        error: `El polín ${rows[0].Codigo} ya tiene movimientos registrados en el kardex (recibió o soltó cajas), así que no se puede borrar sin perder esa historia. Cancélalo en su lugar.`,
      });
      return;
    }

    await prisma.$executeRaw`DELETE FROM Pallets WHERE PalletId = ${palletId}`;
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/pallets/:id/cancelar — da de baja un polín Abierto y vacío conservando su historia.
// Es la alternativa a eliminar cuando el polín ya tocó el kardex. 'Cancelado' queda fuera de todas
// las colas operativas: /pendientes y /ubicar filtran por 'Cerrado', y no puede recibir escaneos.
router.post("/:id/cancelar", requireAuth, requirePerm("bodega", "eliminar"), async (req: Request, res: Response) => {
  try {
    const palletId = Number(req.params.id);
    const rows: any[] = await prisma.$queryRaw`
      SELECT p.Codigo, p.Estatus, (SELECT COUNT(*) FROM Masters m WHERE m.PalletId = p.PalletId) AS n
      FROM Pallets p WHERE p.PalletId = ${palletId} LIMIT 1
    `;
    if (!rows.length) { res.status(404).json({ error: "Pallet no encontrado" }); return; }
    if (rows[0].Estatus === "Cancelado") { res.status(400).json({ error: `El polín ${rows[0].Codigo} ya está cancelado` }); return; }
    if (rows[0].Estatus !== "Abierto") { res.status(400).json({ error: "Solo se puede cancelar un polín Abierto" }); return; }
    if (Number(rows[0].n) > 0) { res.status(400).json({ error: "Este polín tiene masters escaneados — quítalos antes de cancelarlo" }); return; }

    await prisma.$executeRaw`UPDATE Pallets SET Estatus = 'Cancelado' WHERE PalletId = ${palletId}`;
    res.json({ ok: true, Codigo: rows[0].Codigo });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
