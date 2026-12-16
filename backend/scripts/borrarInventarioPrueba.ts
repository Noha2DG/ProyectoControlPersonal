// Borra un inventario físico de PRUEBA como si nunca se hubiera abierto (16 dic 2026: el #1, que el
// usuario abrió desde localhost para probar).
//   - Los polines que el inventario bajó ("Rack vacío", "se queda abajo", "va a otra posición")
//     regresan a su posición, si siguen sin posición, cerrados, con producto y la casilla está libre.
//   - Se borran esos movimientos DESUBICACION (Motivo 'Inventario #N:...', por MovimientoId) y todas
//     las filas del inventario (polines, lecturas, faltantes, racks).
//   - Lo demás que pasó en esos polines mientras tanto (remisiones, etc.) es real y no se toca.
// Se NIEGA si el inventario ya movió cajas (Ajustes, traslados entre polines, bajas): eso no lo
// deshace este script.
//   npx tsx scripts/borrarInventarioPrueba.ts --id 1             → prueba (transacción revertida)
//   npx tsx scripts/borrarInventarioPrueba.ts --id 1 --aplicar   → aplica y deja respaldo JSON
//   npx tsx scripts/borrarInventarioPrueba.ts --revertir <respaldo.json> [--aplicar]
// OJO: backend/.env apunta a PRODUCCIÓN.
import "dotenv/config";
import fs from "node:fs";
import prisma from "../src/lib/prisma.ts";

const APLICAR = process.argv.includes("--aplicar");
const iRev = process.argv.indexOf("--revertir");
const REVERTIR = iRev >= 0 ? process.argv[iRev + 1] : null;
const iId = process.argv.indexOf("--id");
const INV_ID = iId >= 0 ? Number(process.argv[iId + 1]) : NaN;
class Prueba extends Error {}
const conv = (r: any) => JSON.parse(JSON.stringify(r, (_, v) => typeof v === "bigint" ? Number(v) : v));

// Hijas primero al borrar; al revertir se insertan al revés.
const TABLAS = ["InventarioFaltante", "InventarioLectura", "InventarioRack", "InventarioPolin", "InventarioFisico"];

