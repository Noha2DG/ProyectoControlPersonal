// Termo 404 de G646Q014 (RS-0179, llegó 17 dic) en el piso de Clasificado Cola: no existe físicamente; quedó
// de los inconvenientes al iniciar el módulo (usuario, 22 dic 2026: "ese termo 404 no se encuentra … mándalo
// a ajuste"). Un AJUSTE de salida por todo su saldo, con la misma RemisionId/FechaLote/NumeroTermo que la
// entrada (así lo agrupan saldoLineas/termosDeLineas). Solo toca esa línea + termo.
//
// Uso: npx tsx scripts/ajusteTermo404G646Q014ClasificadoCola_20261222.ts             → solo muestra
//      npx tsx scripts/ajusteTermo404G646Q014ClasificadoCola_20261222.ts --aplicar   → escribe el AJUSTE
//      npx tsx scripts/ajusteTermo404G646Q014ClasificadoCola_20261222.ts --deshacer  → borra solo ese AJUSTE
import "dotenv/config";
import prisma from "../src/lib/prisma.ts";

const BODEGA = "CLASIFICADO_COLA", LOTE = "G646Q014", TERMO = "404", ESPERADO = 199;
const HOY = "2026-12-22";
const MOTIVO = "Termo 404 de G646Q014 no se encuentra (inicio del módulo Clasificado Cola)";
const OPERADOR = "script ajusteTermo404G646Q014ClasificadoCola_20261222";
const aplicar = process.argv.includes("--aplicar"), deshacer = process.argv.includes("--deshacer");
const r2 = (n: number) => Math.round(n * 100) / 100;

const pisoTotal = async (c: any) => {
  const [s]: any[] = await c.$queryRawUnsafe(`
    SELECT ROUND(COALESCE(SUM(CASE WHEN BodegaDestino = ? THEN PesoKg ELSE -PesoKg END), 0), 2) AS k
      FROM MovimientoPiso WHERE BodegaDestino = ? OR BodegaOrigen = ?`, BODEGA, BODEGA, BODEGA);
  return Number(s.k);
};

try {
  if (deshacer) {
    const n = await prisma.$executeRawUnsafe(
      `DELETE FROM MovimientoPiso WHERE Tipo = 'AJUSTE' AND Motivo = ? AND RegistradoPor = ?`, MOTIVO, OPERADOR);
    console.log(`Borrados ${n} AJUSTE de este script.`);
  } else {
    const ya: any[] = await prisma.$queryRawUnsafe(`SELECT COUNT(*) n FROM MovimientoPiso WHERE RegistradoPor = ?`, OPERADOR);
    if (Number(ya[0].n) && aplicar) throw new Error("Este script ya se aplicó (use --deshacer primero).");
    const filas: any[] = await prisma.$queryRawUnsafe(`
      SELECT t.RemisionId, r.Folio, t.Lote, t.Clase, t.Talla, DATE_FORMAT(t.FechaLote, '%Y-%m-%d') AS FechaLote, t.Termo,
             ROUND(SUM(t.Delta), 2) AS Saldo
        FROM (
          SELECT m.RemisionId, m.Lote, m.Clase, m.Talla, m.FechaLote, m.PesoKg AS Delta,
                 NULLIF(TRIM(COALESCE(m.NumeroTermo, p.NumeroTermo)), '') AS Termo
            FROM MovimientoPiso m LEFT JOIN MovimientoPiso p ON p.MovimientoId = m.PesadaId
           WHERE m.BodegaDestino = ? AND m.Lote = ?
          UNION ALL
          SELECT m.RemisionId, m.Lote, m.Clase, m.Talla, m.FechaLote, -m.PesoKg, NULLIF(TRIM(m.NumeroTermo), '')
            FROM MovimientoPiso m WHERE m.BodegaOrigen = ? AND m.Lote = ?
        ) t LEFT JOIN Remisiones r ON r.RemisionId = t.RemisionId
       WHERE t.Termo = ?
       GROUP BY t.RemisionId, r.Folio, t.Lote, t.Clase, t.Talla, t.FechaLote, t.Termo
      HAVING ABS(Saldo) > 0.009`, BODEGA, LOTE, BODEGA, LOTE, TERMO);
    for (const f of filas) console.log(`  ${f.Lote} ${f.Clase} talla ${f.Talla} ${f.Folio ?? f.RemisionId ?? "—"} termo ${f.Termo}: ${f.Saldo} kg al piso`);
    if (filas.length !== 1) throw new Error(`Se esperaba 1 línea con el termo ${TERMO}; hay ${filas.length}. No se toca nada.`);
    const f = filas[0], kg = r2(Number(f.Saldo));
    if (Math.abs(kg - ESPERADO) > 0.01) throw new Error(`El termo tiene ${kg} kg y no ${ESPERADO}. No se toca nada.`);
    const antes = await pisoTotal(prisma);
    console.log(`Piso Clasificado Cola: ${antes} kg → quedaría ${r2(antes - kg)} kg`);
    if (!aplicar) console.log("(solo muestra; para escribir: --aplicar)");
    else {
      await prisma.$transaction(async (tx: any) => {
        await tx.$queryRawUnsafe(`SELECT Codigo FROM BodegaVirtual WHERE Codigo = ? FOR UPDATE`, BODEGA);
        await tx.$executeRawUnsafe(`
          INSERT INTO MovimientoPiso (Tipo, FechaProduccion, BodegaOrigen, RemisionId, Lote, Clase, Talla, FechaLote,
                                      Peso, UM, PesoKg, NumeroTermo, Motivo, RegistradoPor)
          VALUES ('AJUSTE', ?, ?, ?, ?, ?, ?, ?, ?, 'KG', ?, ?, ?, ?)`,
          HOY, BODEGA, f.RemisionId, f.Lote, f.Clase, f.Talla, f.FechaLote, kg, kg, f.Termo, MOTIVO, OPERADOR);
        const despues = await pisoTotal(tx);
        if (Math.abs(despues - r2(antes - kg)) > 0.01) throw new Error(`El piso quedaría en ${despues} y no en ${r2(antes - kg)}: no se guarda`);
        console.log(`Piso después: ${despues} kg`);
      }, { timeout: 60000, maxWait: 15000 });
      console.log("Escrito 1 AJUSTE. Para deshacer: --deshacer");
    }
  }
} catch (e: any) {
  console.error("ERROR:", e.message); process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
