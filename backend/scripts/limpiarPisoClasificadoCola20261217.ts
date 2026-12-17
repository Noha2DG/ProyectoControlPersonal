// Segunda limpieza (usuario, 17 dic 2026: "limpia lo del piso de Clasificado Cola de la fecha de ayer, iniciamos
// las pruebas el día de hoy"). Copia de limpiarPisoClasificadoCola20261216.ts con HOY = 17 dic.
//
// Limpia el piso CLASIFICADO_COLA dejando solo lo que entró HOY (usuario, 16 dic 2026: "limpia el piso
// dejando solo el día de hoy para hacer pruebas"). Ese piso nunca se descontó: lo clasificado pasaba a
// Pelado como lote MANUAL tecleado, así que todo lo anterior a hoy ya se trabajó y sigue "al piso".
//
// Un AJUSTE de salida por cada línea + termo, por lo que entró ANTES de hoy menos lo que ya salió. Lleva la
// misma RemisionId/FechaLote/NumeroTermo que la entrada: saldoLineas y termosDeLineas (lib/destajoPiso.ts)
// agrupan por esas columnas, y sin ellas el ajuste no bajaría la línea correcta. Si un termo de hoy
// comparte línea y número con uno de días anteriores, se le deja exactamente lo que entró hoy.
// Solo escribe AJUSTE en MovimientoPiso; no toca lotes, hojas ni lo de hoy.
//
// Uso: npx tsx scripts/limpiarPisoClasificadoCola20261217.ts             → solo muestra qué haría
//      npx tsx scripts/limpiarPisoClasificadoCola20261217.ts --aplicar   → escribe los AJUSTE
//      npx tsx scripts/limpiarPisoClasificadoCola20261217.ts --deshacer  → borra solo los AJUSTE de este script
import "dotenv/config";
import prisma from "../src/lib/prisma.ts";

const BODEGA = "CLASIFICADO_COLA";
const HOY = "2026-12-17";
const MOTIVO = "Limpieza piso Clasificado Cola: se deja solo lo del 17 dic 2026 (inicio de pruebas)";
const OPERADOR = "script limpiarPisoClasificadoCola20261217";
const aplicar = process.argv.includes("--aplicar"), deshacer = process.argv.includes("--deshacer");
const r2 = (n: number) => Math.round(n * 100) / 100;

