import { Router, Response } from "express";
import prisma from "../lib/prisma.ts";
import { requireAuth, requirePerm, requireAdmin, AuthRequest } from "../middleware/auth.ts";
import { MASTER_SELECT, formatearMaster } from "../lib/masters.ts";
import { resolverEtiqueta } from "../lib/correlativo.ts";
import { cerrarPolinSiVacio, regresarDeAjuste, marcarEncontrado } from "../lib/inventario.ts";

// Inventario físico de bodega (diseño acordado con el usuario 14–16 dic 2026).
//
// Cómo se trabaja en planta: se BAJA un rack entero y los polines se cuentan abajo, en una estación
// (tablet con lector) en Bodega — Ubicaciones, modo "Contar". Dura semanas y la bodega no se detiene:
// remisiones, entradas y traslados siguen. Por eso no hay una foto global: CADA POLÍN se compara
// contra el sistema en el momento de terminar su conteo.
//
//   Iniciar      → padrón = todo polín Cerrado con producto en ese momento (en rack o sin posición).
//                  Lo que se cree después no se cuenta.
//   Completo     → un toque: el polín cuadra.
//   Incompleto   → caja por caja; cada lectura se guarda al instante (se retoma otro día). Al
//                  Terminar: faltantes = lo que el sistema tiene en el polín y nadie leyó; las cajas
//                  leídas que el sistema tenía en otro polín se pasan a este; las que estaban en
//                  Ajustes regresan.
//   Rack vacío   → (supervisor) los polines del padrón que el sistema aún tiene en ese rack y no
//                  pasaron por la estación sueltan su posición y quedan "Por localizar".
//   Mandar a     → (supervisor, permiso bodega.inventario) los faltantes pasan al polín AJ#### de
//   Ajustes        la bodega virtual AJUSTES con Masters.Estatus = 'EnAjuste'. Ya no se despachan;
//                  si aparecen, se escanean en cualquier polín y regresan solos.
//   Cerrar       → (solo admin) lo que no apareció pasa a Ajustes; queda el reporte.
//   Bajas        → (solo admin, inventario cerrado) lo que sigue en Ajustes se da de baja.
// Decisiones del usuario (16 dic): los despachos NO se bloquean, ni de polines en conteo (una caja que
// sale a medio conteo simplemente ya no se espera al terminar).
const router = Router();

export class ErrorNegocio extends Error {
  status: number;
  constructor(status: number, mensaje: string) { super(mensaje); this.status = status; }
}

const operadorDe = (req: AuthRequest) => req.user?.nombre ?? req.user?.username ?? "Sistema";
const n = (v: any) => (v == null ? null : Number(v));
const conv = (r: any) => JSON.parse(JSON.stringify(r, (_, v) => (typeof v === "bigint" ? Number(v) : v)));

function manejar(fn: (req: AuthRequest) => Promise<any>) {
  return async (req: AuthRequest, res: Response) => {
    try {
      res.json(await fn(req));
    } catch (err: any) {
      if (err instanceof ErrorNegocio) { res.status(err.status).json({ error: err.message }); return; }
      res.status(500).json({ error: err.message });
    }
  };
}

const enTx = <T>(fn: (tx: any) => Promise<T>) => prisma.$transaction(fn, { timeout: 120_000, maxWait: 15_000 });

async function abierto(tx: any, bloquear = false) {
  const rows: any[] = bloquear
    ? await tx.$queryRaw`SELECT * FROM InventarioFisico WHERE Estatus = 'Abierto' ORDER BY InventarioId DESC LIMIT 1 FOR UPDATE`
    : await tx.$queryRaw`SELECT * FROM InventarioFisico WHERE Estatus = 'Abierto' ORDER BY InventarioId DESC LIMIT 1`;
  return rows[0] ?? null;
}

async function exigirAbierto(tx: any) {
  const inv = await abierto(tx);
  if (!inv) throw new ErrorNegocio(400, "No hay un inventario físico abierto");
  return inv;
}

// El polín dentro del inventario abierto, bloqueado para la transacción.
async function polinDelInventario(tx: any, inventarioId: number, palletId: number) {
  const rows: any[] = await tx.$queryRaw`
    SELECT ip.*, p.Codigo, p.Estatus AS PalletEstatus, p.PosicionId, po.Codigo AS PosicionCodigo
    FROM InventarioPolin ip
    JOIN Pallets p ON p.PalletId = ip.PalletId
    LEFT JOIN Posiciones po ON po.PosicionId = p.PosicionId
    WHERE ip.InventarioId = ${inventarioId} AND ip.PalletId = ${palletId}
    FOR UPDATE
  `;
  if (!rows.length) throw new ErrorNegocio(404, "Este polín no está en el padrón del inventario");
  return rows[0];
}

// ─── Resumen del inventario abierto (o el último cerrado) ────────────────────────────────────────
export async function resumenActual(db: any) {
  const inv = await abierto(db);
  if (!inv) {
    const ult: any[] = await db.$queryRaw`
      SELECT f.InventarioId, f.IniciadoEn, f.CerradoEn, f.CerradoPor,
             (SELECT COUNT(*) FROM InventarioFaltante x WHERE x.InventarioId = f.InventarioId AND x.Estatus = 'EnAjuste') AS EnAjuste
      FROM InventarioFisico f WHERE f.Estatus = 'Cerrado' ORDER BY f.InventarioId DESC LIMIT 1`;
    return { Inventario: null, Ultimo: ult.length ? conv(ult[0]) : null };
  }
  const id = Number(inv.InventarioId);
  // En serie, no Promise.all: dentro de una transacción (la prueba revertida) van por una conexión.
  const porRack: any[] = await db.$queryRaw`
      SELECT ip.RackId,
             COUNT(*) AS Total,
             SUM(ip.Estatus = 'SinContar') AS SinContar,
             SUM(ip.Estatus = 'EnConteo') AS EnConteo,
             SUM(ip.Estatus = 'Contado') AS Contado,
             SUM(ip.Estatus = 'PorLocalizar') AS PorLocalizar,
             SUM(ip.MastersInicio) AS MastersInicio
      FROM InventarioPolin ip WHERE ip.InventarioId = ${id}
      GROUP BY ip.RackId`;
  const enConteo: any[] = await db.$queryRaw`
      SELECT ip.PalletId, p.Codigo, ip.ConteoIniciadoEn, ip.ConteoIniciadoPor,
             TIMESTAMPDIFF(MINUTE, ip.ConteoIniciadoEn, NOW()) AS Minutos,
             -- Igual que la estación: leídas de las que el sistema tiene hoy en el polín (las que se
             -- despacharon a medio conteo ya no cuentan ni arriba ni abajo).
             (SELECT COUNT(*) FROM InventarioLectura l JOIN Masters m ON m.MasterId = l.MasterId
              WHERE l.InventarioId = ip.InventarioId AND l.PalletId = ip.PalletId
                AND m.PalletId = ip.PalletId AND m.Estatus = 'EnBodega') AS Leidas,
             (SELECT COUNT(*) FROM Masters m WHERE m.PalletId = ip.PalletId AND m.Estatus = 'EnBodega') AS Sistema
      FROM InventarioPolin ip JOIN Pallets p ON p.PalletId = ip.PalletId
      WHERE ip.InventarioId = ${id} AND ip.Estatus = 'EnConteo'
      ORDER BY ip.ConteoIniciadoEn`;
  const revisar: any[] = await db.$queryRaw`
      SELECT ip.PalletId, p.Codigo, ip.NotaRevisar FROM InventarioPolin ip JOIN Pallets p ON p.PalletId = ip.PalletId
      WHERE ip.InventarioId = ${id} AND ip.Revisar = 1 ORDER BY p.Codigo`;
  const faltantes: any[] = await db.$queryRaw`
      SELECT Estatus, COUNT(*) AS n FROM InventarioFaltante WHERE InventarioId = ${id} GROUP BY Estatus`;
  const vaciados: any[] = await db.$queryRaw`
      SELECT RackId, VaciadoEn, VaciadoPor, PolinesPorLocalizar FROM InventarioRack WHERE InventarioId = ${id}`;
  const ajuste: any[] = inv.PalletAjusteId == null ? []
    : await db.$queryRaw`SELECT Codigo FROM Pallets WHERE PalletId = ${Number(inv.PalletAjusteId)}`;
  const porContar: any[] = await db.$queryRaw`
      SELECT PalletId FROM InventarioPolin WHERE InventarioId = ${id} AND Estatus IN ('SinContar', 'PorLocalizar')`;
  const vac = new Map(conv(vaciados).map((v: any) => [v.RackId, v]));
  const f: Record<string, number> = {};
  for (const r of conv(faltantes)) f[r.Estatus] = r.n;
  const racks = conv(porRack).map((r: any) => ({
    RackId: r.RackId, Total: r.Total, SinContar: Number(r.SinContar), EnConteo: Number(r.EnConteo),
    Contado: Number(r.Contado), PorLocalizar: Number(r.PorLocalizar), MastersInicio: Number(r.MastersInicio),
    Vaciado: vac.get(r.RackId) ?? null,
  }));
  const tot = racks.reduce((a: any, r: any) => {
    for (const k of ["Total", "SinContar", "EnConteo", "Contado", "PorLocalizar", "MastersInicio"]) a[k] += r[k];
    return a;
  }, { Total: 0, SinContar: 0, EnConteo: 0, Contado: 0, PorLocalizar: 0, MastersInicio: 0 });
  return {
    Inventario: {
      InventarioId: id, IniciadoEn: inv.IniciadoEn, IniciadoPor: inv.IniciadoPor,
      PalletAjusteCodigo: ajuste[0]?.Codigo ?? null,
    },
    Totales: tot,
    Racks: racks,
    EnConteo: conv(enConteo),
    Revisar: conv(revisar),
    Faltantes: { Pendiente: f.Pendiente ?? 0, EnAjuste: f.EnAjuste ?? 0, Encontrado: f.Encontrado ?? 0, Resuelto: f.Resuelto ?? 0 },
    PorContarIds: conv(porContar).map((r: any) => r.PalletId),
  };
}

