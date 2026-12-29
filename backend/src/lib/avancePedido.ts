import { objetivoDeLinea } from "./masters.ts";

// Masters EN BODEGA, CARGADOS y DESPACHADOS por línea de pedido: la cuenta del Avance (GET
// /detalle-pedido/cuadre), de la lista de Pedidos y de la campana de notificaciones (GET
// /pedidos/notificaciones). Todos tienen que dar lo mismo.
//
// · En bodega: por la ETIQUETA (master → etiqueta → orden → línea). Mientras no sale, el producto es
//   del pedido para el que se produjo.
// · Cargado (master Salido en una remisión vigente —borrador o confirmada— de una serie que va a
//   Cliente): cuenta para el pedido de la REMISIÓN, en su línea con el mismo Proceso + Talla +
//   Presentación (la llave UNIQUE de DetallePedido). Decisión del usuario, 29 dic 2026: en VL-0192 se
//   cargaron contra W052 100 masters con etiqueta del 202615 (mismo cliente y presentación, solo cambia
//   el control interno de pedidos) y el avance de W052 no los veía.
//   Excepción: si el pedido de la remisión es GENERAL (mostrador 2026001, exportación mixta 2026-100…)
//   o no tiene esa línea (o la tiene anulada), el master sigue contando para el pedido de su etiqueta,
//   como antes. Si no, un pedido general —que no tiene meta— les quitaría el avance a los exactos.
// · Despachado: lo cargado cuya remisión ya está CONFIRMADA (entregado). Con todas las líneas al 100 %
//   el pedido está "despachado completo" (usuario, 29 dic 2026). El pedido NO cambia de estatus solo:
//   sigue en Proceso hasta que alguien lo pase a Terminado, para no trabar una devolución o un cambio
//   de proforma de última hora.
//
// Solo es medición. Los candados (techo de escaneo, Agrupación) siguen contando por la etiqueta.
//
// Dos ramas con UNION: los masters con etiqueta de estos pedidos, y los cargados en remisiones de estos
// pedidos. Un master que cae en las dos sale igual en ambas y el UNION lo deja una sola vez. Al final
// se queda solo lo que va a una línea vigente de estos pedidos. Hay a lo sumo una remisión vigente por
// master (UNIQUE (MasterId, Vigente)): los LEFT JOIN no duplican.

type Db = { $queryRawUnsafe: (sql: string, ...values: any[]) => Promise<any> };

export type Despacho = { Folio: string; ConfirmadaEn: string };
export type FisicoLinea = {
  enBodega: number; cargado: number; despachado: number;
  ultimoDespacho: Despacho | null;   // la remisión confirmada más reciente que trae masters de la línea
};

export async function fisicoPorLinea(db: Db, codigos: string[]): Promise<Map<number, FisicoLinea>> {
  const mapa = new Map<number, FisicoLinea>();
  if (!codigos.length) return mapa;
  const ph = codigos.map(() => "?").join(",");
  const lineas = `SELECT DetalleId FROM DetallePedido WHERE CodigoPedido IN (${ph}) AND Anulada = 0`;
  const base = (filtro: string) => `
    SELECT m.MasterId,
           CASE WHEN m.Estatus = 'Salido' AND sv.Destino = 'Cliente'
                THEN COALESCE(dpr.DetalleId, oe.DetalleId) ELSE oe.DetalleId END AS Destino,
           CASE WHEN m.Estatus = 'EnBodega' THEN 1 ELSE 0 END AS EnBodega,
           CASE WHEN m.Estatus = 'Salido' AND sv.Destino = 'Cliente' THEN 1 ELSE 0 END AS Cargado,
           CASE WHEN m.Estatus = 'Salido' AND sv.Destino = 'Cliente' AND rv.Estatus = 'Confirmada'
                THEN rv.Folio END AS Folio,
           CASE WHEN m.Estatus = 'Salido' AND sv.Destino = 'Cliente' AND rv.Estatus = 'Confirmada'
                THEN DATE_FORMAT(rv.ConfirmadaEn, '%Y-%m-%d %H:%i') END AS ConfirmadaEn
      FROM Masters m
      JOIN EtiquetaImpresa ei ON ei.EtiquetaId = m.EtiquetaId
      JOIN OrdenEtiquetado oe ON oe.OrdenId = ei.OrdenId
      JOIN DetallePedido dpe ON dpe.DetalleId = oe.DetalleId
      LEFT JOIN RemisionDetalle rdv ON rdv.MasterId = m.MasterId AND rdv.Vigente = 1
      LEFT JOIN Remisiones rv ON rv.RemisionId = rdv.RemisionId AND rv.Estatus IN ('Borrador', 'Confirmada')
      LEFT JOIN SerieRemision sv ON sv.Tipo = rv.Tipo
      LEFT JOIN Pedidos pr ON pr.CodigoPedido = rv.CodigoPedido AND pr.EsGeneral = 0
      LEFT JOIN DetallePedido dpr ON dpr.CodigoPedido = pr.CodigoPedido AND dpr.Proceso = dpe.Proceso
                                 AND dpr.Talla = dpe.Talla AND dpr.Presentacion = dpe.Presentacion
                                 AND dpr.Anulada = 0
     WHERE ${filtro}`;

  // Una fila por (línea, remisión confirmada); lo que no está despachado sale con Folio NULL.
  const filas: any[] = await db.$queryRawUnsafe(`
    SELECT u.Destino AS DetalleId, u.Folio, MAX(u.ConfirmadaEn) AS ConfirmadaEn,
           SUM(u.EnBodega) AS enBodega, SUM(u.Cargado) AS cargado
      FROM (
        ${base(`oe.DetalleId IN (${lineas})`)}
        UNION
        ${base(`rdv.RemisionId IN (SELECT RemisionId FROM Remisiones
                                     WHERE CodigoPedido IN (${ph}) AND Estatus IN ('Borrador', 'Confirmada'))`)}
      ) u
     WHERE u.Destino IN (${lineas})
     GROUP BY u.Destino, u.Folio`, ...codigos, ...codigos, ...codigos);

  for (const f of filas) {
    const id = Number(f.DetalleId);
    const l = mapa.get(id) ?? { enBodega: 0, cargado: 0, despachado: 0, ultimoDespacho: null };
    l.enBodega += Number(f.enBodega);
    l.cargado += Number(f.cargado);
    if (f.Folio != null) {
      l.despachado += Number(f.cargado);
      if (!l.ultimoDespacho || String(f.ConfirmadaEn) > l.ultimoDespacho.ConfirmadaEn)
        l.ultimoDespacho = { Folio: String(f.Folio), ConfirmadaEn: String(f.ConfirmadaEn) };
    }
    mapa.set(id, l);
  }
  return mapa;
}

