// Prueba de Clasificado Cola "por termo" (17 dic 2026) contra la base real, DENTRO de una transacción que
// SIEMPRE se revierte: se toma un termo del piso (completo) y entra al lote sin clasificar; se reparte en
// varias tallas, cada una en su termo, y los termos a medio llenar se terminan con el siguiente termo
// tomado. El tope al pesar es del lote (lo tomado +2 %).
//   npx tsx scripts/probarClasificadoPorTermo.ts
import "dotenv/config";
import prisma from "../src/lib/prisma.ts";
import { saldoLineas } from "../src/lib/destajoPiso.ts";
import { hoyGT } from "../src/lib/dateGT.ts";
import * as C from "../src/lib/clasificadoCola.ts";

const HOY = hoyGT(), OP = "prueba por termo";
let ok = 0, mal = 0;
const check = (c: boolean, msg: string) => { if (c) { ok++; console.log("  ✔", msg); } else { mal++; console.log("  ✘", msg); } };
const falla = async (fn: () => Promise<any>, contiene: string, msg: string) => {
  try { await fn(); check(false, `${msg} (no falló)`); }
  catch (e: any) { check(String(e.message).includes(contiene), `${msg} → "${e.message}"`); }
};
class Revertir extends Error {}

try {
  await prisma.$transaction(async (tx: any) => {
    await tx.$executeRawUnsafe(`SET SESSION innodb_lock_wait_timeout = 10`);
    // Cliente del lote (obligatorio desde el 22 dic 2026): cualquiera activo, la prueba se revierte.
    const [cli]: any[] = await tx.$queryRawUnsafe(`SELECT Codigo FROM Clientes WHERE Estatus = 'Activo' ORDER BY Codigo LIMIT 1`);
    const CLI = Number(cli.Codigo);
    const ingreso = (lote: string, termo: string, kg: number) => tx.$executeRawUnsafe(`
      INSERT INTO MovimientoPiso (Tipo, FechaProduccion, BodegaDestino, Lote, Clase, Talla, FechaLote, Peso, UM, PesoKg, NumeroTermo, Motivo, RegistradoPor)
      VALUES ('INGRESO', ?, 'CLASIFICADO_COLA', ?, 'D30', 321, '2026-12-01', ?, 'KG', ?, ?, 'fixture', ?)`, HOY, lote, kg, kg, termo, OP);
    await ingreso("ZZCLB01", "A1", 100);
    await ingreso("ZZCLB01", "A2", 80);
    await ingreso("ZZCLB02", "B1", 50);
    await ingreso("ZZCLB03", "C1", 70);
    const linea = (lote: string, termo: string, kg: number) => ({ Lote: lote, Clase: "D30", Talla: 321, FechaLote: "2026-12-01", Kg: kg, Termo: termo });
    const piso = async (lote: string) => Number((await saldoLineas(tx, "CLASIFICADO_COLA", [lote])).reduce((a: number, l: any) => a + l.Kg, 0).toFixed(2));

    const lote = async (id: number) => (await C.tablero(tx, HOY)).Lotes.find((l: any) => l.LoteId === id);

    console.log("1. Tomar un termo del piso: completo y al lote, sin termo destino");
    await falla(() => C.tomar(tx, { ClienteCodigo: CLI, Lote: "ZZCLB01", Clase: "D30", Lineas: [linea("ZZCLB01", "A1", 60)], fecha: HOY, operador: OP }),
      "se toma completo", "no toma una parte del termo (60 de 100)");
    const a1 = await C.tomar(tx, { ClienteCodigo: CLI, Lote: "ZZCLB01", Clase: "D30", Lineas: [linea("ZZCLB01", "A1", 100)], fecha: HOY, operador: OP });
    let l1 = await lote(a1.LoteId);
    check(a1.Kg === 100 && await piso("ZZCLB01") === 80 && l1?.SinClasificar === 100 && l1?.Termos.length === 0,
      "A1 (100 kg): al piso quedan 80; el lote tiene 100 sin clasificar y ningún termo");
    const t0 = await C.tablero(tx, HOY);
    check(t0.Tomas.find((x: any) => x.Grupo === a1.Grupo)?.Termos === "A1", "movimientos: tomado el termo A1");

    console.log("2. A1 se reparte en 3 tallas, cada una en su termo");
    const zb1 = await C.abrirTermo(tx, { LoteId: a1.LoteId, NumeroTermo: "ZB-1", Talla: 321, operador: OP });
    const zb2 = await C.abrirTermo(tx, { LoteId: a1.LoteId, NumeroTermo: "ZB-2", Talla: 225, operador: OP });
    const zb3 = await C.abrirTermo(tx, { LoteId: a1.LoteId, NumeroTermo: "ZB-3", Talla: 336, operador: OP });
    await C.agregarPeso(tx, zb1.TermoId, { Kg: 40, operador: OP });
    await C.agregarPeso(tx, zb2.TermoId, { Kg: 35, operador: OP });
    await C.agregarPeso(tx, zb3.TermoId, { Kg: 25, operador: OP });
    l1 = await lote(a1.LoteId);
    check(l1?.Termos.length === 3 && l1?.EnTermos === 100 && l1?.SinClasificar === 0, "40 + 35 + 25 = 100: A1 queda clasificado");
    const p2 = await C.agregarPeso(tx, zb1.TermoId, { Kg: 2, operador: OP });
    check(p2.Total === 42, "hasta 102 de 100 tomados (2 %) se deja");
    await falla(() => C.agregarPeso(tx, zb2.TermoId, { Kg: 0.5, operador: OP }), "pasa del 2 %", "102.5 de 100: el lote no deja");

    console.log("3. Los termos a medio llenar se terminan con el siguiente termo del piso");
    await C.tomar(tx, { ClienteCodigo: CLI, LoteId: a1.LoteId, Lineas: [linea("ZZCLB01", "A2", 80)], fecha: HOY, operador: OP });
    check(await piso("ZZCLB01") === 0, "A2 (80 kg) tomado: el piso de ZZCLB01 queda en 0");
    const p102 = await C.agregarPeso(tx, zb1.TermoId, { Kg: 60, operador: OP });
    const p55 = await C.agregarPeso(tx, zb2.TermoId, { Kg: 20, operador: OP });
    check(p102.Total === 102 && p55.Total === 55, "ZB-1 sigue de 42 a 102 y ZB-2 de 35 a 55 con lo de A2");
    const p26 = await C.agregarPeso(tx, zb3.TermoId, { Kg: 1.6, operador: OP });
    check(p26.Total === 26.6, "el lote llega a 183.6 de 180: justo el 2 %");
    await falla(() => C.agregarPeso(tx, zb3.TermoId, { Kg: 0.1, operador: OP }), "pasa del 2 %", "ni un kilo más en el lote");

    console.log("4. Otro lote, quitar la toma y borrar termos");
    await falla(() => C.abrirTermo(tx, { Lote: "ZZCLB02", Clase: "D30", NumeroTermo: "ZB-4", Talla: 321, operador: OP }), "Tome primero", "sin tomar nada no se abre termo");
    const b1 = await C.tomar(tx, { ClienteCodigo: CLI, Lote: "ZZCLB02", Clase: "D30", Lineas: [linea("ZZCLB02", "B1", 50)], fecha: HOY, operador: OP });
    check(b1.LoteId !== a1.LoteId && await piso("ZZCLB02") === 0, "B1 entra a su propio lote");
    await falla(() => C.abrirTermo(tx, { LoteId: b1.LoteId, NumeroTermo: "ZB-1", Talla: 321, operador: OP }), "ya está abierto", "no abre otro ZB-1");
    const zb4 = await C.abrirTermo(tx, { LoteId: b1.LoteId, NumeroTermo: "ZB-4", Talla: 321, operador: OP });
    await falla(() => C.quitarToma(tx, a1.Grupo), "ya se clasificó", "no quita la toma de A1: el lote ya pesó 183.6 de 180");
    await C.quitarToma(tx, b1.Grupo);
    check(await piso("ZZCLB02") === 50, "quitar la toma de B1: vuelve al piso");
    await C.borrarTermo(tx, zb4.TermoId);
    const [lb]: any[] = await tx.$queryRawUnsafe(`SELECT COUNT(*) n FROM ClasificadoLote WHERE LoteId = ?`, b1.LoteId);
    check(Number(lb.n) === 0, "y al borrar su termo vacío, el lote ZZCLB02 se va");
    await C.borrarTermo(tx, zb3.TermoId);
    l1 = await lote(a1.LoteId);
    check(l1?.SinClasificar === 23, `borrar ZB-3: sus 26.6 kg vuelven a sin clasificar (${l1?.SinClasificar} = 180 − 157)`);

    console.log("5. Mandar un termo");
    const m = await C.mandar(tx, zb1.TermoId, { Destino: "PELADO", fecha: HOY, operador: OP });
    check(m.Kg === 102 && m.Ganancia === 0, "ZB-1 (talla 321) se manda a Pelado con 102 kg");
    const yaClasificado: any = (await saldoLineas(tx, "PELADO", ["ZZCLB01"]))[0];
    check(yaClasificado?.Kg === 102 && yaClasificado?.NoClasificado === false, "en Pelado, lo clasificado NO lleva la nota \"MP no se clasificó\"");

    console.log("6. Mandar a otra área un termo del piso, sin clasificar");
    const c1 = linea("ZZCLB03", "C1", 70);
    await falla(() => C.mandarDelPiso(tx, { Linea: c1, Destino: "DESCONGELADO", fecha: HOY, operador: OP }), "Escoja a qué área", "Descongelado no recibe");
    await falla(() => C.mandarDelPiso(tx, { Linea: { ...c1, Kg: 30 }, Destino: "PELADO", fecha: HOY, operador: OP }), "se manda completo", "no manda una parte (30 de 70)");
    const mp = await C.mandarDelPiso(tx, { Linea: c1, Destino: "PELADO", Nota: "no se alcanzó", fecha: HOY, operador: OP });
    const enPelado = async () => (await saldoLineas(tx, "PELADO", ["ZZCLB03"]))[0];
    let pl: any = await enPelado();
    check(mp.Kg === 70 && await piso("ZZCLB03") === 0 && pl?.Kg === 70 && pl?.Talla === 321 && pl?.TermosDetalle?.[0]?.Termo === "C1"
      && (pl?.VieneDe ?? []).includes("CLASIFICADO_COLA") && pl?.NoClasificado === true, "C1 sale completo: el piso queda en 0 y Pelado lo tiene (70 kg, talla 321, termo C1, de Clasificado Cola, nota MP no se clasificó)");
    const tm = await C.tablero(tx, HOY);
    check(tm.MandadosPiso.some((x: any) => x.MovimientoId === mp.MovimientoId && x.NombreDestino && x.Kg === 70), "sale en Movimientos como mandado sin clasificar");
    await C.quitarMandadoDelPiso(tx, mp.MovimientoId);
    pl = await enPelado();
    check(await piso("ZZCLB03") === 70 && !(pl?.Kg > 0), "quitarlo: vuelve al piso de Clasificado y Pelado ya no lo tiene");
    const mp2 = await C.mandarDelPiso(tx, { Linea: c1, Destino: "PELADO", fecha: HOY, operador: OP });
    await tx.$executeRawUnsafe(`
      INSERT INTO MovimientoPiso (Tipo, FechaProduccion, BodegaOrigen, Lote, Clase, Talla, FechaLote, Peso, UM, PesoKg, NumeroTermo, Motivo, RegistradoPor)
      VALUES ('CONSUMO', ?, 'PELADO', 'ZZCLB03', 'D30', 321, '2026-12-01', 70, 'KG', 70, 'C1', 'prueba: Pelado lo tomó', ?)`, HOY, OP);
    await falla(() => C.quitarMandadoDelPiso(tx, mp2.MovimientoId), "ya usó el termo C1", "si Pelado ya lo tomó, no se quita");

    throw new Revertir();
  }, { maxWait: 10_000, timeout: 300_000 });
} catch (e) {
  if (!(e instanceof Revertir)) { console.error(e); mal++; }
}
const [q]: any[] = await prisma.$queryRawUnsafe(`
  SELECT (SELECT COUNT(*) FROM MovimientoPiso WHERE Lote LIKE 'ZZCLB%') + (SELECT COUNT(*) FROM ClasificadoTermo WHERE NumeroTermo LIKE 'ZB-%') AS n`);
console.log(`\n${ok} bien, ${mal} mal (todo revertido; filas de prueba que quedaron: ${Number(q.n)})`);
await prisma.$disconnect();
process.exit(mal ? 1 : 0);