router.get("/actual", requireAuth, requirePerm("bodega", "ver"), manejar(() => resumenActual(prisma)));

// ─── Iniciar: el padrón ──────────────────────────────────────────────────────────────────────────
export async function iniciar(tx: any, operador: string) {
  // FOR UPDATE sobre la tabla: dos supervisores tocando "Iniciar" a la vez no abren dos.
  await tx.$queryRaw`SELECT InventarioId FROM InventarioFisico FOR UPDATE`;
  if (await abierto(tx)) throw new ErrorNegocio(400, "Ya hay un inventario físico abierto");
  await tx.$executeRaw`INSERT INTO InventarioFisico (IniciadoPor) VALUES (${operador})`;
  const [{ id }]: any[] = conv(await tx.$queryRaw`SELECT LAST_INSERT_ID() AS id`);
  // Todo polín Cerrado con cajas en bodega: en rack o "sin posición" (decisión 16 dic). Los
  // abiertos de las áreas no entran.
  const polines = Number(await tx.$executeRaw`
    INSERT INTO InventarioPolin (InventarioId, PalletId, RackId, PosicionInicialId, MastersInicio)
    SELECT ${id}, p.PalletId, po.RackId, p.PosicionId, COUNT(*)
    FROM Pallets p
    JOIN Masters m ON m.PalletId = p.PalletId AND m.Estatus = 'EnBodega'
    LEFT JOIN Posiciones po ON po.PosicionId = p.PosicionId
    WHERE p.Estatus = 'Cerrado'
    GROUP BY p.PalletId, po.RackId, p.PosicionId
  `);
  return { ok: true, InventarioId: id, Polines: polines };
}
router.post("/iniciar", requireAuth, requirePerm("bodega", "inventario"),
  manejar((req) => enTx((tx) => iniciar(tx, operadorDe(req)))));

// ─── Polín en la estación: qué espera el sistema y qué se ha leído ───────────────────────────────
export async function detallePolin(db: any, inventarioId: number, palletId: number) {
  const pal: any[] = conv(await db.$queryRaw`
    SELECT p.PalletId, p.Codigo, p.Estatus, p.PosicionId, po.Codigo AS PosicionCodigo, bv.Nombre AS BodegaVirtual,
           ip.Estatus AS EstatusInventario, ip.RackId AS RackInicialId, r.Nombre AS RackInicial,
           poi.Codigo AS PosicionInicialCodigo, ip.MastersInicio, ip.ConteoIniciadoEn, ip.ConteoIniciadoPor,
           ip.ContadoEn, ip.ContadoPor, ip.Metodo, ip.MastersSistema, ip.MastersLeidos, ip.Faltantes,
           ip.Trasladados, ip.Revisar, ip.NotaRevisar, ip.PorLocalizarEn
    FROM Pallets p
    LEFT JOIN Posiciones po ON po.PosicionId = p.PosicionId
    LEFT JOIN BodegaVirtual bv ON bv.Codigo = p.BodegaVirtualCodigo
    LEFT JOIN InventarioPolin ip ON ip.PalletId = p.PalletId AND ip.InventarioId = ${inventarioId}
    LEFT JOIN Racks r ON r.RackId = ip.RackId
    LEFT JOIN Posiciones poi ON poi.PosicionId = ip.PosicionInicialId
    WHERE p.PalletId = ${palletId}`);
  if (!pal.length) throw new ErrorNegocio(404, "Polín no encontrado");
  const sistema = ((await db.$queryRawUnsafe(
    `${MASTER_SELECT} WHERE m.PalletId = ? AND m.Estatus = 'EnBodega' ORDER BY ei.Correlativo`, palletId)) as any[]).map(formatearMaster);
  const lecturas: any[] = conv(await db.$queryRaw`
    SELECT l.MasterId, l.LeidoEn, l.LeidoPor FROM InventarioLectura l
    WHERE l.InventarioId = ${inventarioId} AND l.PalletId = ${palletId} ORDER BY l.LecturaId DESC`);
  const detalle = new Map<number, any>();
  if (lecturas.length) {
    const ids = lecturas.map(l => Number(l.MasterId));
    const rows: any[] = await db.$queryRawUnsafe(`${MASTER_SELECT} WHERE m.MasterId IN (${ids.map(() => "?").join(",")})`, ...ids);
    for (const r of rows) detalle.set(Number(r.MasterId), formatearMaster(r));
  }
  const leidos = new Set(lecturas.map(l => Number(l.MasterId)));
  const enPadron = pal[0].EstatusInventario != null;

  // Cajas leídas que el sistema da por salidas: ¿se las llevaron DESPUÉS de leerlas (despacho normal
  // a medio conteo) o ya habían salido antes (están aquí y no deberían)?
  const salidaDeLeida = new Map<number, any>();
  if (lecturas.length) {
    const rows: any[] = conv(await db.$queryRaw`
      SELECT l.MasterId, r.Folio, mb.Usuario, mb.Fecha, (mb.Fecha > l.LeidoEn) AS DespuesDeLeer
      FROM InventarioLectura l
      JOIN Masters m ON m.MasterId = l.MasterId AND m.Estatus = 'Salido'
      JOIN MovimientosBodega mb ON mb.MovimientoId = (
        SELECT MAX(x.MovimientoId) FROM MovimientosBodega x WHERE x.MasterId = m.MasterId AND x.Tipo = 'SALIDA')
      LEFT JOIN Remisiones r ON r.RemisionId = mb.RemisionId
      WHERE l.InventarioId = ${inventarioId} AND l.PalletId = ${palletId}`);
    for (const r of rows) salidaDeLeida.set(Number(r.MasterId), r);
  }

  return {
    Pallet: pal[0],
    EnPadron: enPadron,
    Sistema: sistema.map(m => ({ ...resumenMaster(m), Leido: leidos.has(m.MasterId) })),
    // Un master cuya etiqueta no resuelve el join completo (no debería pasar) se omite del detalle.
    Lecturas: lecturas.filter(l => detalle.has(Number(l.MasterId))).map(l => {
      const m = detalle.get(Number(l.MasterId));
      const s = salidaDeLeida.get(Number(l.MasterId));
      return {
        ...resumenMaster(m), LeidoEn: l.LeidoEn, LeidoPor: l.LeidoPor,
        Tipo: s && Number(s.DespuesDeLeer) ? "SeLaLlevaron" : tipoLectura(m, palletId),
        Remision: s ? { Folio: s.Folio, Usuario: s.Usuario, Fecha: s.Fecha } : null,
      };
    }),
    Salidas: enPadron ? await salidasDelPolin(db, inventarioId, palletId, leidos) : [],
  };
}

