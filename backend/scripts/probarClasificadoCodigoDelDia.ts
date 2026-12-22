// Prueba del CÓDIGO DEL DÍA en Clasificado Cola (17 dic 2026) contra la base real, DENTRO de una
// transacción que SIEMPRE se revierte: al tomar del piso el lote sale con el código del día de proceso,
// como en Destajo; otro origen de la misma piscina ese día se suma al mismo lote; lo bajado vuelve con su
// código de origen y al retomarlo cae en el mismo lote; lo mandado sale con el código del día; Unir saca el
// código del día del origen escogido.
//   npx tsx scripts/probarClasificadoCodigoDelDia.ts
import "dotenv/config";
import prisma from "../src/lib/prisma.ts";
import { saldoLineas } from "../src/lib/destajoPiso.ts";
import { hoyGT } from "../src/lib/dateGT.ts";
import { segmentoFecha } from "../src/lib/codigoLote.ts";
import * as C from "../src/lib/clasificadoCola.ts";

const HOY = hoyGT(), OP = "prueba codigo del dia";
let ok = 0, mal = 0;
const check = (c: boolean, msg: string) => { if (c) { ok++; console.log("  ✔", msg); } else { mal++; console.log("  ✘", msg); } };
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
    await ingreso("G101Q014", "Q1", 100);
    await ingreso("G102Q014", "Q2", 50);
    await ingreso("G103K025", "K1", 40);
    await ingreso("G104K025", "K2", 30);
    await ingreso("ZZCLD01", "Z1", 20);
    const linea = (lote: string, termo: string, kg: number) => ({ Lote: lote, Clase: "D30", Talla: 321, FechaLote: "2026-12-01", Kg: kg, Termo: termo });
    const piso = async (lote: string) => Number((await saldoLineas(tx, "CLASIFICADO_COLA", [lote])).reduce((a: number, l: any) => a + l.Kg, 0).toFixed(2));
    const loteDe = async (id: number) => {
      const [l]: any[] = await tx.$queryRawUnsafe(`SELECT Lote FROM ClasificadoLote WHERE LoteId = ?`, id);
      const os: any[] = await tx.$queryRawUnsafe(`SELECT LoteOrigen FROM ClasificadoLoteOrigen WHERE LoteId = ? ORDER BY LoteOrigen`, id);
      return { Lote: String(l?.Lote), Origenes: os.map(o => String(o.LoteOrigen)) };
    };
    const Q = `${segmentoFecha(HOY)}Q014`, K = `${segmentoFecha(HOY)}K025`;

    console.log(`1. Al tomar, el lote sale con el código del día (${Q})`);
    const tab0 = await C.tablero(tx, HOY);
    check(tab0.Lotes.find((l: any) => l.Lote === "G101Q014" && !l.LoteId)?.CodigoDelDia === Q, `sin empezar, el tablero avisa que saldría como ${Q}`);
    const t1 = await C.tomar(tx, { ClienteCodigo: CLI, Lote: "G101Q014", Clase: "D30", Lineas: [linea("G101Q014", "Q1", 100)], fecha: HOY, operador: OP });
    let l1 = await loteDe(t1.LoteId);
    check(l1.Lote === Q && l1.Origenes.join() === "G101Q014", `G101Q014 → lote ${l1.Lote}, origen ${l1.Origenes.join()}`);
    const [ab]: any[] = await tx.$queryRawUnsafe(`SELECT COUNT(*) n FROM ClasificadoLote WHERE Lote = ? AND Clase = 'D30' AND Estado = 'Abierto'`, Q);
    check(Number(ab.n) === 1, "un solo lote abierto con ese código");

    console.log("2. Otro origen de la misma piscina ese día se suma al mismo lote (como Destajo)");
    const t2 = await C.tomar(tx, { ClienteCodigo: CLI, Lote: "G102Q014", Clase: "D30", Lineas: [linea("G102Q014", "Q2", 50)], fecha: HOY, operador: OP });
    l1 = await loteDe(t1.LoteId);
    check(t2.LoteId === t1.LoteId && l1.Origenes.join() === "G101Q014,G102Q014", `G102Q014 cae en ${Q} (orígenes ${l1.Origenes.join(" + ")})`);
    const tab1 = await C.tablero(tx, HOY);
    const card = tab1.Lotes.find((l: any) => l.LoteId === t1.LoteId);
    check(card?.Lote === Q && card?.Cuadre?.Tomado === 150, `el tablero lo muestra como ${Q} con 150 tomados`);

    console.log("3. Lo bajado vuelve con su código de ORIGEN y al retomarlo cae en el mismo lote");
    const ter = await C.abrirTermo(tx, { LoteId: t1.LoteId, NumeroTermo: "ZQ-1", Talla: 225, operador: OP });
    await C.agregarPeso(tx, ter.TermoId, { Kg: 120, operador: OP });
    const b = await C.bajar(tx, t1.LoteId, { Kg: 30, Termo: "ZQ-B", fecha: HOY, operador: OP });
    const [mb]: any[] = await tx.$queryRawUnsafe(`SELECT Lote, Motivo FROM MovimientoPiso WHERE MovimientoId = ?`, b.Grupo);
    check(mb.Lote === "G101Q014" && String(mb.Motivo).includes(Q), `BAJADO con Lote ${mb.Lote} (el origen de más kilos) y el código en el motivo`);
    check(await piso("G101Q014") === 30, "al piso quedan 30 de G101Q014");
    const tab2 = await C.tablero(tx, HOY);
    check(tab2.Lotes.some((l: any) => l.LoteId === t1.LoteId && l.AlPiso === 30) && !tab2.Lotes.some((l: any) => !l.LoteId && l.Lote === "G101Q014"),
      `en el tablero lo bajado se ve dentro de ${Q}, no como lote suelto`);
    const t3 = await C.tomar(tx, { ClienteCodigo: CLI, LoteId: t1.LoteId, Lineas: [linea("G101Q014", "ZQ-B", 30)], fecha: HOY, operador: OP });
    check(t3.LoteId === t1.LoteId && await piso("G101Q014") === 0, "retomarlo lo regresa al mismo lote");

    console.log("4. Lo mandado sale con el código del día");
    const m = await C.mandar(tx, ter.TermoId, { Destino: "PELADO", fecha: HOY, operador: OP });
    const [mt]: any[] = await tx.$queryRawUnsafe(`SELECT Lote, BodegaDestino, PesoKg FROM MovimientoPiso WHERE MovimientoId = ?`, m.MovimientoId);
    check(mt.Lote === Q && mt.BodegaDestino === "PELADO" && Number(mt.PesoKg) === 120, `TRASLADO a Pelado como ${mt.Lote} con ${Number(mt.PesoKg)} kg`);
    const pel = (await saldoLineas(tx, "PELADO", [Q])).find((x: any) => x.Clase === "D30");
    check(!!pel && pel.Talla === 225, `Pelado lo tiene al piso como ${Q} 225`);
    await C.regresar(tx, ter.TermoId);
    check(!(await saldoLineas(tx, "PELADO", [Q])).some((x: any) => x.Clase === "D30" && x.Kg > 0.001), "regresar el termo lo quita de Pelado");

    console.log(`5. Unir: el código del día sale del origen escogido (${K})`);
    const u = await C.unir(tx, { Lotes: [{ Lote: "G103K025", Clase: "D30" }, { Lote: "G104K025", Clase: "D30" }], Base: "G104K025", fecha: HOY, operador: OP });
    const lu = await loteDe(u.LoteId);
    check(u.Lote === K && lu.Lote === K && lu.Origenes.join() === "G103K025,G104K025", `G103K025 + G104K025 → ${lu.Lote}`);
    const t4 = await C.tomar(tx, { ClienteCodigo: CLI, LoteId: u.LoteId, fecha: HOY, operador: OP });
    check(t4.LoteId === u.LoteId && t4.Kg === 70, "tomar el lote unido se lleva los 70 kg de los dos");
    // Unir un lote ya empezado con otro suelto: conserva su código; desde la pantalla llega por orígenes.
    await ingreso("G105K025", "K3", 10);
    const u2 = await C.unir(tx, { Lotes: [{ Lote: "G103K025", Clase: "D30" }, { Lote: "G104K025", Clase: "D30" }, { Lote: "G105K025", Clase: "D30" }],
      Base: K, fecha: HOY, operador: OP });
    check(u2.LoteId === u.LoteId && u2.Lote === K && (await loteDe(u.LoteId)).Origenes.length === 3, `G105K025 se une a ${K} ya empezado`);

    console.log("6. Código que no se puede leer: se queda con el de origen");
    const z = await C.tomar(tx, { ClienteCodigo: CLI, Lote: "ZZCLD01", Clase: "D30", Lineas: [linea("ZZCLD01", "Z1", 20)], fecha: HOY, operador: OP });
    check((await loteDe(z.LoteId)).Lote === "ZZCLD01", "ZZCLD01 → ZZCLD01");

    throw new Revertir();
  }, { timeout: 300000, maxWait: 15000 });
} catch (e: any) {
  if (!(e instanceof Revertir)) { mal++; console.log("ERROR:", e.message); }
}
const [q]: any[] = await prisma.$queryRawUnsafe(`SELECT COUNT(*) n FROM MovimientoPiso WHERE RegistradoPor = ?`, OP);
console.log(`\n${ok} bien, ${mal} mal (todo revertido; filas de prueba que quedaron: ${Number(q.n)})`);
await prisma.$disconnect();
process.exitCode = mal ? 1 : 0;
