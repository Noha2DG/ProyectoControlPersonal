import { Router, Request, Response } from "express";
import prisma from "../lib/prisma.ts";
import { requireAuth, requirePerm, requireAnyPerm, AuthRequest } from "../middleware/auth.ts";
import { nowGT, hoyGT } from "../lib/dateGT.ts";

const router = Router();

// GET /api/pedidos?cliente=10&tipoCliente=Exportacion
// `remisiones.ver` se agregó a la lista porque el formulario de remisión de exportación se arma A
// PARTIR de un pedido: sin esto, un usuario que solo despacha no podría ni ver la lista para elegir.
router.get("/", requireAuth, requireAnyPerm([["pedidos", "ver"], ["etiquetado", "ver"], ["remisiones", "ver"]]), async (req: Request, res: Response) => {
  try {
    const condiciones: string[] = [];
    const params: any[] = [];
    if (req.query.cliente) { condiciones.push("p.CodigoCliente = ?"); params.push(Number(req.query.cliente)); }
    // Filtra por el tipo del CLIENTE del pedido (Local/Exportacion) — así el selector de una
    // remisión de exportación no ofrece pedidos de clientes locales, que el backend rechazaría igual.
    if (req.query.tipoCliente === "Local" || req.query.tipoCliente === "Exportacion") {
      condiciones.push("c.Tipo = ?"); params.push(req.query.tipoCliente);
    }
    const where = condiciones.length ? `WHERE ${condiciones.join(" AND ")}` : "";
    const rows: any[] = await prisma.$queryRawUnsafe(`
      SELECT p.CodigoPedido, p.CodigoCliente, p.CodigoSubcliente, p.Descripcion, p.FechaInicio, p.Estatus, p.EsGeneral,
             DATE_FORMAT(p.FechaEntrega, '%Y-%m-%d') AS FechaEntrega, DATE_FORMAT(p.CreadoEn, '%Y-%m-%d %H:%i') AS CreadoEn, p.CreadoPor,
             c.RazonSocial AS NombreCliente, s.RazonSocial AS NombreSubcliente
      FROM Pedidos p
      JOIN Clientes c ON p.CodigoCliente = c.Codigo
      LEFT JOIN Subcliente s ON p.CodigoCliente = s.CodigoCliente AND p.CodigoSubcliente = s.CodigoSubcliente
      ${where} ORDER BY p.CodigoPedido DESC LIMIT 500
    `, ...params);
    res.json(rows.map(r => ({ ...r, CodigoCliente: Number(r.CodigoCliente), EsGeneral: Number(r.EsGeneral) === 1 })));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Fecha próxima de entrega (23 dic 2026): opcional; con ella la campana avisa los días que faltan y si
// el avance va atrasado. No puede ser anterior al inicio del pedido.
function fechaEntrega(body: any): string | null {
  const f = String(body.FechaEntrega ?? "").trim();
  if (!f) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f)) throw new Error("ENTREGA:La fecha de entrega no es válida");
  const ini = String(body.FechaInicio ?? "").slice(0, 10);
  if (ini && f < ini) throw new Error("ENTREGA:La fecha de entrega no puede ser anterior a la fecha de inicio");
  return f;
}

// POST /api/pedidos  { CodigoPedido, CodigoCliente, CodigoSubcliente, Descripcion, FechaInicio, FechaEntrega }
router.post("/", requireAuth, requirePerm("pedidos", "crear"), async (req: Request, res: Response) => {
  try {
    const { CodigoPedido, CodigoCliente, CodigoSubcliente, Descripcion, FechaInicio, EsGeneral } = req.body;
    if (!CodigoPedido || !CodigoCliente || !Descripcion) {
      res.status(400).json({ error: "CodigoPedido, CodigoCliente y Descripcion son requeridos" });
      return;
    }
    const entrega = fechaEntrega(req.body);
    // CreadoEn/CreadoPor: la campana avisa a todos de los pedidos nuevos.
    const creadoPor = (req as AuthRequest).user?.nombre ?? (req as AuthRequest).user?.username ?? "Sistema";
    await prisma.$executeRaw`
      INSERT INTO Pedidos (CodigoPedido, CodigoCliente, CodigoSubcliente, Descripcion, FechaInicio, EsGeneral, FechaEntrega, CreadoEn, CreadoPor)
      VALUES (${CodigoPedido}, ${Number(CodigoCliente)}, ${CodigoSubcliente || null}, ${Descripcion}, ${FechaInicio || null}, ${EsGeneral ? 1 : 0},
              ${entrega}, ${nowGT()}, ${creadoPor})
    `;
    res.status(201).json({ ok: true });
  } catch (err: any) {
    if (err.message?.startsWith("ENTREGA:")) res.status(400).json({ error: err.message.slice(8) });
    else if (err.message?.includes("Duplicate")) res.status(400).json({ error: "Ese código de pedido ya existe" });
    else if (err.message?.includes("foreign key")) res.status(400).json({ error: "Cliente o subcliente no existen" });
    else res.status(500).json({ error: err.message });
  }
});

// PUT /api/pedidos/:codigo
router.put("/:codigo", requireAuth, requirePerm("pedidos", "editar"), async (req: Request, res: Response) => {
  try {
    const { Descripcion, FechaInicio, Estatus, EsGeneral } = req.body;
    const entrega = fechaEntrega(req.body);

    const actuales: any[] = await prisma.$queryRaw`
      SELECT EsGeneral FROM Pedidos WHERE CodigoPedido = ${req.params.codigo} LIMIT 1
    `;
    if (!actuales.length) { res.status(404).json({ error: "Pedido no encontrado" }); return; }
    const esGeneralActual = Number(actuales[0].EsGeneral) === 1;
    const esGeneralNuevo = EsGeneral === undefined ? esGeneralActual : !!EsGeneral;

    // "Pedido general" se define al crear. Cambiarlo después reinterpretaría retroactivamente los
    // techos que ya se aplicaron a las capturas existentes: un pedido de cliente que pasa a general
    // perdería su límite, y uno general que pasa a cliente quedaría con techo 1 (el centinela de
    // CantidadCajas) y bloquearía todo lo ya declarado. Se permite corregir la casilla solo mientras
    // el pedido siga vacío — sin líneas no puede haber capturas (ver project_pedido_general_design).
    if (esGeneralNuevo !== esGeneralActual) {
      const lineas: any[] = await prisma.$queryRaw`
        SELECT COUNT(*) AS n FROM DetallePedido WHERE CodigoPedido = ${req.params.codigo}
      `;
      if (Number(lineas[0].n) > 0) {
        res.status(400).json({
          error: `No se puede cambiar "pedido general": este pedido ya tiene ${Number(lineas[0].n)} línea(s). Se define al crear el pedido.`,
        });
        return;
      }
    }

    await prisma.$executeRaw`
      UPDATE Pedidos SET Descripcion = ${Descripcion}, FechaInicio = ${FechaInicio || null},
        Estatus = ${Estatus || "Proceso"}, EsGeneral = ${esGeneralNuevo ? 1 : 0}, FechaEntrega = ${entrega}
      WHERE CodigoPedido = ${req.params.codigo}
    `;
    res.json({ ok: true });
  } catch (err: any) {
    if (err.message?.startsWith("ENTREGA:")) res.status(400).json({ error: err.message.slice(8) });
    else res.status(500).json({ error: err.message });
  }
});

// ── Notificaciones (campana del encabezado, 23 dic 2026) ─────────────────────────────────────────
// Las ve TODO usuario con sesión, sin permiso de pedidos: "para que todos lo puedan ver".
//   · Pedidos nuevos: creados en los últimos DIAS_NUEVO días (los de antes del 23 dic no tienen CreadoEn).
//   · Entregas: pedidos en Proceso, no generales, con fecha de entrega: días que faltan y avance contra
//     el que debería llevar. El avance es el de la pestaña Avance (GET /detalle-pedido/cuadre): kg en
//     bodega + kg cargado al cliente, contra kg pedidos, sin líneas anuladas. El esperado es lineal entre
//     el inicio del pedido (FechaInicio, o el día que se creó) y la entrega.
const DIAS_NUEVO = 7;
const TOLERANCIA_ATRASO = 5; // puntos de % de margen antes de marcarlo atrasado

const diasEntre = (a: string, b: string) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86_400_000);

