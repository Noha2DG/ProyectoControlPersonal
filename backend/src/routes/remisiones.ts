import { Router, Request, Response } from "express";
import jwt from "jsonwebtoken";
import prisma from "../lib/prisma.ts";
import { requireAuth, requirePerm, tienePermiso, AuthRequest } from "../middleware/auth.ts";
import { bloqueoDeSalida, DESTINO_MUESTRA } from "../lib/liberacionMP.ts";
import { MASTER_SELECT, formatearMaster } from "../lib/masters.ts";
import { normalizarCorrelativo, resolverEtiqueta } from "../lib/correlativo.ts";
import {
  sincronizarIngresoDeRemision, revertirIngresoDeRemision, descontarDevolucionDelPiso, pisoDeRemision, PisoEnNegativo,
} from "../lib/inventarioPiso.ts";
import { hoyGT } from "../lib/dateGT.ts";

// Salida de bodega = Remisión (ver createRemisiones.ts para el modelo y las decisiones de diseño).
//
// Ciclo de vida:  Borrador ──confirmar──> Confirmada ──anular──> Anulada
//                    └──eliminar──> (borrada: todo lo que había salido vuelve a bodega)
//
// Bodega se rebaja AL ESCANEAR, no al confirmar (desde el 28 oct 2026, ver "Rebajar al escanear" más
// abajo): lo que entra al borrador sale de las existencias, y quitarlo lo regresa. El piso del área
// lo recibe AL CONFIRMAR, que es la entrega física. El UNIQUE (MasterId, Vigente) de RemisionDetalle
// sigue impidiendo que dos remisiones se peleen el mismo master.
const router = Router();