// Lo que salió de este polín en remisiones desde que empezó el inventario, por remisión. Es lo que
// explica por qué el sistema ya no espera lo que dice la hoja impresa, o por qué bajó el número
// "/ N" a medio conteo (los despachos no se bloquean). DuranteConteo = después de empezar a contarlo.
async function salidasDelPolin(db: any, inventarioId: number, palletId: number, leidos: Set<number>) {
  const rows: any[] = conv(await db.$queryRaw`
    SELECT m.MasterId, ei.Correlativo, r.Folio, mb.Usuario, mb.Fecha,
           (ip.ConteoIniciadoEn IS NOT NULL AND mb.Fecha >= ip.ConteoIniciadoEn) AS DuranteConteo
    FROM Masters m
    JOIN EtiquetaImpresa ei ON ei.EtiquetaId = m.EtiquetaId
    JOIN MovimientosBodega mb ON mb.MovimientoId = (
      SELECT MAX(x.MovimientoId) FROM MovimientosBodega x WHERE x.MasterId = m.MasterId AND x.Tipo = 'SALIDA')
    JOIN InventarioFisico inv ON inv.InventarioId = ${inventarioId}
    JOIN InventarioPolin ip ON ip.InventarioId = inv.InventarioId AND ip.PalletId = m.PalletId
    LEFT JOIN Remisiones r ON r.RemisionId = mb.RemisionId
    WHERE m.PalletId = ${palletId} AND m.Estatus = 'Salido' AND mb.Fecha >= inv.IniciadoEn
    ORDER BY mb.MovimientoId`);
  const grupos = new Map<string, any>();
  for (const s of rows) {
    const k = s.Folio ?? "(sin remisión)";
    const g = grupos.get(k) ?? { Folio: s.Folio, Usuarios: [] as string[], Desde: s.Fecha, Hasta: s.Fecha,
                                 Cajas: 0, YaLeidas: 0, DuranteConteo: false, Correlativos: [] as string[] };
    g.Cajas++;
    if (String(s.Fecha) < String(g.Desde)) g.Desde = s.Fecha;
    if (String(s.Fecha) > String(g.Hasta)) g.Hasta = s.Fecha;
    g.Correlativos.push(s.Correlativo);
    if (leidos.has(Number(s.MasterId))) g.YaLeidas++;
    if (Number(s.DuranteConteo)) g.DuranteConteo = true;
    if (s.Usuario && !g.Usuarios.includes(s.Usuario)) g.Usuarios.push(s.Usuario);
    grupos.set(k, g);
  }
  return [...grupos.values()];
}

function resumenMaster(m: any) {
  return {
    MasterId: m.MasterId, Correlativo: m.Correlativo, Estatus: m.Estatus,
    PalletId: m.PalletId, PalletCodigo: m.PalletCodigo,
    Clase: m.Clase, Proceso: m.DescripcionProceso, Talla: m.DescripcionTalla, Lote: m.Lote,
    Cliente: m.NombreCliente, Presentacion: m.DescripcionPresentacion, PesoKg: m.PesoMasterKG,
  };
}

// De este polín / estaba en otro / estaba en Ajustes / el sistema dice que salió.
function tipoLectura(m: any, palletId: number) {
  if (m.Estatus === "EnAjuste" || m.Estatus === "Baja") return "Ajuste";
  if (m.Estatus === "Salido") return "Salido";
  return m.PalletId === palletId ? "Propia" : "OtroPolin";
}

export async function buscarPolin(db: any, texto: string, porId = false) {
  const inv = await exigirAbierto(db);
  const codigo = String(texto ?? "").trim().toUpperCase();
  const rows: any[] = porId
    ? await db.$queryRaw`SELECT PalletId, Codigo, Estatus, CreadoEn FROM Pallets WHERE PalletId = ${Number(codigo)}`
    : await db.$queryRaw`SELECT PalletId, Codigo, Estatus, CreadoEn FROM Pallets WHERE Codigo = ${codigo}`;
  if (!rows.length) throw new ErrorNegocio(404, `${codigo}: no es la hoja de ningún polín`);
  const d: any = await detallePolin(db, Number(inv.InventarioId), Number(rows[0].PalletId));
  if (!d.EnPadron) {
    const p = rows[0];
    d.Pallet.MotivoFuera = p.Estatus === "Abierto"
      ? "está abierto: los polines abiertos de las áreas no entran al inventario"
      : p.Estatus === "Cerrado"
        ? "es nuevo: no estaba cerrado en bodega cuando se inició el inventario, así que no se cuenta"
        : `está ${String(p.Estatus).toLowerCase()}: no tiene producto en bodega`;
  }
  return d;
}
router.get("/polin/:codigo", requireAuth, requirePerm("bodega", "ver"),
  manejar((req) => buscarPolin(prisma, String(req.params.codigo), /^\d+$/.test(String(req.params.codigo)) && req.query.porId === "1")));

// ─── Padrón de un rack (o "sin posición" con rackId = 0) para el panel del modo Contar ───────────
export async function padronDeRack(db: any, rackId: number) {
  const inv = await exigirAbierto(db);
  const invId = Number(inv.InventarioId);
  const rows: any[] = rackId > 0
    ? await db.$queryRaw`
        SELECT ip.PalletId, p.Codigo, ip.Estatus, ip.Metodo, ip.MastersInicio, ip.Faltantes, ip.Revisar,
               poi.Codigo AS PosicionInicial, poi.Nivel, poi.Posicion, po.Codigo AS PosicionActual
        FROM InventarioPolin ip JOIN Pallets p ON p.PalletId = ip.PalletId
        LEFT JOIN Posiciones poi ON poi.PosicionId = ip.PosicionInicialId
        LEFT JOIN Posiciones po ON po.PosicionId = p.PosicionId
        WHERE ip.InventarioId = ${invId} AND ip.RackId = ${rackId}
        ORDER BY poi.Nivel DESC, poi.Posicion DESC`
    : await db.$queryRaw`
        SELECT ip.PalletId, p.Codigo, ip.Estatus, ip.Metodo, ip.MastersInicio, ip.Faltantes, ip.Revisar,
               NULL AS PosicionInicial, NULL AS Nivel, NULL AS Posicion, po.Codigo AS PosicionActual
        FROM InventarioPolin ip JOIN Pallets p ON p.PalletId = ip.PalletId
        LEFT JOIN Posiciones po ON po.PosicionId = p.PosicionId
        WHERE ip.InventarioId = ${invId} AND ip.RackId IS NULL
        ORDER BY p.Codigo`;
  return conv(rows);
}
router.get("/rack/:rackId/padron", requireAuth, requirePerm("bodega", "ver"),
  manejar((req) => padronDeRack(prisma, Number(req.params.rackId))));

