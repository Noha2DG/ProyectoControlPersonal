// Prueba de Clasificado Cola (src/lib/clasificadoCola.ts) contra la base real, DENTRO de una transacción
// que SIEMPRE se revierte: los lotes son inventados (ZZCLA0x) y no queda nada escrito.
// Modelo "tomar del piso por lote" (16 dic 2026): el piso baja al tomar; lo no clasificado se baja al piso.
//   npx tsx scripts/probarClasificadoCola.ts
import "dotenv/config";
import prisma from "../src/lib/prisma.ts";
import { saldoLineas } from "../src/lib/destajoPiso.ts";
import { hoyGT } from "../src/lib/dateGT.ts";
import * as C from "../src/lib/clasificadoCola.ts";

const HOY = hoyGT(), OP = "prueba clasificado";
let ok = 0, mal = 0;
const check = (c: boolean, msg: string) => { if (c) { ok++; console.log("  ✔", msg); } else { mal++; console.log("  ✘", msg); } };
const falla = async (fn: () => Promise<any>, contiene: string, msg: string) => {
  try { await fn(); check(false, `${msg} (no falló)`); }
  catch (e: any) { check(String(e.message).includes(contiene), `${msg} → "${e.message}"`); return e; }
};
class Revertir extends Error {}

try {
  await prisma.$transaction(async (tx: any) => {
    await tx.$executeRawUnsafe(`SET SESSION innodb_lock_wait_timeout = 10`);
    // Cliente del lote (obligatorio desde el 22 dic 2026): cualquiera activo, la prueba se revierte.
    const [cli]: any[] = await tx.$queryRawUnsafe(`SELECT Codigo FROM Clientes WHERE Estatus = 'Activo' ORDER BY Codigo LIMIT 1`);
    const CLI = Number(cli.Codigo);
    const ingreso = (lote: string, clase: string, talla: number, termo: string, kg: number, fechaLote: string) =>
      tx.$executeRawUnsafe(`
        INSERT INTO MovimientoPiso (Tipo, FechaProduccion, BodegaDestino, Lote, Clase, Talla, FechaLote, Peso, UM, PesoKg, NumeroTermo, Motivo, RegistradoPor)
        VALUES ('INGRESO', ?, 'CLASIFICADO_COLA', ?, ?, ?, ?, ?, 'KG', ?, ?, 'fixture', ?)`, HOY, lote, clase, talla, fechaLote, kg, kg, termo, OP);
    await ingreso("ZZCLA01", "D30", 321, "T1", 100, "2026-12-01");
    await ingreso("ZZCLA01", "D30", 321, "T2", 80, "2026-12-01");
    await ingreso("ZZCLA02", "D30", 321, "T3", 50, "2026-12-02");
    await ingreso("ZZCLA03", "D31", 225, "T4", 40, "2026-12-02");
    await ingreso("ZZCLA04", "D30", 321, "T5", 30, "2026-12-10");
    const piso = async (bodega: string, lote: string) =>
      Number((await saldoLineas(tx, bodega, [lote])).reduce((a: number, l: any) => a + l.Kg, 0).toFixed(2));
    const lote = async (loteId: number) => (await C.tablero(tx, HOY)).Lotes.find((l: any) => l.LoteId === loteId);

    console.log("1. Tablero");
    let t = await C.tablero(tx, HOY);
    const gA = t.Lotes.find((l: any) => l.Lote === "ZZCLA01");
    check(gA?.LoteId === null && gA?.AlPiso === 180, "ZZCLA01 al piso, sin tomar, 180 kg");
    await falla(() => C.abrirTermo(tx, { Lote: "ZZCLA01", Clase: "D30", NumeroTermo: "900", Talla: 321, operador: OP }), "Tome primero", "sin tomarlo no se abre termo");

    console.log("2. Tomar del piso");
    await falla(() => C.tomar(tx, { ClienteCodigo: CLI, Lote: "ZZCLA01", Clase: "D30", Lineas: [{ Lote: "ZZCLA01", Clase: "D30", Talla: 321, FechaLote: "2026-12-01", Kg: 90, Termo: "T2" }],
      fecha: HOY, operador: OP }), "solo quedan 80.00", "no toma de un termo más de lo que tiene");
    const tA = await C.tomar(tx, { ClienteCodigo: CLI, Lote: "ZZCLA01", Clase: "D30", Lineas: [{ Lote: "ZZCLA01", Clase: "D30", Talla: 321, FechaLote: "2026-12-01", Kg: 100, Termo: "T1" }],
      fecha: HOY, operador: OP });
    check(tA.LoteId > 0 && tA.Kg === 100 && await piso("CLASIFICADO_COLA", "ZZCLA01") === 80, "toma el termo T1 (100 kg): al piso quedan 80");
    let gL = await lote(tA.LoteId);
    check(gL?.AlPiso === 80 && gL?.EnProceso === 100 && gL?.Lineas[0]?.TermosDetalle?.[0]?.Termo === "T2", "el tablero: 80 al piso (T2) y 100 en proceso");
    const tA2 = await C.tomar(tx, { ClienteCodigo: CLI, LoteId: tA.LoteId, fecha: HOY, operador: OP });
    check(tA2.Kg === 80 && await piso("CLASIFICADO_COLA", "ZZCLA01") === 0, "toma el resto del lote (80): el piso queda en 0");
    await falla(() => C.tomar(tx, { ClienteCodigo: CLI, LoteId: tA.LoteId, fecha: HOY, operador: OP }), "no queda nada", "ya no hay qué tomar");

    console.log("3. Termo, pesos y talla");
    await falla(() => C.abrirTermo(tx, { LoteId: tA.LoteId, NumeroTermo: "901", operador: OP }), "Escoja la talla", "sin talla no se abre el termo");
    const t1 = await C.abrirTermo(tx, { LoteId: tA.LoteId, NumeroTermo: " 901 ", Talla: 321, operador: OP });
    await falla(() => C.abrirTermo(tx, { LoteId: tA.LoteId, NumeroTermo: "901", Talla: 321, operador: OP }), "ya está abierto", "no deja dos termos 901 abiertos");
    await C.agregarPeso(tx, t1.TermoId, { Kg: 25.5, operador: OP });
    await C.agregarPeso(tx, t1.TermoId, { Kg: 30, operador: OP });
    const p3 = await C.agregarPeso(tx, t1.TermoId, { Kg: "24.5", operador: OP });
    check(p3.Total === 80, "tres pesos suman 80 kg");
    await falla(() => C.agregarPeso(tx, t1.TermoId, { Kg: 2550, operador: OP }), "no es el peso de una canasta", "rechaza un peso imposible");
    await falla(() => C.editarTermo(tx, t1.TermoId, { Talla: "", operador: OP }), "obligatoria", "la talla no se puede quitar");
    await C.editarTermo(tx, t1.TermoId, { Talla: 341, operador: OP });
    await falla(() => C.mandar(tx, t1.TermoId, { Destino: "DESCONGELADO", fecha: HOY, operador: OP }), "Escoja a dónde", "Descongelado no es destino");

    console.log("4. Mandar a Pelado y regresar");
    const m1 = await C.mandar(tx, t1.TermoId, { Destino: "PELADO", fecha: HOY, operador: OP });
    check(m1.Kg === 80 && m1.Ganancia === 0, "manda 80 kg");
    const lp = (await saldoLineas(tx, "PELADO", ["ZZCLA01"]))[0];
    check(lp?.Kg === 80 && lp?.Talla === 341 && lp?.TermosDetalle?.[0]?.Termo === "901" && lp?.FechaLote === "2026-12-01",
      "Pelado tiene el termo 901 con 80 kg, la talla de QC (341) y la fecha del lote");
    check(await piso("CLASIFICADO_COLA", "ZZCLA01") === 0 && (await lote(tA.LoteId))?.EnProceso === 100, "mandar no toca el piso: en proceso quedan 100");
    await C.regresar(tx, t1.TermoId);
    check(await piso("PELADO", "ZZCLA01") === 0 && (await lote(tA.LoteId))?.EnProceso === 180, "regresar: Pelado en 0 y vuelven a estar 180 en proceso");
    await C.mandar(tx, t1.TermoId, { Destino: "PELADO", fecha: HOY, operador: OP });

    console.log("5. Pasar de lo tomado, hasta el 2 %");
    const t2 = await C.abrirTermo(tx, { LoteId: tA.LoteId, NumeroTermo: "902", Talla: 336, operador: OP });
    await C.agregarPeso(tx, t2.TermoId, { Kg: 60, operador: OP });
    // 17 dic 2026: el tope se aplica al PESAR (antes solo al mandar).
    await falla(() => C.agregarPeso(tx, t2.TermoId, { Kg: 45, operador: OP }), "pasa del 2 %", "80 mandados + 105 en el termo de 180 tomados: no deja pesar");
    await C.agregarPeso(tx, t2.TermoId, { Kg: 41, operador: OP });
    const m2 = await C.mandar(tx, t2.TermoId, { Destino: "TRATAMIENTO", fecha: HOY, operador: OP });
    check(m2.Kg === 101 && m2.Ganancia === 1 && await piso("TRATAMIENTO", "ZZCLA01") === 101, "80 + 101 de 180: 1 kg de más, Tratamiento recibe 101");
    // 17 dic 2026: descarte y bajar van por lote con el margen del 2 % aunque todo ya esté mandado (-1 + 3.6 = 2.6).
    await falla(() => C.descartar(tx, { LoteId: tA.LoteId, Kg: 3, fecha: HOY, operador: OP }), "hasta 2.60", "todo mandado: descarta hasta el 2 % (2.60)");
    const dA = await C.descartar(tx, { LoteId: tA.LoteId, Kg: 2, fecha: HOY, operador: OP });
    check(dA.Kg === 2, "todo mandado y 1 kg de más: aún se anotan 2 kg de descarte");
    await C.quitarDescarte(tx, dA.Grupo);

    console.log("6. Terminar dentro del rango y la hoja cuadra");
    const fin = await C.terminar(tx, tA.LoteId, { fecha: HOY, operador: OP });
    check(fin.Entro === 180 && fin.Mandado === 181 && fin.Ganancia === 1 && fin.Pct === -0.56 && !fin.FueraDeRango,
      `terminado: entró 180, salió 181, diferencia ${fin.Pct} %`);
    const [h]: any[] = await tx.$queryRawUnsafe(`
      SELECT h.HojaId, ROUND(SUM(CASE WHEN m.HojaDestinoId = h.HojaId THEN m.PesoKg ELSE 0 END), 2) AS entra,
             ROUND(SUM(CASE WHEN m.HojaOrigenId = h.HojaId THEN m.PesoKg ELSE 0 END), 2) AS sale
        FROM HojaProceso h JOIN MovimientoPiso m ON m.HojaDestinoId = h.HojaId OR m.HojaOrigenId = h.HojaId
       WHERE h.BodegaCodigo = 'CLASIFICADO_COLA' AND h.FechaProduccion = ? AND m.Lote = 'ZZCLA01' GROUP BY h.HojaId`, HOY);
    // Solo lo del lote de prueba: la hoja del día es la real y puede traer tomas de verdad (17 dic 2026).
    check(h && Number(h.entra) === Number(h.sale), `la hoja ${h?.HojaId} recibe y entrega lo mismo de ZZCLA01 (${h?.entra} = ${h?.sale})`);
    const cu = await C.cuadreLote(tx, tA.LoteId);
    check(cu.PorTalla.length === 2 && cu.PorTalla[0].Talla === 336 && cu.PorTalla[0].Kg === 101 && cu.TallaEtiqueta[0]?.Talla === 321 && cu.Tomado === 180,
      "cuadre: tomado 180 como 321 → 336: 101 kg, 341: 80 kg");
    await falla(() => C.regresar(tx, t1.TermoId), "ya se terminó", "no se regresa un termo de un lote terminado");

    console.log("7. Reabrir y el destino que ya tomó el termo");
    await C.reabrir(tx, tA.LoteId);
    await tx.$executeRawUnsafe(`
      INSERT INTO MovimientoPiso (Tipo, FechaProduccion, BodegaOrigen, Lote, Clase, Talla, FechaLote, Peso, UM, PesoKg, NumeroTermo, Motivo, RegistradoPor)
      VALUES ('AJUSTE', ?, 'PELADO', 'ZZCLA01', 'D30', 341, '2026-12-01', 80, 'KG', 80, '901', 'Pelado lo tomó', ?)`, HOY, OP);
    await falla(() => C.regresar(tx, t1.TermoId), "ya usó el termo 901", "si Pelado ya lo tomó, no se regresa");
    await C.terminar(tx, tA.LoteId, { fecha: HOY, operador: OP });

    console.log("8. Descarte y bajar al piso");
    await falla(() => C.descartar(tx, { Lote: "ZZCLA02", Clase: "D30", Kg: 1, fecha: HOY, operador: OP }), "Tome primero", "sin tomarlo no se descarta");
    const tB = await C.tomar(tx, { ClienteCodigo: CLI, Lote: "ZZCLA02", Clase: "D30", fecha: HOY, operador: OP });
    const t3 = await C.abrirTermo(tx, { LoteId: tB.LoteId, NumeroTermo: "903", Talla: 321, operador: OP });
    await C.agregarPeso(tx, t3.TermoId, { Kg: 20, operador: OP });
    await falla(() => C.descartar(tx, { LoteId: tB.LoteId, Kg: 40, fecha: HOY, operador: OP }), "hasta 31.00", "no descarta más de lo que falta clasificar + 2 % (31)");
    const d = await C.descartar(tx, { LoteId: tB.LoteId, Kg: 10, Motivo: "rota", fecha: HOY, operador: OP });
    await falla(() => C.bajar(tx, tB.LoteId, { Kg: 25, fecha: HOY, operador: OP }), "hasta 21.00", "no baja más de lo que falta clasificar + 2 % (21)");
    const b = await C.bajar(tx, tB.LoteId, { Kg: 20, Termo: "b1", fecha: HOY, operador: OP });
    const lb = (await saldoLineas(tx, "CLASIFICADO_COLA", ["ZZCLA02"]))[0];
    check(lb?.Kg === 20 && lb?.Talla === 321 && lb?.FechaLote === "2026-12-02" && lb?.TermosDetalle?.[0]?.Termo === "B1",
      "lo bajado vuelve al piso: 20 kg, talla de la etiqueta, en el termo B1");
    gL = await lote(tB.LoteId);
    check(gL?.AlPiso === 20 && gL?.EnProceso === 20 && gL?.EnTermos === 20 && gL?.SinClasificar === 0,
      "tablero: 20 al piso, 20 en proceso (en termos), 0 sin clasificar");
    await falla(() => C.quitarToma(tx, tB.Grupo), "no se puede quitar", "la toma ya trabajada no se quita");
    await C.quitarBajado(tx, b.Grupo);
    check(await piso("CLASIFICADO_COLA", "ZZCLA02") === 0, "quitar el bajado lo regresa al proceso");
    await C.quitarDescarte(tx, d.Grupo);
    check((await lote(tB.LoteId))?.SinClasificar === 30, "quitar el descarte: 30 sin clasificar otra vez");
    await C.descartar(tx, { LoteId: tB.LoteId, Kg: 10, fecha: HOY, operador: OP });
    await C.bajar(tx, tB.LoteId, { Kg: 20, fecha: HOY, operador: OP });

    console.log("9. Unir lotes");
    await falla(() => C.unir(tx, { Lotes: [{ Lote: "ZZCLA02", Clase: "D30" }, { Lote: "ZZCLA03", Clase: "D31" }], Base: "ZZCLA02", operador: OP }),
      "misma clase", "no une clases distintas");
    await falla(() => C.unir(tx, { Lotes: [{ Lote: "ZZCLA02", Clase: "D30" }, { Lote: "ZZCLA04", Clase: "D30" }], Base: "ZZCLA04", operador: OP }),
      "se unen a ZZCLA02", "si uno ya se clasifica, los demás se le unen con su código");
    const u = await C.unir(tx, { Lotes: [{ Lote: "ZZCLA02", Clase: "D30" }, { Lote: "ZZCLA04", Clase: "D30" }], Base: "ZZCLA02", operador: OP });
    check(u.LoteId === tB.LoteId && u.Origenes.length === 2, "ZZCLA04 se une a ZZCLA02");
    t = await C.tablero(tx, HOY);
    check(t.Lotes.find((l: any) => l.LoteId === tB.LoteId)?.AlPiso === 50 && !t.Lotes.some((l: any) => l.Lote === "ZZCLA04"),
      "el tablero los muestra juntos: 50 al piso (20 bajados + 30 de ZZCLA04)");
    const tB2 = await C.tomar(tx, { ClienteCodigo: CLI, LoteId: tB.LoteId, fecha: HOY, operador: OP });
    check(tB2.Kg === 50 && await piso("CLASIFICADO_COLA", "ZZCLA04") === 0, "tomar el lote unido toma lo bajado y ZZCLA04");
    await falla(() => C.separar(tx, tB.LoteId, "ZZCLA04"), "no se puede separar", "ya tomado, ZZCLA04 no se separa");

    console.log("10. Terminar fuera de rango");
    await falla(() => C.terminar(tx, tB.LoteId, { fecha: HOY, operador: OP }), "termo abierto", "no termina con termos abiertos");
    await C.editarTermo(tx, t3.TermoId, { Talla: 341, operador: OP });
    await C.mandar(tx, t3.TermoId, { Destino: "PELADO", fecha: HOY, operador: OP });
    const e409 = await falla(() => C.terminar(tx, tB.LoteId, { fecha: HOY, operador: OP }), "fuera de ±2 %", "50 de 80 sin salir: pide confirmar");
    check(e409?.status === 409 && e409?.extra?.Pct === 62.5 && e409?.extra?.Tomado === 100 && e409?.extra?.Bajado === 20,
      "responde 409: tomado 100, bajado 20, diferencia 62.5 %");
    const f2 = await C.terminar(tx, tB.LoteId, { Confirmar: true, fecha: HOY, operador: OP });
    check(f2.FueraDeRango && f2.Merma === 50, "confirmado: 50 kg de merma");

    console.log("11. Quitar una toma y borrar un termo");
    const tC = await C.tomar(tx, { ClienteCodigo: CLI, Lote: "ZZCLA03", Clase: "D31", fecha: HOY, operador: OP });
    const t4 = await C.abrirTermo(tx, { LoteId: tC.LoteId, NumeroTermo: "904", Talla: 321, operador: OP });
    await C.agregarPeso(tx, t4.TermoId, { Kg: 5, operador: OP });
    await C.borrarTermo(tx, t4.TermoId);
    await C.quitarToma(tx, tC.Grupo);
    const [quedo]: any[] = await tx.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM ClasificadoLote WHERE LoteId = ?`, tC.LoteId);
    check(await piso("CLASIFICADO_COLA", "ZZCLA03") === 40 && Number(quedo.n) === 0, "la toma vuelve al piso (40) y el lote vacío desaparece");

    console.log("12. Reporte del día");
    const r = await C.reporte(tx, HOY);
    const rA = r.PorLote.find((l: any) => l.Lote === "ZZCLA01");
    check(rA?.Kg === 181 && rA?.Tallas.length === 2 && r.Terminados.length >= 2 && r.Totales.Tomado >= 280 && r.Totales.Bajado >= 20,
      "el reporte trae ZZCLA01 con sus 2 tallas, lo tomado, lo bajado y los lotes terminados");

    throw new Revertir();
  }, { timeout: 300_000, maxWait: 15_000 });
} catch (e: any) {
  if (!(e instanceof Revertir)) { console.error("ERROR:", e.message); mal++; }
} finally {
  await prisma.$disconnect();
}
console.log(`\n${ok} bien, ${mal} mal (todo revertido)`);
if (mal) process.exitCode = 1;