try {
  if (deshacer) {
    const n = await prisma.$executeRawUnsafe(
      `DELETE FROM MovimientoPiso WHERE Tipo = 'AJUSTE' AND Motivo = ? AND RegistradoPor = ?`, MOTIVO, OPERADOR);
    console.log(`Borrados ${n} AJUSTE de este script.`);
  } else {
    const ya: any[] = await prisma.$queryRawUnsafe(`SELECT COUNT(*) n FROM MovimientoPiso WHERE RegistradoPor = ?`, OPERADOR);
    if (Number(ya[0].n) && aplicar) throw new Error("Este script ya se aplicó (use --deshacer primero).");
    // Saldo por línea y termo, con la misma cuenta que el piso (destajoPiso.termosDeLineas), y aparte lo que entró hoy.
    const filas: any[] = await prisma.$queryRawUnsafe(`
      SELECT t.RemisionId, t.Lote, t.Clase, t.Talla, DATE_FORMAT(t.FechaLote, '%Y-%m-%d') AS FechaLote, t.Termo,
             ROUND(SUM(t.Delta), 2) AS Saldo,
             ROUND(SUM(CASE WHEN t.Delta > 0 AND t.FechaProduccion = ? THEN t.Delta ELSE 0 END), 2) AS EntroHoy,
             DATE_FORMAT(MIN(CASE WHEN t.Delta > 0 THEN t.FechaProduccion END), '%Y-%m-%d') AS Desde
        FROM (
          SELECT m.RemisionId, m.Lote, m.Clase, m.Talla, m.FechaLote, m.FechaProduccion, m.PesoKg AS Delta,
                 NULLIF(TRIM(COALESCE(m.NumeroTermo, p.NumeroTermo)), '') AS Termo
            FROM MovimientoPiso m LEFT JOIN MovimientoPiso p ON p.MovimientoId = m.PesadaId
           WHERE m.BodegaDestino = ?
          UNION ALL
          SELECT m.RemisionId, m.Lote, m.Clase, m.Talla, m.FechaLote, m.FechaProduccion, -m.PesoKg, NULLIF(TRIM(m.NumeroTermo), '')
            FROM MovimientoPiso m WHERE m.BodegaOrigen = ?
        ) t
       GROUP BY t.RemisionId, t.Lote, t.Clase, t.Talla, t.FechaLote, t.Termo
      HAVING ABS(Saldo) > 0.009 OR EntroHoy > 0
       ORDER BY Desde, t.Lote, t.Termo`, HOY, BODEGA, BODEGA);

    const sacar: any[] = [];
    let total = 0, queda = 0;
    for (const f of filas) {
      const saldo = Number(f.Saldo), hoy = Number(f.EntroHoy);
      const kg = r2(saldo - hoy);
      if (saldo < -0.009) throw new Error(`Termo con saldo negativo: ${f.Lote} termo ${f.Termo}: ${saldo}`);
      if (kg > 0.009) { sacar.push({ ...f, Kg: kg }); total += kg; }
      else if (kg < -0.009) console.log(`  OJO ${f.Lote} termo ${f.Termo}: de lo de hoy ya salió ${-kg} kg; no se toca`);
      queda += Math.min(saldo, hoy);
    }
    for (const f of sacar)
      console.log(`  ${f.Desde}  ${f.Lote} ${f.Clase} talla ${f.Talla} rem ${f.RemisionId ?? "—"} termo ${f.Termo ?? "—"}: ${f.Kg.toFixed(2)} kg`);
    console.log(`Total a sacar del piso: ${r2(total).toFixed(2)} kg en ${sacar.length} AJUSTE`);
    console.log(`Queda al piso (lo de hoy, ${HOY}): ${r2(queda).toFixed(2)} kg`);

    const hojas: any[] = await prisma.$queryRawUnsafe(`
      SELECT h.HojaId, h.BodegaCodigo, h.Estatus, DATE_FORMAT(h.FechaProduccion, '%Y-%m-%d') AS Fecha, ROUND(SUM(m.PesoKg), 2) AS Kg
        FROM MovimientoPiso m JOIN HojaProceso h ON h.HojaId = m.HojaOrigenId
       WHERE m.BodegaDestino = ? AND m.FechaProduccion < ?
       GROUP BY h.HojaId, h.BodegaCodigo, h.Estatus, h.FechaProduccion ORDER BY h.HojaId`, BODEGA, HOY);
    const abiertas = hojas.filter(h => h.Estatus !== "Cerrada");
    console.log(`Hojas de origen de lo que se saca: ${hojas.length}; abiertas: ${abiertas.map(h => `#${h.HojaId} ${h.BodegaCodigo} ${h.Fecha} (${h.Estatus})`).join(", ") || "ninguna"}`);

    if (!aplicar) console.log("(solo muestra; para escribir: --aplicar)");
    else {
      await prisma.$transaction(async (tx: any) => {
        await tx.$queryRawUnsafe(`SELECT Codigo FROM BodegaVirtual WHERE Codigo = ? FOR UPDATE`, BODEGA);
        for (const f of sacar) {
          await tx.$executeRawUnsafe(`
            INSERT INTO MovimientoPiso (Tipo, FechaProduccion, BodegaOrigen, RemisionId, Lote, Clase, Talla, FechaLote,
                                        Peso, UM, PesoKg, NumeroTermo, Motivo, RegistradoPor)
            VALUES ('AJUSTE', ?, ?, ?, ?, ?, ?, ?, ?, 'KG', ?, ?, ?, ?)`,
            HOY, BODEGA, f.RemisionId, f.Lote, f.Clase, f.Talla, f.FechaLote, f.Kg, f.Kg, f.Termo, MOTIVO, OPERADOR);
        }
        const [s]: any[] = await tx.$queryRawUnsafe(`
          SELECT ROUND(COALESCE(SUM(CASE WHEN BodegaDestino = ? THEN PesoKg ELSE -PesoKg END), 0), 2) AS k
            FROM MovimientoPiso WHERE BodegaDestino = ? OR BodegaOrigen = ?`, BODEGA, BODEGA, BODEGA);
        if (Math.abs(Number(s.k) - r2(queda)) > 0.01) throw new Error(`El piso quedaría en ${s.k} y no en ${r2(queda)}: no se guarda`);
        console.log(`Piso después: ${s.k} kg`);
      }, { timeout: 60000, maxWait: 15000 });
      console.log(`Escritos ${sacar.length} AJUSTE. Para deshacer: --deshacer`);
    }
  }
} catch (e: any) {
  console.error("ERROR:", e.message); process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
