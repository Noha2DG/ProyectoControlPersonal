// Une un termo que está al piso de EMPANIZADO a un lote ABIERTO aunque sea OTRO producto (clase,
// talla o finca distintos), lo que la app no deja (lib/empanizado.ts → unirALote). Caso del 16 dic
// 2026: termo 10 de G351Q014 (E53, 31/35) al lote que se estaba trabajando. Usa la misma toma de la
// app (tomarDelPiso con unirA), así que valida el saldo del termo y que el lote siga abierto; el
// kardex guarda el lote, clase y talla de origen de esos kilos.
//
//   npx tsx scripts/unirTermoEmpanizado.ts --lote G351Q014 --termo 10
//       → ensayo: muestra el termo y los lotes abiertos, no escribe
//   npx tsx scripts/unirTermoEmpanizado.ts --lote G351Q014 --termo 10 --a <LoteEmpanizadoId> [--kg 33] --aplicar
//       → escribe la toma (sin --kg, todo el termo)
//   npx tsx scripts/unirTermoEmpanizado.ts --deshacer
//       → borra las tomas que escribió este script en lotes que sigan abiertos
import "dotenv/config";
import prisma from "../src/lib/prisma.ts";
import { hoyGT } from "../src/lib/dateGT.ts";
import { saldoPiso, tomarDelPiso, listarLotes, BODEGA_EMPANIZADO } from "../src/lib/empanizado.ts";

const OPERADOR = "Sistema (unir termo Empanizado)";
const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const aplicar = process.argv.includes("--aplicar");

async function main() {
  if (process.argv.includes("--deshacer")) {
    const ids: any[] = await prisma.$queryRawUnsafe(`
      SELECT m.MovimientoId, m.Lote, m.NumeroTermo, m.PesoKg, le.Lote AS LoteDestino
        FROM MovimientoPiso m JOIN LoteEmpanizado le ON le.LoteEmpanizadoId = m.LoteEmpanizadoId
       WHERE m.Tipo = 'TOMA_EMPANIZADO' AND m.RegistradoPor = ? AND le.Estado = 'Abierto'`, OPERADOR);
    for (const r of ids) console.log(`  ${r.Lote} termo ${r.NumeroTermo ?? "-"} · ${Number(r.PesoKg).toFixed(2)} kg → ${r.LoteDestino}`);
    if (!ids.length) { console.log("Nada que deshacer (o el lote ya se cerró: reábralo primero)."); return; }
    const n = await prisma.$executeRawUnsafe(
      `DELETE FROM MovimientoPiso WHERE MovimientoId IN (${ids.map(() => "?").join(",")})`, ...ids.map(r => Number(r.MovimientoId)));
    console.log(`Borradas ${n} tomas: los kilos regresan al piso.`);
    return;
  }

  const lote = arg("lote"), termo = arg("termo");
  if (!lote || !termo) throw new Error("Falta --lote y --termo (p. ej. --lote G351Q014 --termo 10)");

  const lineas = (await saldoPiso(prisma, BODEGA_EMPANIZADO, [lote])).filter((l: any) => l.Lote === lote);
  const conTermo = lineas.map((l: any) => ({ l, t: (l.TermosDetalle ?? []).find((x: any) => String(x.Termo) === termo) })).filter(x => x.t);
  if (!conTermo.length) throw new Error(`El termo ${termo} de ${lote} no está al piso de ${BODEGA_EMPANIZADO}`);
  if (conTermo.length > 1) throw new Error(`El termo ${termo} aparece en ${conTermo.length} líneas de ${lote}; revisar a mano`);
  const { l, t } = conTermo[0];
  console.log(`Al piso: ${l.Lote} ${l.Clase} talla ${l.Talla} · termo ${termo} · ${Number(t.Kg).toFixed(2)} kg`);

  const abiertos = await listarLotes(prisma, { estado: "Abierto" });
  console.log("Lotes abiertos:");
  for (const a of abiertos) {
    console.log(`  --a ${a.LoteEmpanizadoId}  ${a.Lote} ${a.Clase} talla ${a.Talla} · tomado ${a.Tomado.toFixed(2)} kg · ${a.Bandejas} bandejas`);
  }

  const a = arg("a");
  if (!a) { console.log("\nEscoja el lote con --a <id> y agregue --aplicar."); return; }
  const destino = abiertos.find(x => x.LoteEmpanizadoId === Number(a));
  if (!destino) throw new Error(`El lote ${a} no está abierto`);
  const kg = arg("kg") ? Number(arg("kg")) : Number(t.Kg);
  if (destino.Clase !== l.Clase || destino.Talla !== Number(l.Talla)) {
    console.log(`OJO: distinto producto (${l.Clase} ${l.Talla} → ${destino.Clase} ${destino.Talla}); se une de todos modos.`);
  }
  console.log(`\nUnir ${kg.toFixed(2)} kg del termo ${termo} (${l.Lote}) al lote ${destino.Lote} (id ${destino.LoteEmpanizadoId}).`);
  if (!aplicar) { console.log("Ensayo: no se escribió nada. Agregue --aplicar."); return; }

  const r = await prisma.$transaction(tx => tomarDelPiso(tx, {
    lineas: [{ RemisionId: l.RemisionId, Lote: l.Lote, Clase: l.Clase, Talla: l.Talla, FechaLote: l.FechaLote, Termo: termo, Kg: kg }],
    unirA: destino.LoteEmpanizadoId, forzarProducto: true, fecha: hoyGT(), operador: OPERADOR,
  }), { maxWait: 10_000, timeout: 30_000 });
  console.log("Listo:", JSON.stringify(r.lotes));
}

main().catch(e => { console.error(e.message ?? e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
