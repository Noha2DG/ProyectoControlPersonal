// Limpia el piso de PELADO (usuario, 17 dic 2026: "en el inventario al piso de Pelado, como hoy se iniciaron las
// pruebas, todo está ingresado manual; ese inventario al piso prácticamente ya no existe, límpialo para iniciar
// mañana nuevamente desde cero"). Al escribirlo todo lo del piso de Pelado eran termos mandados hoy por Clasificado
// Cola (2,788.61 kg en 16 líneas); Pelado ya los había capturado a mano.
//
// Copia de limpiarPisoClasificadoCola20261216.ts: un AJUSTE de salida por línea + termo, con la misma
// RemisionId/FechaLote/NumeroTermo de la entrada. Aquí se saca TODO el saldo (no se deja lo de hoy).
// Solo escribe AJUSTE en MovimientoPiso; no toca lotes, hojas ni Clasificado Cola.
//
// Uso: npx tsx scripts/limpiarPisoPelado20261217.ts             → solo muestra qué haría
//      npx tsx scripts/limpiarPisoPelado20261217.ts --aplicar   → escribe los AJUSTE
//      npx tsx scripts/limpiarPisoPelado20261217.ts --deshacer  → borra solo los AJUSTE de este script
import "dotenv/config";
import prisma from "../src/lib/prisma.ts";

const BODEGA = "PELADO";
const HOY = "2026-12-17";   // fecha de los AJUSTE; aquí no se deja nada
const MOTIVO = "Limpieza piso Pelado: se vacía para iniciar pruebas desde cero (18 dic 2026)";
const OPERADOR = "script limpiarPisoPelado20261217";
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

    // Solo las LÍNEAS que la pantalla muestra (saldo de la línea > 0, como saldoLineas). Hay termos viejos (10 nov)
    // con saldo positivo cuya línea queda en cero por un negativo sin termo: esos no se tocan.
    const clave = (x: any) => `${x.RemisionId ?? ""}|${x.Lote}|${x.Clase}|${Number(x.Talla)}|${x.FechaLote ?? ""}`;
    const lineas: any[] = await prisma.$queryRawUnsafe(`
      SELECT RemisionId, Lote, Clase, Talla, DATE_FORMAT(FechaLote, '%Y-%m-%d') AS FechaLote, ROUND(SUM(Delta), 2) AS Kg FROM (
        SELECT RemisionId, Lote, Clase, Talla, FechaLote, PesoKg AS Delta FROM MovimientoPiso WHERE BodegaDestino = ?
        UNION ALL
        SELECT RemisionId, Lote, Clase, Talla, FechaLote, -PesoKg FROM MovimientoPiso WHERE BodegaOrigen = ?) t
       GROUP BY RemisionId, Lote, Clase, Talla, FechaLote HAVING Kg > 0.001`, BODEGA, BODEGA);
    const saldoLinea = new Map(lineas.map(l => [clave(l), Number(l.Kg)]));
    const sacar: any[] = [];
    let total = 0, queda = 0, negativos = 0;
    for (const f of filas) {
      const saldo = Number(f.Saldo), hoy = 0;   // se saca todo
      const kg = r2(saldo - hoy);
      // Pelado arrastra saldos negativos viejos (la pantalla no los muestra): no se tocan.
      if (saldo < -0.009) { negativos++; continue; }
      if (!saldoLinea.has(clave(f))) continue;   // línea en cero o negativa: no está al piso
      if (kg > 0.009) { sacar.push({ ...f, Kg: kg }); total += kg; }
      else if (kg < -0.009) console.log(`  OJO ${f.Lote} termo ${f.Termo}: de lo de hoy ya salió ${-kg} kg; no se toca`);
      queda += Math.min(saldo, hoy);
    }
    // Lo que se saca de cada línea tiene que ser exacto su saldo (si no, la línea quedaría descuadrada).
    const porLinea = new Map<string, number>();
    for (const f of sacar) porLinea.set(clave(f), r2((porLinea.get(clave(f)) ?? 0) + f.Kg));
    for (const [k, kg] of saldoLinea) if (Math.abs((porLinea.get(k) ?? 0) - kg) > 0.01)
      throw new Error(`La línea ${k} tiene ${kg} kg al piso y por termos saldrían ${porLinea.get(k) ?? 0}: revisar a mano`);
    for (const f of sacar)
      console.log(`  ${f.Desde}  ${f.Lote} ${f.Clase} talla ${f.Talla} rem ${f.RemisionId ?? "—"} termo ${f.Termo ?? "—"}: ${f.Kg.toFixed(2)} kg`);
    console.log(`Total a sacar del piso: ${r2(total).toFixed(2)} kg en ${sacar.length} AJUSTE`);
    console.log(`Queda al piso: ${r2(queda).toFixed(2)} kg`);
    console.log(`Líneas con saldo negativo viejo (no se tocan): ${negativos}`);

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
          SELECT COUNT(*) AS n, ROUND(COALESCE(SUM(Kg), 0), 2) AS k FROM (
            SELECT ROUND(SUM(Delta), 2) AS Kg FROM (
              SELECT RemisionId, Lote, Clase, Talla, FechaLote, PesoKg AS Delta FROM MovimientoPiso WHERE BodegaDestino = ?
              UNION ALL
              SELECT RemisionId, Lote, Clase, Talla, FechaLote, -PesoKg FROM MovimientoPiso WHERE BodegaOrigen = ?) t
            GROUP BY RemisionId, Lote, Clase, Talla, FechaLote HAVING Kg > 0.001) x`, BODEGA, BODEGA);
        if (Number(s.n) > 0) throw new Error(`Quedarían ${s.n} líneas positivas (${s.k} kg): no se guarda`);
        console.log("Piso después: ninguna línea al piso");
      }, { timeout: 60000, maxWait: 15000 });
      console.log(`Escritos ${sacar.length} AJUSTE. Para deshacer: --deshacer`);
    }
  }
} catch (e: any) {
  console.error("ERROR:", e.message); process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
