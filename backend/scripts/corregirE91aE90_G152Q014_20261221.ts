// Corrección puntual (usuario, 21 dic 2026): en el lote abierto G152Q014 (E58) hay bandejas de
// exportación, pedido 2026-100, talla 21/23, pesadas como E91 (PPV T-OFF R) que son E90 (flat T-ON).
//
// Cambia Pesada.ClaseSalida y Pesada.UnidadesRef (la referencia de E90, como si se hubiera elegido bien
// en la báscula). Peso, persona, carrito, talla, pedido y hora no se tocan.
// Solo con el lote ABIERTO: al cerrarlo, los kilos pasan a Túnel con la clase de cada bandeja.
//
//   npx tsx scripts/corregirE91aE90_G152Q014_20261221.ts              → muestra las bandejas, no escribe
//   npx tsx scripts/corregirE91aE90_G152Q014_20261221.ts --aplicar    → las pasa a E90
import "dotenv/config";
import prisma from "../src/lib/prisma.ts";

const LOTE = "G152Q014", CLASE_LOTE = "E58", PEDIDO = "2026-100", TALLA = "21/23";
const DE = "E91", A = "E90";
const aplicar = process.argv.includes("--aplicar");

async function resumen(tx: any, loteId: number) {
  const r: any[] = await tx.$queryRawUnsafe(`
    SELECT p.ClaseSalida, ta.Descripcion AS Talla, p.Destino, p.CodigoPedido, COUNT(*) AS n, SUM(p.PesoNetoG) AS g
      FROM Pesada p LEFT JOIN Tallas ta ON ta.Codigo = p.Talla
     WHERE p.LoteEmpanizadoId = ? AND p.Anulada = 0
     GROUP BY p.ClaseSalida, ta.Descripcion, p.Destino, p.CodigoPedido ORDER BY p.ClaseSalida`, loteId);
  for (const x of r) {
    console.log(`  ${x.ClaseSalida}  ${x.Talla}  ${x.Destino}  ${x.CodigoPedido ?? "—"}  ${Number(x.n)} bandejas  ${(Number(x.g) / 1000).toFixed(2)} kg`);
  }
}

async function main() {
  await prisma.$transaction(async (tx: any) => {
    // FOR UPDATE: ni se cierra el lote ni entra otra bandeja mientras se corrige.
    const lotes: any[] = await tx.$queryRawUnsafe(
      `SELECT LoteEmpanizadoId FROM LoteEmpanizado WHERE Lote = ? AND Clase = ? AND Estado = 'Abierto'${aplicar ? " FOR UPDATE" : ""}`,
      LOTE, CLASE_LOTE);
    if (lotes.length !== 1) throw new Error(`Se esperaba 1 lote ${LOTE} ${CLASE_LOTE} abierto y hay ${lotes.length}. Si ya se cerró, reábralo en Empanizado primero.`);
    const loteId = Number(lotes[0].LoteEmpanizadoId);
    const [clase]: any[] = await tx.$queryRawUnsafe(`SELECT Descripcion FROM Clase WHERE Clase = ?`, A);
    if (!clase) throw new Error(`No existe la clase ${A}`);

    const filas: any[] = await tx.$queryRawUnsafe(`
      SELECT p.PesadaId, p.PersonaCodigo, p.Carrito, p.PesoNetoG, p.UnidadesRef, p.Talla,
             DATE_FORMAT(p.CreadoEn, '%H:%i:%s') AS Hora
        FROM Pesada p JOIN Tallas ta ON ta.Codigo = p.Talla
       WHERE p.LoteEmpanizadoId = ? AND p.Anulada = 0 AND p.ClaseSalida = ?
         AND p.Destino = 'EXPORTACION' AND p.CodigoPedido = ? AND ta.Descripcion = ?
       ORDER BY p.PesadaId`, loteId, DE, PEDIDO, TALLA);
    console.log("ANTES:");
    await resumen(tx, loteId);
    if (!filas.length) { console.log(`No hay bandejas ${DE} que corregir.`); return; }

    console.log(`\nBandejas ${DE} → ${A} (${clase.Descripcion}):`);
    for (const f of filas) {
      console.log(`  #${Number(f.PesadaId)}  ${f.Hora}  ${f.PersonaCodigo}  carrito ${f.Carrito ?? "—"}  ${Number(f.PesoNetoG)} g  unidades ref. ${f.UnidadesRef ?? "—"}`);
    }
    if (!aplicar) { console.log("\nEnsayo: no se escribió nada. Para aplicarlo, agregue --aplicar."); return; }

    // La misma regla que unidadesRef en routes/pesajeBascula.ts: la de la talla manda sobre la general.
    const [u]: any[] = await tx.$queryRawUnsafe(
      `SELECT Unidades FROM UnidadesBandeja WHERE Clase = ? AND (Talla = ? OR Talla IS NULL) ORDER BY Talla IS NULL LIMIT 1`,
      A, Number(filas[0].Talla));
    const n = await tx.$executeRawUnsafe(
      `UPDATE Pesada SET ClaseSalida = ?, UnidadesRef = ?
        WHERE PesadaId IN (${filas.map(() => "?").join(",")}) AND ClaseSalida = ? AND Anulada = 0`,
      A, u ? Number(u.Unidades) : null, ...filas.map(f => Number(f.PesadaId)), DE);
    if (n !== filas.length) throw new Error(`Se cambiaron ${n} bandejas y se esperaban ${filas.length}: no se guarda nada`);
    console.log(`\n${n} bandejas pasadas a ${A}. DESPUÉS:`);
    await resumen(tx, loteId);
  }, { timeout: 30_000 });
}

main()
  .catch((e) => { console.error("ERROR:", e.message); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
