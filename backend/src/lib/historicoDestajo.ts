// Análisis histórico de Destajo (usuario, 24 dic 2026): el mismo de Empanizado (resumenEmpanizado.ts),
// por día × área × persona × producto, con las libras válidas y las horas de calcularLbHora agrupando por
// área+día+talla+producto: el MISMO cálculo de las pestañas Lb/Hora y Producción por persona.
//
// SIN TABLAS: Destajo pesa mucho menos que Empanizado (66 mil pesadas del 2 jul al 23 dic 2026, contra ~60
// mil bandejas POR MES en Empanizado), así que no se guarda un resumen en la base. Cada día cerrado se
// calcula una vez y queda en memoria con su FIRMA (pesadas + transacción + marcajes de quienes pesaron).
// Si alguien corrige una pesada o un marcaje, la firma cambia y ese día se recalcula. La revisión de firmas
// se hace a lo sumo cada 10 min por rango. Memoria: ~400 renglones compactos por día.
//
//   filas: [fecha, área (código), persona, producto, pesadas, gramos, lb válidas, horas, mesa, primera, última]
//   Producto '*' = la persona con todos los productos de esa área ese día. La mesa solo va en el '*': la
//   de su última pesada del día en esa área (MesaAsignacion por rango de fechas, como el reporte).
import { calcularLbHora, agruparPorArea, AREAS_DESTAJO } from "../../../frontend/src/utils/destajo.js";

export const HISTORICO_DESTAJO_DESDE = "2026-07-02"; // primera pesada de destajo
const REVISAR_CADA_MS = 10 * 60 * 1000;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const r4 = (n: number) => Math.round(n * 10000) / 10000;
const hoyGT = () => new Date().toLocaleDateString("sv-SE", { timeZone: "America/Guatemala" });
function sumarDias(iso: string, n: number) {
  const [a, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(a, m - 1, d + n)).toISOString().slice(0, 10);
}
const AREA_POR_NOMBRE = new Map(AREAS_DESTAJO.map((a: any) => [a.nombre, a.codigo]));
// Fechas del driver: la "Z" no es UTC, es la hora de la planta (ver utils/fecha.js). Se pasan igual que
// las recibe la pantalla (JSON, con la Z), para que calcularLbHora dé exactamente lo mismo que allá.
const txt = (v: any) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));

/** Huella de cada día del rango: pesadas (con su transacción) + marcajes de quienes pesaron. */
async function firmas(client: any, desde: string, hasta: string): Promise<Map<string, string>> {
  const pes: any[] = await client.$queryRawUnsafe(`
    SELECT DATE_FORMAT(pd.FechaHora, '%Y-%m-%d') AS f, COUNT(*) AS n, SUM(pd.Peso) AS k,
           SUM(CRC32(CONCAT_WS('|', pd.PesajeId, pd.Codigo, pd.Peso, pd.FechaHora, tp.ClasePT, tp.Talla))) AS h
      FROM PesajeDetalle pd
      JOIN TransaccionesProduccion tp ON tp.TransaccionId = pd.TransaccionId
     WHERE pd.FechaHora >= ? AND pd.FechaHora < DATE_ADD(?, INTERVAL 1 DAY)
     GROUP BY f`, desde, hasta);
  const tra: any[] = await client.$queryRawUnsafe(`
    SELECT STRAIGHT_JOIN p.f, COUNT(*) AS n,
           SUM(CRC32(CONCAT_WS('|', tr.Codigo, tr.CodigoArea, tr.FechaHora, tr.FechaSalida))) AS h
      FROM (SELECT DISTINCT DATE_FORMAT(FechaHora, '%Y-%m-%d') AS f, Codigo FROM PesajeDetalle
             WHERE FechaHora >= ? AND FechaHora < DATE_ADD(?, INTERVAL 1 DAY)) p
      JOIN Transferencias tr ON tr.Codigo = p.Codigo
                            AND tr.FechaHora < DATE_ADD(p.f, INTERVAL 1 DAY)
                            AND (tr.FechaSalida IS NULL OR tr.FechaSalida >= p.f)
     GROUP BY p.f`, desde, hasta);
  const t = new Map(tra.map(x => [x.f, `${Number(x.n)}.${String(x.h)}`]));
  return new Map(pes.map(x => [x.f, `p${Number(x.n)}.${String(x.k)}.${String(x.h)}|t${t.get(x.f) ?? "0"}`]));
}

