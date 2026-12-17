import { Router, Request, Response } from "express";
import jwt from "jsonwebtoken";
import prisma from "../lib/prisma.ts";
import { requireAuth, requirePerm } from "../middleware/auth.ts";

// Bodega física: posiciones en racks para pallets Cerrados (ver createBodegaFisica.ts para el
// modelo y las decisiones). La ocupación vive en Pallets.PosicionId (UNIQUE = candado real);
// MovimientosBodega es el kardex inmutable — aquí solo se insertan filas, nunca se tocan.
const router = Router();

// Mismo patrón que pallets.ts/etiquetaImpresa.ts: error de negocio lanzado dentro de la
// transacción, traducido a su status HTTP por el catch de la ruta.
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

// Cuadre = misma regla de referencia que usa pallets.ts (meta vs escaneado, no bloquea nada).
function calcularCuadre(cantidadMaster: number | null, escaneados: number): string | null {
  if (cantidadMaster == null) return null;
  if (escaneados === cantidadMaster) return "Completo";
  return escaneados < cantidadMaster ? "Incompleto" : "Sobrante";
}

// GET /api/bodega-fisica/mapa — el plano completo en una sola llamada: catálogo de racks + las 640
// posiciones con su estado derivado (pallet que la ocupa, o bloqueo). El detalle del pallet ocupante
// (masters, pesos) NO viaja aquí — el frontend lo pide bajo demanda a GET /api/pallets/:id.
router.get("/mapa", requireAuth, requirePerm("bodega", "ver"), async (_req: Request, res: Response) => {
  try {
    const racks: any[] = await prisma.$queryRaw`
      SELECT RackId, Nombre, Niveles, PosicionesPorNivel, Orden FROM Racks WHERE Activo = 1 ORDER BY Orden ASC
    `;
    const posiciones: any[] = await prisma.$queryRaw`
      SELECT pos.PosicionId, pos.RackId, pos.Nivel, pos.Posicion, pos.Codigo,
             pos.Bloqueada, pos.MotivoBloqueo, pos.BloqueadaPor, pos.BloqueadaEn,
             p.PalletId, p.Codigo AS PalletCodigo,
             (SELECT mb.Fecha FROM MovimientosBodega mb
              WHERE mb.PalletId = p.PalletId AND mb.Tipo = 'INGRESO'
              ORDER BY mb.MovimientoId DESC LIMIT 1) AS UbicadoEn,
             (SELECT mb.Usuario FROM MovimientosBodega mb
              WHERE mb.PalletId = p.PalletId AND mb.Tipo = 'INGRESO'
              ORDER BY mb.MovimientoId DESC LIMIT 1) AS UbicadoPor
      FROM Posiciones pos
      LEFT JOIN Pallets p ON p.PosicionId = pos.PosicionId
      ORDER BY pos.RackId ASC, pos.Nivel ASC, pos.Posicion ASC
    `;
    res.json({
      Racks: racks.map(r => ({
        RackId: Number(r.RackId), Nombre: r.Nombre,
        Niveles: Number(r.Niveles), PosicionesPorNivel: Number(r.PosicionesPorNivel), Orden: Number(r.Orden),
      })),
      Posiciones: posiciones.map(r => ({
        PosicionId: Number(r.PosicionId), RackId: Number(r.RackId),
        Nivel: Number(r.Nivel), Posicion: Number(r.Posicion), Codigo: r.Codigo,
        Bloqueada: Number(r.Bloqueada) === 1, MotivoBloqueo: r.MotivoBloqueo,
        BloqueadaPor: r.BloqueadaPor, BloqueadaEn: r.BloqueadaEn,
        PalletId: r.PalletId == null ? null : Number(r.PalletId),
        PalletCodigo: r.PalletCodigo ?? null,
        UbicadoEn: r.UbicadoEn ?? null, UbicadoPor: r.UbicadoPor ?? null,
      })),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/bodega-fisica/racks/:rackId/contenido — qué lleva cada polín ubicado en UN rack: sus líneas
// de producto (clase, talla, lote, cliente) con masters y kilos, para pintar las casillas del rack con
// su contenido en vez de un cuadro de color. Va aparte de /mapa y por rack a propósito: el mismo resumen
// de los ~420 polines ubicados tardó de 0.2 a 9.6 s contra la base remota (14 dic 2026) y el mapa se
// refresca cada 20 s; un rack son 32 posiciones. Cuenta solo lo que sigue en bodega (lo despachado
// va aparte en Salidos), igual que el panel de la posición.
router.get("/racks/:rackId/contenido", requireAuth, requirePerm("bodega", "ver"), async (req: Request, res: Response) => {
  const rackId = Number(req.params.rackId);
  if (!Number.isInteger(rackId) || rackId <= 0) { res.status(400).json({ error: "Rack inválido" }); return; }
  try {
    // Primero se agrupa por polín y orden de etiquetado (pocas filas), y recién ahí se cruza con el
    // pedido: así no se arrastran los catálogos por cada master.
    const lineas: any[] = await prisma.$queryRaw`
      SELECT STRAIGHT_JOIN x.PalletId, oe.Lote, dp.Clase, pc.Descripcion AS Proceso, ta.Descripcion AS Talla,
             cli.RazonSocial AS Cliente, x.Masters,
             x.Masters * pr.PesoKG * pr.CajasXMaster AS PesoKg,
             x.Masters * pr.PesoLb * pr.CajasXMaster AS PesoLb
      FROM (
        SELECT m.PalletId, ei.OrdenId, COUNT(*) AS Masters
        FROM Posiciones pos
        JOIN Pallets p ON p.PosicionId = pos.PosicionId
        JOIN Masters m ON m.PalletId = p.PalletId AND m.Estatus = 'EnBodega'
        JOIN EtiquetaImpresa ei ON ei.EtiquetaId = m.EtiquetaId
        WHERE pos.RackId = ${rackId}
        GROUP BY m.PalletId, ei.OrdenId
      ) x
      JOIN OrdenEtiquetado oe ON oe.OrdenId = x.OrdenId
      JOIN DetallePedido dp ON dp.DetalleId = oe.DetalleId
      JOIN Presentacion pr ON pr.Codigo = dp.Presentacion
      JOIN Pedidos ped ON ped.CodigoPedido = dp.CodigoPedido
      LEFT JOIN Clase cl ON cl.Clase = dp.Clase
      LEFT JOIN Procesos pc ON pc.Proceso = cl.Proceso
      LEFT JOIN Tallas ta ON ta.Codigo = dp.Talla
      LEFT JOIN Clientes cli ON cli.Codigo = ped.CodigoCliente
    `;
    const salidos: any[] = await prisma.$queryRaw`
      SELECT p.PalletId, COUNT(*) AS n
      FROM Posiciones pos
      JOIN Pallets p ON p.PosicionId = pos.PosicionId
      JOIN Masters m ON m.PalletId = p.PalletId AND m.Estatus = 'Salido'
      WHERE pos.RackId = ${rackId}
      GROUP BY p.PalletId
    `;
    const salidosPor = new Map(salidos.map(s => [Number(s.PalletId), Number(s.n)]));

    // Varias órdenes de etiquetado pueden ser el mismo producto y lote: se juntan en una línea.
    const porPallet = new Map<number, any>();
    for (const l of lineas) {
      const palletId = Number(l.PalletId);
      let pal = porPallet.get(palletId);
      if (!pal) {
        pal = { PalletId: palletId, Masters: 0, PesoKg: 0, PesoLb: 0, Salidos: salidosPor.get(palletId) ?? 0, lineas: new Map() };
        porPallet.set(palletId, pal);
      }
      const masters = Number(l.Masters), kg = Number(l.PesoKg), lb = Number(l.PesoLb);
      pal.Masters += masters; pal.PesoKg += kg; pal.PesoLb += lb;
      const clave = `${l.Clase}|${l.Talla}|${l.Lote}|${l.Cliente}`;
      const lin = pal.lineas.get(clave);
      if (lin) { lin.Masters += masters; lin.PesoKg += kg; }
      else pal.lineas.set(clave, { Clase: l.Clase, Proceso: l.Proceso, Talla: l.Talla, Lote: l.Lote, Cliente: l.Cliente, Masters: masters, PesoKg: kg });
    }
    const r2 = (n: number) => Math.round(n * 100) / 100;
    res.json([...porPallet.values()].map(({ lineas: ls, ...pal }) => ({
      ...pal, PesoKg: r2(pal.PesoKg), PesoLb: r2(pal.PesoLb),
      Lineas: [...ls.values()].sort((a: any, b: any) => b.Masters - a.Masters).map((l: any) => ({ ...l, PesoKg: r2(l.PesoKg) })),
    })));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/bodega-fisica/buscador — para "Buscar producto en racks": todo lo que sigue en bodega en
// polines Cerrados (ubicados o por ubicar), una fila por polín × cliente × clase × talla × lote. Los
// filtros (cliente, clase, talla) se aplican en la pantalla: son ~2,000 filas y tardan 0.2–0.7 s
// (14 dic 2026), así que se piden una vez y no por cada cambio de filtro. La posición NO viaja aquí:
// la pantalla la toma de /mapa, que se refresca cada 20 s. Talla va por código (hay dos escalas con
// descripciones repetidas).
router.get("/buscador", requireAuth, requirePerm("bodega", "ver"), async (_req: Request, res: Response) => {
  try {
    const rows: any[] = await prisma.$queryRaw`
      SELECT STRAIGHT_JOIN x.PalletId, p.Codigo AS PalletCodigo, oe.Lote,
             dp.Clase, pc.Descripcion AS Proceso, dp.Talla AS CodigoTalla, ta.Descripcion AS Talla,
             ped.CodigoCliente, cli.RazonSocial AS Cliente,
             x.Masters, x.Masters * pr.PesoKG * pr.CajasXMaster AS PesoKg
      FROM (
        SELECT m.PalletId, ei.OrdenId, COUNT(*) AS Masters
        FROM Pallets p
        JOIN Masters m ON m.PalletId = p.PalletId AND m.Estatus = 'EnBodega'
        JOIN EtiquetaImpresa ei ON ei.EtiquetaId = m.EtiquetaId
        WHERE p.Estatus = 'Cerrado'
        GROUP BY m.PalletId, ei.OrdenId
      ) x
      JOIN Pallets p ON p.PalletId = x.PalletId
      JOIN OrdenEtiquetado oe ON oe.OrdenId = x.OrdenId
      JOIN DetallePedido dp ON dp.DetalleId = oe.DetalleId
      JOIN Presentacion pr ON pr.Codigo = dp.Presentacion
      JOIN Pedidos ped ON ped.CodigoPedido = dp.CodigoPedido
      LEFT JOIN Clase cl ON cl.Clase = dp.Clase
      LEFT JOIN Procesos pc ON pc.Proceso = cl.Proceso
      LEFT JOIN Tallas ta ON ta.Codigo = dp.Talla
      LEFT JOIN Clientes cli ON cli.Codigo = ped.CodigoCliente
    `;
    // Varias órdenes de etiquetado pueden ser la misma línea: se juntan.
    const filas = new Map<string, any>();
    for (const r of rows) {
      const clave = `${r.PalletId}|${r.CodigoCliente}|${r.Clase}|${r.CodigoTalla}|${r.Lote}`;
      const f = filas.get(clave);
      if (f) { f.Masters += Number(r.Masters); f.PesoKg += Number(r.PesoKg); continue; }
      filas.set(clave, {
        PalletId: Number(r.PalletId), PalletCodigo: r.PalletCodigo, Lote: r.Lote,
        CodigoCliente: String(r.CodigoCliente), Cliente: r.Cliente ?? String(r.CodigoCliente),
        Clase: r.Clase, Proceso: r.Proceso ?? null,
        CodigoTalla: String(r.CodigoTalla), Talla: r.Talla ?? String(r.CodigoTalla),
        Masters: Number(r.Masters), PesoKg: Number(r.PesoKg),
      });
    }
    res.json([...filas.values()].map(f => ({ ...f, PesoKg: Math.round(f.PesoKg * 100) / 100 })));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/bodega-fisica/pendientes — la cola de recepción: pallets Cerrados que todavía no tienen
// posición, con su contenido resumido (los agregados salen del mismo join Masters→…→Pedidos que ya
// usa pallets.ts, aquí colapsado por pallet). Orden: el cerrado hace más tiempo primero.
router.get("/pendientes", requireAuth, requirePerm("bodega", "ver"), async (_req: Request, res: Response) => {
  try {
    // Dias = desde su último cambio (cerrado o último movimiento, p. ej. bajado de un rack), contra
    // NOW() en SQL por la "Z" mentirosa de los DATETIME. Lo usa el aviso rojo de Ubicaciones, que
    // lista estos cerrados junto a los abiertos (usuario, 17 dic 2026: al cerrar uno "desaparecía").
    const rows: any[] = await prisma.$queryRaw`
      SELECT t.*, TIMESTAMPDIFF(DAY, t.UltimoCambio, NOW()) AS Dias
      FROM (
      SELECT p.PalletId, p.Codigo, p.CantidadMaster, p.CerradoPor, p.CerradoEn,
             GREATEST(COALESCE(p.CerradoEn, p.CreadoEn),
               COALESCE((SELECT MAX(mb.Fecha) FROM MovimientosBodega mb WHERE mb.PalletId = p.PalletId), p.CreadoEn)
             ) AS UltimoCambio,
             org.Descripcion AS DescripcionOrigen, bv.Nombre AS NombreBodegaVirtual,
             COUNT(m.MasterId) AS CantidadMasters,
             COALESCE(SUM(pr.PesoKG * pr.CajasXMaster), 0) AS PesoKg,
             COALESCE(SUM(pr.PesoLb * pr.CajasXMaster), 0) AS PesoLb,
             GROUP_CONCAT(DISTINCT oe.Lote ORDER BY oe.Lote SEPARATOR ', ') AS Lotes,
             GROUP_CONCAT(DISTINCT cli.RazonSocial ORDER BY cli.RazonSocial SEPARATOR ', ') AS Clientes,
             GROUP_CONCAT(DISTINCT CONCAT(pc.Descripcion, ' ', ta.Descripcion, ' ', pr.Descripcion) SEPARATOR ' · ') AS Productos
      FROM Pallets p
      LEFT JOIN Origen org ON p.Origen = org.Codigo
      LEFT JOIN BodegaVirtual bv ON p.BodegaVirtualCodigo = bv.Codigo
      LEFT JOIN Masters m ON m.PalletId = p.PalletId
      LEFT JOIN EtiquetaImpresa ei ON m.EtiquetaId = ei.EtiquetaId
      LEFT JOIN OrdenEtiquetado oe ON ei.OrdenId = oe.OrdenId
      LEFT JOIN DetallePedido dp ON oe.DetalleId = dp.DetalleId
      LEFT JOIN Clase cl ON dp.Clase = cl.Clase
      LEFT JOIN Procesos pc ON cl.Proceso = pc.Proceso
      LEFT JOIN Tallas ta ON dp.Talla = ta.Codigo
      LEFT JOIN Presentacion pr ON dp.Presentacion = pr.Codigo
      LEFT JOIN Pedidos ped ON dp.CodigoPedido = ped.CodigoPedido
      LEFT JOIN Clientes cli ON ped.CodigoCliente = cli.Codigo
      WHERE p.Estatus = 'Cerrado' AND p.PosicionId IS NULL
      GROUP BY p.PalletId, p.Codigo, p.CantidadMaster, p.CerradoPor, p.CerradoEn, p.CreadoEn, org.Descripcion, bv.Nombre
      ) t
      ORDER BY t.CerradoEn ASC
    `;
    res.json(rows.map(r => {
      const cantidadMaster = r.CantidadMaster == null ? null : Number(r.CantidadMaster);
      const cantidadMasters = Number(r.CantidadMasters);
      return {
        PalletId: Number(r.PalletId), Codigo: r.Codigo,
        CantidadMaster: cantidadMaster, CantidadMasters: cantidadMasters,
        Cuadre: calcularCuadre(cantidadMaster, cantidadMasters),
        PesoKg: Number(r.PesoKg), PesoLb: Number(r.PesoLb),
        Lotes: r.Lotes, Clientes: r.Clientes, Productos: r.Productos,
        DescripcionOrigen: r.DescripcionOrigen, NombreBodegaVirtual: r.NombreBodegaVirtual,
        CerradoPor: r.CerradoPor, CerradoEn: r.CerradoEn,
        UltimoCambio: r.UltimoCambio, Dias: r.Dias == null ? null : Number(r.Dias),
      };
    }));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/bodega-fisica/existencias — TODO lo que ya está escaneado (tiene Masters), esté o no
// posicionado: pallets Abiertos/Cerrados en su área (Túnel, Masterizado, etc.) Y pallets Cerrados ya
// ubicados en bodega física. Es la foto completa de "qué hay escaneado en la planta ahora mismo";
// Estatus + PosicionCodigo son la columna que separa ambos casos (ver duda del área: oe.AreaCodigo
// es el área de ORIGEN y no cambia al ubicar — Estatus/Posición es lo que sí distingue dónde está
// FÍSICAMENTE cada polín hoy). Una fila por Polín × línea de pedido, mismo grano que la hoja cruda
// del equipo de producción. Al no depender de PosicionId para incluir la fila (solo para calcular
// Estatus/Posición), el día que exista la salida por remisión esta vista se sigue actualizando sola.
router.get("/existencias", requireAuth, requirePerm("bodega", "ver"), async (_req: Request, res: Response) => {
  try {
    // STRAIGHT_JOIN desde los masters que siguen en bodega: MariaDB empezaba por Clientes y recorría
    // todos los masters de todos los clientes hacia atrás.
    const rows: any[] = await prisma.$queryRaw`
      SELECT STRAIGHT_JOIN ped.CodigoPedido AS Pedido, ped.Descripcion AS DescripcionPedido,
             cli.RazonSocial AS Cliente, sub.RazonSocial AS Subcliente,
             dp.Clase AS CodigoClase, pc.Descripcion AS Clase, dp.Talla AS CodigoTalla, ta.Descripcion AS Talla,
             p.PalletId, p.Codigo AS Polin, p.Estatus, pr.Descripcion AS Presentacion,
             oe.FechaProduccion, oe.Lote, oe.AreaCodigo, ar.Nombre AS NombreArea,
             p.PosicionId, pos.Codigo AS PosicionCodigo,
             COUNT(m.MasterId) AS Master,
             SUM(pr.CajasXMaster) AS Cajas,
             SUM(pr.PesoKG * pr.CajasXMaster) AS KilosBrutos,
             SUM(pr.PesoLb * pr.CajasXMaster) AS Libras
      FROM Masters m
      JOIN Pallets p ON p.PalletId = m.PalletId
      JOIN EtiquetaImpresa ei ON m.EtiquetaId = ei.EtiquetaId
      JOIN OrdenEtiquetado oe ON ei.OrdenId = oe.OrdenId
      JOIN DetallePedido dp ON oe.DetalleId = dp.DetalleId
      JOIN Clase cl ON dp.Clase = cl.Clase
      JOIN Procesos pc ON cl.Proceso = pc.Proceso
      JOIN Tallas ta ON dp.Talla = ta.Codigo
      JOIN Presentacion pr ON dp.Presentacion = pr.Codigo
      JOIN Pedidos ped ON dp.CodigoPedido = ped.CodigoPedido
      JOIN Clientes cli ON ped.CodigoCliente = cli.Codigo
      LEFT JOIN Subcliente sub ON ped.CodigoCliente = sub.CodigoCliente AND ped.CodigoSubcliente = sub.CodigoSubcliente
      LEFT JOIN Areas ar ON oe.AreaCodigo = ar.Codigo
      LEFT JOIN Posiciones pos ON p.PosicionId = pos.PosicionId
      WHERE m.Estatus = 'EnBodega'
      GROUP BY ped.CodigoPedido, ped.Descripcion, cli.RazonSocial, sub.RazonSocial, dp.Clase, pc.Descripcion, dp.Talla, ta.Descripcion,
               p.PalletId, p.Codigo, p.Estatus, pr.Descripcion, oe.FechaProduccion, oe.Lote, oe.AreaCodigo, ar.Nombre,
               p.PosicionId, pos.Codigo
      ORDER BY cli.RazonSocial ASC, oe.Lote ASC, p.Codigo ASC
    `;
    res.json(rows.map(r => ({
      Pedido: r.Pedido, DescripcionPedido: r.DescripcionPedido, Cliente: r.Cliente, Subcliente: r.Subcliente,
      CodigoClase: r.CodigoClase, Clase: r.Clase, CodigoTalla: String(r.CodigoTalla), Talla: r.Talla,
      PalletId: Number(r.PalletId), Polin: r.Polin, Estatus: r.Estatus, Presentacion: r.Presentacion,
      Fecha: r.FechaProduccion ? new Date(r.FechaProduccion).toISOString().slice(0, 10) : null,
      Lote: r.Lote, AreaCodigo: r.AreaCodigo, NombreArea: r.NombreArea,
      PosicionId: r.PosicionId == null ? null : Number(r.PosicionId), PosicionCodigo: r.PosicionCodigo ?? null,
      Master: Number(r.Master), Cajas: Number(r.Cajas),
      KilosBrutos: Number(r.KilosBrutos), Libras: Number(r.Libras),
    })));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/bodega-fisica/sueltos — producto en polines ABIERTOS, que por definición no tienen
// posición: existe y se puede despachar, pero el sistema no sabe dónde está y no sale en el mapa.
// Es legítimo mientras se arma el polín, pero NADIE está obligado a cerrarlo — de ahí este listado,
// para que un polín a medias no se quede meses ocupando espacio sin registrar.
//
// Los días se cuentan desde el ÚLTIMO CAMBIO del polín, no desde su creación: uno que sigue
// recibiendo o soltando cajas está vivo, no olvidado. Pallets no tiene columna de modificación, así
// que el último cambio es lo más reciente entre:
//   - su creación (CreadoEn),
//   - el último master escaneado en él (Masters.FechaIngreso — antes NO se tomaba en cuenta, y era
//     el cambio más común),
//   - cualquier movimiento del kardex donde sea destino O origen: traslado que entra o sale,
//     retiro de una caja, devolución.
// Cada subconsulta es por índice (fk_master_pallet; idx_movbodega_pallet; fk_movbodega_palletorigen)
// y corre una vez por polín abierto, no por master.
// Reabrir un polín cerrado no deja fecha en ningún lado, así que no cuenta como cambio.
async function consultarSueltos() {
    const rows: any[] = await prisma.$queryRaw`
      SELECT t.*, TIMESTAMPDIFF(DAY, t.UltimoCambio, NOW()) AS Dias
      FROM (
      -- STRAIGHT_JOIN desde los polines abiertos (unos pocos): MariaDB empezaba por Clientes y recorría
      -- todos los masters para quedarse con los de polines abiertos (~190 ms cada 20 s con el mapa abierto).
      SELECT STRAIGHT_JOIN p.PalletId, p.Codigo AS PalletCodigo, p.Estatus AS PalletEstatus,
             bv.Nombre AS NombreBodegaVirtual,
             COUNT(m.MasterId) AS Masters,
             COALESCE(SUM(pr.PesoKG * pr.CajasXMaster), 0) AS PesoKg,
             GREATEST(p.CreadoEn,
               COALESCE((SELECT MAX(mx.FechaIngreso) FROM Masters mx WHERE mx.PalletId = p.PalletId), p.CreadoEn),
               -- Destino y origen en dos subconsultas y no con OR en una: con el OR MariaDB no usaba
               -- ningún índice y recorría el kardex entero por cada polín abierto.
               COALESCE((SELECT MAX(mb.Fecha) FROM MovimientosBodega mb WHERE mb.PalletId = p.PalletId), p.CreadoEn),
               COALESCE((SELECT MAX(mb.Fecha) FROM MovimientosBodega mb WHERE mb.PalletOrigenId = p.PalletId), p.CreadoEn)
             ) AS UltimoCambio,
             GROUP_CONCAT(DISTINCT cli.RazonSocial ORDER BY cli.RazonSocial SEPARATOR ', ') AS Clientes,
             GROUP_CONCAT(DISTINCT ped.CodigoPedido ORDER BY ped.CodigoPedido SEPARATOR ', ') AS Pedidos,
             GROUP_CONCAT(DISTINCT CONCAT(pc.Descripcion, ' ', ta.Descripcion) SEPARATOR ' · ') AS Productos
      FROM Pallets p
      JOIN Masters m ON m.PalletId = p.PalletId
      JOIN EtiquetaImpresa ei ON m.EtiquetaId = ei.EtiquetaId
      JOIN OrdenEtiquetado oe ON ei.OrdenId = oe.OrdenId
      JOIN DetallePedido dp ON oe.DetalleId = dp.DetalleId
      JOIN Clase cl ON dp.Clase = cl.Clase
      JOIN Procesos pc ON cl.Proceso = pc.Proceso
      JOIN Tallas ta ON dp.Talla = ta.Codigo
      JOIN Presentacion pr ON dp.Presentacion = pr.Codigo
      JOIN Pedidos ped ON dp.CodigoPedido = ped.CodigoPedido
      JOIN Clientes cli ON ped.CodigoCliente = cli.Codigo
      LEFT JOIN BodegaVirtual bv ON p.BodegaVirtualCodigo = bv.Codigo
      WHERE p.Estatus = 'Abierto' AND m.Estatus = 'EnBodega'
      GROUP BY p.PalletId, p.Codigo, p.Estatus, bv.Nombre, p.CreadoEn
      ) t
      ORDER BY t.UltimoCambio ASC
    `;
    // Los días salen del SQL contra NOW() y no de Date.now() en JS: los DATETIME guardan hora de
    // Guatemala con una "Z" mentirosa, y restarlos contra el reloj UTC real le sumaba 6 horas a
    // cada polín: RP0039 salía con 6 días cuando llevaba 5 (feedback_fechas_backend_z_mentirosa).
    return rows.map(r => ({
      PalletId: Number(r.PalletId), PalletCodigo: r.PalletCodigo, PalletEstatus: r.PalletEstatus,
      NombreBodegaVirtual: r.NombreBodegaVirtual,
      Masters: Number(r.Masters), PesoKg: Number(r.PesoKg),
      UltimoCambio: r.UltimoCambio,
      Dias: r.Dias == null ? null : Number(r.Dias),
      Clientes: r.Clientes, Pedidos: r.Pedidos, Productos: r.Productos,
    }));
}

router.get("/sueltos", requireAuth, requirePerm("bodega", "ver"), async (_req: Request, res: Response) => {
  try {
    res.json(await consultarSueltos());
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/bodega-fisica/ubicar  { Codigo | PalletId, PosicionId }
// El paso 7 del flujo: asigna la posición y registra el INGRESO en el kardex, todo en una
// transacción. Acepta el Codigo tal como sale del QR de la hoja del pallet (o el PalletId si la
// pantalla ya lo tiene). La pantalla valida contra su mapa, pero la validación REAL es esta —
// el mapa del cliente puede estar viejo; el UNIQUE de Pallets.PosicionId es el candado final
// contra dos operarios confirmando la misma posición al mismo tiempo.
router.post("/ubicar", requireAuth, requirePerm("bodega", "escanear"), async (req: Request, res: Response) => {
  try {
    const posicionId = Number(req.body.PosicionId);
    if (!Number.isInteger(posicionId) || posicionId <= 0) {
      res.status(400).json({ error: "PosicionId inválido" });
      return;
    }
    const palletId = req.body.PalletId != null ? Number(req.body.PalletId) : null;
    const codigo = String(req.body.Codigo ?? "").trim().toUpperCase();
    if (palletId == null && !codigo) {
      res.status(400).json({ error: "Se requiere el Codigo escaneado o el PalletId" });
      return;
    }

    const operador = getOperador(req);
    let respuesta: any = null;
    await prisma.$transaction(async (tx) => {
      const palletRows: any[] = palletId != null
        ? await tx.$queryRaw`SELECT PalletId, Codigo, Estatus, PosicionId FROM Pallets WHERE PalletId = ${palletId} LIMIT 1 FOR UPDATE`
        : await tx.$queryRaw`SELECT PalletId, Codigo, Estatus, PosicionId FROM Pallets WHERE Codigo = ${codigo} LIMIT 1 FOR UPDATE`;
      if (!palletRows.length) throw new ErrorNegocio(404, "QR no reconocido — no corresponde a ningún pallet");
      const pallet = palletRows[0];
      if (pallet.Estatus === "Abierto") throw new ErrorNegocio(400, `El pallet ${pallet.Codigo} sigue abierto — ciérralo antes de ubicarlo en bodega`);
      if (pallet.Estatus !== "Cerrado") throw new ErrorNegocio(400, `El pallet ${pallet.Codigo} está ${String(pallet.Estatus).toLowerCase()} — no puede ubicarse`);
      if (pallet.PosicionId != null) {
        const actual: any[] = await tx.$queryRaw`SELECT Codigo FROM Posiciones WHERE PosicionId = ${Number(pallet.PosicionId)} LIMIT 1`;
        throw new ErrorNegocio(400, `El pallet ${pallet.Codigo} ya está ubicado en ${actual[0]?.Codigo ?? "otra posición"}`);
      }

      const posRows: any[] = await tx.$queryRaw`
        SELECT PosicionId, Codigo, Bloqueada, MotivoBloqueo FROM Posiciones WHERE PosicionId = ${posicionId} LIMIT 1 FOR UPDATE
      `;
      if (!posRows.length) throw new ErrorNegocio(404, "Posición no encontrada");
      const posicion = posRows[0];
      if (Number(posicion.Bloqueada) === 1) {
        throw new ErrorNegocio(400, `La posición ${posicion.Codigo} está bloqueada${posicion.MotivoBloqueo ? ` (${posicion.MotivoBloqueo})` : ""} — elige otra`);
      }
      const ocupante: any[] = await tx.$queryRaw`SELECT Codigo FROM Pallets WHERE PosicionId = ${posicionId} LIMIT 1 FOR UPDATE`;
      if (ocupante.length) {
        throw new ErrorNegocio(400, `La posición ${posicion.Codigo} ya está ocupada por el pallet ${ocupante[0].Codigo} — elige otra`);
      }

      await tx.$executeRaw`UPDATE Pallets SET PosicionId = ${posicionId} WHERE PalletId = ${Number(pallet.PalletId)}`;
      await tx.$executeRaw`
        INSERT INTO MovimientosBodega (PalletId, Tipo, PosicionOrigenId, PosicionDestinoId, Usuario)
        VALUES (${Number(pallet.PalletId)}, 'INGRESO', NULL, ${posicionId}, ${operador})
      `;
      respuesta = { ok: true, PalletId: Number(pallet.PalletId), PalletCodigo: pallet.Codigo, PosicionId: posicionId, PosicionCodigo: posicion.Codigo };
    }, { timeout: 30_000 });

    res.status(201).json(respuesta);
  } catch (err: any) {
    if (err instanceof ErrorNegocio) { res.status(err.status).json({ error: err.message }); return; }
    if (err.message?.includes("Duplicate")) { res.status(400).json({ error: "Esa posición acaba de ser ocupada por otro pallet — elige otra" }); return; }
    res.status(500).json({ error: err.message });
  }
});

// POST /api/bodega-fisica/desubicar  { PalletId, Motivo }
// La única puerta de escape del candado de posicionamiento (corrección administrativa): libera la
// posición dejando el movimiento en el kardex — nunca se borra historia. Tras esto el pallet vuelve
// a ser un "Cerrado sin posición" (reaparece en pendientes y ya puede reabrirse si hace falta).
router.post("/desubicar", requireAuth, requirePerm("bodega", "editar"), async (req: Request, res: Response) => {
  try {
    const palletId = Number(req.body.PalletId);
    const motivo = String(req.body.Motivo ?? "").trim();
    if (!Number.isInteger(palletId) || palletId <= 0) { res.status(400).json({ error: "PalletId inválido" }); return; }
    if (!motivo) { res.status(400).json({ error: "El motivo de la des-ubicación es requerido" }); return; }

    const operador = getOperador(req);
    let respuesta: any = null;
    await prisma.$transaction(async (tx) => {
      const rows: any[] = await tx.$queryRaw`
        SELECT p.PalletId, p.Codigo, p.PosicionId, po.Codigo AS PosicionCodigo
        FROM Pallets p LEFT JOIN Posiciones po ON p.PosicionId = po.PosicionId
        WHERE p.PalletId = ${palletId} LIMIT 1 FOR UPDATE
      `;
      if (!rows.length) throw new ErrorNegocio(404, "Pallet no encontrado");
      if (rows[0].PosicionId == null) throw new ErrorNegocio(400, `El pallet ${rows[0].Codigo} no está ubicado en ninguna posición`);

      await tx.$executeRaw`UPDATE Pallets SET PosicionId = NULL WHERE PalletId = ${palletId}`;
      await tx.$executeRaw`
        INSERT INTO MovimientosBodega (PalletId, Tipo, PosicionOrigenId, PosicionDestinoId, Usuario, Motivo)
        VALUES (${palletId}, 'DESUBICACION', ${Number(rows[0].PosicionId)}, NULL, ${operador}, ${motivo})
      `;
      respuesta = { ok: true, PalletCodigo: rows[0].Codigo, PosicionCodigo: rows[0].PosicionCodigo };
    }, { timeout: 30_000 });

    res.json(respuesta);
  } catch (err: any) {
    if (err instanceof ErrorNegocio) { res.status(err.status).json({ error: err.message }); return; }
    res.status(500).json({ error: err.message });
  }
});

// GET /api/bodega-fisica/movimientos?limit=30 — kardex reciente para el panel de historial.
router.get("/movimientos", requireAuth, requirePerm("bodega", "ver"), async (req: Request, res: Response) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 200);
    // STRAIGHT_JOIN: se leen los últimos movimientos por su llave y se detiene en `limit`. Sin él MariaDB
    // empezaba por Pallets, juntaba el kardex entero (49k) y ordenaba para quedarse con 12 (~300 ms cada
    // 20 s con el mapa abierto).
    const rows: any[] = await prisma.$queryRawUnsafe(`
      SELECT STRAIGHT_JOIN mb.MovimientoId, mb.Tipo, mb.Fecha, mb.Usuario, mb.Motivo,
             p.Codigo AS PalletCodigo, bv.Nombre AS NombreBodegaVirtual,
             poO.Codigo AS PosicionOrigen, poD.Codigo AS PosicionDestino,
             CONCAT('E', m.EtiquetaId) AS Correlativo, r.Folio AS RemisionFolio
      FROM MovimientosBodega mb
      JOIN Pallets p ON mb.PalletId = p.PalletId
      LEFT JOIN Masters m ON mb.MasterId = m.MasterId
      LEFT JOIN Remisiones r ON mb.RemisionId = r.RemisionId
      LEFT JOIN BodegaVirtual bv ON p.BodegaVirtualCodigo = bv.Codigo
      LEFT JOIN Posiciones poO ON mb.PosicionOrigenId = poO.PosicionId
      LEFT JOIN Posiciones poD ON mb.PosicionDestinoId = poD.PosicionId
      ORDER BY mb.MovimientoId DESC LIMIT ?
    `, limit);
    res.json(rows.map(r => ({ ...r, MovimientoId: Number(r.MovimientoId) })));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/bodega-fisica/posiciones/:id/bloquear  { Motivo }
// Solo posiciones libres: bloquear una ocupada no tiene sentido operativo (el pallet ya está ahí).
// La auditoría del bloqueo vive en las columnas de la posición (no en el kardex, que es por pallet).
router.post("/posiciones/:id/bloquear", requireAuth, requirePerm("bodega", "editar"), async (req: Request, res: Response) => {
  try {
    const posicionId = Number(req.params.id);
    const motivo = String(req.body.Motivo ?? "").trim();
    if (!motivo) { res.status(400).json({ error: "El motivo del bloqueo es requerido" }); return; }

    const operador = getOperador(req);
    await prisma.$transaction(async (tx) => {
      const rows: any[] = await tx.$queryRaw`
        SELECT PosicionId, Codigo, Bloqueada FROM Posiciones WHERE PosicionId = ${posicionId} LIMIT 1 FOR UPDATE
      `;
      if (!rows.length) throw new ErrorNegocio(404, "Posición no encontrada");
      if (Number(rows[0].Bloqueada) === 1) throw new ErrorNegocio(400, `La posición ${rows[0].Codigo} ya está bloqueada`);
      const ocupante: any[] = await tx.$queryRaw`SELECT Codigo FROM Pallets WHERE PosicionId = ${posicionId} LIMIT 1`;
      if (ocupante.length) throw new ErrorNegocio(400, `La posición ${rows[0].Codigo} está ocupada por el pallet ${ocupante[0].Codigo} — no se puede bloquear`);

      await tx.$executeRaw`
        UPDATE Posiciones SET Bloqueada = 1, MotivoBloqueo = ${motivo}, BloqueadaPor = ${operador}, BloqueadaEn = NOW()
        WHERE PosicionId = ${posicionId}
      `;
    }, { timeout: 30_000 });
    res.json({ ok: true });
  } catch (err: any) {
    if (err instanceof ErrorNegocio) { res.status(err.status).json({ error: err.message }); return; }
    res.status(500).json({ error: err.message });
  }
});

// POST /api/bodega-fisica/posiciones/:id/desbloquear — corrección puntual: limpia los datos del
// bloqueo en vez de conservar ciclos (mismo criterio que reabrir pallet / reactivar etiqueta).
router.post("/posiciones/:id/desbloquear", requireAuth, requirePerm("bodega", "editar"), async (req: Request, res: Response) => {
  try {
    const posicionId = Number(req.params.id);
    const rows: any[] = await prisma.$queryRaw`SELECT Codigo, Bloqueada FROM Posiciones WHERE PosicionId = ${posicionId} LIMIT 1`;
    if (!rows.length) { res.status(404).json({ error: "Posición no encontrada" }); return; }
    if (Number(rows[0].Bloqueada) !== 1) { res.status(400).json({ error: `La posición ${rows[0].Codigo} no está bloqueada` }); return; }

    await prisma.$executeRaw`
      UPDATE Posiciones SET Bloqueada = 0, MotivoBloqueo = NULL, BloqueadaPor = NULL, BloqueadaEn = NULL
      WHERE PosicionId = ${posicionId}
    `;
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