// ─── Completo: un toque ──────────────────────────────────────────────────────────────────────────
export async function marcarCompleto(tx: any, palletId: number, operador: string) {
  const inv = await exigirAbierto(tx);
  const ip = await polinDelInventario(tx, Number(inv.InventarioId), palletId);
  if (ip.Estatus === "Contado") throw new ErrorNegocio(400, `${ip.Codigo} ya se contó`);
  if (ip.Estatus === "EnConteo") {
    const [l]: any[] = await tx.$queryRaw`
      SELECT COUNT(*) AS n FROM InventarioLectura WHERE InventarioId = ${Number(inv.InventarioId)} AND PalletId = ${palletId}`;
    if (Number(l.n) > 0) throw new ErrorNegocio(400, `${ip.Codigo} ya tiene cajas leídas: termina el conteo caja por caja`);
  }
  const [s]: any[] = await tx.$queryRaw`SELECT COUNT(*) AS n FROM Masters WHERE PalletId = ${palletId} AND Estatus = 'EnBodega'`;
  await tx.$executeRaw`
    UPDATE InventarioPolin
    SET Estatus = 'Contado', Metodo = 'Completo', ContadoEn = NOW(), ContadoPor = ${operador},
        MastersSistema = ${Number(s.n)}, MastersLeidos = ${Number(s.n)}, Faltantes = 0, Trasladados = 0
    WHERE InventarioId = ${Number(inv.InventarioId)} AND PalletId = ${palletId}`;
  return Number(inv.InventarioId);
}
router.post("/polin/:id/completo", requireAuth, requirePerm("bodega", "escanear"), manejar(async (req) => {
  const palletId = Number(req.params.id);
  const invId = await enTx((tx) => marcarCompleto(tx, palletId, operadorDe(req)));
  return detallePolin(prisma, invId, palletId);
}));

// ─── Incompleto: empieza (o retoma) el conteo caja por caja ──────────────────────────────────────
export async function empezarConteo(tx: any, palletId: number, operador: string) {
  const inv = await exigirAbierto(tx);
  const ip = await polinDelInventario(tx, Number(inv.InventarioId), palletId);
  if (ip.Estatus === "Contado") throw new ErrorNegocio(400, `${ip.Codigo} ya se contó`);
  if (ip.Estatus !== "EnConteo") {
    await tx.$executeRaw`
      UPDATE InventarioPolin SET Estatus = 'EnConteo', ConteoIniciadoEn = NOW(), ConteoIniciadoPor = ${operador}
      WHERE InventarioId = ${Number(inv.InventarioId)} AND PalletId = ${palletId}`;
  }
  return Number(inv.InventarioId);
}
router.post("/polin/:id/contar", requireAuth, requirePerm("bodega", "escanear"), manejar(async (req) => {
  const palletId = Number(req.params.id);
  const invId = await enTx((tx) => empezarConteo(tx, palletId, operadorDe(req)));
  return detallePolin(prisma, invId, palletId);
}));

// ─── Leer una caja ───────────────────────────────────────────────────────────────────────────────
export async function leerCaja(tx: any, palletId: number, correlativo: any, operador: string) {
  const inv = await exigirAbierto(tx);
  const invId = Number(inv.InventarioId);
  const ip = await polinDelInventario(tx, invId, palletId);
  if (ip.Estatus !== "EnConteo") throw new ErrorNegocio(400, `${ip.Codigo} no está en conteo caja por caja`);

  const et = await resolverEtiqueta(tx, correlativo);
  if (!et) throw new ErrorNegocio(404, "QR no reconocido");
  const ms: any[] = await tx.$queryRaw`
    SELECT m.MasterId, m.Estatus, m.PalletId, ei.Estatus AS EtiquetaEstatus
    FROM Masters m JOIN EtiquetaImpresa ei ON ei.EtiquetaId = m.EtiquetaId
    WHERE m.EtiquetaId = ${et.EtiquetaId} FOR UPDATE`;
  if (!ms.length) {
    throw new ErrorNegocio(400,
      `${et.Correlativo} nunca entró a bodega (no está en ningún polín). Apártala: se ingresa escaneándola en un polín en Bodega — Pallets.`);
  }
  const masterId = Number(ms[0].MasterId);
  const ya: any[] = await tx.$queryRaw`
    SELECT 1 FROM InventarioLectura WHERE InventarioId = ${invId} AND PalletId = ${palletId} AND MasterId = ${masterId}`;
  if (ya.length) return { ok: true, Duplicada: true, Correlativo: et.Correlativo };

  // Si estaba leída en otro polín que sigue en conteo, la caja se movió físicamente: vale la
  // lectura de aquí.
  const otras: any[] = await tx.$queryRaw`
    SELECT l.PalletId, p.Codigo FROM InventarioLectura l
    JOIN InventarioPolin ip ON ip.InventarioId = l.InventarioId AND ip.PalletId = l.PalletId AND ip.Estatus = 'EnConteo'
    JOIN Pallets p ON p.PalletId = l.PalletId
    WHERE l.InventarioId = ${invId} AND l.MasterId = ${masterId} AND l.PalletId <> ${palletId}`;
  for (const o of otras) {
    await tx.$executeRaw`DELETE FROM InventarioLectura WHERE InventarioId = ${invId} AND PalletId = ${Number(o.PalletId)} AND MasterId = ${masterId}`;
  }
  await tx.$executeRaw`
    INSERT INTO InventarioLectura (InventarioId, PalletId, MasterId, LeidoPor) VALUES (${invId}, ${palletId}, ${masterId}, ${operador})`;
  const [m] = (await tx.$queryRawUnsafe(`${MASTER_SELECT} WHERE m.MasterId = ?`, masterId) as any[]).map(formatearMaster);
  if (!m) throw new ErrorNegocio(400, `${et.Correlativo}: su etiqueta no tiene pedido completo; repórtala`);
  const [c]: any[] = await tx.$queryRaw`
    SELECT COUNT(*) AS n FROM InventarioLectura WHERE InventarioId = ${invId} AND PalletId = ${palletId}`;
  let remision = null;
  if (m.Estatus === "Salido") {
    const [s]: any[] = conv(await tx.$queryRaw`
      SELECT r.Folio, mb.Usuario, mb.Fecha FROM MovimientosBodega mb
      LEFT JOIN Remisiones r ON r.RemisionId = mb.RemisionId
      WHERE mb.MasterId = ${masterId} AND mb.Tipo = 'SALIDA' ORDER BY mb.MovimientoId DESC LIMIT 1`);
    if (s) remision = { Folio: s.Folio, Usuario: s.Usuario, Fecha: s.Fecha };
  }
  return {
    ok: true, Lectura: { ...resumenMaster(m), Tipo: tipoLectura(m, palletId), Remision: remision }, Leidas: Number(c.n),
    QuitadaDe: otras.map(o => o.Codigo),
  };
}
router.post("/polin/:id/leer", requireAuth, requirePerm("bodega", "escanear"),
  manejar((req) => enTx((tx) => leerCaja(tx, Number(req.params.id), req.body?.Correlativo, operadorDe(req)))));