/** Pesadas y pausas de un tramo de días, con el mismo criterio que GET /reportes/produccion. */
async function leer(client: any, desde: string, hasta: string) {
  const pesadas: any[] = await client.$queryRawUnsafe(`
    SELECT pd.Codigo AS IdEmpleado, a.Nombre AS Area, tra.FechaHora AS EntradaArea, pd.FechaHora,
           cl.Descripcion AS Producto, tp.Talla, pd.Peso AS Kilos, ma.MesaCodigo
      FROM (SELECT pd0.*,
                   (SELECT tr.id FROM Transferencias tr
                     WHERE tr.Codigo = pd0.Codigo
                       AND tr.FechaHora <= pd0.FechaHora
                       AND (tr.FechaSalida IS NULL OR tr.FechaSalida >= pd0.FechaHora)
                     ORDER BY tr.FechaHora DESC, tr.id DESC LIMIT 1) AS TrId
              FROM PesajeDetalle pd0
             WHERE pd0.FechaHora >= ? AND pd0.FechaHora < DATE_ADD(?, INTERVAL 1 DAY)) pd
      LEFT JOIN Transferencias tra ON tra.id = pd.TrId
      LEFT JOIN Areas a ON a.Codigo = tra.CodigoArea
      JOIN TransaccionesProduccion tp ON pd.TransaccionId = tp.TransaccionId
      JOIN Clase cl ON tp.ClasePT = cl.Clase
      LEFT JOIN MesaAsignacion ma ON ma.Codigo = pd.Codigo AND ma.FechaInicio <= pd.FechaHora
        AND (ma.FechaFin IS NULL OR pd.FechaHora < DATE_ADD(ma.FechaFin, INTERVAL 1 DAY))
     ORDER BY pd.FechaHora`, desde, hasta);
  const pausas: any[] = await client.$queryRawUnsafe(`
    SELECT tr.Codigo AS IdEmpleado, tr.FechaHora, tr.FechaSalida
      FROM Transferencias tr
      JOIN Areas a ON tr.CodigoArea = a.Codigo
     WHERE a.GeneraPaga = 0
       AND tr.FechaHora < DATE_ADD(?, INTERVAL 1 DAY)
       AND (tr.FechaSalida IS NULL OR tr.FechaSalida >= ?)`, hasta, desde);
  return {
    pesadas: pesadas.map(p => ({ ...p, FechaHora: txt(p.FechaHora), EntradaArea: txt(p.EntradaArea), Kilos: Number(p.Kilos), Talla: Number(p.Talla) })),
    pausas: pausas.map(p => ({ ...p, FechaHora: txt(p.FechaHora), FechaSalida: txt(p.FechaSalida) })),
  };
}

/** Renglones compactos de un día (solo pesadas en áreas de destajo). */
function renglonesDia(fecha: string, pesadas: any[], pausas: any[]) {
  const deDestajo = pesadas.filter(p => AREA_POR_NOMBRE.has(p.Area));
  const filasLb = calcularLbHora(deDestajo, agruparPorArea, pausas) as any[];
  type Acum = { n: number; g: number; lb: number; h: number; m: string | null; i: string; u: string };
  const base = new Map<string, Acum>();
  for (const p of deDestajo) {
    const area = AREA_POR_NOMBRE.get(p.Area)!, hora = p.FechaHora.slice(11, 16);
    for (const prod of ["*", p.Producto]) {
      const k = `${area}|${p.IdEmpleado}|${prod}`;
      const o = base.get(k) ?? { n: 0, g: 0, lb: 0, h: 0, m: null, i: hora, u: hora };
      o.n++; o.g += Math.round(p.Kilos * 1000);
      if (prod === "*" && p.MesaCodigo) o.m = p.MesaCodigo; // ordenadas por hora: queda la última
      if (hora < o.i) o.i = hora;
      if (hora > o.u) o.u = hora;
      base.set(k, o);
    }
  }
  // Libras válidas y horas: solo los grupos con tiempo medible (como totalLbHora).
  for (const f of filasLb) {
    if (f.LbPorHora == null) continue;
    const area = AREA_POR_NOMBRE.get(f.Area)!;
    for (const prod of ["*", f.Producto]) {
      const o = base.get(`${area}|${f.IdEmpleado}|${prod}`);
      if (o) { o.lb += f.Lb; o.h += f.Horas; }
    }
  }
  return [...base].map(([k, o]) => {
    const [area, c, prod] = k.split("|");
    return [fecha, area, c, prod, o.n, o.g, r3(o.lb), r4(o.h), prod === "*" ? o.m : null, o.i, o.u];
  });
}