// Filas completas con las fechas como texto (las DATETIME no pasan por Date: la Z miente).
async function filas(tx: any, tabla: string, where: string, ...params: any[]) {
  const cols: any[] = await tx.$queryRawUnsafe(
    `SELECT COLUMN_NAME, DATA_TYPE FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, tabla);
  const sel = cols.map(c => ["datetime", "timestamp", "date"].includes(c.DATA_TYPE)
    ? `DATE_FORMAT(\`${c.COLUMN_NAME}\`, '%Y-%m-%d %H:%i:%s') AS \`${c.COLUMN_NAME}\``
    : `\`${c.COLUMN_NAME}\``).join(", ");
  return conv(await tx.$queryRawUnsafe(`SELECT ${sel} FROM ${tabla} WHERE ${where}`, ...params)) as any[];
}

async function insertar(tx: any, tabla: string, rows: any[]) {
  if (!rows.length) return 0;
  const cols = Object.keys(rows[0]);
  let n = 0;
  for (let i = 0; i < rows.length; i += 300) {
    const lote = rows.slice(i, i + 300);
    n += Number(await tx.$executeRawUnsafe(
      `INSERT INTO ${tabla} (${cols.map(c => `\`${c}\``).join(", ")}) VALUES ${lote.map(() => `(${cols.map(() => "?").join(", ")})`).join(", ")}`,
      ...lote.flatMap(r => cols.map(c => r[c]))));
  }
  return n;
}

async function borrar(invId: number) {
  await prisma.$transaction(async (tx: any) => {
    const [inv] = await filas(tx, "InventarioFisico", "InventarioId = ? FOR UPDATE", invId);
    if (!inv) throw new Error(`No existe el inventario #${invId}`);
    console.log(`Inventario #${invId}: ${inv.Estatus}, iniciado ${inv.IniciadoEn} por ${inv.IniciadoPor}`);

    // ¿Movió cajas? Entonces no es solo "bajar polines": se para.
    const motivo = `Inventario #${invId}:%`;
    const cajas: any[] = conv(await tx.$queryRawUnsafe(`
      SELECT Tipo, COUNT(*) AS n FROM MovimientosBodega
      WHERE Fecha >= ? AND (Tipo IN ('AJUSTE', 'AJUSTE_REGRESO', 'BAJA') OR (Motivo LIKE ? AND Tipo <> 'DESUBICACION'))
      GROUP BY Tipo`, inv.IniciadoEn, motivo));
    const faltMovidos: any[] = conv(await tx.$queryRawUnsafe(
      `SELECT Estatus, COUNT(*) AS n FROM InventarioFaltante WHERE InventarioId = ? AND Estatus <> 'Pendiente' GROUP BY Estatus`, invId));
    if (cajas.length || faltMovidos.length || inv.PalletAjusteId != null)
      throw new Error(`El inventario #${invId} ya movió cajas (${JSON.stringify({ movimientos: cajas, faltantes: faltMovidos, polinAjuste: inv.PalletAjusteId })}): este script no lo deshace.`);

    const movs = await filas(tx, "MovimientosBodega", "Tipo = 'DESUBICACION' AND Motivo LIKE ? ORDER BY MovimientoId", motivo);
    const regresos: any[] = [];
    for (const m of movs) {
      const [p]: any[] = conv(await tx.$queryRawUnsafe(`
        SELECT p.Codigo, p.Estatus, p.PosicionId,
               (SELECT COUNT(*) FROM Masters x WHERE x.PalletId = p.PalletId AND x.Estatus = 'EnBodega') AS EnBodega,
               (SELECT COUNT(*) FROM Pallets o WHERE o.PosicionId = ? AND o.PalletId <> p.PalletId) AS Ocupada,
               (SELECT COUNT(*) FROM MovimientosBodega d WHERE d.PalletId = p.PalletId AND d.MovimientoId > ?
                  AND d.Tipo IN ('INGRESO', 'DESUBICACION')) AS MovidoDespues,
               (SELECT Codigo FROM Posiciones WHERE PosicionId = ?) AS PosCodigo
        FROM Pallets p WHERE p.PalletId = ? FOR UPDATE`, m.PosicionOrigenId, m.MovimientoId, m.PosicionOrigenId, m.PalletId));
      const ok = p && p.PosicionId == null && p.Estatus === "Cerrado" && Number(p.EnBodega) > 0
        && Number(p.Ocupada) === 0 && Number(p.MovidoDespues) === 0;
      console.log(`  ${p?.Codigo} → ${p?.PosCodigo}: ${ok ? "regresa" : `NO regresa (${JSON.stringify(p)})`}`);
      if (ok) regresos.push({ PalletId: m.PalletId, Codigo: p.Codigo, PosicionId: m.PosicionOrigenId, PosCodigo: p.PosCodigo });
    }

    const respaldo: any = { InventarioId: invId, Movimientos: movs, Regresos: regresos, Tablas: {} };
    for (const t of TABLAS) respaldo.Tablas[t] = await filas(tx, t, "InventarioId = ?", invId);
    console.log("Filas del inventario:", Object.fromEntries(TABLAS.map(t => [t, respaldo.Tablas[t].length])));

    for (const r of regresos) {
      const n = Number(await tx.$executeRawUnsafe(
        `UPDATE Pallets SET PosicionId = ? WHERE PalletId = ? AND PosicionId IS NULL AND Estatus = 'Cerrado'`, r.PosicionId, r.PalletId));
      if (n !== 1) throw new Error(`${r.Codigo}: se esperaba 1 fila y se tocaron ${n}`);
    }
    if (movs.length) {
      const ids = movs.map(m => Number(m.MovimientoId));
      const n = Number(await tx.$executeRawUnsafe(
        `DELETE FROM MovimientosBodega WHERE MovimientoId IN (${ids.map(() => "?").join(",")}) AND Tipo = 'DESUBICACION' AND Motivo LIKE ?`, ...ids, motivo));
      if (n !== ids.length) throw new Error(`Movimientos: se esperaban ${ids.length} y se borraron ${n}`);
    }
    for (const t of TABLAS) {
      const n = Number(await tx.$executeRawUnsafe(`DELETE FROM ${t} WHERE InventarioId = ?`, invId));
      if (n !== respaldo.Tablas[t].length) throw new Error(`${t}: se esperaban ${respaldo.Tablas[t].length} y se borraron ${n}`);
    }
    console.log(`Polines regresados: ${regresos.length} de ${movs.length} · movimientos borrados: ${movs.length}`);
    if (!APLICAR) throw new Prueba();

    const dir = "C:/Users/NEHEMIAS_ALVAREZ/Documents/respaldos";
    fs.mkdirSync(dir, { recursive: true });
    const archivo = `${dir}/borrarInventarioPrueba${invId}_${new Date().toISOString().slice(0, 19).replace(/:/g, "")}.json`;
    fs.writeFileSync(archivo, JSON.stringify(respaldo, null, 1));
    console.log("Respaldo:", archivo);
  }, { timeout: 120000, maxWait: 15000 });

  // Sin inventarios, el siguiente vuelve a ser el #1 (fuera de la transacción: ALTER hace commit).
  if (APLICAR) {
    const [{ n }]: any[] = conv(await prisma.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM InventarioFisico`));
    if (Number(n) === 0) { await prisma.$executeRawUnsafe(`ALTER TABLE InventarioFisico AUTO_INCREMENT = 1`); console.log("El siguiente inventario será el #1"); }
  }
}

async function revertir(archivo: string) {
  const r = JSON.parse(fs.readFileSync(archivo, "utf8"));
  await prisma.$transaction(async (tx: any) => {
    for (const t of [...TABLAS].reverse()) console.log(t, await insertar(tx, t, r.Tablas[t]));
    console.log("MovimientosBodega", await insertar(tx, "MovimientosBodega", r.Movimientos));
    let n = 0;
    for (const g of r.Regresos)
      n += Number(await tx.$executeRawUnsafe(`UPDATE Pallets SET PosicionId = NULL WHERE PalletId = ? AND PosicionId = ?`, g.PalletId, g.PosicionId));
    console.log(`Polines bajados otra vez: ${n} de ${r.Regresos.length}`);
    if (!APLICAR) throw new Prueba();
  }, { timeout: 120000, maxWait: 15000 });
}

try {
  if (REVERTIR) await revertir(REVERTIR);
  else if (Number.isInteger(INV_ID) && INV_ID > 0) await borrar(INV_ID);
  else throw new Error("Falta --id <número de inventario> o --revertir <archivo>");
  console.log("APLICADO");
} catch (e: any) {
  if (e instanceof Prueba) console.log("PRUEBA: todo revertido. Use --aplicar.");
  else { console.error("ERROR:", e.message); process.exitCode = 1; }
} finally { await prisma.$disconnect(); }
