// Venta Local con pedido (usuario, 18 dic 2026): la serie VentaLocal pasa a pedir pedido, igual que
// Exportación. El mostrador (2026001, ver PEDIDOS_MOSTRADOR en routes/remisiones.ts) queda mixto solo,
// a nombre de OROPSA y sin subcliente; los clientes con pedido propio (Walmart, Suministros…) van
// contra el suyo.
//
// Correrlo JUNTO con el despliegue del código, no antes: con la serie activada y el código viejo, una
// VL contra 2026001 que no marque "mixta" rechazaría el inventario de pedidos anteriores.
// Las VL que ya existen no se tocan; un borrador sin pedido se sigue editando con el cliente a mano.
//
// Despacho Maquila también (mismo día): es la entrega del PT al maquilador, contra su propio pedido.
// "Producto para pelado" (2026000, INI-3) es de procesos internos y no debe salir en una DM; ahora
// se rechaza salvo que la remisión se marque mixta. Esta serie no tiene mostrador.
//
//   npx tsx scripts/activarPedidoVentaLocal_20261218.ts              → muestra cómo está, no escribe
//   npx tsx scripts/activarPedidoVentaLocal_20261218.ts --aplicar    → PidePedido = 1
//   npx tsx scripts/activarPedidoVentaLocal_20261218.ts --revertir   → PidePedido = 0
import "dotenv/config";
import prisma from "../src/lib/prisma.ts";

const aplicar = process.argv.includes("--aplicar");
const revertir = process.argv.includes("--revertir");
const SERIES = ["VentaLocal", "DespachoMaquila"];

async function main() {
  if (aplicar && revertir) throw new Error("Usa --aplicar o --revertir, no los dos");
  const series: any[] = await prisma.$queryRawUnsafe(
    `SELECT Tipo, PidePedido FROM SerieRemision WHERE Tipo IN (${SERIES.map(() => "?").join(",")})`, ...SERIES);
  if (series.length !== SERIES.length) throw new Error(`Faltan series: se esperaban ${SERIES.join(", ")}`);
  const [p]: any[] = await prisma.$queryRaw`SELECT CodigoPedido, Estatus, EsGeneral FROM Pedidos WHERE CodigoPedido = '2026001'`;
  if (!p) throw new Error("No existe el pedido de mostrador 2026001");
  for (const s of series) console.log(`${s.Tipo}.PidePedido = ${Number(s.PidePedido)}`);
  console.log(`Pedido de mostrador 2026001: ${p.Estatus}, general = ${Number(p.EsGeneral)}`);
  if (p.Estatus !== "Proceso") console.log("Ojo: 2026001 no está en Proceso, así que no aparece en el selector de pedido.");

  if (!aplicar && !revertir) { console.log("Ensayo: no se escribió nada."); return; }
  const valor = aplicar ? 1 : 0;
  const n = await prisma.$executeRawUnsafe(
    `UPDATE SerieRemision SET PidePedido = ? WHERE Tipo IN (${SERIES.map(() => "?").join(",")})`, valor, ...SERIES);
  console.log(`${SERIES.join(" y ")}: PidePedido = ${valor} (${n} filas cambiadas).`);
}

main()
  .catch((e) => { console.error("ERROR:", e.message); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
