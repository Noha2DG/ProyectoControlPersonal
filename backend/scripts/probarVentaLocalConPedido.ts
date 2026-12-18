// Prueba de Venta Local con pedido (18 dic 2026). Corre contra la BASE REAL pero SIN dejar nada: todo
// va dentro de una transacción que al final SIEMPRE se revierte. Ver feedback_probar_con_transaccion_revertida.
// Los rechazos se prueban antes de cualquier escritura (MariaDB no deja SAVEPOINT por el protocolo de Prisma).
//
//   npx tsx scripts/probarVentaLocalConPedido.ts
import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { resolverDestino, esMixtaPara, agregarMaster, PEDIDOS_MOSTRADOR } from "../src/routes/remisiones.ts";

const p = new PrismaClient();
const ROLLBACK = "__ROLLBACK_PRUEBA__";
let ok = 0, fallos = 0;
const check = (n: string, c: boolean, d = "") => { if (c) { ok++; console.log(`  OK    ${n}`); } else { fallos++; console.log(`  FALLA ${n} ${d}`); } };

async function main() {
  try {
    await p.$transaction(async (tx: any) => {
      const q = (sql: string, ...a: any[]) => tx.$queryRawUnsafe(sql, ...a) as Promise<any[]>;
      const x = (sql: string, ...a: any[]) => tx.$executeRawUnsafe(sql, ...a);
      async function esperarError(n: string, fn: () => Promise<any>, texto: string) {
        try { await fn(); check(n, false, "(no lanzó error)"); }
        catch (e: any) { if (e.message === ROLLBACK) throw e; check(n, String(e.message).includes(texto), `→ "${e.message}"`); }
      }
      // Un master en bodega, libre, de un pedido dado.
      const masterDe = async (pedido: string, distintoDe?: string) => (await q(`
        SELECT ei.Correlativo, dp.CodigoPedido FROM Masters m
        JOIN EtiquetaImpresa ei ON ei.EtiquetaId = m.EtiquetaId JOIN OrdenEtiquetado oe ON oe.OrdenId = ei.OrdenId
        JOIN DetallePedido dp ON dp.DetalleId = oe.DetalleId
        WHERE m.Estatus = 'EnBodega' AND ${distintoDe ? "dp.CodigoPedido <> ?" : "dp.CodigoPedido = ?"}
          AND NOT EXISTS (SELECT 1 FROM RemisionDetalle rd WHERE rd.MasterId = m.MasterId AND rd.Vigente = 1)
        LIMIT 1`, distintoDe ?? pedido))[0];
      const crear = async (folio: string, pedido: string, mixta: boolean, cliente: number, sub: string | null) => {
        await x(`INSERT INTO Remisiones (Folio, Tipo, Fecha, CodigoCliente, CodigoSubcliente, CodigoPedido, EsMixta, CreadoPor)
                 VALUES (?, 'VentaLocal', CURDATE(), ?, ?, ?, ?, 'prueba')`, folio, cliente, sub, pedido, mixta ? 1 : 0);
        return Number((await q(`SELECT LAST_INSERT_ID() AS id`))[0].id);
      };

      // La serie como quedará con el script de activación.
      await x(`UPDATE SerieRemision SET PidePedido = 1 WHERE Tipo = 'VentaLocal'`);
      const [vl] = await q(`SELECT * FROM SerieRemision WHERE Tipo = 'VentaLocal'`);
      const [ex] = await q(`SELECT * FROM SerieRemision WHERE Tipo = 'Exportacion'`);

      console.log("Cabecera");
      await esperarError("1. VL sin pedido se rechaza", () => resolverDestino(tx, vl, { CodigoCliente: 91 }), "El pedido es requerido");
      const mos = await resolverDestino(tx, vl, { CodigoPedido: "2026001" });
      check("2. Mostrador: cliente OROPSA (1)", mos.CodigoCliente === 1, `→ ${mos.CodigoCliente}`);
      check("3. Mostrador: sin subcliente en la remisión", mos.CodigoSubcliente === null, `→ ${mos.CodigoSubcliente}`);
      const [ped] = await q(`SELECT CodigoSubcliente FROM Pedidos WHERE CodigoPedido = '2026001'`);
      check("4. El pedido 2026001 conserva su subcliente (diseños de etiqueta)", ped.CodigoSubcliente === "1");
      check("5. Mostrador queda mixta sin marcar la casilla", esMixtaPara(vl, "2026001", false) === true);
      const sum = await resolverDestino(tx, vl, { CodigoPedido: "RS003" });
      check("6. Pedido de Suministros: cliente heredado (52)", sum.CodigoCliente === 52, `→ ${sum.CodigoCliente}`);
      check("7. Pedido exacto NO queda mixta solo", esMixtaPara(vl, "RS003", false) === false);
      check("8. Pedido exacto con la casilla sí es mixta", esMixtaPara(vl, "RS003", true) === true);
      check("9. Exportación Red Lobster sigue igual (no se vuelve mixta sola)", esMixtaPara(ex, "2026-100", false) === false);
      const viejo = await resolverDestino(tx, { ...vl, PidePedido: 0 }, { CodigoCliente: 91 });
      check("10. Borrador viejo sin pedido: cliente a mano", viejo.CodigoCliente === 91 && viejo.CodigoPedido === null);
      check("11. Solo 2026001 es mostrador", PEDIDOS_MOSTRADOR.size === 1 && PEDIDOS_MOSTRADOR.has("2026001"));

      console.log("Escaneo");
      const ini1 = await masterDe("INI-1");
      const otro = await masterDe("", "2026001");
      const rs003 = await masterDe("RS003");
      if (!ini1 || !rs003 || !otro) throw new Error("No hay masters en bodega para la prueba");

      const idSum = await crear("ZZ-PRUEBA-2", "RS003", false, 52, null);
      await esperarError("12. VL contra RS003 rechaza un master de INI-1",
        () => agregarMaster(tx, idSum, { Correlativo: ini1.Correlativo }, "prueba"), "va contra la proforma RS003");
      const r3 = await agregarMaster(tx, idSum, { Correlativo: rs003.Correlativo }, "prueba");
      check("13. VL contra RS003 acepta su propio master", r3.MasterId > 0);

      const idMos = await crear("ZZ-PRUEBA-1", "2026001", esMixtaPara(vl, "2026001", false), 1, null);
      const r1 = await agregarMaster(tx, idMos, { Correlativo: ini1.Correlativo }, "prueba");
      check("14. Mostrador acepta un master de INI-1", r1.MasterId > 0);
      const r2 = await agregarMaster(tx, idMos, { Correlativo: otro.Correlativo }, "prueba");
      check(`15. Mostrador acepta un master de otro pedido (${otro.CodigoPedido})`, r2.MasterId > 0);
      const [m] = await q(`SELECT Estatus FROM Masters WHERE MasterId = ?`, r1.MasterId);
      check("16. El master sale de bodega al escanear, como siempre", m.Estatus === "Salido");

      throw new Error(ROLLBACK);
    }, { timeout: 60_000, maxWait: 15_000 });
  } catch (e: any) {
    if (e.message !== ROLLBACK) { console.error("ERROR:", e.message); fallos++; }
  }
  const [s]: any[] = await p.$queryRawUnsafe(`SELECT PidePedido FROM SerieRemision WHERE Tipo = 'VentaLocal'`);
  const quedan: any[] = await p.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM Remisiones WHERE Folio LIKE 'ZZ-PRUEBA-%'`);
  check("17. Revertido: la serie sigue sin pedir pedido", Number(s.PidePedido) === 0);
  check("18. Revertido: no quedó ninguna remisión de prueba", Number(quedan[0].n) === 0);
  console.log(`\n${ok} OK, ${fallos} fallas`);
  await p.$disconnect();
  if (fallos) process.exitCode = 1;
}
main();