export async function quitarLectura(tx: any, palletId: number, masterId: number) {
  const inv = await exigirAbierto(tx);
  const ip = await polinDelInventario(tx, Number(inv.InventarioId), palletId);
  if (ip.Estatus !== "EnConteo") throw new ErrorNegocio(400, `${ip.Codigo} no está en conteo`);
  await tx.$executeRaw`
    DELETE FROM InventarioLectura WHERE InventarioId = ${Number(inv.InventarioId)} AND PalletId = ${palletId} AND MasterId = ${masterId}`;
  return { ok: true };
}
router.delete("/polin/:id/lectura/:masterId", requireAuth, requirePerm("bodega", "escanear"),
  manejar((req) => enTx((tx) => quitarLectura(tx, Number(req.params.id), Number(req.params.masterId)))));

// ─── Terminar el conteo caja por caja ────────────────────────────────────────────────────────────
// Compara contra el sistema AHORA: lo que salió en una remisión durante el conteo ya no se espera.
export async function terminarConteo(tx: any, palletId: number, operador: string) {
  const inv = await exigirAbierto(tx);
  const invId = Number(inv.InventarioId);
  const ip = await polinDelInventario(tx, invId, palletId);
  if (ip.Estatus !== "EnConteo") throw new ErrorNegocio(400, `${ip.Codigo} no está en conteo`);
  const etiqueta = `Inventario #${invId}`;

  const sistema: any[] = conv(await tx.$queryRaw`
    SELECT m.MasterId, ei.Correlativo FROM Masters m JOIN EtiquetaImpresa ei ON ei.EtiquetaId = m.EtiquetaId
    WHERE m.PalletId = ${palletId} AND m.Estatus = 'EnBodega' FOR UPDATE`);
  const lecturas: any[] = conv(await tx.$queryRaw`
    SELECT l.MasterId, m.PalletId, m.Estatus, ei.Correlativo, p.Codigo AS PalletCodigo, p.Estatus AS PalletEstatus,
           p.PosicionId, po.Codigo AS PosicionCodigo,
           (SELECT r.Folio FROM RemisionDetalle rd JOIN Remisiones r ON r.RemisionId = rd.RemisionId
             WHERE rd.MasterId = m.MasterId AND rd.Vigente = 1 LIMIT 1) AS RemisionFolio,
           EXISTS (SELECT 1 FROM MovimientosBodega x
                   WHERE x.MasterId = m.MasterId AND x.Tipo = 'SALIDA' AND x.Fecha > l.LeidoEn) AS SalioDespues
    FROM InventarioLectura l
    JOIN Masters m ON m.MasterId = l.MasterId
    JOIN EtiquetaImpresa ei ON ei.EtiquetaId = m.EtiquetaId
    JOIN Pallets p ON p.PalletId = m.PalletId
    LEFT JOIN Posiciones po ON po.PosicionId = p.PosicionId
    WHERE l.InventarioId = ${invId} AND l.PalletId = ${palletId}
    FOR UPDATE`);
  const leidos = new Set(lecturas.map(l => Number(l.MasterId)));

  const trasladados: string[] = [], regresados: string[] = [], salidos: string[] = [], comprometidos: string[] = [];
  const llevadas: string[] = [];
  const origenes = new Map<number, string>();
  for (const l of lecturas) {
    const masterId = Number(l.MasterId);
    if (l.Estatus === "Salido" && Number(l.SalioDespues)) {
      // Se leyó aquí y después se despachó: normal (los despachos no se detienen). Ya no está.
      llevadas.push(l.RemisionFolio ? `${l.Correlativo} (${l.RemisionFolio})` : l.Correlativo);
    } else if (l.Estatus === "EnAjuste" || l.Estatus === "Baja") {
      await regresarDeAjuste(tx, { masterId, palletOrigenId: Number(l.PalletId), palletDestinoId: palletId, operador,
        motivo: `${etiqueta}: apareció en el polín ${ip.Codigo}` });
      regresados.push(l.Correlativo);
    } else if (l.Estatus === "Salido") {
      // El sistema dice que salió y está aquí: no se toca, queda en el reporte para revisarlo.
      salidos.push(l.RemisionFolio ? `${l.Correlativo} (${l.RemisionFolio})` : l.Correlativo);
    } else if (Number(l.PalletId) !== palletId) {
      if (l.RemisionFolio) { comprometidos.push(`${l.Correlativo} (${l.RemisionFolio})`); continue; }
      await tx.$executeRaw`UPDATE Masters SET PalletId = ${palletId} WHERE MasterId = ${masterId}`;
      await tx.$executeRaw`
        INSERT INTO MovimientosBodega (PalletId, PalletOrigenId, MasterId, Tipo, PosicionOrigenId, PosicionDestinoId, Usuario, Motivo)
        VALUES (${palletId}, ${Number(l.PalletId)}, ${masterId}, 'TRASLADO', ${n(l.PosicionId)}, NULL, ${operador},
                ${`${etiqueta}: estaba en el polín ${l.PalletCodigo}, se contó en ${ip.Codigo}`.slice(0, 200)})`;
      await marcarEncontrado(tx, masterId, palletId, operador);
      trasladados.push(`${l.Correlativo} (de ${l.PalletCodigo})`);
      origenes.set(Number(l.PalletId), l.PalletCodigo);
    }
  }

  // El polín de donde vino una caja, si se había contado "Completo" de un toque, no podía estarlo.
  const revisar: string[] = [];
  for (const [origenId, codigo] of origenes) {
    const r = Number(await tx.$executeRaw`
      UPDATE InventarioPolin
      SET Revisar = 1, NotaRevisar = LEFT(CONCAT_WS(' · ', NotaRevisar, ${`una caja apareció en ${ip.Codigo}`}), 300)
      WHERE InventarioId = ${invId} AND PalletId = ${origenId} AND Estatus = 'Contado' AND Metodo = 'Completo'`);
    if (r) revisar.push(codigo);
  }
  const terminados: string[] = [];
  for (const [origenId, codigo] of origenes) {
    const est = await cerrarPolinSiVacio(tx, origenId);
    if (est) terminados.push(`${codigo} (${est.toLowerCase()})`);
  }

  // Faltantes: lo que el sistema tenía en este polín y nadie leyó. Un reconteo reemplaza los que
  // seguían pendientes de este polín.
  await tx.$executeRaw`
    DELETE FROM InventarioFaltante WHERE InventarioId = ${invId} AND PalletId = ${palletId} AND Estatus = 'Pendiente'`;
  const faltan = sistema.filter(m => !leidos.has(Number(m.MasterId)));
  for (const m of faltan) {
    await tx.$executeRaw`
      INSERT INTO InventarioFaltante (InventarioId, MasterId, PalletId, Estatus, DetectadoPor)
      VALUES (${invId}, ${Number(m.MasterId)}, ${palletId}, 'Pendiente', ${operador})
      ON DUPLICATE KEY UPDATE PalletId = VALUES(PalletId), Estatus = 'Pendiente', DetectadoEn = NOW(),
        DetectadoPor = VALUES(DetectadoPor), EncontradoEn = NULL, EncontradoPor = NULL, PalletEncontradoId = NULL, Nota = NULL`;
  }

  await tx.$executeRaw`
    UPDATE InventarioPolin
    SET Estatus = 'Contado', Metodo = 'PorCaja', ContadoEn = NOW(), ContadoPor = ${operador},
        MastersSistema = ${sistema.length}, MastersLeidos = ${lecturas.length - llevadas.length}, Faltantes = ${faltan.length},
        Trasladados = ${trasladados.length + regresados.length}
    WHERE InventarioId = ${invId} AND PalletId = ${palletId}`;

  return {
    InventarioId: invId,
    Faltantes: faltan.map(m => m.Correlativo), Trasladados: trasladados, Regresados: regresados,
    SalidosPresentes: salidos, SeLasLlevaron: llevadas, Comprometidos: comprometidos, Revisar: revisar,
    OrigenesTerminados: terminados,
  };
}
router.post("/polin/:id/terminar", requireAuth, requirePerm("bodega", "escanear"), manejar(async (req) => {
  const palletId = Number(req.params.id);
  const resumen = await enTx((tx) => terminarConteo(tx, palletId, operadorDe(req)));
  return { ...(await detallePolin(prisma, resumen.InventarioId, palletId)), Resultado: resumen };
}));

