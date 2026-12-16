// Deshace la prueba del usuario del 16 dic 2026 (inventario físico de muestra #1, 15:19–15:40):
//   1. Remisión VL-0163 (borrador de prueba, Administrador): sus 36 cajas de T0618 regresan a bodega,
//      se borran sus 36 SALIDA, sus líneas y el documento; el folio VL vuelve a 162 si nadie sacó otro.
//   2. T0618: el inventario lo bajó de R01-N2-P4 ("va a otra posición") y se subió a R01-N2-P8 →
//      regresa a R01-N2-P4 y se borran esos dos movimientos.
//   3. B0478: las 20 cajas mandadas a Ajustes (polín AJ0001) regresan a B0478; se borran los 20 AJUSTE,
//      el polín AJ0001 y el contador de la bodega AJUSTES vuelve a 0.
//   4. El inventario #1 completo (padrón, lecturas, faltantes) y el contador vuelve a 1.
// Todo por IDs fijos y con la condición repetida en cada UPDATE/DELETE; si algo no está como se
// revisó, se detiene sin tocar nada.
//   npx tsx scripts/borrarPruebaInventarioDemo_20261216.ts             → prueba (transacción revertida)
//   npx tsx scripts/borrarPruebaInventarioDemo_20261216.ts --aplicar   → aplica y deja respaldo
//   npx tsx scripts/borrarPruebaInventarioDemo_20261216.ts --revertir <respaldo.json> [--aplicar]
// OJO: backend/.env apunta a PRODUCCIÓN.
import "dotenv/config";
import fs from "node:fs";
import prisma from "../src/lib/prisma.ts";

const APLICAR = process.argv.includes("--aplicar");
const iRev = process.argv.indexOf("--revertir");
const REVERTIR = iRev >= 0 ? process.argv[iRev + 1] : null;
class Prueba extends Error {}
const conv = (r: any) => JSON.parse(JSON.stringify(r, (_, v) => typeof v === "bigint" ? Number(v) : v));

const INV = 1, REM = 675, FOLIO = "VL-0163", SERIE = "VentaLocal";
const T0618 = 3533, POS_ORIGINAL = 12 /* R01-N2-P4 */, POS_PRUEBA = 16 /* R01-N2-P8 */;
const MOVS_T0618 = [80913, 80984];
const B0478 = 3169, AJ = 3911;
const TABLAS_INV = ["InventarioFaltante", "InventarioLectura", "InventarioRack", "InventarioPolin", "InventarioFisico"];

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

const marcas = (ids: number[]) => ids.map(() => "?").join(",");
async function exacto(tx: any, esperado: number, que: string, sql: string, ...params: any[]) {
  const n = Number(await tx.$executeRawUnsafe(sql, ...params));
  if (n !== esperado) throw new Error(`${que}: se esperaban ${esperado} y se tocaron ${n}`);
  console.log(`  ${que}: ${n}`);
}
function exigir(cond: any, txt: string) { if (!cond) throw new Error(`No está como se revisó: ${txt}`); }