export type EstadoDespacho = {
  ObjetivoMaster: number;
  DespachadoMaster: number;   // sin pasarse de lo pedido en cada línea: lo que sobra en una no tapa a otra
  Completo: boolean;
  Despacho: Despacho | null;  // con Completo: la remisión confirmada que lo terminó (la más reciente)
};

// ¿Cada línea del pedido está al 100 % en remisiones CONFIRMADAS? Solo pedidos exactos: un general no
// tiene meta. Las líneas de granel y las anuladas no cuentan (no están en la proforma).
// `fisico`: el de fisicoPorLinea ya calculado para (al menos) estos pedidos, para no repetir la consulta.
export async function estadoDespacho(db: Db, codigos: string[], fisico?: Map<number, FisicoLinea>): Promise<Map<string, EstadoDespacho>> {
  const res = new Map<string, EstadoDespacho>();
  if (!codigos.length) return res;
  const ph = codigos.map(() => "?").join(",");
  // En paralelo: la app y la base están en servidores distintos y cada ida y vuelta cuesta ~130 ms.
  const [lineas, fis]: [any[], Map<number, FisicoLinea>] = await Promise.all([
    db.$queryRawUnsafe(`
      SELECT dp.DetalleId, dp.CodigoPedido, dp.EsGranel, dp.CantidadCajas, pr.CajasXMaster, p.EsGeneral
        FROM DetallePedido dp
        JOIN Presentacion pr ON pr.Codigo = dp.Presentacion
        JOIN Pedidos p ON p.CodigoPedido = dp.CodigoPedido
       WHERE dp.CodigoPedido IN (${ph}) AND dp.Anulada = 0 AND p.EsGeneral = 0`, ...codigos),
    fisico ? Promise.resolve(fisico) : fisicoPorLinea(db, codigos),
  ]);
  if (!lineas.length) return res;
  fisico = fis;
  const pendiente = new Map<string, boolean>();
  for (const l of lineas) {
    const objetivo = objetivoDeLinea(l);
    if (objetivo === null || objetivo <= 0) continue;
    const cod = String(l.CodigoPedido);
    const f = fisico.get(Number(l.DetalleId));
    const e = res.get(cod) ?? { ObjetivoMaster: 0, DespachadoMaster: 0, Completo: false, Despacho: null };
    const desp = f?.despachado ?? 0;
    e.ObjetivoMaster += objetivo;
    e.DespachadoMaster += Math.min(desp, objetivo);
    if (desp < objetivo) pendiente.set(cod, true);
    const u = f?.ultimoDespacho;
    if (u && (!e.Despacho || u.ConfirmadaEn > e.Despacho.ConfirmadaEn)) e.Despacho = u;
    res.set(cod, e);
  }
  for (const [cod, e] of res) {
    e.Completo = !pendiente.get(cod) && e.ObjetivoMaster > 0;
    if (!e.Completo) e.Despacho = null;
  }
  return res;
}