// Mismo patrón que pallets.ts / bodegaFisica.ts: error de negocio lanzado dentro de la transacción,
// traducido a su status HTTP por el catch de la ruta en vez de un 500 genérico.
export class ErrorNegocio extends Error {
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

function esFechaValida(valor: any): boolean {
  return typeof valor === "string" && /^\d{4}-\d{2}-\d{2}$/.test(valor) && !Number.isNaN(Date.parse(valor));
}

// Traduce un choque de llave foránea al campo concreto que falló. El nombre del constraint viene en
// el mensaje de MySQL, y es el único dato que distingue cuál de los tres campos con FK reventó —
// un mensaje que enumera "cliente, subcliente o área" obliga al operador a adivinar.
function mensajeLlaveForanea(mensaje: string): string {
  if (mensaje.includes("fk_remision_subcliente")) return "Ese subcliente no pertenece al cliente seleccionado";
  if (mensaje.includes("fk_remision_cliente")) return "El cliente indicado no existe";
  if (mensaje.includes("fk_remision_area")) return "El área de destino indicada no existe";
  if (mensaje.includes("fk_remision_recibidopor")) return "El empleado que recibe no existe";
  return "Uno de los datos indicados no existe en su catálogo";
}

// Valida y normaliza los campos de destino según lo que declare la SERIE (columna Destino), no
// según una lista de tipos escrita aquí: los destinos son catálogo, y agregar uno nuevo no debe
// obligar a tocar esta función. Devuelve exactamente lo que va a la BD, con los campos del otro
// destino forzados a null — así no sobrevive un AreaDestino colgado si una remisión se corrige.
interface Serie { Tipo: string; Nombre: string; Destino: string; TipoCliente: string | null; PidePedido: number; PideEmbarque: number }

// Pedidos de MOSTRADOR (usuario, 18 dic 2026): la venta local a quien llega por 4 o 5 masters sin
// pedido propio. Va a nombre del cliente del pedido (OROPSA) y SIN subcliente, y se lleva producto de
// cualquier pedido, porque la etiqueta local es genérica y lo que hay en bodega son pedidos anteriores
// sin vender. Por eso la remisión queda mixta sola. Igual que la exportación de Red Lobster contra
// 2026-100, pero ahí la casilla de mixta se marca a mano.
// El subcliente se quita en la REMISIÓN, no en el pedido: los diseños de etiqueta de OROPSA cuelgan
// del subcliente "1" del pedido (DisenoEtiquetaCliente) y sin él la producción local se queda sin etiqueta.
export const PEDIDOS_MOSTRADOR = new Set(["2026001"]);
export const esMixtaPara = (serie: { PidePedido: number }, codigoPedido: string | null, pidioMixta: any) =>
  Number(serie.PidePedido) === 1 && (!!pidioMixta || (!!codigoPedido && PEDIDOS_MOSTRADOR.has(codigoPedido)));

// Contenedor y sello/marchamo son obligatorios en las series con PideEmbarque = 1 (Exportación):
// sin ellos el documento no sirve para el embarque. En las demás ni siquiera se guardan — si una
// venta local trae esos campos por error, se descartan en vez de dejar datos sueltos en la tabla.
function resolverEmbarque(serie: Serie, body: any) {
  if (Number(serie.PideEmbarque) !== 1) return { Contenedor: null, Sello: null };
  const contenedor = String(body.Contenedor ?? "").trim();
  const sello = String(body.Sello ?? "").trim();
  if (!contenedor) throw new ErrorNegocio(400, `El número de contenedor es requerido para una remisión de ${serie.Nombre.toLowerCase()}`);
  if (!sello) throw new ErrorNegocio(400, `El sello / marchamo es requerido para una remisión de ${serie.Nombre.toLowerCase()}`);
  return { Contenedor: contenedor, Sello: sello };
}

export const DESTINO_PERSONAL = "Personal";

// Resuelve el destino del documento a partir de lo que declara la SERIE, no de una lista de tipos
// escrita aquí. Tres formas, en orden de precedencia:
//   1. Destino 'Area'   → traslado interno: se exige AreaDestino y no hay cliente.
//   2. PidePedido = 1   → la remisión nace DE UN PEDIDO (Exportación): se exige CodigoPedido y el
//                         cliente/subcliente se HEREDAN de él; lo que venga en el body se ignora.
//   3. resto            → se elige el cliente a mano (venta local, maquila).
//
// En el caso 2 el cliente igual se GUARDA en la remisión en vez de leerse siempre del pedido: es una
// foto del momento. Si mañana alguien corrige el cliente del pedido, un documento ya impreso y
// entregado no puede cambiar de destinatario retroactivamente.
export async function resolverDestino(client: any, serie: Serie, body: any) {
  // Donación al personal: sale de bodega para la gente de planta, sin cliente ni piso de destino.
  // A diferencia de la muestra, no se lleva lo pendiente de liberar (bloqueoDeSalida la trata normal).
  if (serie.Destino === DESTINO_PERSONAL) {
    return { CodigoCliente: null, CodigoSubcliente: null, AreaDestino: null, BodegaDestino: null, CodigoPedido: null, RecibidoPor: null };
  }
  // Muestra para análisis: sale de bodega para que la analicen, no va a un cliente ni al piso de nadie.
  if (serie.Destino === DESTINO_MUESTRA) {
    return { CodigoCliente: null, CodigoSubcliente: null, AreaDestino: null, BodegaDestino: null, CodigoPedido: null, RecibidoPor: null };
  }
  if (serie.Destino === "Area") {
    // Se carga a una BODEGA, no a un área: el área dice dónde trabaja la gente, la bodega dónde queda
    // el producto. Solo las que llevan inventario al piso: si no, el producto sale de bodega y no
    // aparece en ningún lado. Ver scripts/alterRemisionBodegaDestino.ts.
    const bodega = String(body.BodegaDestino ?? "").trim();
    if (!bodega) throw new ErrorNegocio(400, `La bodega de destino es requerida para una remisión de ${serie.Nombre.toLowerCase()}`);
    const bv: any[] = await client.$queryRaw`
      SELECT Codigo FROM BodegaVirtual WHERE Codigo = ${bodega} AND Activo = 1 AND LlevaPiso = 1 LIMIT 1`;
    if (!bv.length) throw new ErrorNegocio(400, `La bodega ${bodega} no existe o no recibe producto al piso`);

    // Quién recibe el producto en esa área — mismo dato que ya captura Transferencias al entrar a
    // un área, y la misma búsqueda de esa pantalla (ver EmpleadoAutocomplete). Solo aplica a un
    // traslado interno: una remisión a Cliente no tiene "quién recibe en planta".
    const recibidoPor = String(body.RecibidoPor ?? "").trim();
    if (!recibidoPor) throw new ErrorNegocio(400, `Quién recibe en el área es requerido para una remisión de ${serie.Nombre.toLowerCase()}`);
    const empleado: any[] = await client.$queryRaw`SELECT Codigo FROM Empleados WHERE Codigo = ${recibidoPor} AND Estado = 'Activo' LIMIT 1`;
    if (!empleado.length) throw new ErrorNegocio(400, `El empleado ${recibidoPor} no existe o no está activo`);

    return { CodigoCliente: null, CodigoSubcliente: null, AreaDestino: null, BodegaDestino: bodega, CodigoPedido: null, RecibidoPor: recibidoPor };
  }

  if (Number(serie.PidePedido) === 1) {
    const codigoPedido = String(body.CodigoPedido ?? "").trim();
    if (!codigoPedido) throw new ErrorNegocio(400, `El pedido es requerido para una remisión de ${serie.Nombre.toLowerCase()}`);
    const rows: any[] = await client.$queryRaw`
      SELECT CodigoPedido, CodigoCliente, CodigoSubcliente FROM Pedidos WHERE CodigoPedido = ${codigoPedido} LIMIT 1
    `;
    if (!rows.length) throw new ErrorNegocio(400, `El pedido ${codigoPedido} no existe`);
    return {
      CodigoCliente: Number(rows[0].CodigoCliente),
      CodigoSubcliente: PEDIDOS_MOSTRADOR.has(rows[0].CodigoPedido) ? null : rows[0].CodigoSubcliente ?? null,
      AreaDestino: null,
      BodegaDestino: null,
      CodigoPedido: rows[0].CodigoPedido,
      RecibidoPor: null,
    };
  }

  const codigoCliente = Number(body.CodigoCliente);
  if (!Number.isInteger(codigoCliente) || codigoCliente <= 0) {
    throw new ErrorNegocio(400, `El cliente es requerido para una remisión de ${serie.Nombre.toLowerCase()}`);
  }
  const sub = String(body.CodigoSubcliente ?? "").trim();
  return { CodigoCliente: codigoCliente, CodigoSubcliente: sub || null, AreaDestino: null, BodegaDestino: null, CodigoPedido: null, RecibidoPor: null };
}

// Que la pantalla filtre el desplegable no basta: el filtro es una comodidad, esto es el candado.
// Sin esto, un POST armado a mano (o una pantalla con el catálogo cacheado viejo) podría mandar una
// venta local a un cliente de exportación. `TipoCliente` null en la serie = no aplica restricción.
// También cubre el caso del pedido: si se elige un pedido cuyo cliente es local, una exportación lo
// rechaza aquí — el cliente llega heredado, pero no por eso deja de validarse.
async function validarTipoCliente(client: any, serie: { Nombre: string; TipoCliente: string | null }, codigoCliente: number | null) {
  if (!serie.TipoCliente || codigoCliente == null) return;
  const rows: any[] = await client.$queryRaw`
    SELECT RazonSocial, Tipo FROM Clientes WHERE Codigo = ${codigoCliente} LIMIT 1
  `;
  if (!rows.length) throw new ErrorNegocio(400, "El cliente indicado no existe");
  if (rows[0].Tipo !== serie.TipoCliente) {
    const esperado = serie.TipoCliente === "Local" ? "local" : "de exportación";
    const real = rows[0].Tipo === "Local" ? "local" : "de exportación";
    throw new ErrorNegocio(400,
      `${rows[0].RazonSocial} es un cliente ${real} y una remisión de ${serie.Nombre.toLowerCase()} requiere un cliente ${esperado}. ` +
      `Si está mal clasificado, corrígelo en Catálogos → Clientes.`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Lecturas
// ─────────────────────────────────────────────────────────────────────────────────────────────────

// GET /api/remisiones/series — catálogo para el selector de Tipo del formulario.
router.get("/series", requireAuth, requirePerm("remisiones", "ver"), async (req: AuthRequest, res: Response) => {
  try {
    const todas: any[] = await prisma.$queryRaw`
      SELECT Tipo, Prefijo, Nombre, Destino, TipoCliente, PideEmbarque, PidePedido, PideLinea
      FROM SerieRemision WHERE Activo = 1 ORDER BY Orden ASC, Nombre ASC
    `;
    // La muestra para análisis es la única salida de un contenedor sin liberar: solo la ve quien
    // tiene `remisiones.muestra` (o puede liberar materia prima).
    const rows = todas.filter(r => r.Destino !== DESTINO_MUESTRA || puedeMuestra(req));
    // Destino/PideEmbarque/PidePedido viajan al frontend para que el formulario sepa qué campos
    // mostrar sin repetir la regla en JS — misma fuente de verdad que usa la validación del backend.
    res.json(rows.map(r => ({
      ...r,
      PideEmbarque: Number(r.PideEmbarque) === 1,
      PidePedido: Number(r.PidePedido) === 1,
      PideLinea: Number(r.PideLinea) === 1,
      PedidosMostrador: [...PEDIDOS_MOSTRADOR],
    })));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/remisiones?tipo=&estatus=&fecha=&q= — lista con los agregados de su contenido.
// Los totales salen del mismo join de siempre, colapsado por remisión: nada de esto se guarda
// denormalizado en la cabecera (se recalcula solo si se agrega o quita una línea).
router.get("/", requireAuth, requirePerm("remisiones", "ver"), async (req: Request, res: Response) => {
  try {
    const condiciones: string[] = [];
    const params: any[] = [];
    if (req.query.tipo)    { condiciones.push("r.Tipo = ?");    params.push(req.query.tipo); }
    if (req.query.estatus) { condiciones.push("r.Estatus = ?"); params.push(req.query.estatus); }
    if (req.query.fecha)   { condiciones.push("r.Fecha = ?");   params.push(req.query.fecha); }
    // Rango Desde/Hasta (cualquiera de los dos puede ir solo).
    if (req.query.desde)   { condiciones.push("r.Fecha >= ?");  params.push(req.query.desde); }
    if (req.query.hasta)   { condiciones.push("r.Fecha <= ?");  params.push(req.query.hasta); }
    // Se busca aquí y no sobre lo ya cargado en pantalla: la lista se corta en 500, y una remisión
    // vieja quedaría fuera de una búsqueda en el navegador. Cubre el folio y todo lo que arma el
    // "Destino" de la tabla: cliente, subcliente, área, bodega y quién recibe.
    const busqueda = String(req.query.q ?? "").trim();
    if (busqueda) {
      condiciones.push(`(r.Folio LIKE ? OR cli.RazonSocial LIKE ? OR sub.RazonSocial LIKE ? OR ar.Nombre LIKE ?
        OR bv.Nombre LIKE ? OR r.RecibidoPor LIKE ?
        OR CONCAT_WS(' ', emp.PrimerNombre, emp.SegundoNombre, emp.PrimerApellido, emp.SegundoApellido) LIKE ?)`);
      params.push(...Array(7).fill(`%${busqueda}%`));
    }
    const where = condiciones.length ? `WHERE ${condiciones.join(" AND ")}` : "";

    const rows: any[] = await prisma.$queryRawUnsafe(`
      SELECT r.RemisionId, r.Folio, r.Tipo, r.Estatus, r.Fecha,
             r.CodigoCliente, r.CodigoSubcliente, r.AreaDestino, r.BodegaDestino, r.RecibidoPor, r.CodigoPedido, r.EsMixta,
             r.Contenedor, r.Sello, r.Observaciones,
             r.CreadoPor, r.CreadoEn, r.ConfirmadaPor, r.ConfirmadaEn,
             r.AnuladaPor, r.AnuladaEn, r.MotivoAnulacion,
             se.Nombre AS NombreTipo, se.Destino,
             cli.RazonSocial AS NombreCliente, sub.RazonSocial AS NombreSubcliente,
             ar.Nombre AS NombreAreaDestino, bv.Nombre AS NombreBodegaDestino,
             CONCAT_WS(' ', emp.PrimerNombre, emp.SegundoNombre, emp.PrimerApellido, emp.SegundoApellido) AS NombreRecibidoPor,
             COUNT(rd.DetalleId) AS CantidadMasters,
             COALESCE(SUM(pr.PesoKG * pr.CajasXMaster), 0) AS PesoKg,
             COALESCE(SUM(pr.PesoLb * pr.CajasXMaster), 0) AS PesoLb
      FROM Remisiones r
      JOIN SerieRemision se ON r.Tipo = se.Tipo
      LEFT JOIN Clientes cli ON r.CodigoCliente = cli.Codigo
      LEFT JOIN Subcliente sub ON r.CodigoCliente = sub.CodigoCliente AND r.CodigoSubcliente = sub.CodigoSubcliente
      LEFT JOIN Areas ar ON r.AreaDestino = ar.Codigo
      LEFT JOIN BodegaVirtual bv ON r.BodegaDestino = bv.Codigo
      LEFT JOIN Empleados emp ON r.RecibidoPor = emp.Codigo
      LEFT JOIN RemisionDetalle rd ON rd.RemisionId = r.RemisionId AND rd.Vigente = 1
      LEFT JOIN Masters m ON rd.MasterId = m.MasterId
      LEFT JOIN EtiquetaImpresa ei ON m.EtiquetaId = ei.EtiquetaId
      LEFT JOIN OrdenEtiquetado oe ON ei.OrdenId = oe.OrdenId
      LEFT JOIN DetallePedido dp ON oe.DetalleId = dp.DetalleId
      LEFT JOIN Presentacion pr ON dp.Presentacion = pr.Codigo
      ${where}
      GROUP BY r.RemisionId
      ORDER BY r.RemisionId DESC LIMIT 500
    `, ...params);

    res.json(rows.map(r => ({
      ...r,
      RemisionId: Number(r.RemisionId),
      CodigoCliente: r.CodigoCliente == null ? null : Number(r.CodigoCliente),
      EsMixta: Number(r.EsMixta) === 1,
      CantidadMasters: Number(r.CantidadMasters),
      PesoKg: Number(r.PesoKg), PesoLb: Number(r.PesoLb),
      Fecha: r.Fecha ? new Date(r.Fecha).toISOString().slice(0, 10) : null,
    })));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/remisiones/disponibles/pallets — polines completos que se pueden despachar tal cual.
// Solo Cerrados: un pallet Abierto sigue armándose en su área, y uno Despachado ya no
// existe como unidad. Se excluyen los que tengan CUALQUIER master ya tomado por otra remisión
// vigente — un polín se agrega entero o no se agrega.
router.get("/disponibles/pallets", requireAuth, requirePerm("remisiones", "ver"), async (_req: Request, res: Response) => {
  try {
    // STRAIGHT_JOIN desde los polines cerrados: MariaDB empezaba por Clientes y recorría todos los masters.
    const rows: any[] = await prisma.$queryRaw`
      SELECT STRAIGHT_JOIN p.PalletId, p.Codigo, p.CerradoEn, po.Codigo AS PosicionCodigo,
             bv.Nombre AS NombreBodegaVirtual, org.Descripcion AS DescripcionOrigen,
             COUNT(m.MasterId) AS CantidadMasters,
             COALESCE(SUM(pr.PesoKG * pr.CajasXMaster), 0) AS PesoKg,
             COALESCE(SUM(pr.PesoLb * pr.CajasXMaster), 0) AS PesoLb,
             GROUP_CONCAT(DISTINCT cli.RazonSocial ORDER BY cli.RazonSocial SEPARATOR ', ') AS Clientes,
             GROUP_CONCAT(DISTINCT ped.CodigoPedido ORDER BY ped.CodigoPedido SEPARATOR ', ') AS Pedidos,
             GROUP_CONCAT(DISTINCT oe.Lote ORDER BY oe.Lote SEPARATOR ', ') AS Lotes,
             GROUP_CONCAT(DISTINCT CONCAT(pc.Descripcion, ' ', ta.Descripcion, ' ', pr.Descripcion) SEPARATOR ' · ') AS Productos
      FROM Pallets p
      JOIN Masters m ON m.PalletId = p.PalletId AND m.Estatus = 'EnBodega'
      JOIN EtiquetaImpresa ei ON m.EtiquetaId = ei.EtiquetaId
      JOIN OrdenEtiquetado oe ON ei.OrdenId = oe.OrdenId
      JOIN DetallePedido dp ON oe.DetalleId = dp.DetalleId
      JOIN Clase cl ON dp.Clase = cl.Clase
      JOIN Procesos pc ON cl.Proceso = pc.Proceso
      JOIN Tallas ta ON dp.Talla = ta.Codigo
      JOIN Presentacion pr ON dp.Presentacion = pr.Codigo
      JOIN Pedidos ped ON dp.CodigoPedido = ped.CodigoPedido
      JOIN Clientes cli ON ped.CodigoCliente = cli.Codigo
      LEFT JOIN Posiciones po ON p.PosicionId = po.PosicionId
      LEFT JOIN BodegaVirtual bv ON p.BodegaVirtualCodigo = bv.Codigo
      LEFT JOIN Origen org ON p.Origen = org.Codigo
      WHERE p.Estatus = 'Cerrado'
        AND NOT EXISTS (
          SELECT 1 FROM RemisionDetalle rd
          JOIN Masters m2 ON rd.MasterId = m2.MasterId
          WHERE m2.PalletId = p.PalletId AND rd.Vigente = 1
        )
      GROUP BY p.PalletId
      ORDER BY p.CerradoEn ASC
    `;
    res.json(rows.map(r => ({
      ...r,
      PalletId: Number(r.PalletId), CantidadMasters: Number(r.CantidadMasters),
      PesoKg: Number(r.PesoKg), PesoLb: Number(r.PesoLb),
    })));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/remisiones/disponibles/masters?q= — todo master que siga en bodega y no esté tomado por
// otra remisión, esté armado en su polín o suelto. Filtrable por texto libre sobre
// correlativo/pedido/cliente/lote/producto.
router.get("/disponibles/masters", requireAuth, requirePerm("remisiones", "ver"), async (req: Request, res: Response) => {
  try {
    const q = String(req.query.q ?? "").trim();
    const filtro = q
      ? `AND (CONCAT('E', m.EtiquetaId) LIKE ? OR dp.CodigoPedido LIKE ? OR cli.RazonSocial LIKE ?
              OR oe.Lote LIKE ? OR pc.Descripcion LIKE ? OR ta.Descripcion LIKE ?)`
      : "";
    const like = `%${q}%`;
    const params = q ? [like, like, like, like, like, like] : [];

    // STRAIGHT_JOIN: recorre Masters en el orden del LIMIT y para a los 300. Sin él MariaDB empezaba por
    // Clientes y juntaba todos los masters de todos los clientes antes de ordenar.
    const rows: any[] = await prisma.$queryRawUnsafe(`
      ${MASTER_SELECT.replace(/SELECT/, "SELECT STRAIGHT_JOIN")}
      WHERE m.Estatus = 'EnBodega'
        AND NOT EXISTS (SELECT 1 FROM RemisionDetalle rd WHERE rd.MasterId = m.MasterId AND rd.Vigente = 1)
        ${filtro}
      ORDER BY m.MasterId ASC LIMIT 300
    `, ...params);
    res.json(rows.map(formatearMaster));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/remisiones/exportar?desde=&hasta=&tipo=&estatus=&q= — todo el contenido de las remisiones
// de un rango de fechas, para el Excel: la cabecera de cada una y una línea por master con su detalle
// completo (MASTER_SELECT, el mismo de la pantalla). Va antes de /:id para que "exportar" no se lea
// como un id. El rango es obligatorio y de a lo sumo un año: sin tope, una descarga del histórico
// completo pesaba sobre la base que comparten pesaje y kioscos.
router.get("/exportar", requireAuth, requirePerm("remisiones", "ver"), async (req: Request, res: Response) => {
  try {
    const desde = String(req.query.desde ?? ""), hasta = String(req.query.hasta ?? "");
    if (!esFechaValida(desde) || !esFechaValida(hasta)) { res.status(400).json({ error: "Indique el rango Desde y Hasta" }); return; }
    if (desde > hasta) { res.status(400).json({ error: "La fecha Desde es posterior a Hasta" }); return; }
    if ((Date.parse(hasta) - Date.parse(desde)) / 86_400_000 > 366) { res.status(400).json({ error: "El rango puede ser de un año como máximo" }); return; }

    const condiciones = ["r.Fecha BETWEEN ? AND ?"];
    const params: any[] = [desde, hasta];
    if (req.query.tipo)    { condiciones.push("r.Tipo = ?");    params.push(req.query.tipo); }
    if (req.query.estatus) { condiciones.push("r.Estatus = ?"); params.push(req.query.estatus); }
    const busqueda = String(req.query.q ?? "").trim();
    if (busqueda) {
      condiciones.push(`(r.Folio LIKE ? OR cli.RazonSocial LIKE ? OR sub.RazonSocial LIKE ? OR ar.Nombre LIKE ?
        OR bv.Nombre LIKE ? OR r.RecibidoPor LIKE ?
        OR CONCAT_WS(' ', emp.PrimerNombre, emp.SegundoNombre, emp.PrimerApellido, emp.SegundoApellido) LIKE ?)`);
      params.push(...Array(7).fill(`%${busqueda}%`));
    }

    const cabeceras: any[] = await prisma.$queryRawUnsafe(`
      SELECT r.RemisionId, r.Folio, r.Tipo, se.Nombre AS NombreTipo, r.Estatus, DATE_FORMAT(r.Fecha, '%Y-%m-%d') AS Fecha,
             cli.RazonSocial AS NombreCliente, sub.RazonSocial AS NombreSubcliente,
             ar.Nombre AS NombreAreaDestino, bv.Nombre AS NombreBodegaDestino,
             CONCAT_WS(' ', emp.PrimerNombre, emp.SegundoNombre, emp.PrimerApellido, emp.SegundoApellido) AS NombreRecibidoPor,
             r.CodigoPedido, ped.Descripcion AS DescripcionPedido, r.Contenedor, r.Sello, r.Observaciones,
             r.CreadoPor, DATE_FORMAT(r.CreadoEn, '%Y-%m-%d %H:%i') AS CreadoEn,
             r.ConfirmadaPor, DATE_FORMAT(r.ConfirmadaEn, '%Y-%m-%d %H:%i') AS ConfirmadaEn,
             r.AnuladaPor, DATE_FORMAT(r.AnuladaEn, '%Y-%m-%d %H:%i') AS AnuladaEn, r.MotivoAnulacion
        FROM Remisiones r
        JOIN SerieRemision se ON r.Tipo = se.Tipo
        LEFT JOIN Clientes cli ON r.CodigoCliente = cli.Codigo
        LEFT JOIN Subcliente sub ON r.CodigoCliente = sub.CodigoCliente AND r.CodigoSubcliente = sub.CodigoSubcliente
        LEFT JOIN Areas ar ON r.AreaDestino = ar.Codigo
        LEFT JOIN BodegaVirtual bv ON r.BodegaDestino = bv.Codigo
        LEFT JOIN Pedidos ped ON r.CodigoPedido = ped.CodigoPedido
        LEFT JOIN Empleados emp ON r.RecibidoPor = emp.Codigo
       WHERE ${condiciones.join(" AND ")}
       ORDER BY r.Fecha, r.Folio`, ...params);

    const ids = cabeceras.map(c => Number(c.RemisionId));
    // STRAIGHT_JOIN desde las líneas de esas remisiones, como DETALLE_SELECT: sin él MariaDB empezaba
    // por Clientes (1.3 s para un mes).
    const lineas: any[] = ids.length ? await prisma.$queryRawUnsafe(`
      SELECT STRAIGHT_JOIN rd.RemisionId, rd.LineaContenedor, rd.AgregadoPor, DATE_FORMAT(rd.AgregadoEn, '%Y-%m-%d %H:%i') AS AgregadoEn,
             DATE_FORMAT(rd.RecibidoEn, '%Y-%m-%d %H:%i') AS RecibidoEnArea, rd.RecibidoPor AS RecibidoPorArea, sub2.*
        FROM RemisionDetalle rd
        JOIN (${MASTER_SELECT}) sub2 ON rd.MasterId = sub2.MasterId
       WHERE rd.RemisionId IN (${ids.map(() => "?").join(",")}) AND rd.Vigente = 1
       ORDER BY rd.RemisionId, rd.LineaContenedor, rd.DetalleId`, ...ids) : [];

    res.json({
      desde, hasta,
      cabeceras: cabeceras.map(c => ({ ...c, RemisionId: Number(c.RemisionId) })),
      lineas: lineas.map(l => ({
        ...formatearMaster(l),
        RemisionId: Number(l.RemisionId),
        LineaContenedor: l.LineaContenedor == null ? null : Number(l.LineaContenedor),
      })),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/remisiones/:id — cabecera + líneas con el detalle completo de cada master.
// Una línea de la remisión con todo lo que muestra la pantalla. STRAIGHT_JOIN fija el orden de las
// tablas como están escritas: sin él MariaDB arrancaba por Clientes y recorría todo Masters hacia
// atrás (~0.7 s con 1,200 líneas); así parte de las líneas de la remisión y cada tabla se busca por
// su llave. El filtro (la remisión entera o un solo master) lo pone quien la usa.
const DETALLE_SELECT = `
  SELECT STRAIGHT_JOIN rd.DetalleId AS RemisionDetalleId, rd.LineaContenedor, rd.AgregadoPor, rd.AgregadoEn,
         DATE_FORMAT(rd.RecibidoEn, '%Y-%m-%d %H:%i') AS RecibidoEnArea, rd.RecibidoPor AS RecibidoPorArea,
         DATE_FORMAT(rd.PorRegresarEn, '%Y-%m-%d %H:%i') AS PorRegresarEnArea, rd.PorRegresarPor AS PorRegresarPorArea, sub2.*
  FROM RemisionDetalle rd
  JOIN (${MASTER_SELECT}) sub2 ON rd.MasterId = sub2.MasterId`;

function lineaDeDetalle(d: any, codigoClienteRemision: any) {
  const m = formatearMaster(d);
  return {
    ...m,
    RemisionDetalleId: Number(d.RemisionDetalleId),
    LineaContenedor: d.LineaContenedor == null ? null : Number(d.LineaContenedor),
    // Quién la recibió en el área y cuándo, si el área la recibió antes de que bodega confirmara.
    RecibidoEnArea: d.RecibidoEnArea ?? null,
    RecibidoPorArea: d.RecibidoPorArea ?? null,
    // El área no la usó y la dejó por regresar: bodega la escanea de vuelta con Devolver master.
    PorRegresarEnArea: d.PorRegresarEnArea ?? null,
    PorRegresarPorArea: d.PorRegresarPorArea ?? null,
    CalzaConDestino: codigoClienteRemision == null ? null : Number(codigoClienteRemision) === m.CodigoCliente,
  };
}

router.get("/:id", requireAuth, requirePerm("remisiones", "ver"), async (req: Request, res: Response) => {
  try {
    const remisionId = Number(req.params.id);
    const rows: any[] = await prisma.$queryRaw`
      SELECT r.*, se.Nombre AS NombreTipo, se.Destino, se.PideEmbarque, se.PidePedido, se.PideLinea,
             (DATE(r.ConfirmadaEn) = CURDATE()) AS ConfirmadaHoy,
             cli.RazonSocial AS NombreCliente, sub.RazonSocial AS NombreSubcliente,
             ar.Nombre AS NombreAreaDestino, bv.Nombre AS NombreBodegaDestino, ped.Descripcion AS DescripcionPedido,
             CONCAT_WS(' ', emp.PrimerNombre, emp.SegundoNombre, emp.PrimerApellido, emp.SegundoApellido) AS NombreRecibidoPor
      FROM Remisiones r
      JOIN SerieRemision se ON r.Tipo = se.Tipo
      LEFT JOIN Clientes cli ON r.CodigoCliente = cli.Codigo
      LEFT JOIN Subcliente sub ON r.CodigoCliente = sub.CodigoCliente AND r.CodigoSubcliente = sub.CodigoSubcliente
      LEFT JOIN Areas ar ON r.AreaDestino = ar.Codigo
      LEFT JOIN BodegaVirtual bv ON r.BodegaDestino = bv.Codigo
      LEFT JOIN Pedidos ped ON r.CodigoPedido = ped.CodigoPedido
      LEFT JOIN Empleados emp ON r.RecibidoPor = emp.Codigo
      WHERE r.RemisionId = ${remisionId} LIMIT 1
    `;
    if (!rows.length) { res.status(404).json({ error: "Remisión no encontrada" }); return; }
    const remision = rows[0];

    const detalle: any[] = await prisma.$queryRawUnsafe(
      `${DETALLE_SELECT} WHERE rd.RemisionId = ? AND rd.Vigente = 1 ORDER BY rd.LineaContenedor ASC, rd.DetalleId ASC`, remisionId);

    // "Calza" = el cliente real de ese master (el que dice su etiqueta, vía su pedido) coincide con
    // el destino de la remisión. Se calcula al vuelo y NO se guarda: es un aviso visual para quien
    // arma el documento, no una restricción — mandarle a un cliente lo que sobró de otro pedido, sin
    // cambiar la etiqueta, es un escenario real y válido de carga.
    const lineas = detalle.map(d => lineaDeDetalle(d, remision.CodigoCliente));

    // Lo que la remisión dejó al piso del área: bodega ve qué sigue sin trabajar y, si el área dice
    // que no lo tiene, qué se quedó en bodega y hay que devolver.
    const piso = remision.Estatus === "Anulada" ? null
      : await pisoDeRemision(prisma, remisionId, { BodegaDestino: remision.BodegaDestino, AreaDestino: remision.AreaDestino });
    // Cuántas cajas ya regresaron con Devolver master (las líneas dejan de ser vigentes). En una
    // anulada son todas, así que no se informa.
    const [dev]: any[] = remision.Estatus === "Anulada" ? [{ n: 0 }] : await prisma.$queryRawUnsafe(
      `SELECT COUNT(*) AS n FROM RemisionDetalle WHERE RemisionId = ? AND Vigente IS NULL`, remisionId);

    res.json({
      ...remision,
      RemisionId: Number(remision.RemisionId),
      PideEmbarque: Number(remision.PideEmbarque) === 1,
      PidePedido: Number(remision.PidePedido) === 1,
      PideLinea: Number(remision.PideLinea) === 1,
      EsMixta: Number(remision.EsMixta) === 1,
      CodigoCliente: remision.CodigoCliente == null ? null : Number(remision.CodigoCliente),
      Fecha: remision.Fecha ? new Date(remision.Fecha).toISOString().slice(0, 10) : null,
      // La pantalla no recalcula el plazo: lo recibe resuelto para no tener el número 4 escrito en
      // dos lados que se puedan desincronizar.
      DiasParaAnular: DIAS_PARA_ANULAR,
      DiasDesdeConfirmada: diasDesdeConfirmada(remision.ConfirmadaEn),
      AnulacionVencida: anulacionVencida(remision.ConfirmadaEn),
      // Plazo de "Quitar master" en una confirmada (ver quitarMasterConfirmada): Exportación solo el
      // día en que se confirmó; las demás, el mismo de anular.
      QuitarVencido: plazoQuitarVencido(remision),
      ConfirmadaHoy: undefined,
      Lineas: lineas,
      CantidadMasters: lineas.length,
      PesoKg: lineas.reduce((acc, l) => acc + l.PesoMasterKG, 0),
      PesoLb: lineas.reduce((acc, l) => acc + l.PesoMasterLb, 0),
      Piso: piso,
      PorRegresar: lineas.filter(l => l.PorRegresarEnArea).length,
      Regresados: Number(dev?.n ?? 0),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/remisiones/:id/estiba?firma=...
// Lo que necesita el dibujo del contenedor y nada más: fila, presentación, lote y kg de cada caja,
// en orden de escaneo. GET /:id manda ~30 campos por línea (1.1 MB con 1,500 cajas) y la estiba se
// refresca cada 15 s. La firma (cuántas líneas, la última y la suma de las filas) cambia con
// cualquier caja que entre o salga —la fila de una línea no se edita después de escanearla—: si la
// pantalla manda la que ya tiene, se contesta que no hubo cambios y no viaja ni se redibuja nada.
router.get("/:id/estiba", requireAuth, requirePerm("remisiones", "ver"), async (req: Request, res: Response) => {
  try {
    const remisionId = Number(req.params.id);
    const [cab]: any[] = await prisma.$queryRaw`
      SELECT Folio, CodigoPedido FROM Remisiones WHERE RemisionId = ${remisionId} LIMIT 1`;
    if (!cab) { res.status(404).json({ error: "Remisión no encontrada" }); return; }
    const [f]: any[] = await prisma.$queryRaw`
      SELECT COUNT(*) AS n, COALESCE(MAX(DetalleId), 0) AS ultima, COALESCE(SUM(LineaContenedor), 0) AS filas
      FROM RemisionDetalle WHERE RemisionId = ${remisionId} AND Vigente = 1`;
    const firma = `${Number(f.n)}-${Number(f.ultima)}-${Number(f.filas)}`;
    const base = { Folio: cab.Folio, CodigoPedido: cab.CodigoPedido ?? null, Firma: firma };
    if (req.query.firma === firma) { res.json({ ...base, SinCambios: true }); return; }

    const cajas: any[] = await prisma.$queryRaw`
      SELECT STRAIGHT_JOIN rd.LineaContenedor, dp.Presentacion, pr.Descripcion AS DescripcionPresentacion,
             oe.Lote, pr.PesoKG * pr.CajasXMaster AS PesoMasterKG
      FROM RemisionDetalle rd
      JOIN Masters m ON m.MasterId = rd.MasterId
      JOIN EtiquetaImpresa ei ON ei.EtiquetaId = m.EtiquetaId
      JOIN OrdenEtiquetado oe ON oe.OrdenId = ei.OrdenId
      JOIN DetallePedido dp ON dp.DetalleId = oe.DetalleId
      JOIN Presentacion pr ON pr.Codigo = dp.Presentacion
      WHERE rd.RemisionId = ${remisionId} AND rd.Vigente = 1
      ORDER BY rd.LineaContenedor ASC, rd.DetalleId ASC`;
    // La descripción va una vez por presentación y no repetida en cada caja.
    const presentaciones: Record<string, string> = {};
    for (const c of cajas) presentaciones[c.Presentacion] = c.DescripcionPresentacion;
    res.json({
      ...base,
      Presentaciones: presentaciones,
      Lineas: cajas.map(c => ({
        LineaContenedor: c.LineaContenedor == null ? null : Number(c.LineaContenedor),
        Presentacion: c.Presentacion,
        Lote: c.Lote,
        PesoMasterKG: Number(c.PesoMasterKG),
      })),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Cabecera
// ─────────────────────────────────────────────────────────────────────────────────────────────────

// POST /api/remisiones — crea la remisión en Borrador y le asigna folio de su serie.
router.post("/", requireAuth, requirePerm("remisiones", "crear"), async (req: Request, res: Response) => {
  try {
    const tipo = String(req.body.Tipo ?? "").trim();
    if (!tipo) { res.status(400).json({ error: "El tipo de remisión es requerido" }); return; }
    const fecha = String(req.body.Fecha ?? "").trim();
    if (!esFechaValida(fecha)) { res.status(400).json({ error: "La fecha es requerida (formato YYYY-MM-DD)" }); return; }

    const operador = getOperador(req);
    let respuesta: any = null;
    await prisma.$transaction(async (tx) => {
      // El secuencial se incrementa dentro de la transacción (UPDATE ... SET x = x + 1 bloquea la
      // fila hasta el commit) — dos remisiones creadas a la vez en la misma serie no pueden terminar
      // con el mismo folio. Mismo patrón que el código de pallet en pallets.ts.
      const serieRows: any[] = await tx.$queryRaw`
        SELECT Tipo, Prefijo, Nombre, Destino, TipoCliente, PidePedido, PideEmbarque, Activo
        FROM SerieRemision WHERE Tipo = ${tipo} FOR UPDATE
      `;
      if (!serieRows.length) throw new ErrorNegocio(400, "Tipo de remisión no válido");
      if (!Number(serieRows[0].Activo)) throw new ErrorNegocio(400, "Esta serie de remisión está inactiva");
      if (serieRows[0].Destino === DESTINO_MUESTRA && !puedeMuestra(req as AuthRequest)) {
        throw new ErrorNegocio(403, `Una ${String(serieRows[0].Nombre).toLowerCase()} requiere el permiso "Remisiones → Muestra"`);
      }

      // Todo se valida contra la serie ya leída, y ANTES de consumir el folio: si falta el pedido,
      // el cliente, el área o los datos de embarque, la transacción revienta sin haber gastado un
      // número de la serie.
      const destino = await resolverDestino(tx, serieRows[0], req.body);
      await validarTipoCliente(tx, serieRows[0], destino.CodigoCliente);
      const embarque = resolverEmbarque(serieRows[0], req.body);

      await tx.$executeRaw`UPDATE SerieRemision SET UltimoSecuencial = UltimoSecuencial + 1 WHERE Tipo = ${tipo}`;
      const secRows: any[] = await tx.$queryRaw`SELECT UltimoSecuencial FROM SerieRemision WHERE Tipo = ${tipo}`;
      const folio = `${serieRows[0].Prefijo}-${String(Number(secRows[0].UltimoSecuencial)).padStart(4, "0")}`;

      await tx.$executeRaw`
        INSERT INTO Remisiones (Folio, Tipo, Fecha, CodigoCliente, CodigoSubcliente, AreaDestino, BodegaDestino, RecibidoPor, CodigoPedido,
                                EsMixta, Contenedor, Sello, Observaciones, CreadoPor)
        VALUES (${folio}, ${tipo}, ${fecha}, ${destino.CodigoCliente}, ${destino.CodigoSubcliente},
                ${destino.AreaDestino}, ${destino.BodegaDestino}, ${destino.RecibidoPor}, ${destino.CodigoPedido},
                ${esMixtaPara(serieRows[0], destino.CodigoPedido, req.body.EsMixta) ? 1 : 0},
                ${embarque.Contenedor}, ${embarque.Sello},
                ${String(req.body.Observaciones ?? "").trim() || null}, ${operador})
      `;
      const fila: any[] = await tx.$queryRaw`SELECT LAST_INSERT_ID() AS id`;
      respuesta = { ok: true, RemisionId: Number(fila[0].id), Folio: folio };
    }, { timeout: 30_000 });

    res.status(201).json(respuesta);
  } catch (err: any) {
    if (err instanceof ErrorNegocio) { res.status(err.status).json({ error: err.message }); return; }
    if (err.message?.includes("foreign key")) { res.status(400).json({ error: mensajeLlaveForanea(err.message) }); return; }
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/remisiones/:id — edita la cabecera. Solo en Borrador: una vez confirmada, el documento ya
// se imprimió y se entregó, y cambiarle el destino reescribiría un movimiento de inventario ya hecho.
// El Tipo tampoco se puede cambiar ni en Borrador — el folio ya salió de esa serie.
router.put("/:id", requireAuth, requirePerm("remisiones", "editar"), async (req: Request, res: Response) => {
  try {
    const remisionId = Number(req.params.id);
    const rows: any[] = await prisma.$queryRaw`
      SELECT r.Tipo, r.Estatus, r.BodegaDestino, r.AreaDestino, r.CodigoPedido, se.Nombre, se.Destino, se.TipoCliente, se.PidePedido, se.PideEmbarque
      FROM Remisiones r JOIN SerieRemision se ON r.Tipo = se.Tipo
      WHERE r.RemisionId = ${remisionId} LIMIT 1
    `;
    if (!rows.length) { res.status(404).json({ error: "Remisión no encontrada" }); return; }
    if (rows[0].Estatus !== "Borrador") {
      res.status(400).json({ error: `Esta remisión está ${String(rows[0].Estatus).toLowerCase()} — solo se puede editar mientras es borrador` });
      return;
    }
    const fecha = String(req.body.Fecha ?? "").trim();
    if (!esFechaValida(fecha)) { res.status(400).json({ error: "La fecha es requerida (formato YYYY-MM-DD)" }); return; }
    // Un borrador de una serie que empezó a pedir pedido después de crearlo (Venta Local, 18 dic 2026)
    // se sigue editando como nació, con el cliente a mano, mientras no le pongan pedido.
    const sinPedidoDeOrigen = Number(rows[0].PidePedido) === 1 && !rows[0].CodigoPedido
      && !String(req.body.CodigoPedido ?? "").trim();
    const serie = sinPedidoDeOrigen ? { ...rows[0], PidePedido: 0 } : rows[0];
    const destino = await resolverDestino(prisma, serie, req.body);
    await validarTipoCliente(prisma, serie, destino.CodigoCliente);
    const embarque = resolverEmbarque(serie, req.body);
    // Solo tiene sentido marcar mixta donde hay una proforma de cabecera contra la cual mezclar.
    const esMixta = esMixtaPara(serie, destino.CodigoPedido, req.body.EsMixta);

    // Apagar la casilla con líneas de otras proformas ya adentro dejaría el documento en un estado
    // que confirmar rechazaría después. Se avisa acá, que es donde el usuario puede entenderlo.
    if (!esMixta && destino.CodigoPedido) {
      const ajenos: any[] = await prisma.$queryRaw`
        SELECT DISTINCT dp.CodigoPedido
        FROM RemisionDetalle rd
        JOIN Masters m ON rd.MasterId = m.MasterId
        JOIN EtiquetaImpresa ei ON m.EtiquetaId = ei.EtiquetaId
        JOIN OrdenEtiquetado oe ON ei.OrdenId = oe.OrdenId
        JOIN DetallePedido dp ON oe.DetalleId = dp.DetalleId
        WHERE rd.RemisionId = ${remisionId} AND rd.Vigente = 1 AND dp.CodigoPedido <> ${destino.CodigoPedido}
      `;
      if (ajenos.length) {
        res.status(400).json({
          error: `Esta remisión ya tiene producto de ${ajenos.map(a => a.CodigoPedido).join(", ")}. ` +
                 `Quita esas líneas antes de dejar de marcarla como mixta, o cambia la proforma de la cabecera.`,
        });
        return;
      }
    }

    // Un borrador no tiene nada en el piso (entra al confirmar). Si alguno sí tiene —  una confirmada
    // que se regresó a borrador a mano—, cambiarle la bodega dejaría ese ingreso en el piso viejo.
    const cambiaBodega = (destino.BodegaDestino ?? null) !== (rows[0].BodegaDestino ?? null)
      || (destino.AreaDestino ?? null) !== (rows[0].AreaDestino ?? null);
    if (cambiaBodega) {
      const enPiso: any[] = await prisma.$queryRaw`
        SELECT 1 FROM MovimientoPiso WHERE RemisionId = ${remisionId} AND Tipo = 'INGRESO' LIMIT 1`;
      if (enPiso.length) {
        res.status(400).json({ error: "Esta remisión ya tiene producto en el piso de su área — no se le puede cambiar el destino." });
        return;
      }
    }

    await prisma.$executeRaw`
      UPDATE Remisiones SET
        Fecha = ${fecha},
        CodigoCliente = ${destino.CodigoCliente},
        CodigoSubcliente = ${destino.CodigoSubcliente},
        AreaDestino = ${destino.AreaDestino},
        BodegaDestino = ${destino.BodegaDestino},
        RecibidoPor = ${destino.RecibidoPor},
        CodigoPedido = ${destino.CodigoPedido},
        EsMixta = ${esMixta ? 1 : 0},
        Contenedor = ${embarque.Contenedor},
        Sello = ${embarque.Sello},
        Observaciones = ${String(req.body.Observaciones ?? "").trim() || null}
      WHERE RemisionId = ${remisionId}
    `;
    res.json({ ok: true });
  } catch (err: any) {
    if (err instanceof ErrorNegocio) { res.status(err.status).json({ error: err.message }); return; }
    if (err.message?.includes("foreign key")) { res.status(400).json({ error: mensajeLlaveForanea(err.message) }); return; }
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/remisiones/:id — solo en Borrador. Se borra de verdad (líneas incluidas) y todo lo que
// había salido al escanear vuelve a bodega, con la SALIDA borrada del kardex: el borrador nunca llegó
// a ser documento. El folio consumido de la serie NO se recicla, igual que un talonario. Una remisión
// Confirmada no se elimina: se anula (deja rastro en el kardex).
export async function eliminarBorrador(tx: any, remisionId: number, operador: string) {
  const remision = await exigirBorrador(tx, remisionId);
  const todas: any[] = await tx.$queryRaw`SELECT MasterId, RecibidoEn, Vigente FROM RemisionDetalle WHERE RemisionId = ${remisionId} FOR UPDATE`;
  const lineas = todas.filter(l => Number(l.Vigente) === 1);
  const masterIds = lineas.map(l => Number(l.MasterId));
  await descontarPiso(tx, remisionId, remision, lineas.filter(l => l.RecibidoEn != null).map(l => Number(l.MasterId)));
  await regresarABodega(tx, remisionId, masterIds, operador);
  await tx.$executeRaw`DELETE FROM RemisionDetalle WHERE RemisionId = ${remisionId} AND Vigente = 1`;

  // Si ya regresaron masters por Devolver master (el área los dejó por regresar), su salida y su
  // devolución están en el kardex con este folio: el documento ya existió. Se anula en vez de borrarse.
  const regresados = todas.length - lineas.length;
  if (regresados > 0) {
    await tx.$executeRaw`
      UPDATE Remisiones SET Estatus = 'Anulada', AnuladaPor = ${operador}, AnuladaEn = NOW(),
             MotivoAnulacion = ${`Borrador eliminado: ya habían regresado ${regresados} master(s) a bodega`}
      WHERE RemisionId = ${remisionId}`;
    return { anulada: true, regresados };
  }
  await tx.$executeRaw`DELETE FROM Remisiones WHERE RemisionId = ${remisionId}`;
  return { anulada: false, regresados: 0 };
}

router.delete("/:id", requireAuth, requirePerm("remisiones", "eliminar"), async (req: Request, res: Response) => {
  try {
    const remisionId = Number(req.params.id);
    const rows: any[] = await prisma.$queryRaw`SELECT Estatus, Folio FROM Remisiones WHERE RemisionId = ${remisionId} LIMIT 1`;
    if (!rows.length) { res.status(404).json({ error: "Remisión no encontrada" }); return; }
    if (rows[0].Estatus !== "Borrador") {
      res.status(400).json({ error: `La remisión ${rows[0].Folio} está ${String(rows[0].Estatus).toLowerCase()} — no se puede eliminar. Si fue un error, anúlala.` });
      return;
    }

    const operador = getOperador(req);
    const out = await prisma.$transaction((tx) => eliminarBorrador(tx, remisionId, operador), { timeout: 60_000 });
    res.json({ ok: true, Anulada: out.anulada, Regresados: out.regresados });
  } catch (err: any) {
    if (err instanceof ErrorNegocio) { res.status(err.status).json({ error: err.message }); return; }
    // Algo del piso todavía apunta a la remisión aunque el saldo cuadre (el área movió producto y lo
    // regresó): no se puede borrar sin perder esa historia.
    if (err.message?.includes("fk_movpiso_remision")) {
      res.status(400).json({ error: "El área ya movió producto de esta remisión en su piso — no se puede eliminar. Quita solo las líneas que no se han trabajado." });
      return;
    }
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Líneas
// ─────────────────────────────────────────────────────────────────────────────────────────────────

// Toda alta/baja de líneas exige Borrador. Se resuelve aquí para no repetir el mismo chequeo (y el
// mismo mensaje) en los cuatro endpoints de abajo. Devuelve además el contexto de la proforma
// (CodigoPedido + EsMixta) que necesitan los dos endpoints de alta.
// Sacar muestras para análisis es operación de bodega (`remisiones.muestra`); liberar el contenedor
// completo es otra cosa (`liberar_mp.liberar`). Quien puede liberar también puede sacar muestra.
function puedeMuestra(req: AuthRequest): boolean {
  return tienePermiso(req, "remisiones", "muestra") || tienePermiso(req, "liberar_mp", "liberar");
}

// Una remisión de muestra se lleva lo que está pendiente de liberar: escanear en ella o confirmarla
// exige el mismo permiso que crearla, no solo el de remisiones (si no, cualquiera de bodega usaría
// un borrador de muestra ajeno como puerta trasera).
async function exigirPermisoMuestra(req: Request, remisionId: number) {
  const rows: any[] = await prisma.$queryRaw`
    SELECT se.Nombre, se.Destino FROM Remisiones r JOIN SerieRemision se ON r.Tipo = se.Tipo WHERE r.RemisionId = ${remisionId} LIMIT 1`;
  if (rows.length && rows[0].Destino === DESTINO_MUESTRA && !puedeMuestra(req as AuthRequest)) {
    throw new ErrorNegocio(403, `Una ${String(rows[0].Nombre).toLowerCase()} requiere el permiso "Remisiones → Muestra"`);
  }
}

async function exigirBorrador(tx: any, remisionId: number) {
  const rows: any[] = await tx.$queryRaw`
    SELECT r.RemisionId, r.Folio, r.Estatus, r.CodigoPedido, r.EsMixta, r.AreaDestino, r.BodegaDestino, se.PideLinea,
           se.Destino AS DestinoSerie
    FROM Remisiones r JOIN SerieRemision se ON r.Tipo = se.Tipo
    WHERE r.RemisionId = ${remisionId} LIMIT 1 FOR UPDATE
  `;
  if (!rows.length) throw new ErrorNegocio(404, "Remisión no encontrada");
  if (rows[0].Estatus !== "Borrador") {
    throw new ErrorNegocio(400, `La remisión ${rows[0].Folio} está ${String(rows[0].Estatus).toLowerCase()} — ya no se le pueden cambiar las líneas`);
  }
  return rows[0];
}

// Número de línea dentro del contenedor donde se estiba lo que se está escaneando. Solo lo exigen
// las series con PideLinea = 1 (Exportación); en las demás se ignora aunque venga, para no dejar
// datos de estiba colgados en documentos que no cargan contenedor.
function resolverLinea(remision: { Folio: string; PideLinea: number }, valor: any): number | null {
  if (Number(remision.PideLinea) !== 1) return null;
  const n = Number(valor);
  if (!Number.isInteger(n) || n <= 0) {
    throw new ErrorNegocio(400, "Indica el número de línea dentro del contenedor antes de escanear");
  }
  return n;
}

// El amarre con la proforma: salvo que la remisión sea mixta, todo lo que entre tiene que ser del
// mismo pedido de la cabecera. Recibe los pedidos DISTINTOS que trae lo que se está agregando
// (un master trae uno; un polín puede traer varios) y rechaza los que no correspondan.
// Si la remisión no tiene pedido de cabecera (venta local, maquila) no hay contra qué comparar.
// Ventana para anular sin ser administrador. Anular devuelve producto ya despachado al inventario, y
// pasada una semana de trabajo el papel ya circuló (el cliente lo recibió, contabilidad lo tomó): a
// esa altura la corrección deja de ser "me equivoqué al capturar" y pasa a ser una decisión que
// alguien tiene que autorizar. Se cuenta desde ConfirmadaEn —cuándo se movió el inventario de
// verdad— y no desde Fecha, que es la del documento y el usuario la escribe a mano.
const DIAS_PARA_ANULAR = 4;

export function diasDesdeConfirmada(confirmadaEn: Date | string | null): number | null {
  if (!confirmadaEn) return null;
  const ms = Date.now() - new Date(confirmadaEn).getTime();
  return Math.floor(ms / 86_400_000);
}

export function anulacionVencida(confirmadaEn: Date | string | null): boolean {
  const dias = diasDesdeConfirmada(confirmadaEn);
  return dias != null && dias > DIAS_PARA_ANULAR;
}

function validarProforma(remision: { Folio: string; CodigoPedido: string | null; EsMixta: number }, pedidos: string[]) {
  if (!remision.CodigoPedido || Number(remision.EsMixta) === 1) return;
  const ajenos = [...new Set(pedidos.filter(p => p !== remision.CodigoPedido))];
  if (!ajenos.length) return;
  throw new ErrorNegocio(400,
    `La remisión ${remision.Folio} va contra la proforma ${remision.CodigoPedido} y esto es del pedido ${ajenos.join(", ")}. ` +
    `Si necesitas mezclar sobrantes de varias proformas, marca la remisión como mixta al editarla.`);
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Rebajar al escanear
// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Desde el 28 oct 2026 lo que entra a una remisión sale de bodega EN ESE MOMENTO, aunque nadie la
// confirme (usuario: "todo producto que entre a remisión sea rebajado del sistema aunque no se
// confirme salida"). Antes un borrador olvidado dejaba sus masters contados en existencias, en el
// avance del pedido y en su posición del rack, con el producto ya en el camión o en el área.
//
// El piso del área, en cambio, lo recibe cuando LLEGA: confirmar es la ENTREGA física (usuario, mismo
// 28 oct), y como de madrugada bodega no está, el área también puede RECIBIR polín por polín lo que
// le dejaron (recibirPolines en descongelado.ts, RemisionDetalle.RecibidoEn). Se probó que entrara
// al escanear y se descartó ese día: el área veía producto que seguía en bodega (RS-0106: el 31/35
// nunca se lo llevaron). Lo no recibido el área lo ve "aún en bodega" y no lo puede trabajar.
// Confirmada, ya no se le agregan ni quitan líneas y empieza a correr el plazo para anular.

type RemisionDestino = { RemisionId: number; BodegaDestino?: string | null; AreaDestino?: string | null };

// Saca de bodega masters que acaban de entrar al borrador: Salido, SALIDA en el kardex y, si su
// polín se queda sin nada encima, Despachado y sin posición. Los que ya están Salido se saltan.
// Agrupado en pocas consultas: un polín son 50+ masters y la base está del otro lado de la red.
async function sacarDeBodega(tx: any, remision: { RemisionId: number; Folio: string }, masterIds: number[], operador: string) {
  if (!masterIds.length) return;
  const lineas: any[] = await tx.$queryRawUnsafe(`
    SELECT m.MasterId, m.PalletId, p.PosicionId
    FROM Masters m JOIN Pallets p ON m.PalletId = p.PalletId
    WHERE m.MasterId IN (${masterIds.map(() => "?").join(",")}) AND m.Estatus = 'EnBodega'
    FOR UPDATE`, ...masterIds);
  if (!lineas.length) return;

  const ids = lineas.map(l => Number(l.MasterId));
  await tx.$executeRawUnsafe(
    `UPDATE Masters SET Estatus = 'Salido' WHERE MasterId IN (${ids.map(() => "?").join(",")})`, ...ids);
  const motivoSalida = `Remisión ${remision.Folio}`;
  await tx.$executeRawUnsafe(
    `INSERT INTO MovimientosBodega (PalletId, MasterId, RemisionId, Tipo, PosicionOrigenId, PosicionDestinoId, Usuario, Motivo)
     VALUES ${lineas.map(() => "(?, ?, ?, 'SALIDA', ?, NULL, ?, ?)").join(", ")}`,
    ...lineas.flatMap(l => [
      Number(l.PalletId), Number(l.MasterId), Number(remision.RemisionId),
      l.PosicionId == null ? null : Number(l.PosicionId), operador, motivoSalida,
    ])
  );

  // Polines que quedaron sin un solo master en bodega → se despachan enteros y sueltan su posición
  // física. El UPDATE es condicional en la propia consulta (NOT EXISTS) para no depender de haber
  // contado bien en JS lo que la BD acaba de cambiar. Si salió parcial, el polín conserva su posición
  // y las cajas que no se llevaron.
  for (const palletId of new Set(lineas.map(l => Number(l.PalletId)))) {
    await tx.$executeRaw`
      UPDATE Pallets SET Estatus = 'Despachado', PosicionId = NULL
      WHERE PalletId = ${palletId}
        AND Estatus = 'Cerrado'
        AND NOT EXISTS (SELECT 1 FROM Masters m WHERE m.PalletId = ${palletId} AND m.Estatus = 'EnBodega')
    `;
  }
}

// Contraparte, al quitar líneas de un borrador o eliminarlo: los masters vuelven a EnBodega y su
// SALIDA se borra del kardex —  el borrador nunca llegó a ser documento—. Un polín que se había
// despachado entero vuelve a Cerrado y recupera su posición si nadie la ocupó mientras tanto; si ya
// la ocupó otro, queda sin posición, con su DESUBICACION en el kardex, para que bodega lo vuelva a
// ubicar (igual que al anular).
// Las líneas de un borrador armado antes del 28 oct 2026 nunca salieron: no tienen SALIDA y sus
// masters siguen EnBodega, así que aquí no les pasa nada.
async function regresarABodega(tx: any, remisionId: number, masterIds: number[], operador: string) {
  if (!masterIds.length) return;
  const en = masterIds.map(() => "?").join(",");
  const salidas: any[] = await tx.$queryRawUnsafe(`
    SELECT MovimientoId, PalletId, PosicionOrigenId FROM MovimientosBodega
    WHERE RemisionId = ? AND Tipo = 'SALIDA' AND MasterId IN (${en})`, remisionId, ...masterIds);
  const polines: any[] = await tx.$queryRawUnsafe(`
    SELECT DISTINCT p.PalletId, p.Estatus FROM Masters m JOIN Pallets p ON p.PalletId = m.PalletId
    WHERE m.MasterId IN (${en}) FOR UPDATE`, ...masterIds);

  await tx.$executeRawUnsafe(
    `UPDATE Masters SET Estatus = 'EnBodega' WHERE MasterId IN (${en}) AND Estatus = 'Salido'`, ...masterIds);

  for (const p of polines) {
    if (p.Estatus !== "Despachado") continue;
    const palletId = Number(p.PalletId);
    const pos = salidas.find(s => Number(s.PalletId) === palletId && s.PosicionOrigenId != null)?.PosicionOrigenId;
    const posicion = pos == null ? null : Number(pos);
    const ocupada: any[] = posicion == null ? [] : await tx.$queryRaw`SELECT 1 FROM Pallets WHERE PosicionId = ${posicion} LIMIT 1`;
    const vuelve = posicion != null && !ocupada.length;
    await tx.$executeRaw`UPDATE Pallets SET Estatus = 'Cerrado', PosicionId = ${vuelve ? posicion : null} WHERE PalletId = ${palletId}`;
    if (posicion != null && !vuelve) {
      await tx.$executeRaw`
        INSERT INTO MovimientosBodega (PalletId, Tipo, PosicionOrigenId, PosicionDestinoId, Usuario, Motivo)
        VALUES (${palletId}, 'DESUBICACION', ${posicion}, NULL, ${operador},
                'Regresó de un borrador de remisión y su posición ya la ocupa otro polín')
      `;
    }
  }

  if (salidas.length) {
    const movs = salidas.map(s => Number(s.MovimientoId));
    await tx.$executeRawUnsafe(
      `DELETE FROM MovimientosBodega WHERE MovimientoId IN (${movs.map(() => "?").join(",")})`, ...movs);
  }
}

// Al confirmar, el piso del área recibe lo que trae la remisión. Que el área ya trabajó algo que se
// quita es un rechazo de negocio (400), no una falla del servidor.
async function sincronizarPiso(tx: any, remision: RemisionDestino, operador: string) {
  try {
    return await sincronizarIngresoDeRemision(tx, Number(remision.RemisionId), remision, hoyGT(), operador);
  } catch (e: any) {
    if (e instanceof PisoEnNegativo) throw new ErrorNegocio(400, e.message);
    throw e;
  }
}

// Lo que bodega devuelve de una remisión CONFIRMADA sale también del piso del área, solo esos masters
// (ver descontarDevolucionDelPiso). Se llama antes de mover nada en bodega: el rechazo sale antes de
// que se escriba nada. En un borrador normal no hay nada en el piso y no hace nada; sí descuenta en
// uno que se regresó a borrador a mano después de confirmado.
async function descontarPiso(tx: any, remisionId: number, destino: { BodegaDestino?: string | null; AreaDestino?: string | null }, masterIds: number[]) {
  try {
    return await descontarDevolucionDelPiso(tx, remisionId, destino, masterIds);
  } catch (e: any) {
    if (e instanceof PisoEnNegativo) throw new ErrorNegocio(400, e.message);
    throw e;
  }
}

// Aplica la regla a un borrador armado ANTES del cambio: saca de bodega lo que todavía está ahí. El
// piso no se toca: lo recibe al confirmar. Lo usa scripts/rebajarBorradoresExistentes.ts una sola
// vez, al desplegar.
export async function rebajarBorrador(tx: any, remisionId: number, operador: string) {
  const remision = await exigirBorrador(tx, remisionId);
  const lineas: any[] = await tx.$queryRaw`
    SELECT rd.MasterId FROM RemisionDetalle rd JOIN Masters m ON m.MasterId = rd.MasterId
    WHERE rd.RemisionId = ${remisionId} AND rd.Vigente = 1 AND m.Estatus = 'EnBodega'
  `;
  await sacarDeBodega(tx, remision, lineas.map(l => Number(l.MasterId)), operador);
  return { Folio: remision.Folio as string, Rebajados: lineas.length };
}

// POST /api/remisiones/:id/agregar-pallet  { Codigo | PalletId }
// Atajo para el caso normal: se embarca el polín entero. Agrega una línea por cada master del pallet
// en un solo golpe — a 40+ masters, hacerlo uno por uno con el lector no es viable.
// Acepta el `Codigo` tal como sale del QR de la hoja del polín (ej. "T0012"), que es la vía normal:
// escanear lo que uno tiene físicamente enfrente evita el error de elegir el polín equivocado de una
// lista. `PalletId` se sigue aceptando para llamadas internas.
// Lo agregado sale de bodega en el acto (ver "Rebajar al escanear").
export async function agregarPallet(
  tx: any, remisionId: number, body: { Codigo?: any; PalletId?: any; Linea?: any }, operador: string,
) {
  const codigo = String(body.Codigo ?? "").trim().toUpperCase();
  const palletIdBody = body.PalletId != null ? Number(body.PalletId) : null;
  if (!codigo && (!Number.isInteger(palletIdBody) || (palletIdBody ?? 0) <= 0)) {
    throw new ErrorNegocio(400, "Se requiere el código escaneado del polín");
  }
  const remision = await exigirBorrador(tx, remisionId);
  // Polín completo solo en traslados internos (Reempaque, Reproceso, Reetiquetado; usuario, 23 dic
  // 2026). A un cliente las cajas se cargan una por una.
  if (remision.DestinoSerie !== "Area") {
    throw new ErrorNegocio(400, `La remisión ${remision.Folio} no es un envío interno: escanee las cajas una por una`);
  }
  const linea = resolverLinea(remision, body.Linea);

  const palletRows: any[] = codigo
    ? await tx.$queryRaw`SELECT PalletId, Codigo, Estatus FROM Pallets WHERE Codigo = ${codigo} LIMIT 1 FOR UPDATE`
    : await tx.$queryRaw`SELECT PalletId, Codigo, Estatus FROM Pallets WHERE PalletId = ${palletIdBody} LIMIT 1 FOR UPDATE`;
  if (!palletRows.length) throw new ErrorNegocio(404, codigo ? `QR no reconocido — no existe el polín ${codigo}` : "Polín no encontrado");
  const pallet = palletRows[0];
  const palletId = Number(pallet.PalletId);
  if (pallet.Estatus === "Abierto") throw new ErrorNegocio(400, `El polín ${pallet.Codigo} sigue abierto — ciérralo antes de despacharlo`);
  if (pallet.Estatus !== "Cerrado") throw new ErrorNegocio(400, `El polín ${pallet.Codigo} está ${String(pallet.Estatus).toLowerCase()} — no se puede despachar`);

  // Se toman los masters DISPONIBLES, no "todos o ninguno": desde que se permite el picking caja
  // por caja, un polín puede tener parte de su contenido ya comprometido en otro documento y el
  // resto libre. Lo que queda físicamente en el polín es justo lo disponible.
  const masters: any[] = await tx.$queryRaw`
    SELECT m.MasterId FROM Masters m
    WHERE m.PalletId = ${palletId}
      AND m.Estatus = 'EnBodega'
      AND NOT EXISTS (SELECT 1 FROM RemisionDetalle rd WHERE rd.MasterId = m.MasterId AND rd.Vigente = 1)
    FOR UPDATE
  `;
  if (!masters.length) {
    const total: any[] = await tx.$queryRaw`SELECT COUNT(*) AS n FROM Masters WHERE PalletId = ${palletId}`;
    throw new ErrorNegocio(400, Number(total[0].n) === 0
      ? `El polín ${pallet.Codigo} no tiene masters escaneados`
      : `El polín ${pallet.Codigo} ya no tiene masters disponibles — todos salieron o ya están en otra remisión`);
  }

  // Solo los pedidos de lo que REALMENTE va a entrar: si el polín mezcla proformas pero la parte
  // ajena ya se fue en otro documento, no tiene sentido bloquear por ella.
  const pedidosDelPallet: any[] = await tx.$queryRawUnsafe(`
    SELECT DISTINCT dp.CodigoPedido
    FROM Masters m
    JOIN EtiquetaImpresa ei ON m.EtiquetaId = ei.EtiquetaId
    JOIN OrdenEtiquetado oe ON ei.OrdenId = oe.OrdenId
    JOIN DetallePedido dp ON oe.DetalleId = dp.DetalleId
    WHERE m.MasterId IN (${masters.map(() => "?").join(",")})
  `, ...masters.map(m => Number(m.MasterId)));
  validarProforma(remision, pedidosDelPallet.map(r => r.CodigoPedido));
  const bloqueo = await bloqueoDeSalida(tx, masters.map(m => Number(m.MasterId)), remision.DestinoSerie);
  if (bloqueo) throw new ErrorNegocio(400, `Polín ${pallet.Codigo}: ${bloqueo}`);

  // Un solo INSERT con todas las filas, no uno por master: un polín normal trae 50+ y contra una
  // base remota eso son 50 viajes de ida y vuelta — segundos de espera con el operador parado
  // frente al lector. Agrupado es un viaje.
  const valores = masters.map(() => "(?, ?, ?, ?)").join(", ");
  const params = masters.flatMap(m => [remisionId, Number(m.MasterId), linea, operador]);
  await tx.$executeRawUnsafe(
    `INSERT INTO RemisionDetalle (RemisionId, MasterId, LineaContenedor, AgregadoPor) VALUES ${valores}`,
    ...params
  );
  await sacarDeBodega(tx, remision, masters.map(m => Number(m.MasterId)), operador);
  return { ok: true, PalletCodigo: pallet.Codigo, Agregados: masters.length, Linea: linea };
}

router.post("/:id/agregar-pallet", requireAuth, requirePerm("remisiones", "editar"), async (req: Request, res: Response) => {
  try {
    const remisionId = Number(req.params.id);
    const operador = getOperador(req);
    await exigirPermisoMuestra(req, remisionId);
    const respuesta = await prisma.$transaction(
      (tx) => agregarPallet(tx, remisionId, req.body ?? {}, operador), { timeout: 60_000 });
    res.status(201).json(respuesta);
  } catch (err: any) {
    if (err instanceof ErrorNegocio) { res.status(err.status).json({ error: err.message }); return; }
    if (err.message?.includes("Duplicate")) { res.status(400).json({ error: "Alguno de estos masters ya está en otra remisión" }); return; }
    res.status(500).json({ error: err.message });
  }
});

// POST /api/remisiones/:id/agregar-master  { Correlativo }
// Picking caja por caja. Se toma el master ESTÉ O NO armado en su polín: sacar 10 cajas de un polín
// de 50 no lo destruye — las otras 40 siguen en su posición, y obligar a "desarmar" para eso hacía
// declarar en el sistema una destrucción que no ocurre en la bodega (revisado con el usuario 6 ago
// 2026, revierte la regla original de "desarmar antes").
// El candado de sellado NO se toca: sigue bloqueando reimprimir, anular y quitar un master "por
// error" (eso exige polín Abierto). Sellado impide EDITAR, no impide DESPACHAR — son cosas distintas.
// Lo agregado sale de bodega en el acto (ver "Rebajar al escanear").
export async function agregarMaster(
  tx: any, remisionId: number, body: { Correlativo?: any; Linea?: any }, operador: string,
): Promise<{ MasterId: number; Linea: number | null }> {
  const codigo = normalizarCorrelativo(body.Correlativo);
  if (!codigo) throw new ErrorNegocio(400, "Correlativo inválido");
  const remision = await exigirBorrador(tx, remisionId);
  const linea = resolverLinea(remision, body.Linea);

  const rows: any[] = await tx.$queryRaw`
    SELECT m.MasterId, m.Estatus, p.Codigo AS PalletCodigo, dp.CodigoPedido
    FROM Masters m
    JOIN Pallets p ON m.PalletId = p.PalletId
    JOIN EtiquetaImpresa ei ON m.EtiquetaId = ei.EtiquetaId
    JOIN OrdenEtiquetado oe ON ei.OrdenId = oe.OrdenId
    JOIN DetallePedido dp ON oe.DetalleId = dp.DetalleId
    WHERE ei.Correlativo = ${codigo} LIMIT 1 FOR UPDATE
  `;
  if (!rows.length) throw new ErrorNegocio(404, `El correlativo ${codigo} no está escaneado en bodega`);
  const master = rows[0];
  validarProforma(remision, [master.CodigoPedido]);

  // Primero en qué remisión está y después si salió: desde que se rebaja al escanear, un master de un
  // borrador ajeno también está Salido, y el folio es lo que le dice al operador dónde buscarlo.
  const tomado: any[] = await tx.$queryRaw`
    SELECT r.Folio FROM RemisionDetalle rd
    JOIN Remisiones r ON rd.RemisionId = r.RemisionId
    WHERE rd.MasterId = ${Number(master.MasterId)} AND rd.Vigente = 1 LIMIT 1
  `;
  if (tomado.length) throw new ErrorNegocio(400, `Este master ya está en la remisión ${tomado[0].Folio}`);
  if (master.Estatus === "Salido") throw new ErrorNegocio(400, "Este master ya salió de bodega en otra remisión");
  // Solo sale lo que está en bodega: un master en Ajuste (faltante del inventario físico) no existe
  // para despachar hasta que se encuentre.
  if (master.Estatus === "EnAjuste" || master.Estatus === "Baja") {
    throw new ErrorNegocio(400, "Esta caja faltó en el inventario físico y está en Ajustes. Si apareció, escanéala primero en un polín (Bodega — Pallets) para regresarla a bodega.");
  }
  if (master.Estatus !== "EnBodega") throw new ErrorNegocio(400, `Este master no está disponible en bodega (${master.Estatus})`);

  const masterId = Number(master.MasterId);
  const bloqueo = await bloqueoDeSalida(tx, [masterId], remision.DestinoSerie);
  if (bloqueo) throw new ErrorNegocio(400, bloqueo);
  await tx.$executeRaw`
    INSERT INTO RemisionDetalle (RemisionId, MasterId, LineaContenedor, AgregadoPor)
    VALUES (${remisionId}, ${masterId}, ${linea}, ${operador})
  `;
  await sacarDeBodega(tx, remision, [masterId], operador);
  return { MasterId: masterId, Linea: linea };
}

router.post("/:id/agregar-master", requireAuth, requirePerm("remisiones", "editar"), async (req: Request, res: Response) => {
  try {
    const remisionId = Number(req.params.id);
    const operador = getOperador(req);
    await exigirPermisoMuestra(req, remisionId);
    const r = await prisma.$transaction(
      (tx) => agregarMaster(tx, remisionId, req.body ?? {}, operador), { timeout: 30_000 });

    // Se devuelve también la línea completa, con la forma que trae GET /:id, para que la pantalla la
    // agregue a lo que ya tiene en vez de descargar la remisión entera tras cada escaneo (con 1,200
    // líneas eran ~900 KB y casi un segundo por caja, y el modal no deja escanear hasta que termina).
    const [fila]: any[] = await prisma.$queryRawUnsafe(
      `${DETALLE_SELECT} WHERE rd.MasterId = ? AND rd.RemisionId = ? AND rd.Vigente = 1 LIMIT 1`, r.MasterId, remisionId);
    const [cab]: any[] = await prisma.$queryRaw`SELECT CodigoCliente FROM Remisiones WHERE RemisionId = ${remisionId} LIMIT 1`;
    res.status(201).json({
      ok: true, Master: formatearMaster(fila), Linea: r.Linea,
      Detalle: lineaDeDetalle(fila, cab?.CodigoCliente ?? null),
    });
  } catch (err: any) {
    if (err instanceof ErrorNegocio) { res.status(err.status).json({ error: err.message }); return; }
    if (err.message?.includes("Duplicate")) { res.status(400).json({ error: "Este master ya está en otra remisión" }); return; }
    res.status(500).json({ error: err.message });
  }
});

// Una caja que bodega saca de la remisión mientras el área dejó PENDIENTE (por regresar) algo del
// mismo producto (2 nov 2026, RS-0112). Descongelado no escanea: aceptó "21 de 40" y el sistema marcó
// 19 cajas cualesquiera. La que bodega tiene en la mano puede no ser una de esas: entonces una marcada
// del mismo producto en esta remisión (lote, clase, talla, presentación y fecha; primero del mismo
// polín) toma el estado de la que sale. Así lo que queda en la remisión son las cajas que de verdad
// usó el área y el piso no cambia. Devuelve true si la caja sale como pendiente (no toca el piso).
// `excluir`: las líneas que salen en la misma operación, que no pueden tomar el lugar de otra.
async function salePendiente(tx: any, remisionId: number, detalleId: number, excluir: number[]): Promise<boolean> {
  const [l]: any[] = await tx.$queryRaw`
    SELECT rd.DetalleId, rd.PorRegresarEn, m.PalletId, oe.Lote, dp.Clase, dp.Talla, dp.Presentacion,
           DATE_FORMAT(oe.FechaProduccion, '%Y-%m-%d') AS FechaLote
    FROM RemisionDetalle rd
    JOIN Masters m ON m.MasterId = rd.MasterId
    JOIN EtiquetaImpresa e ON e.EtiquetaId = m.EtiquetaId
    JOIN OrdenEtiquetado oe ON oe.OrdenId = e.OrdenId
    JOIN DetallePedido dp ON dp.DetalleId = oe.DetalleId
    WHERE rd.DetalleId = ${detalleId} FOR UPDATE`;
  if (!l) return false;
  if (l.PorRegresarEn != null) return true;
  const fuera = excluir.length ? excluir : [0];
  const otra: any[] = await tx.$queryRawUnsafe(`
    SELECT rd.DetalleId FROM RemisionDetalle rd
    JOIN Masters m ON m.MasterId = rd.MasterId
    JOIN EtiquetaImpresa e ON e.EtiquetaId = m.EtiquetaId
    JOIN OrdenEtiquetado oe ON oe.OrdenId = e.OrdenId
    JOIN DetallePedido dp ON dp.DetalleId = oe.DetalleId
    WHERE rd.RemisionId = ? AND rd.Vigente = 1 AND rd.PorRegresarEn IS NOT NULL
      AND rd.DetalleId NOT IN (${fuera.map(() => "?").join(",")})
      AND oe.Lote = ? AND dp.Clase = ? AND dp.Talla = ? AND dp.Presentacion = ?
      AND DATE_FORMAT(oe.FechaProduccion, '%Y-%m-%d') <=> ?
    ORDER BY m.PalletId = ? DESC, rd.DetalleId LIMIT 1 FOR UPDATE`,
    remisionId, ...fuera, l.Lote, l.Clase, l.Talla, l.Presentacion, l.FechaLote, Number(l.PalletId));
  if (!otra.length) return false;
  // La fecha se copia en la base, no pasando por JavaScript: un DATETIME leído por Prisma trae una Z
  // que miente y volvería corrido.
  await tx.$executeRaw`
    UPDATE RemisionDetalle t JOIN RemisionDetalle s ON s.DetalleId = ${detalleId}
       SET t.PorRegresarEn = NULL, t.PorRegresarPor = NULL, t.RecibidoEn = s.RecibidoEn, t.RecibidoPor = s.RecibidoPor
     WHERE t.DetalleId = ${Number(otra[0].DetalleId)}`;
  return true;
}

// Quita líneas del borrador —  una suelta (detalleId) o todas las de un polín (palletId)—  y lo que
// habían sacado vuelve a bodega. Si el área ya había recibido alguno de esos polines, sale también
// de su piso, y se niega si ya lo trabajó. Lo que el área dejó pendiente sale sin tocar el piso (ver
// salePendiente). Devuelve cuántas quitó.
export async function quitarLineas(
  tx: any, remisionId: number, filtro: { detalleId?: number; palletId?: number }, operador: string,
): Promise<number> {
  const remision = await exigirBorrador(tx, remisionId);
  // Solo líneas vigentes: las que ya regresaron por Devolver master (lo que el área dejó por regresar)
  // se quedan como historia; su master ya está en otro polín.
  const lineas: any[] = filtro.detalleId != null
    ? await tx.$queryRaw`
        SELECT DetalleId, MasterId, RecibidoEn FROM RemisionDetalle
        WHERE DetalleId = ${filtro.detalleId} AND RemisionId = ${remisionId} AND Vigente = 1 FOR UPDATE`
    : await tx.$queryRaw`
        SELECT rd.DetalleId, rd.MasterId, rd.RecibidoEn FROM RemisionDetalle rd
        JOIN Masters m ON rd.MasterId = m.MasterId
        WHERE rd.RemisionId = ${remisionId} AND m.PalletId = ${filtro.palletId ?? 0} AND rd.Vigente = 1 FOR UPDATE`;
  if (!lineas.length) return 0;

  // Del piso del área solo sale lo que el área ya RECIBIÓ: lo demás nunca le llegó. Y de lo recibido,
  // no lo que sale en lugar de algo pendiente.
  const detalles = lineas.map(l => Number(l.DetalleId));
  const delPiso: number[] = [];
  for (const l of lineas) {
    if (await salePendiente(tx, remisionId, Number(l.DetalleId), detalles)) continue;
    if (l.RecibidoEn != null) delPiso.push(Number(l.MasterId));
  }
  const masterIds = lineas.map(l => Number(l.MasterId));
  await descontarPiso(tx, remisionId, remision, delPiso);
  await regresarABodega(tx, remisionId, masterIds, operador);
  await tx.$executeRawUnsafe(
    `DELETE FROM RemisionDetalle WHERE DetalleId IN (${detalles.map(() => "?").join(",")})`, ...detalles);
  return lineas.length;
}

// DELETE /api/remisiones/:id/detalle/:detalleId — quita una línea suelta del borrador.
router.delete("/:id/detalle/:detalleId", requireAuth, requirePerm("remisiones", "editar"), async (req: Request, res: Response) => {
  try {
    const remisionId = Number(req.params.id);
    const detalleId = Number(req.params.detalleId);
    const operador = getOperador(req);
    const quitadas = await prisma.$transaction(
      (tx) => quitarLineas(tx, remisionId, { detalleId }, operador), { timeout: 30_000 });
    if (!quitadas) { res.status(404).json({ error: "Línea no encontrada en esta remisión" }); return; }
    res.json({ ok: true });
  } catch (err: any) {
    if (err instanceof ErrorNegocio) { res.status(err.status).json({ error: err.message }); return; }
    res.status(500).json({ error: err.message });
  }
});

// POST /api/remisiones/:id/quitar-pallet  { PalletId } — contraparte de agregar-pallet: sacar a mano
// las 40 líneas de un polín agregado por error sería absurdo.
router.post("/:id/quitar-pallet", requireAuth, requirePerm("remisiones", "editar"), async (req: Request, res: Response) => {
  try {
    const remisionId = Number(req.params.id);
    const palletId = Number(req.body.PalletId);
    if (!Number.isInteger(palletId) || palletId <= 0) { res.status(400).json({ error: "PalletId inválido" }); return; }

    const operador = getOperador(req);
    const quitadas = await prisma.$transaction(
      (tx) => quitarLineas(tx, remisionId, { palletId }, operador), { timeout: 60_000 });
    if (!quitadas) { res.status(404).json({ error: "Ese polín no tiene líneas en esta remisión" }); return; }
    res.json({ ok: true, Quitadas: quitadas });
  } catch (err: any) {
    if (err instanceof ErrorNegocio) { res.status(err.status).json({ error: err.message }); return; }
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Confirmar / anular
// ─────────────────────────────────────────────────────────────────────────────────────────────────

// POST /api/remisiones/:id/confirmar
// Es la ENTREGA. Bodega ya se rebajó al escanear; aquí se revalida la proforma, se marca Confirmada
// —  desde ahí corre el plazo para anular—, el borrador deja de aceptar cambios y, si va a un área,
// lo que el área todavía no había recibido entra a su piso: desde ese momento lo puede trabajar. Lo
// que ya recibió polín por polín no se duplica. La jornada del ingreso es el día de la confirmación.
// Los borradores armados ANTES del 28 oct 2026 todavía traen líneas en bodega: esas salen aquí, como
// salían siempre.
export async function confirmarRemision(tx: any, remisionId: number, operador: string) {
  const remision = await exigirBorrador(tx, remisionId);

  const lineas: any[] = await tx.$queryRaw`
    SELECT rd.MasterId, m.PalletId, m.Estatus
    FROM RemisionDetalle rd
    JOIN Masters m ON rd.MasterId = m.MasterId
    WHERE rd.RemisionId = ${remisionId} AND rd.Vigente = 1
    FOR UPDATE
  `;
  if (!lineas.length) throw new ErrorNegocio(400, "Esta remisión no tiene líneas — agrega al menos un master antes de confirmarla");

  // Lo que el área dejó pendiente se resuelve ANTES de cerrar (usuario, 2 nov 2026): bodega lo quita de
  // la remisión o lo escanea en un polín nuevo de devolución. Así la remisión cierra solo con lo que el
  // área usó.
  const pendientes: any[] = await tx.$queryRaw`
    SELECT p.Codigo, COUNT(*) AS n FROM RemisionDetalle rd
    JOIN Masters m ON m.MasterId = rd.MasterId JOIN Pallets p ON p.PalletId = m.PalletId
    WHERE rd.RemisionId = ${remisionId} AND rd.Vigente = 1 AND rd.PorRegresarEn IS NOT NULL
    GROUP BY p.Codigo ORDER BY p.Codigo`;
  if (pendientes.length) {
    const total = pendientes.reduce((t, p) => t + Number(p.n), 0);
    throw new ErrorNegocio(400,
      `El área no usó ${total} master(s): ${pendientes.map(p => `${Number(p.n)} de ${p.Codigo}`).join(", ")}. ` +
      `Antes de confirmar, quítalos de la remisión o escanéalos en un polín nuevo de devolución.`);
  }

  // Último respaldo del amarre con la proforma: las líneas se validan al agregarse, pero entre
  // medio se pudo haber apagado la casilla de mixta. Revalidar aquí evita confirmar un documento
  // que dice ir contra una proforma y lleva producto de otra.
  const pedidosDeLineas: any[] = await tx.$queryRaw`
    SELECT DISTINCT dp.CodigoPedido
    FROM RemisionDetalle rd
    JOIN Masters m ON rd.MasterId = m.MasterId
    JOIN EtiquetaImpresa ei ON m.EtiquetaId = ei.EtiquetaId
    JOIN OrdenEtiquetado oe ON ei.OrdenId = oe.OrdenId
    JOIN DetallePedido dp ON oe.DetalleId = dp.DetalleId
    WHERE rd.RemisionId = ${remisionId} AND rd.Vigente = 1
  `;
  validarProforma(remision, pedidosDeLineas.map(r => r.CodigoPedido));

  // Respaldo del bloqueo al escanear: un borrador armado antes de que el contenedor quedara pendiente
  // (o un contenedor rechazado después) tampoco se confirma.
  const bloqueo = await bloqueoDeSalida(tx, lineas.map(l => Number(l.MasterId)), remision.DestinoSerie);
  if (bloqueo) throw new ErrorNegocio(400, bloqueo);

  // Un master Salido con línea vigente aquí salió por ESTA remisión: el UNIQUE (MasterId, Vigente)
  // no deja que otra lo tenga a la vez.
  await sacarDeBodega(tx, remision, lineas.filter(l => l.Estatus === "EnBodega").map(l => Number(l.MasterId)), operador);

  await tx.$executeRaw`
    UPDATE Remisiones SET Estatus = 'Confirmada', ConfirmadaPor = ${operador}, ConfirmadaEn = NOW()
    WHERE RemisionId = ${remisionId}
  `;

  const piso = await sincronizarPiso(tx, remision, operador);

  const palletIds = [...new Set(lineas.map(l => Number(l.PalletId)))];
  const [d]: any[] = await tx.$queryRawUnsafe(
    `SELECT COUNT(*) AS n FROM Pallets WHERE Estatus = 'Despachado' AND PalletId IN (${palletIds.map(() => "?").join(",")})`,
    ...palletIds);

  return { ok: true, Folio: remision.Folio, Masters: lineas.length, PolinesDespachados: Number(d.n),
           PisoLineas: piso.lineas, PisoKg: piso.kg };
}

router.post("/:id/confirmar", requireAuth, requirePerm("remisiones", "editar"), async (req: Request, res: Response) => {
  try {
    const remisionId = Number(req.params.id);
    const operador = getOperador(req);
    await exigirPermisoMuestra(req, remisionId);
    const respuesta = await prisma.$transaction(
      (tx) => confirmarRemision(tx, remisionId, operador), { timeout: 60_000 });
    res.json(respuesta);
  } catch (err: any) {
    if (err instanceof ErrorNegocio) { res.status(err.status).json({ error: err.message }); return; }
    res.status(500).json({ error: err.message });
  }
});

// POST /api/remisiones/:id/anular  { Motivo }
// Reversa de confirmar. NO borra nada: las líneas quedan con Vigente = NULL (fuera del UNIQUE, pero
// visibles para auditoría) y el kardex gana un movimiento de reversa por master.
// La posición física NO se restaura aunque el polín se despachara entero: otro polín pudo haberla
// ocupado mientras tanto. El polín reaparece como "Cerrado sin posición", listo para reubicarse —
// mismo criterio que ya usa la des-ubicación administrativa de bodega física.
router.post("/:id/anular", requireAuth, requirePerm("remisiones", "anular"), async (req: AuthRequest, res: Response) => {
  try {
    const remisionId = Number(req.params.id);
    const motivo = String(req.body.Motivo ?? "").trim();
    if (!motivo) { res.status(400).json({ error: "El motivo de la anulación es requerido" }); return; }
    // Opcional: polín al que vuelve la carga cuando NO regresó a la tarima de la que salió.
    const palletDestinoId = req.body.PalletDestinoId != null && req.body.PalletDestinoId !== ""
      ? Number(req.body.PalletDestinoId) : null;
    if (palletDestinoId != null && (!Number.isInteger(palletDestinoId) || palletDestinoId <= 0)) {
      res.status(400).json({ error: "Polín de retorno inválido" });
      return;
    }

    const operador = getOperador(req);
    let respuesta: any = null;
    await prisma.$transaction(async (tx) => {
      const rows: any[] = await tx.$queryRaw`SELECT RemisionId, Folio, Estatus, ConfirmadaEn FROM Remisiones WHERE RemisionId = ${remisionId} LIMIT 1 FOR UPDATE`;
      if (!rows.length) throw new ErrorNegocio(404, "Remisión no encontrada");
      if (rows[0].Estatus === "Borrador") throw new ErrorNegocio(400, "Esta remisión todavía es un borrador — elimínala en vez de anularla");
      if (rows[0].Estatus !== "Confirmada") throw new ErrorNegocio(400, "Esta remisión ya está anulada");

      // Pasados los días de gracia solo el administrador puede anular. Se valida acá dentro, con la
      // fila ya bloqueada, y no en un middleware: el permiso 'remisiones:anular' sigue siendo el que
      // habilita la acción, esto es un límite de TIEMPO encima de ese permiso.
      if (anulacionVencida(rows[0].ConfirmadaEn) && req.user?.rol !== "admin") {
        const dias = diasDesdeConfirmada(rows[0].ConfirmadaEn);
        throw new ErrorNegocio(403,
          `La remisión ${rows[0].Folio} se confirmó hace ${dias} días y el plazo para anularla es de ${DIAS_PARA_ANULAR}. ` +
          `Pasado ese plazo solo un administrador puede anularla.`);
      }

      const lineas: any[] = await tx.$queryRaw`
        SELECT rd.MasterId, m.PalletId, p.Estatus AS PalletEstatus
        FROM RemisionDetalle rd
        JOIN Masters m ON rd.MasterId = m.MasterId
        JOIN Pallets p ON m.PalletId = p.PalletId
        WHERE rd.RemisionId = ${remisionId} AND rd.Vigente = 1
        FOR UPDATE
      `;

      // El polín vuelve primero a 'Cerrado' si se había despachado entero; recién ahí sus masters
      // vuelven a ser carga normal suya. Solo cuando las cajas vuelven a SU polín: si van a uno de
      // retorno, el de origen se quedaría Cerrado y vacío, colgado en "Sin posición" (16 dic 2026).
      if (palletDestinoId == null) {
        const palletIds = [...new Set(lineas.map(l => Number(l.PalletId)))];
        for (const palletId of palletIds) {
          await tx.$executeRaw`UPDATE Pallets SET Estatus = 'Cerrado' WHERE PalletId = ${palletId} AND Estatus = 'Despachado'`;
        }
      }

      // Anular tiene DOS naturalezas y hasta ago 2026 solo se contemplaba una. Si fue un error
      // administrativo, la carga nunca se movió y vuelve a su polín de origen (destino = null, el
      // comportamiento de siempre). Pero cuando el producto sí salió y volvió, las cajas rara vez
      // regresan a la misma tarima: quedan sueltas y hay que montarlas en otro polín. Para ese caso
      // se pasa un polín de retorno y el traslado ocurre acá, en la misma transacción — así el
      // inventario nunca llega a afirmar que las cajas están en un rack donde no están, y el polín
      // de origen no hay que des-ubicarlo ni reabrirlo para mover tres cajas.
      let destino: any = null;
      if (palletDestinoId != null) {
        const dest: any[] = await tx.$queryRaw`
          SELECT PalletId, Codigo, Estatus, CantidadMaster FROM Pallets WHERE PalletId = ${palletDestinoId} LIMIT 1 FOR UPDATE
        `;
        if (!dest.length) throw new ErrorNegocio(404, "El polín de retorno no existe");
        if (dest[0].Estatus !== "Abierto") {
          throw new ErrorNegocio(400,
            `El polín ${dest[0].Codigo} está ${String(dest[0].Estatus).toLowerCase()} — solo un polín abierto puede recibir producto devuelto.`);
        }
        // Mismo tope que frena el escaneo normal: si se declaró capacidad, se respeta. El FOR UPDATE
        // de arriba serializa contra un escaneo simultáneo al mismo polín.
        const capacidad = dest[0].CantidadMaster == null ? null : Number(dest[0].CantidadMaster);
        if (capacidad != null) {
          const carga: any[] = await tx.$queryRaw`
            SELECT COUNT(*) AS n FROM Masters WHERE PalletId = ${palletDestinoId} AND Estatus = 'EnBodega'
          `;
          const libre = capacidad - Number(carga[0].n);
          if (lineas.length > libre) {
            throw new ErrorNegocio(400,
              `En el polín ${dest[0].Codigo} caben ${libre} master(s) más y esta remisión devuelve ${lineas.length}. Elige otro polín o crea uno nuevo.`);
          }
        }
        destino = dest[0];
      }

      // Todos vuelven a 'EnBodega': el master siempre pertenece a un polín — el suyo de origen, o el
      // de retorno si se eligió uno. (Antes había un caso 'Suelto' para polines desarmados; esa
      // operación se eliminó el 8 ago 2026.)
      const masterIdsAnular = lineas.map(l => Number(l.MasterId));
      if (masterIdsAnular.length) {
        const marcadores = masterIdsAnular.map(() => "?").join(",");
        await tx.$executeRawUnsafe(
          destino
            ? `UPDATE Masters SET Estatus = 'EnBodega', PalletId = ? WHERE MasterId IN (${marcadores})`
            : `UPDATE Masters SET Estatus = 'EnBodega' WHERE MasterId IN (${marcadores})`,
          ...(destino ? [Number(destino.PalletId), ...masterIdsAnular] : masterIdsAnular)
        );
      }
      if (lineas.length) {
        // La reversa se anota SIEMPRE contra el polín del que salió: es el que registró la SALIDA y
        // es lo que hace que el kardex cuadre por polín.
        await tx.$executeRawUnsafe(
          `INSERT INTO MovimientosBodega (PalletId, MasterId, RemisionId, Tipo, PosicionOrigenId, PosicionDestinoId, Usuario, Motivo)
           VALUES ${lineas.map(() => "(?, ?, ?, 'REVERSA_SALIDA', NULL, NULL, ?, ?)").join(", ")}`,
          ...lineas.flatMap(l => [Number(l.PalletId), Number(l.MasterId), remisionId, operador, motivo])
        );
        // El cambio de tarima va como TRASLADO aparte, igual que una consolidación normal: dos
        // hechos distintos (volvió del despacho / cambió de polín) son dos renglones distintos.
        if (destino) {
          await tx.$executeRawUnsafe(
            `INSERT INTO MovimientosBodega (PalletId, PalletOrigenId, MasterId, RemisionId, Tipo, PosicionOrigenId, PosicionDestinoId, Usuario, Motivo)
             VALUES ${lineas.map(() => "(?, ?, ?, ?, 'TRASLADO', NULL, NULL, ?, ?)").join(", ")}`,
            ...lineas.flatMap(l => [
              Number(destino.PalletId), Number(l.PalletId), Number(l.MasterId), remisionId, operador,
              `Retorno de la remisión ${rows[0].Folio} — no volvió a su polín`,
            ])
          );
        }
      }

      // Vigente = NULL (no 0): así el master queda libre para una remisión nueva sin que su línea
      // vieja desaparezca ni choque contra el UNIQUE si se vuelve a anular otra vez más adelante.
      await tx.$executeRaw`UPDATE RemisionDetalle SET Vigente = NULL WHERE RemisionId = ${remisionId}`;

      // Si fue un traslado interno, el producto también sale del piso del área. Se niega si el área
      // ya lo trabajó: ahí la historia no se puede deshacer y la corrección va por un ajuste.
      try {
        await revertirIngresoDeRemision(tx, remisionId);
      } catch (e: any) {
        throw new ErrorNegocio(400, e.message);
      }

      await tx.$executeRaw`
        UPDATE Remisiones SET Estatus = 'Anulada', AnuladaPor = ${operador}, AnuladaEn = NOW(), MotivoAnulacion = ${motivo}
        WHERE RemisionId = ${remisionId}
      `;
      respuesta = {
        ok: true, Folio: rows[0].Folio, MastersDevueltos: lineas.length,
        PalletDestino: destino ? destino.Codigo : null,
      };
    }, { timeout: 60_000 });

    res.json(respuesta);
  } catch (err: any) {
    if (err instanceof ErrorNegocio) { res.status(err.status).json({ error: err.message }); return; }
    res.status(500).json({ error: err.message });
  }
});

// POST /api/remisiones/devolver-master  { Correlativo, PalletDestinoId, Motivo }
//
// El equivalente de /anular pero para UN master suelto, no el documento completo — ver
// project_devoluciones_design en memoria. /anular revierte TODAS las líneas de la remisión, así
// que no sirve cuando solo vuelve una caja de un embarque de 40: haría que las otras 39, que sí
// siguen embarcadas de verdad, aparecieran otra vez como inventario.
//
// Tampoco se resuelve escaneando esa caja en el polín de devolución con el flujo normal
// (POST /api/pallets/:id/escanear): ese candado rechaza a propósito cualquier master 'Salido' —
// si se rompiera ahí, el master volvería a EnBodega mientras su RemisionDetalle lo sigue contando
// como vigente, y quedarían dos versiones de la verdad (la remisión diciendo que salió, el master
// diciendo que está en bodega). Por eso esta ruta hace las DOS cosas en la misma transacción:
// desmarca SOLO esa línea (Vigente = NULL, igual que anular) y mueve el master — nunca una sin la
// otra.
//
// La remisión NO cambia de Estatus: sigue Confirmada, con el resto de sus líneas intactas.
// Mismo permiso y mismo plazo de gracia que anular (DIAS_PARA_ANULAR) — es la misma clase de
// acción fuerte, reversar un embarque confirmado, solo que acotada a una caja.
//
// La lógica real vive en devolverMaster() (exportada, no la ruta) para poder ejercitarla contra la
// base real desde un script de prueba que revierte su transacción — no hay base de desarrollo, ver
// scripts/probarDevolverMaster.ts y feedback_probar_con_transaccion_revertida en memoria.
export async function devolverMaster(
  tx: any,
  params: { correlativo: any; palletDestinoId: number; motivo: string; operador: string; esAdmin: boolean },
) {
  const codigo = normalizarCorrelativo(params.correlativo);
  if (!codigo) throw new ErrorNegocio(400, "Correlativo inválido");
  const motivo = String(params.motivo ?? "").trim();
  if (!motivo) throw new ErrorNegocio(400, "El motivo de la devolución es requerido");
  const palletDestinoId = Number(params.palletDestinoId);
  if (!Number.isInteger(palletDestinoId) || palletDestinoId <= 0) throw new ErrorNegocio(400, "El polín de destino es requerido");

  const etiqueta = await resolverEtiqueta(tx, codigo);
  if (!etiqueta) throw new ErrorNegocio(404, "QR no reconocido");

  const masterRows: any[] = await tx.$queryRaw`
    SELECT MasterId, PalletId, Estatus FROM Masters WHERE EtiquetaId = ${etiqueta.EtiquetaId} LIMIT 1 FOR UPDATE
  `;
  if (!masterRows.length) throw new ErrorNegocio(404, "Este correlativo no está registrado en bodega");
  const masterId = Number(masterRows[0].MasterId);
  if (masterRows[0].Estatus !== "Salido") {
    throw new ErrorNegocio(400,
      "Este master no está Salido — no hay remisión de la que devolverlo. Si sigue en bodega, escánealo directo en el polín de devolución.");
  }

  const rdRows: any[] = await tx.$queryRaw`
    SELECT rd.DetalleId, rd.RemisionId, rd.RecibidoEn, rd.RecibidoPor, rd.PorRegresarEn,
           r.Folio, r.Estatus, r.ConfirmadaEn, r.BodegaDestino, r.AreaDestino,
           oe.Lote, dp.Clase, dp.Talla, dp.Presentacion, DATE_FORMAT(oe.FechaProduccion, '%Y-%m-%d') AS FechaLote
    FROM RemisionDetalle rd
    JOIN Remisiones r ON rd.RemisionId = r.RemisionId
    JOIN Masters m ON m.MasterId = rd.MasterId
    JOIN EtiquetaImpresa e ON e.EtiquetaId = m.EtiquetaId
    JOIN OrdenEtiquetado oe ON oe.OrdenId = e.OrdenId
    JOIN DetallePedido dp ON dp.DetalleId = oe.DetalleId
    WHERE rd.MasterId = ${masterId} AND rd.Vigente = 1 LIMIT 1 FOR UPDATE
  `;
  if (!rdRows.length) throw new ErrorNegocio(400, "Este master está Salido pero no tiene una remisión vigente que lo explique — repórtalo antes de forzar nada");
  const linea = rdRows[0];
  const remisionId = Number(linea.RemisionId);
  const origenPalletId = Number(masterRows[0].PalletId);

  // Lo que el área dejó PENDIENTE (por regresar, 2 nov 2026): bodega lo escanea en un polín nuevo de
  // devolución antes de cerrar la remisión. Es el regreso esperado, no una corrección: vale en
  // borrador, sin plazo, y no toca el piso. Si la caja no era de las marcadas, se intercambia (ver
  // salePendiente).
  const porRegresar = await salePendiente(tx, remisionId, Number(linea.DetalleId), [Number(linea.DetalleId)]);
  if (!porRegresar && linea.Estatus !== "Confirmada") {
    throw new ErrorNegocio(400,
      `Este master va en el borrador ${linea.Folio} y el área no lo dejó por regresar. Si no se lo llevaron, quítalo desde Remisiones.`);
  }

  // Mismo límite de tiempo que anular, con el mismo criterio: pasado el plazo, es una decisión
  // que alguien tiene que autorizar, no algo que se corrige solo.
  if (!porRegresar && anulacionVencida(rdRows[0].ConfirmadaEn) && !params.esAdmin) {
    const dias = diasDesdeConfirmada(rdRows[0].ConfirmadaEn);
    throw new ErrorNegocio(403,
      `La remisión ${rdRows[0].Folio} se confirmó hace ${dias} días y el plazo para devolver producto de ahí es de ${DIAS_PARA_ANULAR}. ` +
      `Pasado ese plazo solo un administrador puede hacerlo.`);
  }

  const dest: any[] = await tx.$queryRaw`
    SELECT PalletId, Codigo, Estatus, CantidadMaster FROM Pallets WHERE PalletId = ${palletDestinoId} LIMIT 1 FOR UPDATE
  `;
  if (!dest.length) throw new ErrorNegocio(404, "El polín de destino no existe");
  if (dest[0].Estatus !== "Abierto") {
    throw new ErrorNegocio(400, `El polín ${dest[0].Codigo} está ${String(dest[0].Estatus).toLowerCase()} — solo un polín abierto puede recibir producto devuelto.`);
  }
  const capacidad = dest[0].CantidadMaster == null ? null : Number(dest[0].CantidadMaster);
  if (capacidad != null) {
    const carga: any[] = await tx.$queryRaw`SELECT COUNT(*) AS n FROM Masters WHERE PalletId = ${palletDestinoId} AND Estatus = 'EnBodega'`;
    if (Number(carga[0].n) >= capacidad) {
      throw new ErrorNegocio(400, `El polín ${dest[0].Codigo} ya llegó a su capacidad de ${capacidad} master(s).`);
    }
  }

  // Si la remisión fue a un área con piso, la caja sale también de ahí (28 oct 2026, RS-0106): si no,
  // queda contada dos veces. Va primero: si el área ya la trabajó, se rechaza sin tocar bodega. Lo
  // que el área dejó por regresar nunca entró a su piso: no hay nada que descontar.
  const piso = porRegresar ? { kg: 0 } : await descontarPiso(tx, remisionId, rdRows[0], [masterId]);

  await tx.$executeRaw`UPDATE RemisionDetalle SET Vigente = NULL WHERE RemisionId = ${remisionId} AND MasterId = ${masterId}`;
  await tx.$executeRaw`UPDATE Masters SET Estatus = 'EnBodega', PalletId = ${palletDestinoId} WHERE MasterId = ${masterId}`;
  const texto = porRegresar
    ? `Regresó sin usar de la remisión ${rdRows[0].Folio}: ${motivo}`
    : `Devolución de la remisión ${rdRows[0].Folio}: ${motivo}`;
  await tx.$executeRaw`
    INSERT INTO MovimientosBodega (PalletId, PalletOrigenId, MasterId, RemisionId, Tipo, PosicionOrigenId, PosicionDestinoId, Usuario, Motivo)
    VALUES (${palletDestinoId}, ${origenPalletId}, ${masterId}, ${remisionId}, 'DEVOLUCION', NULL, NULL, ${params.operador}, ${texto.slice(0, 200)})
  `;

  return {
    ok: true, Correlativo: etiqueta.Correlativo, RemisionFolio: rdRows[0].Folio, PalletDestino: dest[0].Codigo,
    PisoKg: piso.kg, PorRegresar: porRegresar,
  };
}

// POST /api/remisiones/:id/devolver-polin  { Codigo, Motivo }
//
// El polín entero no se lo llevaron: se quedó al piso de bodega (RS-0106, 28 oct 2026: Descongelado
// solo tomó el 21/25 y el 31/35 se quedó). Con Devolver master había que crear un polín de
// devolución y escanear las 80 cajas una por una; aquí se escanea la hoja del polín UNA vez y vuelve
// el MISMO polín, porque nunca salió —  su hoja sigue pegada y sus cajas son las mismas—.
//
// Toma solo los masters de ese polín que van en ESTA remisión. Sus líneas quedan Vigente = NULL
// (igual que Devolver master), los masters vuelven a EnBodega, el kardex gana una DEVOLUCION por
// caja y el polín, si se había despachado entero, vuelve a Cerrado sin posición para que bodega lo
// ubique. Sale del piso del área en la misma transacción, y se niega si el área ya lo trabajó.
//
// Mismo permiso y mismo plazo que anular y Devolver master: reversar una salida confirmada.
// Un polín que sigue en su posición del rack se rechaza: si parte de él se quedó arriba, lo que
// regresa son cajas sueltas y va por Devolver master a un polín de devolución.
export async function devolverPolin(
  tx: any,
  params: { remisionId: number; codigo: any; motivo: any; operador: string; esAdmin: boolean },
) {
  const codigo = String(params.codigo ?? "").trim().toUpperCase();
  if (!codigo) throw new ErrorNegocio(400, "Escanea el QR de la hoja del polín");
  const motivo = String(params.motivo ?? "").trim();
  if (!motivo) throw new ErrorNegocio(400, "El motivo de la devolución es requerido");

  const rem: any[] = await tx.$queryRaw`
    SELECT RemisionId, Folio, Estatus, ConfirmadaEn, BodegaDestino, AreaDestino
    FROM Remisiones WHERE RemisionId = ${params.remisionId} LIMIT 1 FOR UPDATE
  `;
  if (!rem.length) throw new ErrorNegocio(404, "Remisión no encontrada");
  const remision = rem[0];
  if (remision.Estatus === "Borrador") {
    throw new ErrorNegocio(400, `La remisión ${remision.Folio} sigue en borrador — quita el polín con "Quitar polín", regresa a bodega solo.`);
  }
  if (remision.Estatus !== "Confirmada") throw new ErrorNegocio(400, `La remisión ${remision.Folio} está anulada`);
  if (anulacionVencida(remision.ConfirmadaEn) && !params.esAdmin) {
    const dias = diasDesdeConfirmada(remision.ConfirmadaEn);
    throw new ErrorNegocio(403,
      `La remisión ${remision.Folio} se confirmó hace ${dias} días y el plazo para devolver producto de ahí es de ${DIAS_PARA_ANULAR}. ` +
      `Pasado ese plazo solo un administrador puede hacerlo.`);
  }

  const pal: any[] = await tx.$queryRaw`
    SELECT p.PalletId, p.Codigo, p.Estatus, p.PosicionId, pos.Codigo AS PosicionCodigo
    FROM Pallets p LEFT JOIN Posiciones pos ON pos.PosicionId = p.PosicionId
    WHERE p.Codigo = ${codigo} LIMIT 1 FOR UPDATE
  `;
  if (!pal.length) throw new ErrorNegocio(404, `QR no reconocido — no existe el polín ${codigo}`);
  const pallet = pal[0];
  const palletId = Number(pallet.PalletId);

  const masters: any[] = await tx.$queryRaw`
    SELECT m.MasterId, rd.PorRegresarEn FROM Masters m
    JOIN RemisionDetalle rd ON rd.MasterId = m.MasterId AND rd.RemisionId = ${params.remisionId} AND rd.Vigente = 1
    WHERE m.PalletId = ${palletId} AND m.Estatus = 'Salido'
    FOR UPDATE
  `;
  if (!masters.length) throw new ErrorNegocio(400, `El polín ${pallet.Codigo} no tiene cajas en la remisión ${remision.Folio}`);
  if (pallet.PosicionId != null) {
    throw new ErrorNegocio(400,
      `El polín ${pallet.Codigo} sigue ubicado en ${pallet.PosicionCodigo ?? "el rack"}: lo que regresa son cajas sueltas. ` +
      `Devuélvelas con Devolver master en un polín de devolución.`);
  }
  const ids = masters.map(m => Number(m.MasterId));
  const marcas = ids.map(() => "?").join(",");

  // Lo que el área dejó por regresar nunca entró a su piso: solo se descuenta lo demás.
  const piso = await descontarPiso(tx, params.remisionId, remision,
    masters.filter(m => m.PorRegresarEn == null).map(m => Number(m.MasterId)));

  await tx.$executeRawUnsafe(
    `UPDATE RemisionDetalle SET Vigente = NULL WHERE RemisionId = ? AND MasterId IN (${marcas})`, params.remisionId, ...ids);
  await tx.$executeRawUnsafe(`UPDATE Masters SET Estatus = 'EnBodega' WHERE MasterId IN (${marcas})`, ...ids);
  const texto = `Devolución de la remisión ${remision.Folio} (el polín no salió): ${motivo}`.slice(0, 200);
  await tx.$executeRawUnsafe(
    `INSERT INTO MovimientosBodega (PalletId, PalletOrigenId, MasterId, RemisionId, Tipo, PosicionOrigenId, PosicionDestinoId, Usuario, Motivo)
     VALUES ${ids.map(() => "(?, ?, ?, ?, 'DEVOLUCION', NULL, NULL, ?, ?)").join(", ")}`,
    ...ids.flatMap(id => [palletId, palletId, id, params.remisionId, params.operador, texto]));
  await tx.$executeRaw`UPDATE Pallets SET Estatus = 'Cerrado' WHERE PalletId = ${palletId} AND Estatus = 'Despachado'`;

  return { ok: true, PalletCodigo: pallet.Codigo, Masters: ids.length, Folio: remision.Folio, PisoKg: piso.kg };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Quitar master de una remisión CONFIRMADA (14 dic 2026)
// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Corrige una caja que no debió ir, sin anular todo el documento ni crear un polín de devolución: la
// caja vuelve a SU polín de origen (mismo número). Solo esa línea queda Vigente = NULL; la remisión
// sigue Confirmada con las demás. Si el polín se había despachado entero, vuelve a Cerrado SIN
// posición —la tarima no regresó al rack— y bodega lo ubica (mismo criterio que anular).
// Plazo (usuario, 14 dic 2026): Exportación solo el día en que se confirmó —el contenedor se carga
// ese día—; las demás, los mismos DIAS_PARA_ANULAR. Pasado el plazo, solo el administrador.
// Si el área ya trabajó ese producto, el piso no lo deja (descontarPiso).
// Una sola caja a la vez, a propósito: no hay "quitar polín" en una confirmada.
export function plazoQuitarVencido(r: { PideEmbarque: any; ConfirmadaHoy: any; ConfirmadaEn: any }): boolean {
  return Number(r.PideEmbarque) === 1 ? Number(r.ConfirmadaHoy) !== 1 : anulacionVencida(r.ConfirmadaEn);
}

export async function quitarMasterConfirmada(
  tx: any,
  params: { remisionId: number; detalleId: number; motivo: any; operador: string; esAdmin: boolean },
) {
  const motivo = String(params.motivo ?? "").trim();
  if (!motivo) throw new ErrorNegocio(400, "El motivo es requerido");

  const rem: any[] = await tx.$queryRaw`
    SELECT r.RemisionId, r.Folio, r.Estatus, r.ConfirmadaEn, r.BodegaDestino, r.AreaDestino,
           se.PideEmbarque, (DATE(r.ConfirmadaEn) = CURDATE()) AS ConfirmadaHoy
    FROM Remisiones r JOIN SerieRemision se ON r.Tipo = se.Tipo
    WHERE r.RemisionId = ${params.remisionId} LIMIT 1 FOR UPDATE
  `;
  if (!rem.length) throw new ErrorNegocio(404, "Remisión no encontrada");
  const remision = rem[0];
  if (remision.Estatus === "Borrador") throw new ErrorNegocio(400, `La remisión ${remision.Folio} sigue en borrador — usa Quitar normal.`);
  if (remision.Estatus !== "Confirmada") throw new ErrorNegocio(400, `La remisión ${remision.Folio} está anulada`);
  if (plazoQuitarVencido(remision) && !params.esAdmin) {
    throw new ErrorNegocio(403, Number(remision.PideEmbarque) === 1
      ? `La remisión ${remision.Folio} es de exportación y solo se le pueden quitar cajas el día en que se confirmó. Pasado ese día solo un administrador puede hacerlo.`
      : `La remisión ${remision.Folio} se confirmó hace ${diasDesdeConfirmada(remision.ConfirmadaEn)} días y el plazo para quitarle cajas es de ${DIAS_PARA_ANULAR}. Pasado ese plazo solo un administrador puede hacerlo.`);
  }

  const lin: any[] = await tx.$queryRaw`
    SELECT rd.DetalleId, rd.MasterId, rd.PorRegresarEn, m.PalletId, m.Estatus, p.Codigo AS PalletCodigo,
           p.Estatus AS PalletEstatus, e.Correlativo
    FROM RemisionDetalle rd
    JOIN Masters m ON m.MasterId = rd.MasterId
    JOIN Pallets p ON p.PalletId = m.PalletId
    LEFT JOIN EtiquetaImpresa e ON e.EtiquetaId = m.EtiquetaId
    WHERE rd.DetalleId = ${params.detalleId} AND rd.RemisionId = ${params.remisionId} AND rd.Vigente = 1
    LIMIT 1 FOR UPDATE
  `;
  if (!lin.length) throw new ErrorNegocio(404, "Esa caja ya no está en esta remisión");
  const linea = lin[0];
  if (linea.Estatus !== "Salido") throw new ErrorNegocio(400, "Esta caja no figura como salida de bodega — repórtalo antes de forzar nada");

  const [n]: any[] = await tx.$queryRaw`
    SELECT COUNT(*) AS n FROM RemisionDetalle WHERE RemisionId = ${params.remisionId} AND Vigente = 1`;
  if (Number(n.n) <= 1) {
    throw new ErrorNegocio(400, `Es la única caja de ${remision.Folio}: si no salió nada, anula la remisión.`);
  }

  const masterId = Number(linea.MasterId);
  const palletId = Number(linea.PalletId);
  // Primero el piso: si el área ya lo trabajó, se rechaza sin tocar bodega.
  const piso = linea.PorRegresarEn != null ? { kg: 0 } : await descontarPiso(tx, params.remisionId, remision, [masterId]);

  await tx.$executeRaw`UPDATE RemisionDetalle SET Vigente = NULL WHERE DetalleId = ${Number(linea.DetalleId)}`;
  await tx.$executeRaw`UPDATE Masters SET Estatus = 'EnBodega' WHERE MasterId = ${masterId}`;
  const texto = `Quitado de la remisión confirmada ${remision.Folio}: ${motivo}`.slice(0, 200);
  await tx.$executeRaw`
    INSERT INTO MovimientosBodega (PalletId, MasterId, RemisionId, Tipo, PosicionOrigenId, PosicionDestinoId, Usuario, Motivo)
    VALUES (${palletId}, ${masterId}, ${params.remisionId}, 'REVERSA_SALIDA', NULL, NULL, ${params.operador}, ${texto})
  `;
  const reabierto = Number(await tx.$executeRaw`
    UPDATE Pallets SET Estatus = 'Cerrado' WHERE PalletId = ${palletId} AND Estatus = 'Despachado'`) > 0;

  return {
    ok: true, Folio: remision.Folio, Correlativo: linea.Correlativo ?? null, PalletCodigo: linea.PalletCodigo,
    PorUbicar: reabierto, PisoKg: piso.kg,
  };
}

router.post("/:id/quitar-master-confirmada", requireAuth, requirePerm("remisiones", "anular"), async (req: AuthRequest, res: Response) => {
  try {
    const operador = getOperador(req);
    const respuesta = await prisma.$transaction(
      (tx) => quitarMasterConfirmada(tx, {
        remisionId: Number(req.params.id), detalleId: Number(req.body.DetalleId),
        motivo: req.body.Motivo, operador, esAdmin: req.user?.rol === "admin",
      }),
      { timeout: 30_000 },
    );
    res.json(respuesta);
  } catch (err: any) {
    if (err instanceof ErrorNegocio) { res.status(err.status).json({ error: err.message }); return; }
    res.status(500).json({ error: err.message });
  }
});

router.post("/devolver-master", requireAuth, requirePerm("remisiones", "anular"), async (req: AuthRequest, res: Response) => {
  try {
    const operador = getOperador(req);
    const respuesta = await prisma.$transaction(
      (tx) => devolverMaster(tx, {
        correlativo: req.body.Correlativo, palletDestinoId: Number(req.body.PalletDestinoId),
        motivo: req.body.Motivo, operador, esAdmin: req.user?.rol === "admin",
      }),
      { timeout: 30_000 },
    );
    res.json(respuesta);
  } catch (err: any) {
    if (err instanceof ErrorNegocio) { res.status(err.status).json({ error: err.message }); return; }
    res.status(500).json({ error: err.message });
  }
});

router.post("/:id/devolver-polin", requireAuth, requirePerm("remisiones", "anular"), async (req: AuthRequest, res: Response) => {
  try {
    const operador = getOperador(req);
    const respuesta = await prisma.$transaction(
      (tx) => devolverPolin(tx, {
        remisionId: Number(req.params.id), codigo: req.body.Codigo, motivo: req.body.Motivo,
        operador, esAdmin: req.user?.rol === "admin",
      }),
      { timeout: 60_000 },
    );
    res.json(respuesta);
  } catch (err: any) {
    if (err instanceof ErrorNegocio) { res.status(err.status).json({ error: err.message }); return; }
    res.status(500).json({ error: err.message });
  }
});

export default router;