async function borrar() {
  await prisma.$transaction(async (tx: any) => {
    // ── Revisión: todo tiene que estar exactamente como se vio ──
    const [rem] = await filas(tx, "Remisiones", "RemisionId = ? FOR UPDATE", REM);
    exigir(rem && rem.Folio === FOLIO && rem.Estatus === "Borrador" && rem.CreadoPor === "Administrador", `remisión ${FOLIO} borrador del Administrador`);
    const det = await filas(tx, "RemisionDetalle", "RemisionId = ? FOR UPDATE", REM);
    exigir(det.length === 36 && det.every(d => Number(d.Vigente) === 1 && d.RecibidoEn == null), "36 líneas vigentes sin recibir");
    const idsRem = det.map(d => Number(d.MasterId));
    const mRem: any[] = conv(await tx.$queryRawUnsafe(`SELECT MasterId, Estatus, PalletId FROM Masters WHERE MasterId IN (${marcas(idsRem)}) FOR UPDATE`, ...idsRem));
    exigir(mRem.length === 36 && mRem.every(m => m.Estatus === "Salido" && m.PalletId === T0618), "las 36 cajas Salido en T0618");
    const movRem = await filas(tx, "MovimientosBodega", "RemisionId = ?", REM);
    exigir(movRem.length === 36 && movRem.every(m => m.Tipo === "SALIDA"), "36 SALIDA de la remisión");
    const [piso]: any[] = conv(await tx.$queryRaw`SELECT COUNT(*) AS n FROM MovimientoPiso WHERE RemisionId = ${REM}`);
    exigir(piso.n === 0, "sin movimientos de piso");
    const [serie]: any[] = conv(await tx.$queryRaw`SELECT UltimoSecuencial FROM SerieRemision WHERE Tipo = ${SERIE} FOR UPDATE`);

    const [t] : any[] = conv(await tx.$queryRaw`SELECT Estatus, PosicionId FROM Pallets WHERE PalletId = ${T0618} FOR UPDATE`);
    exigir(t.Estatus === "Cerrado" && t.PosicionId === POS_PRUEBA, "T0618 cerrado en R01-N2-P8");
    const [libre]: any[] = conv(await tx.$queryRaw`SELECT COUNT(*) AS n FROM Pallets WHERE PosicionId = ${POS_ORIGINAL}`);
    exigir(libre.n === 0, "R01-N2-P4 libre");
    const movT = await filas(tx, "MovimientosBodega", `MovimientoId IN (${marcas(MOVS_T0618)})`, ...MOVS_T0618);
    exigir(movT.length === 2 && movT.every(m => m.PalletId === T0618)
      && movT.some(m => m.Tipo === "DESUBICACION" && m.PosicionOrigenId === POS_ORIGINAL && String(m.Motivo).startsWith(`Inventario #${INV}:`))
      && movT.some(m => m.Tipo === "INGRESO" && m.PosicionDestinoId === POS_PRUEBA), "los 2 movimientos de T0618");

    const [aj] = await filas(tx, "Pallets", "PalletId = ? FOR UPDATE", AJ);
    exigir(aj && aj.Codigo === "AJ0001" && aj.Estatus === "Ajuste" && aj.BodegaVirtualCodigo === "AJUSTES", "polín AJ0001");
    const movAj = await filas(tx, "MovimientosBodega", "Tipo = 'AJUSTE' AND PalletId = ?", AJ);
    exigir(movAj.length === 20 && movAj.every(m => m.PalletOrigenId === B0478), "20 AJUSTE desde B0478");
    const idsAj = movAj.map(m => Number(m.MasterId));
    const mAj: any[] = conv(await tx.$queryRawUnsafe(`SELECT MasterId, Estatus, PalletId FROM Masters WHERE MasterId IN (${marcas(idsAj)}) FOR UPDATE`, ...idsAj));
    exigir(mAj.length === 20 && mAj.every(m => m.Estatus === "EnAjuste" && m.PalletId === AJ), "las 20 cajas EnAjuste en AJ0001");
    const [enAj]: any[] = conv(await tx.$queryRaw`SELECT COUNT(*) AS n FROM Masters WHERE PalletId = ${AJ}`);
    exigir(enAj.n === 20, "AJ0001 solo con esas 20");
    const [refAj]: any[] = conv(await tx.$queryRaw`SELECT COUNT(*) AS n FROM MovimientosBodega WHERE (PalletId = ${AJ} OR PalletOrigenId = ${AJ}) AND Tipo <> 'AJUSTE'`);
    exigir(refAj.n === 0, "AJ0001 sin otros movimientos");
    const [b]: any[] = conv(await tx.$queryRaw`SELECT Estatus FROM Pallets WHERE PalletId = ${B0478}`);
    exigir(b.Estatus === "Cerrado", "B0478 cerrado");
    const [bv]: any[] = conv(await tx.$queryRaw`SELECT UltimoSecuencial FROM BodegaVirtual WHERE Codigo = 'AJUSTES' FOR UPDATE`);
    exigir(bv.UltimoSecuencial === 1, "contador AJUSTES en 1");

    const [inv] = await filas(tx, "InventarioFisico", "InventarioId = ? FOR UPDATE", INV);
    exigir(inv && inv.PalletAjusteId === AJ, "inventario #1 con AJ0001");
    const otros: any[] = conv(await tx.$queryRaw`
      SELECT MovimientoId FROM MovimientosBodega
      WHERE (Motivo LIKE ${`Inventario #${INV}:%`} OR Tipo IN ('AJUSTE_REGRESO', 'BAJA'))
        AND MovimientoId <> ${MOVS_T0618[0]} AND Tipo <> 'AJUSTE'`);
    exigir(!otros.length, `ningún otro movimiento del inventario (${otros.map(o => o.MovimientoId)})`);

    const respaldo: any = {
      Remision: rem, RemisionDetalle: det, MastersRemision: mRem, MovimientosRemision: movRem, SerieAntes: serie.UltimoSecuencial,
      MovimientosT0618: movT, PalletAjuste: aj, MovimientosAjuste: movAj, MastersAjuste: mAj, BodegaAjustesAntes: bv.UltimoSecuencial,
      Inventario: {},
    };
    for (const tb of TABLAS_INV) respaldo.Inventario[tb] = await filas(tx, tb, "InventarioId = ?", INV);
    console.log("Inventario #1:", Object.fromEntries(TABLAS_INV.map(tb => [tb, respaldo.Inventario[tb].length])));

    // ── 1. Remisión VL-0163 ──
    console.log(`1. ${FOLIO}`);
    await exacto(tx, 36, "cajas regresan a T0618", `UPDATE Masters SET Estatus = 'EnBodega' WHERE MasterId IN (${marcas(idsRem)}) AND Estatus = 'Salido' AND PalletId = ?`, ...idsRem, T0618);
    await exacto(tx, 36, "SALIDA borradas", `DELETE FROM MovimientosBodega WHERE RemisionId = ? AND Tipo = 'SALIDA'`, REM);
    await exacto(tx, 36, "líneas borradas", `DELETE FROM RemisionDetalle WHERE RemisionId = ?`, REM);
    await exacto(tx, 1, "remisión borrada", `DELETE FROM Remisiones WHERE RemisionId = ? AND Estatus = 'Borrador'`, REM);
    const folioLibre = Number(await tx.$executeRawUnsafe(
      `UPDATE SerieRemision SET UltimoSecuencial = 162 WHERE Tipo = ? AND UltimoSecuencial = 163
         AND NOT EXISTS (SELECT 1 FROM Remisiones WHERE Tipo = ? AND Folio >= 'VL-0163')`, SERIE, SERIE));
    console.log(folioLibre ? "  folio VL vuelve a 162 (la siguiente será VL-0163)" : `  folio VL NO se regresó (ya hay ${serie.UltimoSecuencial})`);
    respaldo.FolioRegresado = folioLibre === 1;

    // ── 2. T0618 a su posición ──
    console.log("2. T0618");
    await exacto(tx, 1, "regresa a R01-N2-P4", `UPDATE Pallets SET PosicionId = ? WHERE PalletId = ? AND PosicionId = ?`, POS_ORIGINAL, T0618, POS_PRUEBA);
    await exacto(tx, 2, "movimientos borrados", `DELETE FROM MovimientosBodega WHERE MovimientoId IN (${marcas(MOVS_T0618)}) AND PalletId = ?`, ...MOVS_T0618, T0618);

    // ── 3. Ajustes de B0478 ──
    console.log("3. B0478 / AJ0001");
    await exacto(tx, 20, "cajas regresan a B0478", `UPDATE Masters SET Estatus = 'EnBodega', PalletId = ? WHERE MasterId IN (${marcas(idsAj)}) AND Estatus = 'EnAjuste' AND PalletId = ?`, B0478, ...idsAj, AJ);
    const idsMovAj = movAj.map(m => Number(m.MovimientoId));
    await exacto(tx, 20, "AJUSTE borrados", `DELETE FROM MovimientosBodega WHERE MovimientoId IN (${marcas(idsMovAj)}) AND Tipo = 'AJUSTE'`, ...idsMovAj);

    // ── 4. Inventario #1 y el polín AJ0001 (después: el inventario lo referencia) ──
    console.log("4. Inventario #1");
    for (const tb of TABLAS_INV) {
      await exacto(tx, respaldo.Inventario[tb].length, tb, `DELETE FROM ${tb} WHERE InventarioId = ?`, INV);
    }
    await exacto(tx, 1, "polín AJ0001 borrado", `DELETE FROM Pallets WHERE PalletId = ? AND Estatus = 'Ajuste'
      AND NOT EXISTS (SELECT 1 FROM Masters m WHERE m.PalletId = ?)`, AJ, AJ);
    await exacto(tx, 1, "contador AJUSTES a 0", `UPDATE BodegaVirtual SET UltimoSecuencial = 0 WHERE Codigo = 'AJUSTES' AND UltimoSecuencial = 1`);

    if (!APLICAR) throw new Prueba();
    const dir = "C:/Users/NEHEMIAS_ALVAREZ/Documents/respaldos";
    fs.mkdirSync(dir, { recursive: true });
    const archivo = `${dir}/borrarPruebaInventarioDemo_${new Date().toISOString().slice(0, 19).replace(/:/g, "")}.json`;
    fs.writeFileSync(archivo, JSON.stringify(respaldo, null, 1));
    console.log("Respaldo:", archivo);
  }, { timeout: 120000, maxWait: 15000 });

  if (APLICAR) {
    const [{ n }]: any[] = conv(await prisma.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM InventarioFisico`));
    if (Number(n) === 0) { await prisma.$executeRawUnsafe(`ALTER TABLE InventarioFisico AUTO_INCREMENT = 1`); console.log("El siguiente inventario será el #1"); }
  }
}

