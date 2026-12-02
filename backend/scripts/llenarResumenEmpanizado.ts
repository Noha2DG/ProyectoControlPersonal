// Llena o pone al día el resumen diario de Empanizado (tablas: scripts/createResumenEmpanizado.ts,
// cálculo: src/lib/resumenEmpanizado.ts). Solo escribe en ResumenEmpanizadoDia/Control; Pesada y
// Transferencias solo se leen. De a un día por vez, así la memoria no crece con el rango.
//
// Uso: npx tsx scripts/llenarResumenEmpanizado.ts                 desde la primera bandeja hasta ayer
//      npx tsx scripts/llenarResumenEmpanizado.ts --desde 2026-11-20 --hasta 2026-11-30
//      npx tsx scripts/llenarResumenEmpanizado.ts --todo          recalcula aunque la firma no cambió
//                                                                  (p. ej. tras cambiar el mapa de productos)
import "dotenv/config";
import prisma from "../src/lib/prisma.ts";
import { actualizarResumen } from "../src/lib/resumenEmpanizado.ts";

const arg = (n: string) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
try {
  const [p]: any[] = await prisma.$queryRawUnsafe(
    `SELECT DATE_FORMAT(MIN(FechaProduccion), '%Y-%m-%d') AS f FROM Pesada WHERE Modo = 'EMPANIZADO' AND Anulada = 0`);
  const desde = arg("--desde") ?? p?.f;
  const hasta = arg("--hasta") ?? "9999-12-31"; // actualizarResumen nunca pasa de ayer
  if (!desde) { console.log("No hay bandejas de Empanizado."); process.exit(0); }
  console.log(`Resumen de Empanizado desde ${desde}${arg("--hasta") ? ` hasta ${hasta}` : " hasta ayer"}${process.argv.includes("--todo") ? " (recalcular todo)" : ""}`);
  const t0 = Date.now();
  const aviso = (f: string, n: number, ms: number) => console.log(`  ${f}  ${String(n).padStart(4)} renglones  ${ms} ms`);
  let total = 0;
  if (process.argv.includes("--todo")) {
    total = (await actualizarResumen(prisma, desde, hasta, { max: 100000, forzar: true, aviso })).calculados.length;
  } else {
    // De 10 en 10 hasta que no quede nada pendiente.
    for (;;) {
      const r = await actualizarResumen(prisma, desde, hasta, { max: 10, aviso });
      total += r.calculados.length;
      if (!r.pendientes) break;
    }
  }
  console.log(`Listo: ${total} día(s) calculado(s) en ${((Date.now() - t0) / 1000).toFixed(1)} s.`);
} finally {
  await prisma.$disconnect();
}
