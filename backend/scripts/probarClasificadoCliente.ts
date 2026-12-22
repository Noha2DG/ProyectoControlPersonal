// Prueba del cliente del lote en Clasificado Cola (22 dic 2026) contra la base real, DENTRO de una
// transacción que SIEMPRE se revierte: el cliente es obligatorio al tomar el primer termo, se cambia en el
// lote y lo ya mandado conserva el que tenía; regresar el termo lo devuelve al del lote.
//   npx tsx scripts/probarClasificadoCliente.ts
import "dotenv/config";
import prisma from "../src/lib/prisma.ts";
import { hoyGT } from "../src/lib/dateGT.ts";
import * as C from "../src/lib/clasificadoCola.ts";

const HOY = hoyGT(), OP = "prueba cliente";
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
    const cs: any[] = await tx.$queryRawUnsafe(`SELECT Codigo, RazonSocial FROM Clientes WHERE Estatus = 'Activo' ORDER BY Codigo LIMIT 2`);
    const [A, B] = cs.map(c => ({ Codigo: Number(c.Codigo), Nombre: String(c.RazonSocial) }));
    await tx.$executeRawUnsafe(`
      INSERT INTO MovimientoPiso (Tipo, FechaProduccion, BodegaDestino, Lote, Clase, Talla, FechaLote, Peso, UM, PesoKg, NumeroTermo, Motivo, RegistradoPor)
      VALUES ('INGRESO', ?, 'CLASIFICADO_COLA', 'ZZCLE01', 'D30', 321, '2026-12-01', 100, 'KG', 100, 'E1', 'fixture', ?)`, HOY, OP);
    const linea = { Lote: "ZZCLE01", Clase: "D30", Talla: 321, FechaLote: "2026-12-01", Kg: 100, Termo: "E1" };
    const lote = async (id: number) => (await C.tablero(tx, HOY)).Lotes.find((l: any) => l.LoteId === id);

    console.log("1. Tomar pide el cliente");
    await falla(() => C.tomar(tx, { Lote: "ZZCLE01", Clase: "D30", Lineas: [linea], fecha: HOY, operador: OP }),
      "Escoja para qué cliente", "sin cliente no se toma el primer termo");
    await falla(() => C.tomar(tx, { Lote: "ZZCLE01", Clase: "D30", Lineas: [linea], ClienteCodigo: 999999999, fecha: HOY, operador: OP }),
      "no existe", "un cliente que no existe no sirve");
    const t = await C.tomar(tx, { Lote: "ZZCLE01", Clase: "D30", Lineas: [linea], ClienteCodigo: A.Codigo, fecha: HOY, operador: OP });
    let l = await lote(t.LoteId);
    check(l?.ClienteCodigo === A.Codigo && l?.Cliente === A.Nombre, `el lote queda para ${A.Nombre}`);
    const cat = await C.catalogos(tx);
    check(Array.isArray(cat.Clientes), `catálogos trae la lista de clientes con pedido activo (${cat.Clientes.length})`);

    console.log("2. Mandar copia el cliente al termo; cambiarlo no toca lo mandado");
    const e1 = await C.abrirTermo(tx, { LoteId: t.LoteId, NumeroTermo: "ZE-1", Talla: 321, operador: OP });
    await C.agregarPeso(tx, e1.TermoId, { Kg: 40, operador: OP });
    await C.mandar(tx, e1.TermoId, { Destino: "PELADO", fecha: HOY, operador: OP });
    const deTermo = async (id: number) => Number((await tx.$queryRawUnsafe(`SELECT ClienteCodigo c FROM ClasificadoTermo WHERE TermoId = ?`, id) as any[])[0].c ?? 0);
    check(await deTermo(e1.TermoId) === A.Codigo, `el termo ZE-1 sale con ${A.Nombre}`);
    await C.cambiarCliente(tx, t.LoteId, B.Codigo);
    l = await lote(t.LoteId);
    check(l?.ClienteCodigo === B.Codigo && await deTermo(e1.TermoId) === A.Codigo, `el lote pasa a ${B.Nombre}; ZE-1 se queda con ${A.Nombre}`);
    const e2 = await C.abrirTermo(tx, { LoteId: t.LoteId, NumeroTermo: "ZE-2", Talla: 225, operador: OP });
    await C.agregarPeso(tx, e2.TermoId, { Kg: 30, operador: OP });
    await C.mandar(tx, e2.TermoId, { Destino: "PELADO", fecha: HOY, operador: OP });
    check(await deTermo(e2.TermoId) === B.Codigo, `ZE-2, mandado después, sale con ${B.Nombre}`);
    await falla(() => C.cambiarCliente(tx, t.LoteId, null), "Escoja para qué cliente", "no se puede dejar el lote sin cliente");

    console.log("3. Regresar, tablero, cuadre y reporte");
    const tb = await C.tablero(tx, HOY);
    const m1 = tb.Mandados.find((x: any) => x.TermoId === e1.TermoId);
    check(m1?.Cliente === A.Nombre, "en Movimientos, ZE-1 aparece con su cliente");
    const cu = await C.cuadreLote(tx, t.LoteId);
    check(cu.Cliente === B.Nombre && cu.Termos.find((x: any) => x.TermoId === e1.TermoId)?.Cliente === A.Nombre, "el cuadre trae el cliente del lote y el de cada termo");
    const rp = await C.reporte(tx, HOY);
    const pc = (n: string) => rp.PorCliente.find((x: any) => x.Cliente === n);
    check(pc(A.Nombre)?.Kg >= 40 && pc(B.Nombre)?.Kg >= 30 && rp.PorLote.find((x: any) => x.LoteId === t.LoteId)?.Clientes.includes(A.Nombre),
      "el reporte del día suma por cliente");
    await C.regresar(tx, e1.TermoId);
    check(await deTermo(e1.TermoId) === 0, "regresar ZE-1: vuelve a ser del lote (sin cliente propio)");

    throw new Revertir();
  }, { maxWait: 10_000, timeout: 300_000 });
} catch (e) {
  if (!(e instanceof Revertir)) { console.error(e); mal++; }
}
const [q]: any[] = await prisma.$queryRawUnsafe(`
  SELECT (SELECT COUNT(*) FROM MovimientoPiso WHERE Lote LIKE 'ZZCLE%') + (SELECT COUNT(*) FROM ClasificadoTermo WHERE NumeroTermo LIKE 'ZE-%') AS n`);
console.log(`\n${ok} bien, ${mal} mal (todo revertido; filas de prueba que quedaron: ${Number(q.n)})`);
await prisma.$disconnect();
process.exit(mal ? 1 : 0);
