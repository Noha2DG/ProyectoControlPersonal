// Diagnóstico (solo lee): ¿por qué un termo mandado de Clasificado Cola no aparece en el inventario al piso de
// Pelado? (usuario, 20 dic 2026: "ayer pasamos el termo 333 al pelado y no aparece en el inventario al piso").
//
// El piso (destajoPiso.saldoLineas) suma por LÍNEA = RemisionId + Lote + Clase + Talla + FechaLote y solo muestra
// las líneas con saldo > 0. Si esa línea ya traía un saldo NEGATIVO (Pelado sacó más de lo que entró, p. ej.
// capturado a mano), lo que llega se lo come el negativo y la línea no se ve. Además, lo que sale de la línea
// sin número de termo se descuenta de los termos más viejos primero (termosDeLineas).
//
// Uso: npx tsx scripts/diagnosticoTermoPelado.ts 333 [PELADO]
import "dotenv/config";
import prisma from "../src/lib/prisma.ts";
import { saldoLineas } from "../src/lib/destajoPiso.ts";

const termo = String(process.argv[2] ?? "").trim();
const bodega = String(process.argv[3] ?? "PELADO").trim();
if (!termo) { console.error("Uso: npx tsx scripts/diagnosticoTermoPelado.ts <termo> [BODEGA]"); process.exit(1); }

try {
  // 1. El termo en Clasificado Cola: ¿se mandó?, ¿a dónde?
  const ct: any[] = await prisma.$queryRawUnsafe(`
    SELECT t.TermoId, t.NumeroTermo, t.Estado, t.BodegaDestino, t.Kg, t.Talla, t.MandadoPor, t.MandadoEn, l.Lote, l.Clase
      FROM ClasificadoTermo t LEFT JOIN ClasificadoLote l ON l.LoteId = t.LoteId
     WHERE TRIM(t.NumeroTermo) = ? ORDER BY t.TermoId DESC LIMIT 10`, termo);
  console.log(`\n1) Termo ${termo} en Clasificado Cola:`); console.table(ct);

  // 2. Todo lo del kardex con ese número de termo (entra o sale de cualquier piso).
  const movs: any[] = await prisma.$queryRawUnsafe(`
    SELECT MovimientoId, Tipo, DATE_FORMAT(FechaProduccion, '%Y-%m-%d') AS Fecha, BodegaOrigen, HojaOrigenId, BodegaDestino,
           RemisionId, Lote, Clase, Talla, DATE_FORMAT(FechaLote, '%Y-%m-%d') AS FechaLote, PesoKg, Motivo, RegistradoPor
      FROM MovimientoPiso WHERE TRIM(NumeroTermo) = ? ORDER BY MovimientoId`, termo);
  console.log(`\n2) Kardex con el termo ${termo}:`); console.table(movs);

  // 3. Para cada línea a la que entró el termo en la bodega: su saldo total y quién lo mueve.
  const lineas = new Map<string, any>();
  for (const m of movs.filter(m => m.BodegaDestino === bodega)) lineas.set(`${m.RemisionId}|${m.Lote}|${m.Clase}|${m.Talla}|${m.FechaLote}`, m);
  if (!lineas.size) console.log(`\n3) El termo ${termo} nunca entró al piso de ${bodega} (revise el destino en el paso 1/2).`);
  for (const m of lineas.values()) {
    const detalle: any[] = await prisma.$queryRawUnsafe(`
      SELECT MovimientoId, Tipo, DATE_FORMAT(FechaProduccion, '%Y-%m-%d') AS Fecha,
             CASE WHEN BodegaDestino = ? THEN PesoKg ELSE -PesoKg END AS Delta, NumeroTermo, Motivo, RegistradoPor
        FROM MovimientoPiso
       WHERE (BodegaDestino = ? OR BodegaOrigen = ?) AND Lote = ? AND Clase = ? AND Talla = ?
         AND RemisionId <=> ? AND FechaLote <=> ?
       ORDER BY MovimientoId`, bodega, bodega, bodega, m.Lote, m.Clase, m.Talla, m.RemisionId, m.FechaLote);
    const saldo = detalle.reduce((a, x) => a + Number(x.Delta), 0);
    console.log(`\n3) Línea ${m.Lote} ${m.Clase} talla ${m.Talla} FechaLote ${m.FechaLote ?? "—"} rem ${m.RemisionId ?? "—"}` +
      ` en ${bodega}: saldo ${saldo.toFixed(2)} kg ${saldo > 0.001 ? "(se ve en el piso)" : "(NO se ve: saldo ≤ 0)"}`);
    console.table(detalle);
  }

  // 4. Lo que la pantalla de la bodega muestra de esos lotes.
  const lotes = [...new Set([...lineas.values()].map(m => String(m.Lote)))];
  if (lotes.length) {
    const piso = await saldoLineas(prisma, bodega, lotes);
    console.log(`\n4) Lo que muestra el piso de ${bodega} de ${lotes.join(", ")}:`);
    console.table(piso.map((l: any) => ({ Lote: l.Lote, Clase: l.Clase, Talla: l.Talla, FechaLote: l.FechaLote, Kg: l.Kg, Termos: l.Termos })));
  }
} catch (e: any) {
  console.error("ERROR:", e.message); process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