const cacheDias = new Map<string, { firma: string; filas: any[] }>();
const revisado = new Map<string, { en: number; firmas: Map<string, string> }>();
const cacheNombres = new Map<string, string>();
let mesasCache: { en: number; mesas: any[] } | null = null;

export async function historicoDestajo(client: any, desde: string, hasta: string, conMesa: boolean) {
  const tope = sumarDias(hoyGT(), -1);
  if (hasta > tope) hasta = tope;
  if (desde < HISTORICO_DESTAJO_DESDE) desde = HISTORICO_DESTAJO_DESDE;
  if (desde > hasta) return { desde, hasta, filas: [], personas: {}, mesas: [] };
  const clave = `${desde}|${hasta}`;
  let rev = revisado.get(clave);
  if (!rev || Date.now() - rev.en > REVISAR_CADA_MS) {
    rev = { en: Date.now(), firmas: await firmas(client, desde, hasta) };
    revisado.set(clave, rev);
  }
  const dias = [...rev.firmas.keys()].sort();
  const faltan = dias.filter(f => cacheDias.get(f)?.firma !== rev!.firmas.get(f));
  if (faltan.length) {
    // Un solo tramo que cubre los días que faltan (a lo sumo el rango pedido), partido por día.
    const { pesadas, pausas } = await leer(client, faltan[0], faltan[faltan.length - 1]);
    const porDia = new Map<string, any[]>();
    for (const p of pesadas) { const f = p.FechaHora.slice(0, 10); (porDia.get(f) ?? porDia.set(f, []).get(f)!).push(p); }
    for (const f of faltan) cacheDias.set(f, { firma: rev.firmas.get(f)!, filas: renglonesDia(f, porDia.get(f) ?? [], pausas) });
    const limite = sumarDias(tope, -200);
    for (const f of cacheDias.keys()) if (f < limite) cacheDias.delete(f);
  }
  let filas = dias.flatMap(f => cacheDias.get(f)?.filas ?? []);
  // La mesa es de supervisores (mesas.reporte), igual que en el reporte.
  if (!conMesa) filas = filas.map(r => (r[8] == null ? r : [...r.slice(0, 8), null, ...r.slice(9)]));

  if (!mesasCache || Date.now() - mesasCache.en > REVISAR_CADA_MS) {
    const m: any[] = await client.$queryRawUnsafe(`SELECT Codigo, Nombre, Tipo, Orden FROM Mesas ORDER BY Orden, Nombre`);
    mesasCache = { en: Date.now(), mesas: m.map(x => ({ Codigo: x.Codigo, Nombre: x.Nombre, Tipo: x.Tipo, Orden: Number(x.Orden) })) };
  }
  const codigos = [...new Set(filas.map(x => String(x[2])))];
  const sinNombre = codigos.filter(c => !cacheNombres.has(c));
  if (sinNombre.length) {
    const n: any[] = await client.$queryRawUnsafe(`
      SELECT Codigo, CONCAT_WS(' ', PrimerNombre, SegundoNombre, PrimerApellido, SegundoApellido) AS Nombre
        FROM Empleados WHERE Codigo IN (${sinNombre.map(() => "?").join(",")})`, ...sinNombre);
    for (const x of n) cacheNombres.set(String(x.Codigo), x.Nombre);
    for (const c of sinNombre) if (!cacheNombres.has(c)) cacheNombres.set(c, c);
  }
  return {
    desde, hasta, filas,
    personas: Object.fromEntries(codigos.map(c => [c, cacheNombres.get(c)])),
    mesas: conMesa ? mesasCache.mesas : [],
  };
}
