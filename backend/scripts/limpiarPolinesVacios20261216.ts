// Polines Cerrado sin una sola caja en bodega (16 dic 2026: 195). Se quedaban colgados en "Sin
// posición" para siempre: el traslado vaciaba el origen sin sacarlo de Cerrado y la anulación con
// polín de retorno revivía el origen a Cerrado aunque sus cajas se fueran a otro. Ambos caminos ya
// se corrigieron en el código; esto limpia lo que dejaron.
//   - Si alguna de sus cajas salió en una remisión → 'Despachado' (así lo dejaría la remisión, y
//     una reversa de esa remisión lo puede volver a abrir).
//   - Si nunca despachó nada → 'Cancelado' (vacío y fuera de todas las colas).
// Solo por IDs explícitos, con la misma condición repetida en el UPDATE.
// Sin --aplicar corre en una transacción que se revierte. --revertir <archivo.json> los devuelve a
// como estaban (solo los que sigan en el estado que les puso este script).
import "dotenv/config";
import fs from "node:fs";
import prisma from "../src/lib/prisma.ts";

const APLICAR = process.argv.includes("--aplicar");
const iRev = process.argv.indexOf("--revertir");
const REVERTIR = iRev >= 0 ? process.argv[iRev + 1] : null;
class Prueba extends Error {}
const conv = (r: any) => JSON.parse(JSON.stringify(r, (_, v) => typeof v === "bigint" ? Number(v) : v));

async function limpiar() {
  await prisma.$transaction(async (tx: any) => {
    const polines: any[] = conv(await tx.$queryRawUnsafe(`
      SELECT p.PalletId, p.Codigo, p.Estatus, p.PosicionId, po.Codigo AS PosicionCodigo,
             (SELECT COUNT(*) FROM Masters m WHERE m.PalletId = p.PalletId AND m.Estatus = 'Salido') AS salidos,
             (SELECT COUNT(*) FROM Masters m WHERE m.PalletId = p.PalletId) AS total
      FROM Pallets p LEFT JOIN Posiciones po ON po.PosicionId = p.PosicionId
      WHERE p.Estatus = 'Cerrado'
        AND NOT EXISTS (SELECT 1 FROM Masters m WHERE m.PalletId = p.PalletId AND m.Estatus = 'EnBodega')
      ORDER BY p.PalletId
      FOR UPDATE`));
    for (const p of polines) p.Nuevo = Number(p.salidos) > 0 ? "Despachado" : "Cancelado";

    const desp = polines.filter(p => p.Nuevo === "Despachado");
    const canc = polines.filter(p => p.Nuevo === "Cancelado");
    const ubicados = polines.filter(p => p.PosicionId != null);
    console.log(`Polines Cerrado vacíos: ${polines.length} → Despachado ${desp.length} · Cancelado ${canc.length}`);
    console.log(`Con posición en rack: ${ubicados.length}`, ubicados.map(p => `${p.Codigo}@${p.PosicionCodigo}`).join(", "));
    console.log("Muestra:", polines.slice(0, 5).map(p => `${p.Codigo}(${p.total} cajas, ${p.salidos} salidas) → ${p.Nuevo}`).join(" · "));
    // Un polín vacío que siguiera ocupando una casilla sería otro problema (la casilla está libre
    // en la realidad): se para aquí para revisarlo a mano antes de soltarla.
    if (ubicados.length) throw new Error("Hay polines vacíos con posición: revisarlos antes de seguir");
    if (!polines.length) throw new Prueba();

    for (const [estado, grupo] of [["Despachado", desp], ["Cancelado", canc]] as const) {
      if (!grupo.length) continue;
      const ids = grupo.map(p => Number(p.PalletId));
      const n = Number(await tx.$executeRawUnsafe(`
        UPDATE Pallets p SET p.Estatus = ?
        WHERE p.PalletId IN (${ids.map(() => "?").join(",")}) AND p.Estatus = 'Cerrado' AND p.PosicionId IS NULL
          AND NOT EXISTS (SELECT 1 FROM Masters m WHERE m.PalletId = p.PalletId AND m.Estatus = 'EnBodega')`,
        estado, ...ids));
      if (n !== ids.length) throw new Error(`${estado}: se esperaban ${ids.length} y se tocaron ${n}`);
    }
    const quedan: any[] = conv(await tx.$queryRawUnsafe(`
      SELECT COUNT(*) AS n FROM Pallets p WHERE p.Estatus = 'Cerrado'
        AND NOT EXISTS (SELECT 1 FROM Masters m WHERE m.PalletId = p.PalletId AND m.Estatus = 'EnBodega')`));
    console.log(`Cerrado vacíos después: ${quedan[0].n}`);

    if (!APLICAR) throw new Prueba();
    const dir = "C:/Users/NEHEMIAS_ALVAREZ/Documents/respaldos";
    fs.mkdirSync(dir, { recursive: true });
    const archivo = `${dir}/limpiarPolinesVacios_${new Date().toISOString().slice(0, 19).replace(/:/g, "")}.json`;
    fs.writeFileSync(archivo, JSON.stringify(polines.map(p => ({
      PalletId: p.PalletId, Codigo: p.Codigo, Antes: p.Estatus, PosicionId: p.PosicionId, Nuevo: p.Nuevo,
    })), null, 2));
    console.log("Respaldo:", archivo);
  }, { timeout: 60000, maxWait: 15000 });
}

async function revertir(archivo: string) {
  const filas: any[] = JSON.parse(fs.readFileSync(archivo, "utf8"));
  await prisma.$transaction(async (tx: any) => {
    let n = 0;
    for (const f of filas) {
      n += Number(await tx.$executeRaw`
        UPDATE Pallets SET Estatus = ${f.Antes}, PosicionId = ${f.PosicionId}
        WHERE PalletId = ${Number(f.PalletId)} AND Estatus = ${f.Nuevo}`);
    }
    console.log(`Revertidos ${n} de ${filas.length}`);
    if (!APLICAR) throw new Prueba();
  }, { timeout: 60000, maxWait: 15000 });
}

try {
  if (REVERTIR) await revertir(REVERTIR); else await limpiar();
  console.log("APLICADO");
} catch (e: any) {
  if (e instanceof Prueba) console.log("PRUEBA: todo revertido. Use --aplicar.");
  else { console.error("ERROR:", e.message); process.exitCode = 1; }
} finally { await prisma.$disconnect(); }