async function revertir(archivo: string) {
  const r = JSON.parse(fs.readFileSync(archivo, "utf8"));
  await prisma.$transaction(async (tx: any) => {
    console.log("Pallet AJ", await insertar(tx, "Pallets", [r.PalletAjuste]));
    for (const tb of [...TABLAS_INV].reverse()) console.log(tb, await insertar(tx, tb, r.Inventario[tb]));
    console.log("Remisión", await insertar(tx, "Remisiones", [r.Remision]));
    console.log("Líneas", await insertar(tx, "RemisionDetalle", r.RemisionDetalle));
    console.log("Movimientos", await insertar(tx, "MovimientosBodega", [...r.MovimientosRemision, ...r.MovimientosT0618, ...r.MovimientosAjuste]));
    for (const m of [...r.MastersRemision, ...r.MastersAjuste])
      await tx.$executeRawUnsafe(`UPDATE Masters SET Estatus = ?, PalletId = ? WHERE MasterId = ?`, m.Estatus, m.PalletId, m.MasterId);
    await tx.$executeRawUnsafe(`UPDATE Pallets SET PosicionId = ? WHERE PalletId = ? AND PosicionId = ?`, POS_PRUEBA, T0618, POS_ORIGINAL);
    if (r.FolioRegresado) await tx.$executeRawUnsafe(`UPDATE SerieRemision SET UltimoSecuencial = ? WHERE Tipo = ? AND UltimoSecuencial = 162`, r.SerieAntes, SERIE);
    await tx.$executeRawUnsafe(`UPDATE BodegaVirtual SET UltimoSecuencial = ? WHERE Codigo = 'AJUSTES'`, r.BodegaAjustesAntes);
    if (!APLICAR) throw new Prueba();
  }, { timeout: 120000, maxWait: 15000 });
}

try {
  if (REVERTIR) await revertir(REVERTIR); else await borrar();
  console.log("APLICADO");
} catch (e: any) {
  if (e instanceof Prueba) console.log("PRUEBA: todo revertido. Use --aplicar.");
  else { console.error("ERROR:", e.message); process.exitCode = 1; }
} finally { await prisma.$disconnect(); }