router.get("/notificaciones", requireAuth, async (_req: Request, res: Response) => {
  try {
    const hoy = hoyGT();
    const nuevos: any[] = await prisma.$queryRawUnsafe(`
      SELECT p.CodigoPedido, p.Descripcion, c.RazonSocial AS Cliente, s.RazonSocial AS Subcliente,
             DATE_FORMAT(p.CreadoEn, '%Y-%m-%d %H:%i') AS CreadoEn, p.CreadoPor,
             DATE_FORMAT(p.FechaEntrega, '%Y-%m-%d') AS FechaEntrega
        FROM Pedidos p
        JOIN Clientes c ON c.Codigo = p.CodigoCliente
        LEFT JOIN Subcliente s ON s.CodigoCliente = p.CodigoCliente AND s.CodigoSubcliente = p.CodigoSubcliente
       WHERE p.CreadoEn >= DATE_SUB(?, INTERVAL ? DAY)
       ORDER BY p.CreadoEn DESC`, hoy, DIAS_NUEVO);

    const conEntrega: any[] = await prisma.$queryRawUnsafe(`
      SELECT p.CodigoPedido, p.Descripcion, c.RazonSocial AS Cliente,
             DATE_FORMAT(p.FechaEntrega, '%Y-%m-%d') AS FechaEntrega,
             DATE_FORMAT(COALESCE(p.FechaInicio, p.CreadoEn), '%Y-%m-%d') AS Inicio
        FROM Pedidos p JOIN Clientes c ON c.Codigo = p.CodigoCliente
       WHERE p.Estatus = 'Proceso' AND p.EsGeneral = 0 AND p.FechaEntrega IS NOT NULL
       ORDER BY p.FechaEntrega`);

    // Avance de esos pedidos en una sola consulta (misma cuenta que /detalle-pedido/cuadre).
    const avance = new Map<string, { objetivo: number; hecho: number }>();
    if (conEntrega.length) {
      const codigos = conEntrega.map(p => p.CodigoPedido);
      const ph = codigos.map(() => "?").join(",");
      const filas: any[] = await prisma.$queryRawUnsafe(`
        SELECT dp.CodigoPedido,
               SUM(CASE WHEN dp.EsGranel = 1 THEN 0 ELSE dp.KgPedido END) AS ObjetivoKg,
               SUM((COALESCE(f.enBodega, 0) + COALESCE(f.cargado, 0)) * pr.PesoKG * pr.CajasXMaster) AS HechoKg
          FROM DetallePedido dp
          JOIN Presentacion pr ON pr.Codigo = dp.Presentacion
          LEFT JOIN (
            SELECT oe.DetalleId,
                   SUM(CASE WHEN m.Estatus = 'EnBodega' THEN 1 ELSE 0 END) AS enBodega,
                   SUM(CASE WHEN m.Estatus = 'Salido' AND sv.Destino = 'Cliente' THEN 1 ELSE 0 END) AS cargado
              FROM Masters m
              JOIN EtiquetaImpresa ei ON ei.EtiquetaId = m.EtiquetaId
              JOIN OrdenEtiquetado oe ON oe.OrdenId = ei.OrdenId
              LEFT JOIN RemisionDetalle rdv ON rdv.MasterId = m.MasterId AND rdv.Vigente = 1
              LEFT JOIN Remisiones rv ON rv.RemisionId = rdv.RemisionId AND rv.Estatus IN ('Borrador', 'Confirmada')
              LEFT JOIN SerieRemision sv ON sv.Tipo = rv.Tipo
             WHERE oe.DetalleId IN (SELECT DetalleId FROM DetallePedido WHERE CodigoPedido IN (${ph}) AND Anulada = 0)
             GROUP BY oe.DetalleId
          ) f ON f.DetalleId = dp.DetalleId
         WHERE dp.CodigoPedido IN (${ph}) AND dp.Anulada = 0
         GROUP BY dp.CodigoPedido`, ...codigos, ...codigos);
      for (const f of filas) avance.set(f.CodigoPedido, { objetivo: Number(f.ObjetivoKg || 0), hecho: Number(f.HechoKg || 0) });
    }

    const r1 = (n: number) => Math.round(n * 10) / 10;
    const entregas = conEntrega.map(p => {
      const a = avance.get(p.CodigoPedido) ?? { objetivo: 0, hecho: 0 };
      const pct = a.objetivo > 0 ? r1(a.hecho / a.objetivo * 100) : null;
      const faltan = diasEntre(hoy, p.FechaEntrega);
      // Sin fecha de inicio no hay contra qué medir el ritmo: solo se avisan los días que faltan.
      const total = p.Inicio ? diasEntre(p.Inicio, p.FechaEntrega) : null;
      const esperado = total == null ? null
        : total > 0 ? r1(Math.min(100, Math.max(0, diasEntre(p.Inicio, hoy) / total * 100))) : 100;
      const estado = pct != null && pct >= 100 ? "Completo"
        : faltan < 0 ? "Vencido"
        : pct != null && esperado != null && pct + TOLERANCIA_ATRASO < esperado ? "Atrasado"
        : "AlDia";
      return { CodigoPedido: p.CodigoPedido, Descripcion: p.Descripcion, Cliente: p.Cliente, FechaEntrega: p.FechaEntrega,
        DiasFaltan: faltan, AvancePct: pct, EsperadoPct: esperado, ObjetivoKg: r1(a.objetivo), HechoKg: r1(a.hecho), Estado: estado };
    });

    res.json({ Hoy: hoy, DiasNuevo: DIAS_NUEVO, Nuevos: nuevos, Entregas: entregas });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