// ─── Volver a contar (supervisor) ────────────────────────────────────────────────────────────────
export async function recontar(tx: any, palletId: number, operador: string) {
  const inv = await exigirAbierto(tx);
  const invId = Number(inv.InventarioId);
  const ip = await polinDelInventario(tx, invId, palletId);
  if (ip.Estatus !== "Contado") throw new ErrorNegocio(400, `${ip.Codigo} no está contado`);
  await tx.$executeRaw`DELETE FROM InventarioLectura WHERE InventarioId = ${invId} AND PalletId = ${palletId}`;
  await tx.$executeRaw`
    UPDATE InventarioPolin
    SET Estatus = 'EnConteo', ConteoIniciadoEn = NOW(), ConteoIniciadoPor = ${operador}, ContadoEn = NULL, ContadoPor = NULL,
        Metodo = NULL, MastersSistema = NULL, MastersLeidos = NULL, Faltantes = NULL, Trasladados = NULL, Revisar = 0, NotaRevisar = NULL
    WHERE InventarioId = ${invId} AND PalletId = ${palletId}`;
  return invId;
}
router.post("/polin/:id/recontar", requireAuth, requirePerm("bodega", "inventario"), manejar(async (req) => {
  const palletId = Number(req.params.id);
  const invId = await enTx((tx) => recontar(tx, palletId, operadorDe(req)));
  return detallePolin(prisma, invId, palletId);
}));

// ─── Destino de un polín contado que tenía posición: se queda abajo / va a otra posición ─────────
// El contador lo hace con el permiso de escanear (no el de editar que exige des-ubicar en general):
// el polín ya está abajo físicamente, y solo aplica a polines contados de este inventario.
export async function bajarPolin(tx: any, palletId: number, destinoTxt: any, operador: string) {
  const inv = await exigirAbierto(tx);
  const ip = await polinDelInventario(tx, Number(inv.InventarioId), palletId);
  if (ip.Estatus !== "Contado") throw new ErrorNegocio(400, `${ip.Codigo} todavía no se ha contado`);
  if (ip.PosicionId == null) return { ok: true, PalletCodigo: ip.Codigo, PosicionCodigo: null };
  const destino = destinoTxt === "otra" ? "va a otra posición" : "se queda abajo";
  await tx.$executeRaw`UPDATE Pallets SET PosicionId = NULL WHERE PalletId = ${palletId}`;
  await tx.$executeRaw`
    INSERT INTO MovimientosBodega (PalletId, Tipo, PosicionOrigenId, PosicionDestinoId, Usuario, Motivo)
    VALUES (${palletId}, 'DESUBICACION', ${Number(ip.PosicionId)}, NULL, ${operador},
            ${`Inventario #${Number(inv.InventarioId)}: contado, ${destino}`})`;
  return { ok: true, PalletCodigo: ip.Codigo, PosicionCodigo: ip.PosicionCodigo };
}
router.post("/polin/:id/bajar", requireAuth, requirePerm("bodega", "escanear"),
  manejar((req) => enTx((tx) => bajarPolin(tx, Number(req.params.id), req.body?.Destino, operadorDe(req)))));

// ─── Rack vacío (supervisor) ─────────────────────────────────────────────────────────────────────
// Los polines del padrón que el sistema aún tiene en el rack y no pasaron por la estación.
async function porLocalizarDeRack(tx: any, invId: number, rackId: number) {
  return conv(await tx.$queryRaw`
    SELECT ip.PalletId, p.Codigo, po.Codigo AS PosicionCodigo, p.PosicionId, ip.Estatus,
           (SELECT COUNT(*) FROM Masters m WHERE m.PalletId = p.PalletId AND m.Estatus = 'EnBodega') AS Masters
    FROM InventarioPolin ip
    JOIN Pallets p ON p.PalletId = ip.PalletId
    JOIN Posiciones po ON po.PosicionId = p.PosicionId
    WHERE ip.InventarioId = ${invId} AND po.RackId = ${rackId} AND ip.Estatus = 'SinContar'
    ORDER BY po.Nivel DESC, po.Posicion DESC`) as any[];
}

export async function vistaRackVacio(db: any, rackId: number) {
  const inv = await exigirAbierto(db);
  const invId = Number(inv.InventarioId);
  const polines = await porLocalizarDeRack(db, invId, rackId);
  const otros: any[] = await db.$queryRaw`
      SELECT p.Codigo, po.Codigo AS PosicionCodigo, COALESCE(ip.Estatus, 'Nuevo') AS Estatus
      FROM Pallets p JOIN Posiciones po ON po.PosicionId = p.PosicionId
      LEFT JOIN InventarioPolin ip ON ip.PalletId = p.PalletId AND ip.InventarioId = ${invId}
      WHERE po.RackId = ${rackId} AND (ip.Estatus IS NULL OR ip.Estatus <> 'SinContar')
      ORDER BY po.Nivel DESC, po.Posicion DESC`;
  return { PorLocalizar: polines, SiguenEnRack: conv(otros) };
}
router.get("/rack/:rackId/vacio", requireAuth, requirePerm("bodega", "inventario"),
  manejar((req) => vistaRackVacio(prisma, Number(req.params.rackId))));

export async function marcarRackVacio(tx: any, rackId: number, operador: string) {
  const inv = await exigirAbierto(tx);
  const invId = Number(inv.InventarioId);
  const rk: any[] = await tx.$queryRaw`SELECT Nombre FROM Racks WHERE RackId = ${rackId}`;
  if (!rk.length) throw new ErrorNegocio(404, "Rack no encontrado");
  const polines = await porLocalizarDeRack(tx, invId, rackId);
  for (const p of polines) {
    await tx.$executeRaw`UPDATE Pallets SET PosicionId = NULL WHERE PalletId = ${p.PalletId} AND PosicionId = ${p.PosicionId}`;
    await tx.$executeRaw`
      INSERT INTO MovimientosBodega (PalletId, Tipo, PosicionOrigenId, PosicionDestinoId, Usuario, Motivo)
      VALUES (${p.PalletId}, 'DESUBICACION', ${p.PosicionId}, NULL, ${operador},
              ${`Inventario #${invId}: ${rk[0].Nombre} vacío, no pasó por la estación`})`;
    await tx.$executeRaw`
      UPDATE InventarioPolin SET Estatus = 'PorLocalizar', PorLocalizarEn = NOW(), PorLocalizarPor = ${operador}
      WHERE InventarioId = ${invId} AND PalletId = ${p.PalletId}`;
  }
  await tx.$executeRaw`
    INSERT INTO InventarioRack (InventarioId, RackId, VaciadoPor, PolinesPorLocalizar)
    VALUES (${invId}, ${rackId}, ${operador}, ${polines.length})
    ON DUPLICATE KEY UPDATE VaciadoEn = NOW(), VaciadoPor = VALUES(VaciadoPor),
      PolinesPorLocalizar = PolinesPorLocalizar + VALUES(PolinesPorLocalizar)`;
  return { ok: true, Rack: rk[0].Nombre, PorLocalizar: polines.map(p => p.Codigo) };
}
router.post("/rack/:rackId/vacio", requireAuth, requirePerm("bodega", "inventario"),
  manejar((req) => enTx((tx) => marcarRackVacio(tx, Number(req.params.rackId), operadorDe(req)))));

