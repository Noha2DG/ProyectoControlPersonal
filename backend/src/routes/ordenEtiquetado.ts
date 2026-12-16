import { Router, Request, Response } from "express";
import jwt from "jsonwebtoken";
import prisma from "../lib/prisma.ts";
import { requireAuth, requirePerm } from "../middleware/auth.ts";
import { componerCodigoLote, piscinaRequiereCiclo } from "../lib/codigoLote.ts";
import { calcularTechoLineaBatch, trasladadosDeLinea, SALIO_EN_TRASLADO } from "../lib/masters.ts";

const router = Router();

// Etiquetado es un área independiente de Destajo: lo que se etiqueta hoy puede corresponder a
// producción de hasta 3 días atrás, y no siempre existe ya una fila en Lotes para esa combinación.
// Por eso NO se referencia Lotes.Lote — el código de lote se compone aquí mismo (Piscina + Fecha +
// Ciclo capturado a mano), con el mismo formato que usa Destajo, pero sin exigir que esa fila exista.
async function obtenerPiscina(piscinaId: number) {
  const rows: any[] = await prisma.$queryRaw`SELECT Nombre, CodigoFinca FROM Piscina WHERE PiscinaId = ${piscinaId} AND Activo = 1 LIMIT 1`;
  return rows[0] ?? null;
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

// Áreas que hacen etiquetado. Varias áreas de otros módulos apuntan a la misma bodega (Destajo,
// Descongelado...), así que al derivar el área desde la bodega solo se busca entre estas.
const AREAS_ETIQUETADO = ["EF", "ES", "MV", "EY", "RE"]; // Túnel Entrada, Masterizado Entero/Varios, Reempaque, Reetiquetado

// La Agrupación elige la BODEGA (la misma de polines y trazabilidad), pero la etiqueta impresa sigue
// mostrando el nombre del área de siempre — decisión del usuario, oct 2026. De ahí que se guarden las
// dos: BodegaCodigo es lo que se eligió, AreaCodigo se deriva de ella (Areas.BodegaVirtualCodigo).
// Una bodega sin área de etiquetado (Pelado, Blast 1...) queda con AreaCodigo NULL y la etiqueta
// imprime el nombre de la bodega.
//
// La lista es la misma de la trazabilidad (GET /api/descongelado/bodegas): activas y que llevan
// piso, en orden de flujo — pedido del usuario, oct 2026.
//
// Acepta todavía AreaCodigo solo (pestaña cargada antes del despliegue) y deriva la bodega al revés.
async function resolverBodegaArea(BodegaCodigo: any, AreaCodigo: any): Promise<{ bodega: string; area: string | null } | { error: string; status: number }> {
  if (BodegaCodigo) {
    const bod: any[] = await prisma.$queryRaw`
      SELECT Codigo FROM BodegaVirtual WHERE Codigo = ${String(BodegaCodigo)} AND Activo = 1 AND LlevaPiso = 1 LIMIT 1`;
    if (!bod.length) return { error: "Bodega no encontrada o inactiva", status: 404 };
    const ar: any[] = await prisma.$queryRawUnsafe(
      `SELECT Codigo FROM Areas WHERE BodegaVirtualCodigo = ? AND Activa = 1 AND Codigo IN (${AREAS_ETIQUETADO.map(() => "?").join(",")})
        ORDER BY Codigo LIMIT 1`, String(BodegaCodigo), ...AREAS_ETIQUETADO);
    return { bodega: String(BodegaCodigo), area: ar[0]?.Codigo ?? null };
  }
  if (AreaCodigo) {
    const ar: any[] = await prisma.$queryRaw`
      SELECT Codigo, BodegaVirtualCodigo FROM Areas WHERE Codigo = ${String(AreaCodigo)} AND Activa = 1 LIMIT 1`;
    if (!ar.length || !ar[0].BodegaVirtualCodigo) return { error: "Área no encontrada o inactiva", status: 404 };
    return { bodega: String(ar[0].BodegaVirtualCodigo), area: String(ar[0].Codigo) };
  }
  return { error: "La bodega es requerida", status: 400 };
}

function formatear(rows: any[]) {
  return rows.map(r => ({
    ...r,
    OrdenId: Number(r.OrdenId),
    PiscinaId: Number(r.PiscinaId),
    DetalleId: Number(r.DetalleId),
    Talla: Number(r.Talla),
    CantidadMaster: Number(r.CantidadMaster),
    Impresas: Number(r.Impresas),
    EnPapel: Number(r.EnPapel),
    Anuladas: Number(r.Anuladas),
    Escaneadas: Number(r.Escaneadas),
    EsGeneral: Number(r.EsGeneral) === 1,
    // Solo viene en el filtro por fecha de impresión; en las demás ramas no hay un día contra el
    // cual contar, y null lo dice mejor que un 0 que parecería "no se imprimió".
    EnPapelEnFecha: r.EnPapelEnFecha == null ? null : Number(r.EnPapelEnFecha),
  }));
}

// Objetivo/Escaneado de la LÍNEA de pedido (no de esta captura puntual) — se agrega aparte porque
// varias capturas pueden compartir el mismo DetalleId; un solo batch evita repetir la consulta por
// cada fila que caiga en la misma línea. Ver calcularTechoLineaBatch en lib/masters.ts.
async function agregarTechoLinea(rows: any[]) {
  const techos = await calcularTechoLineaBatch(prisma, rows.map(r => Number(r.DetalleId)));
  return rows.map(r => {
    const techo = techos.get(Number(r.DetalleId));
    return { ...r, ObjetivoLinea: techo?.Objetivo ?? null, EscaneadoLinea: techo?.Escaneado ?? null };
  });
}

const COLS_ORDEN = `
  SELECT oe.OrdenId, oe.Lote, oe.PiscinaId, oe.Ciclo, oe.DetalleId, oe.AreaCodigo,
         ar.Nombre AS NombreArea, oe.BodegaCodigo, bv.Nombre AS NombreBodega, oe.FechaProduccion, oe.Color,
         oe.Origen, org.Descripcion AS DescripcionOrigen,
         oe.Congelacion, cong.Descripcion AS DescripcionCongelacion,
         oe.CantidadMaster, oe.Estatus, oe.RegistradoPor, oe.CreadoEn,
         dp.CodigoPedido, dp.Clase, cl.Descripcion AS DescripcionClase, pc.Descripcion AS DescripcionProceso,
         dp.Talla, ta.Descripcion AS DescripcionTalla,
         dp.Presentacion, pr.Descripcion AS DescripcionPresentacion,
         emM.Descripcion AS DescripcionEmpaqueMaster, emA.Descripcion AS DescripcionEmpaqueAccesorio,
         f.Codigo AS CodigoFinca, f.Descripcion AS NombreFinca, pi.Nombre AS NombrePiscina,
         ped.EsGeneral,
         cli.RazonSocial AS NombreCliente, sub.RazonSocial AS NombreSubcliente,
         (SELECT COUNT(*) FROM EtiquetaImpresa ei WHERE ei.OrdenId = oe.OrdenId AND ei.Estatus = 'Activa') AS Impresas,
         -- Impresas cuenta correlativos RESERVADOS; EnPapel, los que BarTender confirmó haber
         -- mandado a la impresora. Son dos cosas distintas y la pantalla las muestra aparte: si
         -- fallara el enlace con BarTender, la captura se veía completa sin que saliera un papel.
         -- El inventario migrado no pasó nunca por la cola de BarTender: su papel lo imprimió el
         -- sistema anterior y ya viene pegado en la caja. Contarlo como "0 en papel" lo dejaba
         -- eternamente en la lista de "falta confirmar impresión", que es papel que nadie va a
         -- imprimir. Para una captura migrada, en papel = lo que tiene etiqueta.
         (CASE WHEN oe.Estatus = 'Migrada'
               THEN (SELECT COUNT(*) FROM EtiquetaImpresa ei WHERE ei.OrdenId = oe.OrdenId AND ei.Estatus = 'Activa')
               ELSE (SELECT COUNT(*) FROM ColaEtiquetaBartender cb WHERE cb.OrdenId = oe.OrdenId AND cb.ImpresoEn IS NOT NULL)
          END) AS EnPapel,
         (SELECT COUNT(*) FROM EtiquetaImpresa ei WHERE ei.OrdenId = oe.OrdenId AND ei.Estatus = 'Anulada') AS Anuladas,
         (SELECT COUNT(*) FROM Masters m JOIN EtiquetaImpresa ei ON m.EtiquetaId = ei.EtiquetaId WHERE ei.OrdenId = oe.OrdenId) AS Escaneadas,
         -- Quién imprimió: el mismo dato que ya guarda ColaEtiquetaBartender.Impresora al confirmar
         -- ("Confirmado por X" a mano, o el nombre real de la impresora si avisó BarTender solo). Se
         -- listan los distintos que haya (normalmente uno) porque una captura puede reimprimirse en
         -- otra estación. Vacío para lo migrado, que nunca pasó por esta cola.
         (SELECT GROUP_CONCAT(DISTINCT cb.Impresora SEPARATOR ', ') FROM ColaEtiquetaBartender cb
          WHERE cb.OrdenId = oe.OrdenId AND cb.ImpresoEn IS NOT NULL) AS ImpresoPor,
         -- Cuándo salió el papel por última vez. Va aparte de FechaProduccion a propósito: lo
         -- producido el 11 puede imprimirse el 17, y sin esta columna el reporte del día se lee como
         -- si sus filas fueran de días atrás.
         (SELECT MAX(cb.ImpresoEn) FROM ColaEtiquetaBartender cb
          WHERE cb.OrdenId = oe.OrdenId AND cb.ImpresoEn IS NOT NULL) AS UltimaImpresion
`;

const FROM_ORDEN = `
  FROM OrdenEtiquetado oe
  JOIN DetallePedido dp ON oe.DetalleId = dp.DetalleId
  JOIN Clase cl ON dp.Clase = cl.Clase
  JOIN Procesos pc ON cl.Proceso = pc.Proceso
  JOIN Tallas ta ON dp.Talla = ta.Codigo
  JOIN Presentacion pr ON dp.Presentacion = pr.Codigo
  JOIN Empaques emM ON dp.EmpaqueMaster = emM.Codigo
  LEFT JOIN Empaques emA ON dp.EmpaqueAccesorio = emA.Codigo
  JOIN Origen org ON oe.Origen = org.Codigo
  JOIN UnidadesCongelacion cong ON oe.Congelacion = cong.Codigo
  JOIN Piscina pi ON oe.PiscinaId = pi.PiscinaId
  JOIN Finca f ON pi.CodigoFinca = f.Codigo
  LEFT JOIN Areas ar ON oe.AreaCodigo = ar.Codigo
  LEFT JOIN BodegaVirtual bv ON oe.BodegaCodigo = bv.Codigo
  JOIN Pedidos ped ON dp.CodigoPedido = ped.CodigoPedido
  JOIN Clientes cli ON ped.CodigoCliente = cli.Codigo
  LEFT JOIN Subcliente sub ON ped.CodigoCliente = sub.CodigoCliente AND ped.CodigoSubcliente = sub.CodigoSubcliente
`;

const SELECT_ORDEN = `${COLS_ORDEN} ${FROM_ORDEN}`;

// GET /api/orden-etiquetado?pedido=001-2026 | ?detalle=123 | ?fecha=2026-07-08 | ?fechaImpresion=2026-07-08
//
// `fecha` filtra por FechaProduccion (cuándo se produjo lo que dice la etiqueta) — el dato de
// siempre. `fechaImpresion` filtra por cuándo se IMPRIMIÓ de verdad (ColaEtiquetaBartender.ImpresoEn),
// que puede ser días después: una captura de producción vieja puede imprimirse hoy, y agrupar por
// FechaProduccion la deja invisible en el trabajo del día. Son excluyentes — no tiene sentido pedir
// las dos a la vez, y el frontend nunca las manda juntas.
router.get("/", requireAuth, requirePerm("etiquetado", "ver"), async (req: Request, res: Response) => {
  try {
    const pedido = req.query.pedido as string | undefined;
    const detalle = req.query.detalle ? Number(req.query.detalle) : undefined;
    const fecha = req.query.fecha as string | undefined;
    const fechaImpresion = req.query.fechaImpresion as string | undefined;
    let rows: any[];
    if (detalle) {
      rows = await prisma.$queryRawUnsafe(`${SELECT_ORDEN} WHERE oe.DetalleId = ? ORDER BY oe.OrdenId DESC`, detalle);
    } else if (pedido) {
      // Acotado igual que la rama sin filtro: un pedido general es perpetuo y acumula capturas
      // indefinidamente, así que esta consulta crecería sin tope. El orden DESC deja arriba las más
      // recientes, que es lo que se necesita ver (ver project_pedido_general_design).
      rows = await prisma.$queryRawUnsafe(`${SELECT_ORDEN} WHERE dp.CodigoPedido = ? ORDER BY oe.OrdenId DESC LIMIT 500`, pedido);
    } else if (fecha) {
      // Igual que la rama sin filtro: el inventario migrado no es trabajo del día. Filtrando por
      // fecha aparecería mezclado con la producción real de esa fecha, que es justo la confusión
      // que hay que evitar. Sigue siendo consultable por pedido (INI-<cliente>) o por línea.
      rows = await prisma.$queryRawUnsafe(`${SELECT_ORDEN} WHERE oe.FechaProduccion = ? AND oe.Estatus <> 'Migrada' ORDER BY oe.OrdenId DESC`, fecha);
    } else if (fechaImpresion) {
      // Rango en vez de DATE(cb.ImpresoEn) = ? — envolver la columna en una función le impide a
      // MySQL usar cualquier índice sobre ella y fuerza un escaneo completo (ver
      // project_rendimiento_consultas_destajo). Un día = [00:00 del día, 00:00 del día siguiente).
      const siguiente = new Date(`${fechaImpresion}T00:00:00`);
      siguiente.setDate(siguiente.getDate() + 1);
      const fechaSiguiente = siguiente.toISOString().slice(0, 10);
      // OJO — bug real encontrado el 9 sep 2026: filtrar SOLO por "se imprimió ese día" dejaba
      // invisible cualquier captura que TODAVÍA no se ha impreso ni una vez (una segunda solicitud
      // del mismo lote porque no alcanzaron las cajas, por ejemplo) — nunca tiene ImpresoEn, así que
      // no calzaba con NINGÚN día y desaparecía de la pantalla sin que nadie la pudiera encontrar.
      // Por eso el OR: entra lo impreso ESE día, más TODO lo que sigue pendiente de imprimir por
      // completo (sin importar la fecha elegida) — es trabajo que igual hay que ver hoy.
      // EnPapelEnFecha separa las dos mitades del OR de abajo: cuenta SOLO el papel de ESE día, así
      // que vale 0 exactamente en las capturas que entran por estar pendientes. El reporte diario
      // usa esa columna para dejarlas fuera del PDF sin sacarlas de la pantalla (ver
      // ImpresionEtiquetasPage) — en pantalla son trabajo por hacer; en el reporte del día eran
      // filas de agosto mezcladas con las de hoy y sumando a los totales.
      rows = await prisma.$queryRawUnsafe(`
        ${COLS_ORDEN},
               (SELECT COUNT(*) FROM ColaEtiquetaBartender cb
                 WHERE cb.OrdenId = oe.OrdenId AND cb.ImpresoEn >= ? AND cb.ImpresoEn < ?) AS EnPapelEnFecha
        ${FROM_ORDEN}
        WHERE oe.Estatus <> 'Migrada' AND (
          EXISTS (
            SELECT 1 FROM ColaEtiquetaBartender cb
            WHERE cb.OrdenId = oe.OrdenId AND cb.ImpresoEn >= ? AND cb.ImpresoEn < ?
          )
          OR NOT EXISTS (
            SELECT 1 FROM ColaEtiquetaBartender cb WHERE cb.OrdenId = oe.OrdenId AND cb.ImpresoEn IS NOT NULL
          )
        )
        ORDER BY oe.OrdenId DESC
      `, fechaImpresion, fechaSiguiente, fechaImpresion, fechaSiguiente);
    } else {
      // Las capturas del inventario migrado quedan fuera del listado diario: son 1,393 órdenes con
      // los OrdenId más altos y taparían por completo lo que se está trabajando hoy. Siguen siendo
      // consultables filtrando por pedido o por línea (ver migrarInventarioInicial.ts).
      rows = await prisma.$queryRawUnsafe(`${SELECT_ORDEN} WHERE oe.Estatus <> 'Migrada' ORDER BY oe.OrdenId DESC LIMIT 500`);
    }
    res.json(formatear(await agregarTechoLinea(rows)));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Objetivo = CEILING(CantidadCajas / CajasXMaster) de la línea de pedido.
// Acumulado = suma de CantidadMaster ya declarados en otras capturas de esa misma línea, MENOS los
// masters de la línea que salieron en traslado interno (Trasladado — ver SALIO_EN_TRASLADO en
// lib/masters.ts: el área puede cambiarlos de cliente, así que dejan de ocupar cupo). Ya NO es el
// candado: queda como dato de pantalla.
//
// El candado que bloquea declarar de más es EscaneadoOtras + la cantidad de esta captura contra el
// Objetivo — decisión del usuario, 29 oct 2026 (antes, desde jul 2026, era contra lo declarado). Con
// lo declarado, una captura con etiquetas sin escanear o un master declarado que nunca se imprimió
// trababan la línea: 020-2026 26/30 pedía 160, tenía 158 escaneados y no dejaba capturar los 2 que
// faltaban porque ya había 160 declarados. EscaneadoOtras se cuenta igual que el techo de escaneo
// (calcularTechoLinea): sin lo trasladado y CON lo despachado, si no cada contenedor cargado dejaría
// producir la línea entera otra vez. Las etiquetas impresas sin escanear ya no frenan aquí; el techo
// de escaneo sigue impidiendo que entren a bodega más master de los pedidos.
//
// EnBodega se agrega aparte, solo informativo: masters de la línea escaneados que
// SIGUEN en bodega, el mismo número que la pestaña Avance de Pedidos (decisión del usuario, 28 oct
// 2026). Lo que ya salió —despachos y traslados a reempaque/reetiquetado/reproceso— no cuenta. No
// es el número del techo de escaneo (calcularTechoLinea), que sí cuenta lo despachado al cliente.
async function calcularResumen(detalleId: number, excluirOrdenId?: number) {
  const detalle: any[] = await prisma.$queryRaw`
    SELECT dp.CantidadCajas, pr.CajasXMaster, ped.EsGeneral
    FROM DetallePedido dp
    JOIN Presentacion pr ON dp.Presentacion = pr.Codigo
    JOIN Pedidos ped ON dp.CodigoPedido = ped.CodigoPedido
    WHERE dp.DetalleId = ${detalleId} LIMIT 1
  `;
  if (!detalle.length) return null;
  // Objetivo null en pedidos generales: sin cantidad planificada no hay techo ni pendiente, solo
  // acumulado (ver project_pedido_general_design).
  const objetivo = Number(detalle[0].EsGeneral) === 1
    ? null
    : Math.ceil(Number(detalle[0].CantidadCajas) / Number(detalle[0].CajasXMaster));

  const acumRows: any[] = excluirOrdenId
    ? await prisma.$queryRaw`
        SELECT COALESCE(SUM(CantidadMaster), 0) AS acumulado FROM OrdenEtiquetado
        WHERE DetalleId = ${detalleId} AND Estatus != 'Cancelada' AND OrdenId != ${excluirOrdenId}
      `
    : await prisma.$queryRaw`
        SELECT COALESCE(SUM(CantidadMaster), 0) AS acumulado FROM OrdenEtiquetado
        WHERE DetalleId = ${detalleId} AND Estatus != 'Cancelada'
      `;
  // Los trasladados son de toda la línea, también los de la captura que se edita: lo que se compara
  // es el total que quedaría (otras + la nueva cantidad) menos lo que ya salió en traslado.
  const trasladado = await trasladadosDeLinea(prisma, detalleId);
  const acumulado = Number(acumRows[0].acumulado) - trasladado;
  const enBodegaRows: any[] = await prisma.$queryRaw`
    SELECT COUNT(*) AS n FROM Masters m
    JOIN EtiquetaImpresa ei ON m.EtiquetaId = ei.EtiquetaId
    JOIN OrdenEtiquetado oe ON ei.OrdenId = oe.OrdenId
    WHERE oe.DetalleId = ${detalleId} AND m.Estatus = 'EnBodega'
  `;
  // Lo escaneado de la captura que se edita no cuenta: su nueva cantidad ya lo incluye.
  const escaneadoOtrasRows: any[] = await prisma.$queryRawUnsafe(`
    SELECT COUNT(*) AS n FROM Masters m
    JOIN EtiquetaImpresa ei ON m.EtiquetaId = ei.EtiquetaId
    JOIN OrdenEtiquetado oe ON ei.OrdenId = oe.OrdenId
    WHERE oe.DetalleId = ? AND oe.OrdenId <> ? AND NOT ${SALIO_EN_TRASLADO}`, detalleId, excluirOrdenId ?? 0);
  return {
    Objetivo: objetivo,
    Acumulado: acumulado,
    Trasladado: trasladado,
    Pendiente: objetivo === null ? null : objetivo - acumulado,
    EnBodega: Number(enBodegaRows[0].n),
    EscaneadoOtras: Number(escaneadoOtrasRows[0].n),
  };
}

// Candado de cupo, igual en alta y en edición: lo escaneado en las otras capturas de la línea más lo
// que declara esta no puede pasar de lo pedido. null = cabe.
function excedeEscaneado(resumen: { Objetivo: number | null; EscaneadoOtras: number }, cantidad: number): string | null {
  if (resumen.Objetivo === null || resumen.EscaneadoOtras + cantidad <= resumen.Objetivo) return null;
  const disponible = Math.max(0, resumen.Objetivo - resumen.EscaneadoOtras);
  return `La línea del pedido necesita ${resumen.Objetivo} masters y ya hay ${resumen.EscaneadoOtras} escaneados en otras capturas: esta captura puede llevar hasta ${disponible}, no ${cantidad}.`;
}

// GET /api/orden-etiquetado/resumen/:detalleId
router.get("/resumen/:detalleId", requireAuth, requirePerm("etiquetado", "ver"), async (req: Request, res: Response) => {
  try {
    const resumen = await calcularResumen(Number(req.params.detalleId));
    if (!resumen) { res.status(404).json({ error: "Línea de pedido no encontrada" }); return; }
    res.json(resumen);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/orden-etiquetado  { PiscinaId, Ciclo, DetalleId, BodegaCodigo, FechaProduccion, Color, Origen, Congelacion, CantidadMaster }
router.post("/", requireAuth, requirePerm("etiquetado", "crear"), async (req: Request, res: Response) => {
  try {
    const { PiscinaId, Ciclo, DetalleId, BodegaCodigo, AreaCodigo, FechaProduccion, Color, Origen, Congelacion, CantidadMaster } = req.body;
    if (!PiscinaId || !DetalleId || !(BodegaCodigo || AreaCodigo) || !FechaProduccion || !Origen || !Congelacion || !CantidadMaster) {
      res.status(400).json({ error: "Piscina, línea de pedido, bodega, fecha, origen, congelación y cantidad de master son requeridos" });
      return;
    }
    const cantidad = Number(CantidadMaster);
    if (!Number.isInteger(cantidad) || cantidad <= 0) {
      res.status(400).json({ error: "La cantidad de master debe ser un entero positivo" });
      return;
    }

    const destino = await resolverBodegaArea(BodegaCodigo, AreaCodigo);
    if ("error" in destino) { res.status(destino.status).json({ error: destino.error }); return; }

    const piscina = await obtenerPiscina(Number(PiscinaId));
    if (!piscina) { res.status(404).json({ error: "Piscina no encontrada o inactiva" }); return; }
    const requiereCiclo = piscinaRequiereCiclo(String(piscina.Nombre), String(piscina.CodigoFinca));
    if (requiereCiclo && !Ciclo) { res.status(400).json({ error: "El ciclo es requerido para esta piscina" }); return; }
    const cicloEfectivo = requiereCiclo ? String(Ciclo) : "";
    const lote = componerCodigoLote(String(piscina.Nombre), FechaProduccion, cicloEfectivo);

    const pedidoRows: any[] = await prisma.$queryRaw`
      SELECT p.Estatus, dp.EsGranel, dp.Activo, dp.Anulada
      FROM DetallePedido dp JOIN Pedidos p ON dp.CodigoPedido = p.CodigoPedido
      WHERE dp.DetalleId = ${Number(DetalleId)} LIMIT 1
    `;
    if (!pedidoRows.length) { res.status(404).json({ error: "Línea de pedido no encontrada" }); return; }
    if (pedidoRows[0].Estatus !== "Proceso") {
      res.status(400).json({ error: "Ese pedido ya está Terminado, no se pueden agregar capturas nuevas" });
      return;
    }
    if (Number(pedidoRows[0].Anulada) === 1) {
      res.status(400).json({ error: "Esta línea de la proforma está anulada: el cliente ya no la pidió. Reactívala en Pedidos si vuelve." });
      return;
    }
    // El candado de emergencia del granel corta aquí también, no solo al imprimir: si nadie puede
    // avanzar la línea mientras está desactivada, tampoco tiene sentido dejar capturar Agrupación
    // contra ella — solo generaría trabajo (y kg en el cuadre) que luego hay que deshacer.
    if (Number(pedidoRows[0].EsGranel) === 1 && Number(pedidoRows[0].Activo) !== 1) {
      res.status(403).json({ error: "Esta línea es de granel y está desactivada. Un administrador debe activarla antes de capturar Agrupación." });
      return;
    }

    const resumen = await calcularResumen(Number(DetalleId));
    if (!resumen) { res.status(404).json({ error: "Línea de pedido no encontrada" }); return; }
    // Objetivo null = pedido general: se declara cuanto vaya saliendo, sin techo.
    const excede = excedeEscaneado(resumen, cantidad);
    if (excede) {
      res.status(400).json({ error: excede });
      return;
    }

    const operador = getOperador(req);
    await prisma.$executeRaw`
      INSERT INTO OrdenEtiquetado (Lote, PiscinaId, Ciclo, DetalleId, AreaCodigo, BodegaCodigo, FechaProduccion, Color, Origen, Congelacion, CantidadMaster, RegistradoPor)
      VALUES (${lote}, ${Number(PiscinaId)}, ${cicloEfectivo}, ${Number(DetalleId)}, ${destino.area}, ${destino.bodega}, ${FechaProduccion}, ${Color || null}, ${Origen}, ${Congelacion}, ${cantidad}, ${operador})
    `;
    res.status(201).json({ ok: true, Lote: lote });
  } catch (err: any) {
    if (err.message?.includes("foreign key")) res.status(400).json({ error: "Piscina, línea de pedido, bodega, origen o congelación no existen" });
    else res.status(500).json({ error: err.message });
  }
});

// PUT /api/orden-etiquetado/:id  { PiscinaId, Ciclo, BodegaCodigo, FechaProduccion, Color, Origen, Congelacion, CantidadMaster, Estatus }
router.put("/:id", requireAuth, requirePerm("etiquetado", "editar"), async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    const { PiscinaId, Ciclo, BodegaCodigo, AreaCodigo, FechaProduccion, Color, Origen, Congelacion, CantidadMaster, Estatus } = req.body;

    const actuales: any[] = await prisma.$queryRaw`
      SELECT oe.DetalleId, oe.CantidadMaster, dp.EsGranel, dp.Activo, dp.Anulada,
             oe.PiscinaId, oe.Ciclo, DATE_FORMAT(oe.FechaProduccion, '%Y-%m-%d') AS FechaProduccion,
             oe.Color, oe.Origen, oe.Congelacion, oe.AreaCodigo, oe.BodegaCodigo
      FROM OrdenEtiquetado oe JOIN DetallePedido dp ON oe.DetalleId = dp.DetalleId
      WHERE oe.OrdenId = ${id} LIMIT 1
    `;
    if (!actuales.length) { res.status(404).json({ error: "Captura no encontrada" }); return; }

    const destino = await resolverBodegaArea(BodegaCodigo, AreaCodigo);
    if ("error" in destino) { res.status(destino.status).json({ error: destino.error }); return; }

    const cantidad = Number(CantidadMaster);
    if (!Number.isInteger(cantidad) || cantidad <= 0) {
      res.status(400).json({ error: "La cantidad de master debe ser un entero positivo" });
      return;
    }

    // El candado de emergencia del granel bloquea AVANZAR, no corregir: bajar la cantidad o cancelar
    // la captura siguen permitidos aunque esté desactivada — es deshacer trabajo, no generar más.
    if (Number(actuales[0].EsGranel) === 1 && Number(actuales[0].Activo) !== 1 && cantidad > Number(actuales[0].CantidadMaster)) {
      res.status(403).json({ error: "Esta línea es de granel y está desactivada. Un administrador debe activarla antes de aumentar la cantidad capturada." });
      return;
    }

    // Igual que el granel desactivado: sobre una línea anulada se puede corregir o cancelar, no crecer.
    if (Number(actuales[0].Anulada) === 1 && cantidad > Number(actuales[0].CantidadMaster)) {
      res.status(400).json({ error: "La línea de la proforma está anulada: no se puede aumentar la cantidad capturada." });
      return;
    }

    // No se puede bajar la cantidad por debajo de lo que esta captura ya tiene impreso (Activas) —
    // sin este candado quedaría "Impresas" mostrando más que "Declarado" en la tabla, sin ninguna
    // razón real que lo justifique (mismo criterio que ya se usaba a nivel de línea completa).
    const impresasRows: any[] = await prisma.$queryRaw`SELECT COUNT(*) AS n FROM EtiquetaImpresa WHERE OrdenId = ${id} AND Estatus = 'Activa'`;
    const impresas = Number(impresasRows[0].n);
    if (cantidad < impresas) {
      res.status(400).json({ error: `No se puede bajar la cantidad a ${cantidad} — esta captura ya tiene ${impresas} etiquetas activas impresas.` });
      return;
    }

    if (Estatus && !["Pendiente", "Cancelada"].includes(Estatus)) {
      res.status(400).json({ error: "Estatus inválido" });
      return;
    }

    // Candado de posicionamiento: si algún master de esta captura ya está en un pallet con posición
    // física, cancelar la captura contradice ese sellado (todo el proceso anterior queda bloqueado
    // al posicionar) — misma regla que anular/reimprimir sus etiquetas.
    if (Estatus === "Cancelada") {
      const posicionados: any[] = await prisma.$queryRaw`
        SELECT p.Codigo AS PalletCodigo, po.Codigo AS PosicionCodigo
        FROM Masters m
        JOIN EtiquetaImpresa ei ON m.EtiquetaId = ei.EtiquetaId
        JOIN Pallets p ON m.PalletId = p.PalletId
        JOIN Posiciones po ON p.PosicionId = po.PosicionId
        WHERE ei.OrdenId = ${id} LIMIT 1
      `;
      if (posicionados.length) {
        res.status(400).json({
          error: `No se puede cancelar: esta captura tiene masters en el pallet ${posicionados[0].PalletCodigo}, ya posicionado en bodega física (${posicionados[0].PosicionCodigo}) — su contenido está sellado.`,
        });
        return;
      }
    }

    const piscina = await obtenerPiscina(Number(PiscinaId));
    if (!piscina) { res.status(404).json({ error: "Piscina no encontrada o inactiva" }); return; }
    const requiereCiclo = piscinaRequiereCiclo(String(piscina.Nombre), String(piscina.CodigoFinca));
    if (requiereCiclo && !Ciclo) { res.status(400).json({ error: "El ciclo es requerido para esta piscina" }); return; }
    const cicloEfectivo = requiereCiclo ? String(Ciclo) : "";
    const lote = componerCodigoLote(String(piscina.Nombre), FechaProduccion, cicloEfectivo);

    const resumen = await calcularResumen(Number(actuales[0].DetalleId), id);

    // Candado de lo impreso (27 nov 2026): las etiquetas y los master NO guardan su lote, lo leen en
    // vivo de esta captura. Cambiar piscina, ciclo o fecha con etiquetas activas cambiaba el lote de
    // cajas ya impresas, en tránsito, posicionadas y hasta despachadas, mientras la caja física seguía
    // diciendo el viejo y el piso (MovimientoPiso.Lote) guardaba su propia copia. Producción tenía 57
    // master así (capturas 5713, 5766, 7023 y 7042; dos con Q012↔Q013 cambiados, que es el corte de
    // contenedores retenidos). Decisión del usuario: con etiquetas activas quedan fijos SOLO el lote
    // (piscina + ciclo) y la fecha de producción; origen, congelación, color, área y cantidad se
    // pueden corregir. Para corregir el lote se anulan las etiquetas que aún no entran a bodega y se
    // captura de nuevo.
    if (impresas > 0) {
      const a = actuales[0];
      const txt = (v: any) => (v === null || v === undefined ? "" : String(v).trim());
      const cambios = [
        Number(PiscinaId) !== Number(a.PiscinaId) && "piscina",
        txt(cicloEfectivo) !== txt(a.Ciclo) && "ciclo",
        txt(FechaProduccion).slice(0, 10) !== txt(a.FechaProduccion) && "fecha de producción",
      ].filter(Boolean);
      if (cambios.length) {
        res.status(400).json({
          error: `Esta captura ya tiene ${impresas} etiqueta${impresas === 1 ? "" : "s"} impresa${impresas === 1 ? "" : "s"}: no se puede cambiar ${cambios.join(", ")}. ` +
            "El lote impreso en la caja quedaría distinto al del sistema. Anule las etiquetas que aún no entran a bodega y haga una captura nueva.",
        });
        return;
      }
    }
    const excede = resumen && excedeEscaneado(resumen, cantidad);
    if (excede) {
      res.status(400).json({ error: excede });
      return;
    }

    await prisma.$executeRaw`
      UPDATE OrdenEtiquetado SET Lote = ${lote}, PiscinaId = ${Number(PiscinaId)}, Ciclo = ${cicloEfectivo},
        AreaCodigo = ${destino.area}, BodegaCodigo = ${destino.bodega}, FechaProduccion = ${FechaProduccion}, Color = ${Color || null},
        Origen = ${Origen}, Congelacion = ${Congelacion}, CantidadMaster = ${cantidad}, Estatus = ${Estatus || "Pendiente"}
      WHERE OrdenId = ${id}
    `;
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/orden-etiquetado/:id  (corrección de captura)
router.delete("/:id", requireAuth, requirePerm("etiquetado", "eliminar"), async (req: Request, res: Response) => {
  try {
    await prisma.$executeRaw`DELETE FROM OrdenEtiquetado WHERE OrdenId = ${Number(req.params.id)}`;
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