// ─── Diferencias y Ajustes ───────────────────────────────────────────────────────────────────────
export async function listaFaltantes(db: any, invId: number) {
  const rows: any[] = conv(await db.$queryRaw`
    SELECT f.MasterId, f.Estatus, f.DetectadoEn, f.DetectadoPor, f.AjustadoEn, f.AjustadoPor, f.EncontradoEn,
           f.EncontradoPor, f.BajaEn, f.BajaPor, f.Nota, p.Codigo AS PolinFalto, pe.Codigo AS PolinEncontrado
    FROM InventarioFaltante f
    JOIN Pallets p ON p.PalletId = f.PalletId
    LEFT JOIN Pallets pe ON pe.PalletId = f.PalletEncontradoId
    WHERE f.InventarioId = ${invId}
    ORDER BY p.Codigo, f.MasterId`);
  if (!rows.length) return [];
  const ids = rows.map(r => Number(r.MasterId));
  const det = new Map<number, any>();
  for (const r of (await db.$queryRawUnsafe(`${MASTER_SELECT} WHERE m.MasterId IN (${ids.map(() => "?").join(",")})`, ...ids)) as any[]) {
    const m = formatearMaster(r);
    det.set(m.MasterId, resumenMaster(m));
  }
  return rows.map(r => ({ ...det.get(Number(r.MasterId)), ...r }));
}

router.get("/diferencias", requireAuth, requirePerm("bodega", "ver"), manejar(async (req) => {
  const invId = req.query.id ? Number(req.query.id) : Number((await exigirAbierto(prisma)).InventarioId);
  return { InventarioId: invId, Faltantes: await listaFaltantes(prisma, invId) };
}));

// El polín AJ del inventario, creado la primera vez que hace falta.
async function polinAjuste(tx: any, inv: any, operador: string): Promise<{ PalletId: number; Codigo: string }> {
  if (inv.PalletAjusteId != null) {
    const r: any[] = await tx.$queryRaw`SELECT PalletId, Codigo FROM Pallets WHERE PalletId = ${Number(inv.PalletAjusteId)}`;
    return { PalletId: Number(r[0].PalletId), Codigo: r[0].Codigo };
  }
  await tx.$executeRaw`UPDATE BodegaVirtual SET UltimoSecuencial = UltimoSecuencial + 1 WHERE Codigo = 'AJUSTES'`;
  const [bv]: any[] = await tx.$queryRaw`SELECT Letra, UltimoSecuencial FROM BodegaVirtual WHERE Codigo = 'AJUSTES'`;
  if (!bv) throw new ErrorNegocio(500, "Falta la bodega virtual AJUSTES (scripts/createInventarioFisico.ts)");
  const codigo = String(bv.Letra) + String(Number(bv.UltimoSecuencial)).padStart(4, "0");
  // Estatus propio 'Ajuste': fuera de "por ubicar", del mapa y de cualquier remisión.
  await tx.$executeRaw`
    INSERT INTO Pallets (Codigo, Estatus, BodegaVirtualCodigo, Motivo, CreadoPor, CerradoPor, CerradoEn)
    VALUES (${codigo}, 'Ajuste', 'AJUSTES', ${`Faltantes del inventario físico #${Number(inv.InventarioId)}`}, ${operador}, ${operador}, NOW())`;
  const [{ id }]: any[] = conv(await tx.$queryRaw`SELECT LAST_INSERT_ID() AS id`);
  await tx.$executeRaw`UPDATE InventarioFisico SET PalletAjusteId = ${id} WHERE InventarioId = ${Number(inv.InventarioId)}`;
  return { PalletId: id, Codigo: codigo };
}

// Pasa a Ajustes los faltantes pendientes que siguen en bodega en el polín donde faltaron. Los que
// ya no (salieron en una remisión o se movieron de polín) se dan por resueltos: existen.
async function mandarAAjustes(tx: any, inv: any, operador: string) {
  const invId = Number(inv.InventarioId);
  const pend: any[] = conv(await tx.$queryRaw`
    SELECT f.MasterId, f.PalletId, m.PalletId AS PalletActual, m.Estatus, p.Codigo AS PolinFalto, p.PosicionId,
           pa.Codigo AS PolinActual
    FROM InventarioFaltante f
    JOIN Masters m ON m.MasterId = f.MasterId
    JOIN Pallets p ON p.PalletId = f.PalletId
    JOIN Pallets pa ON pa.PalletId = m.PalletId
    WHERE f.InventarioId = ${invId} AND f.Estatus = 'Pendiente'
    FOR UPDATE`);
  const mover = pend.filter(f => f.Estatus === "EnBodega" && Number(f.PalletActual) === Number(f.PalletId));
  const resueltos = pend.length - mover.length;
  if (resueltos) {
    await tx.$executeRaw`
      UPDATE InventarioFaltante f
      JOIN Masters m ON m.MasterId = f.MasterId
      JOIN Pallets pa ON pa.PalletId = m.PalletId
      SET f.Estatus = 'Resuelto',
          f.Nota = IF(m.Estatus = 'Salido', 'Salió en una remisión después del conteo', CONCAT('Se movió al polín ', pa.Codigo))
      WHERE f.InventarioId = ${invId} AND f.Estatus = 'Pendiente'
        AND NOT (m.Estatus = 'EnBodega' AND m.PalletId = f.PalletId)`;
  }
  // Por lotes, no caja por caja: al cerrar pueden ser polines enteros que no aparecieron.
  const origenes = new Map<number, string>();
  let aj: { PalletId: number; Codigo: string } | null = null;
  for (let i = 0; i < mover.length; i += 500) {
    const lote = mover.slice(i, i + 500);
    aj ??= await polinAjuste(tx, inv, operador);
    const ids = lote.map(f => Number(f.MasterId));
    const marcas = ids.map(() => "?").join(",");
    await tx.$executeRawUnsafe(`UPDATE Masters SET Estatus = 'EnAjuste', PalletId = ? WHERE MasterId IN (${marcas})`, aj.PalletId, ...ids);
    await tx.$executeRawUnsafe(
      `INSERT INTO MovimientosBodega (PalletId, PalletOrigenId, MasterId, Tipo, PosicionOrigenId, PosicionDestinoId, Usuario, Motivo)
       VALUES ${lote.map(() => "(?, ?, ?, 'AJUSTE', ?, NULL, ?, ?)").join(", ")}`,
      ...lote.flatMap(f => [aj!.PalletId, Number(f.PalletId), Number(f.MasterId), n(f.PosicionId), operador,
                            `Inventario #${invId}: faltó en el polín ${f.PolinFalto}`.slice(0, 200)]));
    await tx.$executeRawUnsafe(
      `UPDATE InventarioFaltante SET Estatus = 'EnAjuste', AjustadoEn = NOW(), AjustadoPor = ?
       WHERE InventarioId = ? AND MasterId IN (${marcas})`, operador, invId, ...ids);
    for (const f of lote) origenes.set(Number(f.PalletId), f.PolinFalto);
  }
  const ajustados = mover.length;
  const terminados: string[] = [];
  for (const [id, codigo] of origenes) {
    const est = await cerrarPolinSiVacio(tx, id);
    if (est) terminados.push(`${codigo} (${est.toLowerCase()})`);
  }
  return { Ajustados: ajustados, Resueltos: resueltos, PolinAjuste: aj?.Codigo ?? null, PolinesTerminados: terminados };
}

export async function ajustesDelDia(tx: any, operador: string) {
  const inv = await abierto(tx, true);
  if (!inv) throw new ErrorNegocio(400, "No hay un inventario físico abierto");
  return { ok: true, ...(await mandarAAjustes(tx, inv, operador)) };
}
router.post("/ajustes", requireAuth, requirePerm("bodega", "inventario"),
  manejar((req) => enTx((tx) => ajustesDelDia(tx, operadorDe(req)))));

// ─── Cerrar (solo admin) ─────────────────────────────────────────────────────────────────────────
export async function vistaCierre(db: any) {
  const inv = await exigirAbierto(db);
  const invId = Number(inv.InventarioId);
  const rows: any[] = conv(await db.$queryRaw`
    SELECT ip.Estatus, COUNT(*) AS Polines,
           SUM((SELECT COUNT(*) FROM Masters m WHERE m.PalletId = ip.PalletId AND m.Estatus = 'EnBodega')) AS Masters
    FROM InventarioPolin ip WHERE ip.InventarioId = ${invId} GROUP BY ip.Estatus`);
  const [f]: any[] = conv(await db.$queryRaw`
    SELECT COUNT(*) AS n FROM InventarioFaltante WHERE InventarioId = ${invId} AND Estatus = 'Pendiente'`);
  const por: Record<string, any> = {};
  for (const r of rows) por[r.Estatus] = { Polines: r.Polines, Masters: Number(r.Masters ?? 0) };
  return { InventarioId: invId, PorEstatus: por, FaltantesPendientes: f.n };
}
router.get("/cierre", requireAuth, requireAdmin, manejar(() => vistaCierre(prisma)));

export async function cerrarInventario(tx: any, operador: string) {
  const inv = await abierto(tx, true);
  if (!inv) throw new ErrorNegocio(400, "No hay un inventario físico abierto");
  const invId = Number(inv.InventarioId);
  const [c]: any[] = conv(await tx.$queryRaw`
    SELECT COUNT(*) AS n FROM InventarioPolin WHERE InventarioId = ${invId} AND Estatus = 'EnConteo'`);
  if (c.n > 0) throw new ErrorNegocio(400, `Hay ${c.n} polín(es) a medio contar: termínalos antes de cerrar`);

  // Lo que nunca pasó por la estación no apareció: sus cajas son faltantes.
  const noVistos = Number(await tx.$executeRaw`
    UPDATE InventarioPolin SET Estatus = 'PorLocalizar', PorLocalizarEn = COALESCE(PorLocalizarEn, NOW()),
      PorLocalizarPor = COALESCE(PorLocalizarPor, ${operador})
    WHERE InventarioId = ${invId} AND Estatus IN ('SinContar', 'PorLocalizar')`);
  await tx.$executeRaw`
    INSERT INTO InventarioFaltante (InventarioId, MasterId, PalletId, Estatus, DetectadoPor, Nota)
    SELECT ${invId}, m.MasterId, m.PalletId, 'Pendiente', ${operador}, 'El polín no apareció en el inventario'
    FROM InventarioPolin ip JOIN Masters m ON m.PalletId = ip.PalletId AND m.Estatus = 'EnBodega'
    WHERE ip.InventarioId = ${invId} AND ip.Estatus = 'PorLocalizar'
    ON DUPLICATE KEY UPDATE PalletId = VALUES(PalletId), Estatus = 'Pendiente', Nota = VALUES(Nota)`;
  const r = await mandarAAjustes(tx, inv, operador);
  await tx.$executeRaw`
    UPDATE InventarioFisico SET Estatus = 'Cerrado', CerradoEn = NOW(), CerradoPor = ${operador} WHERE InventarioId = ${invId}`;
  return { ok: true, InventarioId: invId, NoAparecieron: noVistos, ...r };
}
router.post("/cerrar", requireAuth, requireAdmin, manejar((req) => enTx((tx) => cerrarInventario(tx, operadorDe(req)))));

// ─── Bajas definitivas (solo admin, inventario cerrado) ──────────────────────────────────────────
export async function darBajas(tx: any, invId: number, motivoTxt: any, operador: string) {
  const motivo = String(motivoTxt ?? "").trim();
  if (!motivo) throw new ErrorNegocio(400, "El motivo de la baja es requerido");
  {
    const inv: any[] = await tx.$queryRaw`SELECT * FROM InventarioFisico WHERE InventarioId = ${invId} FOR UPDATE`;
    if (!inv.length) throw new ErrorNegocio(404, "Inventario no encontrado");
    if (inv[0].Estatus !== "Cerrado") throw new ErrorNegocio(400, "Las bajas se dan con el inventario cerrado");
    const ms: any[] = conv(await tx.$queryRaw`
      SELECT f.MasterId, m.PalletId FROM InventarioFaltante f JOIN Masters m ON m.MasterId = f.MasterId
      WHERE f.InventarioId = ${invId} AND f.Estatus = 'EnAjuste' AND m.Estatus = 'EnAjuste'
      FOR UPDATE`);
    for (const m of ms) {
      await tx.$executeRaw`UPDATE Masters SET Estatus = 'Baja' WHERE MasterId = ${m.MasterId}`;
      await tx.$executeRaw`
        INSERT INTO MovimientosBodega (PalletId, MasterId, Tipo, Usuario, Motivo)
        VALUES (${m.PalletId}, ${m.MasterId}, 'BAJA', ${operador}, ${`Inventario #${invId}: ${motivo}`.slice(0, 200)})`;
      await tx.$executeRaw`
        UPDATE InventarioFaltante SET Estatus = 'Baja', BajaEn = NOW(), BajaPor = ${operador}
        WHERE InventarioId = ${invId} AND MasterId = ${m.MasterId}`;
    }
    return { ok: true, Bajas: ms.length };
  }
}
router.post("/:id/bajas", requireAuth, requireAdmin,
  manejar((req) => enTx((tx) => darBajas(tx, Number(req.params.id), req.body?.Motivo, operadorDe(req)))));

// ─── Reporte (abierto o cerrado) ─────────────────────────────────────────────────────────────────
export async function reporte(db: any, invId: number) {
  const inv: any[] = conv(await db.$queryRaw`SELECT * FROM InventarioFisico WHERE InventarioId = ${invId}`);
  if (!inv.length) throw new ErrorNegocio(404, "Inventario no encontrado");
  const polines: any[] = conv(await db.$queryRaw`
    SELECT p.Codigo, ip.Estatus, r.Nombre AS RackInicial, poi.Codigo AS PosicionInicial, po.Codigo AS PosicionActual,
           ip.MastersInicio, ip.Metodo, ip.MastersSistema, ip.MastersLeidos, ip.Faltantes, ip.Trasladados,
           ip.ContadoEn, ip.ContadoPor, ip.Revisar, ip.NotaRevisar, ip.PorLocalizarEn
    FROM InventarioPolin ip
    JOIN Pallets p ON p.PalletId = ip.PalletId
    LEFT JOIN Racks r ON r.RackId = ip.RackId
    LEFT JOIN Posiciones poi ON poi.PosicionId = ip.PosicionInicialId
    LEFT JOIN Posiciones po ON po.PosicionId = p.PosicionId
    WHERE ip.InventarioId = ${invId}
    ORDER BY r.Orden IS NULL, r.Orden, poi.Nivel DESC, poi.Posicion DESC, p.Codigo`);
  return { Inventario: inv[0], Polines: polines, Faltantes: await listaFaltantes(db, invId) };
}
router.get("/:id/reporte", requireAuth, requirePerm("bodega", "ver"), manejar((req) => reporte(prisma, Number(req.params.id))));

export default router;
