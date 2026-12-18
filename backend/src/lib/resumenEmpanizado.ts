// Resumen diario de Empanizado (2 dic 2026). Tablas en scripts/createResumenEmpanizado.ts.
//
// Cada día CERRADO (anterior a hoy) se calcula una vez y se guarda: por destino, persona y producto, las
// bandejas, los kilos, las libras válidas y las horas de calcularLbHora (utils/destajo.js), con las
// mismas reglas que Producción por persona y el Análisis del día:
//   - Producto '*': todas las bandejas de la persona en ese destino, un solo grupo (la Lb/hora del día).
//   - Un renglón por producto: la misma secuencia con el producto como grupo ("Ver por producto").
//   - Ancla = la Transferencia que cubre la bandeja; pausas en áreas sin paga (tiemposProduccion).
// Así, comparar un día contra los últimos 20 lee unos 2 mil renglones ya hechos en vez de ~60 mil
// bandejas (medido: un mes de bandejas eran 3 s y ~30 MB de memoria del servidor por consulta).
//
// FIRMA: con cada día se guarda una huella de sus bandejas (persona, peso, producto, destino, hora) y de
// las transferencias de quienes pesaron. Si alguien anula o corrige una bandeja, o corrige un marcaje de
// ese día, la huella cambia y el día se recalcula solo la próxima vez que se pida (actualizarResumen).
import { calcularLbHora } from "../../../frontend/src/utils/destajo.js";
import { productoDe } from "../../../frontend/src/utils/empanizado.js";
import { tiemposProduccion, HISTORICO_DESDE } from "./empanizado.ts";

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const r4 = (n: number) => Math.round(n * 10000) / 10000;
const destinoDe = (d: any) => (d === "LOCAL" ? "LOCAL" : "EXPORTACION");
const hoyGT = () => new Date().toLocaleDateString("sv-SE", { timeZone: "America/Guatemala" });
function diaAnterior(iso: string) {
  const [a, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(a, m - 1, d - 1)).toISOString().slice(0, 10);
}

/** Huella de cada día del rango: bandejas no anuladas + transferencias de quienes pesaron. */
export async function firmas(client: any, desde: string, hasta: string): Promise<Map<string, string>> {
  const [pes, tra]: any[][] = await Promise.all([
    client.$queryRawUnsafe(`
      SELECT DATE_FORMAT(FechaProduccion, '%Y-%m-%d') AS f, COUNT(*) AS n, SUM(PesoNetoG) AS g,
             SUM(CRC32(CONCAT_WS('|', PersonaCodigo, PesoNetoG, ClaseSalida, Destino, CreadoEn))) AS h
        FROM Pesada
       WHERE Modo = 'EMPANIZADO' AND Anulada = 0 AND FechaProduccion BETWEEN ? AND ?
       GROUP BY FechaProduccion`, desde, hasta),
    // Las mismas transferencias que lee tiemposProduccion para ese día (cualquier área que lo cubra).
    client.$queryRawUnsafe(`
      SELECT STRAIGHT_JOIN DATE_FORMAT(p.FechaProduccion, '%Y-%m-%d') AS f, COUNT(*) AS n,
             SUM(CRC32(CONCAT_WS('|', tr.Codigo, tr.CodigoArea, tr.FechaHora, tr.FechaSalida))) AS h
        FROM (SELECT DISTINCT FechaProduccion, PersonaCodigo FROM Pesada
               WHERE Modo = 'EMPANIZADO' AND Anulada = 0 AND PersonaCodigo IS NOT NULL
                 AND FechaProduccion BETWEEN ? AND ?) p
        JOIN Transferencias tr ON tr.Codigo = p.PersonaCodigo
                              AND tr.FechaHora < DATE_ADD(p.FechaProduccion, INTERVAL 1 DAY)
                              AND (tr.FechaSalida IS NULL OR tr.FechaSalida >= p.FechaProduccion)
       GROUP BY p.FechaProduccion`, desde, hasta),
  ]);
  const t = new Map(tra.map(x => [x.f, `${Number(x.n)}.${String(x.h)}`]));
  return new Map(pes.map(x => [x.f, `p${Number(x.n)}.${String(x.g)}.${String(x.h)}|t${t.get(x.f) ?? "0"}`]));
}

/** Calcula los renglones de un día (sin guardar). */
export async function calcularDia(client: any, fecha: string) {
  const [t, puestos]: [any, any[]] = await Promise.all([
    tiemposProduccion(client, fecha, fecha),
    client.$queryRawUnsafe(`
      SELECT PersonaCodigo AS c, MesaCodigo AS m, Posicion AS p FROM Pesada
       WHERE Modo = 'EMPANIZADO' AND Anulada = 0 AND PersonaCodigo IS NOT NULL AND FechaProduccion = ?
         AND MesaCodigo IS NOT NULL
       ORDER BY CreadoEn`, fecha),
  ]);
  // El puesto que tenía la persona ese día: el de su última bandeja con mesa (como la pantalla).
  const puesto = new Map<string, { m: string; p: number | null }>();
  for (const x of puestos) puesto.set(x.c, { m: x.m, p: x.p == null ? null : Number(x.p) });

  const entradasDe = new Map<string, [string, string | null][]>();
  for (const [c, i, s] of t.entradas) { if (!entradasDe.has(c)) entradasDe.set(c, []); entradasDe.get(c)!.push([i, s]); }
  const entrada = (c: string, h: string) => {
    let mejor: string | null = null;
    for (const [i, s] of entradasDe.get(c) ?? []) if (i <= h && (s == null || s >= h) && (mejor == null || i > mejor)) mejor = i;
    return mejor;
  };
  const pausas = t.pausas.map(([c, i, s]: any[]) => ({ IdEmpleado: c, FechaHora: i, FechaSalida: s }));

  const renglones: any[] = [];
  for (const destino of ["EXPORTACION", "LOCAL"]) {
    const bandejas = t.bandejas.filter((b: any[]) => destinoDe(b[3]) === destino);
    if (!bandejas.length) continue;
    // Bandejas, gramos y horario por persona y producto ('*' = todos).
    const base = new Map<string, { Bandejas: number; PesoG: number; Primera: string; Ultima: string }>();
    for (const [c, h, g, , k] of bandejas) {
      for (const prod of ["*", productoDe(k)]) {
        const key = `${c}|${prod}`, hora = String(h).slice(11, 19);
        const o = base.get(key) ?? { Bandejas: 0, PesoG: 0, Primera: hora, Ultima: hora };
        o.Bandejas++; o.PesoG += Number(g);
        if (hora < o.Primera) o.Primera = hora;
        if (hora > o.Ultima) o.Ultima = hora;
        base.set(key, o);
      }
    }
    const pesadas = bandejas.map(([c, h, g, , k]: any[]) => ({ IdEmpleado: c, Nombre: c, FechaHora: h, Kilos: g / 1000, EntradaArea: entrada(c, h), Prod: productoDe(k) }));
    const lb = new Map<string, any>();
    for (const f of calcularLbHora(pesadas, () => ({ key: "*", campos: { Prod: "*" } }), pausas) as any[]) lb.set(`${f.IdEmpleado}|*`, f);
    for (const f of calcularLbHora(pesadas, (p: any) => ({ key: p.Prod, campos: { Prod: p.Prod } }), pausas) as any[]) lb.set(`${f.IdEmpleado}|${f.Prod}`, f);
    for (const [key, o] of base) {
      const [c, prod] = [key.slice(0, key.lastIndexOf("|")), key.slice(key.lastIndexOf("|") + 1)];
      const f = lb.get(key);
      const valida = f?.LbPorHora != null;
      const pu = prod === "*" ? puesto.get(c) : undefined;
      renglones.push({
        Fecha: fecha, Destino: destino, PersonaCodigo: c, Producto: prod, Bandejas: o.Bandejas, PesoG: o.PesoG,
        LbValida: valida ? r3(f.Lb) : 0, Horas: valida ? r4(f.Horas) : 0,
        LbSinTiempo: r3(f?.LbSinTiempo ?? 0), BandejasSinTiempo: f?.PesadasSinTiempo ?? 0,
        MesaCodigo: pu?.m ?? null, Posicion: pu?.p ?? null, Primera: o.Primera, Ultima: o.Ultima,
      });
    }
  }
  return renglones;
}

const COLS = ["Fecha", "Destino", "PersonaCodigo", "Producto", "Bandejas", "PesoG", "LbValida", "Horas", "LbSinTiempo",
  "BandejasSinTiempo", "MesaCodigo", "Posicion", "Primera", "Ultima"];

/** Reemplaza los renglones de un día y su firma, en una transacción. */
export async function guardarDia(client: any, fecha: string, renglones: any[], firma: string) {
  await client.$transaction(async (tx: any) => {
    await tx.$executeRawUnsafe(`DELETE FROM ResumenEmpanizadoDia WHERE Fecha = ?`, fecha);
    for (let i = 0; i < renglones.length; i += 200) {
      const lote = renglones.slice(i, i + 200);
      await tx.$executeRawUnsafe(
        `INSERT INTO ResumenEmpanizadoDia (${COLS.join(", ")}) VALUES ${lote.map(() => `(${COLS.map(() => "?").join(", ")})`).join(", ")}`,
        ...lote.flatMap(r => COLS.map(c => r[c])));
    }
    await tx.$executeRawUnsafe(
      `REPLACE INTO ResumenEmpanizadoControl (Fecha, Firma, Renglones, CalculadoEn) VALUES (?, ?, ?, NOW())`,
      fecha, firma, renglones.length);
  }, { timeout: 60_000 });
}

/**
 * Deja al día el resumen del rango: calcula los días cerrados que faltan o cuya firma cambió. De a un día
 * por vez (la memoria no crece con el rango) y a lo sumo `max` por llamada; lo que quede pendiente se
 * hace en la siguiente. El día de hoy nunca se guarda: sigue abierto y se calcula en vivo.
 */
export async function actualizarResumen(client: any, desde: string, hasta: string, opc: { max?: number; forzar?: boolean; aviso?: (f: string, n: number, ms: number) => void } = {}) {
  const max = opc.max ?? 15;
  const tope = diaAnterior(hoyGT());
  if (hasta > tope) hasta = tope;
  if (desde > hasta) return { calculados: [] as string[], pendientes: 0 };
  const [actuales, guardadas]: [Map<string, string>, any[]] = await Promise.all([
    firmas(client, desde, hasta),
    client.$queryRawUnsafe(`SELECT DATE_FORMAT(Fecha, '%Y-%m-%d') AS f, Firma FROM ResumenEmpanizadoControl WHERE Fecha BETWEEN ? AND ?`, desde, hasta),
  ]);
  const previa = new Map(guardadas.map(x => [x.f, x.Firma]));
  // Un día que ya no tiene bandejas (todas anuladas) también se limpia.
  const porHacer = [...new Set([...actuales.keys(), ...previa.keys()])].sort()
    .filter(f => opc.forzar || previa.get(f) !== (actuales.get(f) ?? "vacío"));
  const calculados: string[] = [];
  for (const f of porHacer.slice(0, max)) {
    const t0 = Date.now();
    const renglones = actuales.has(f) ? await calcularDia(client, f) : [];
    await guardarDia(client, f, renglones, actuales.get(f) ?? "vacío");
    calculados.push(f);
    opc.aviso?.(f, renglones.length, Date.now() - t0);
  }
  return { calculados, pendientes: Math.max(0, porHacer.length - max) };
}

/**
 * Historial para el Análisis del día: los últimos `dias` días trabajados ANTES de `fecha`, por día y
 * producto ('*' = total), ya sumados: personas con tiempo, libras válidas, horas, bandejas y cuántas
 * personas quedaron bajo la meta. Pone al día el resumen antes de leer (a lo sumo 3 días por llamada,
 * casi siempre 0 o 1: el de ayer).
 */
// Desde el 23 nov 2026 (HISTORICO_DESDE), igual que la curva por hora de "Ver por hora" (usuario, 7 dic
// 2026: el análisis compara contra lo normal, y lo normal tiene que ser el mismo en todas partes).
export async function historial(client: any, fecha: string, destino: string, dias = 20, meta = 4) {
  let desde = new Date(Date.parse(fecha) - 45 * 86400000).toISOString().slice(0, 10);
  if (desde < HISTORICO_DESDE) desde = HISTORICO_DESDE;
  await actualizarResumen(client, desde, diaAnterior(fecha), { max: 3 });
  const filas: any[] = await client.$queryRawUnsafe(`
    SELECT DATE_FORMAT(Fecha, '%Y-%m-%d') AS f, Producto AS p,
           SUM(Horas > 0) AS personas, SUM(LbValida) AS lb, SUM(Horas) AS h, SUM(Bandejas) AS b,
           SUM(Horas > 0 AND LbValida / Horas < ?) AS bajo
      FROM ResumenEmpanizadoDia
     WHERE Destino = ? AND Fecha >= ? AND Fecha < ?
     GROUP BY Fecha, Producto
     ORDER BY Fecha DESC`, meta, destino, desde, fecha);
  const fechas = [...new Set(filas.map(x => x.f))].slice(0, dias);
  return filas.filter(x => fechas.includes(x.f)).map(x => ({
    Fecha: x.f, Producto: x.p, Personas: Number(x.personas), Lb: r3(Number(x.lb)), Horas: r4(Number(x.h)),
    Bandejas: Number(x.b), BajoMeta: Number(x.bajo),
  }));
}

/**
 * Análisis histórico (usuario, 17 dic 2026: "2 semanas, por fecha, banda, persona, producto y destino").
 * Solo días CERRADOS (hasta ayer): el día en curso está en Producción por persona. Devuelve los renglones
 * del resumen tal cual, compactos, y la pantalla los suma según los filtros (banda, producto, destino,
 * persona): unos 130 renglones por día, ~2 mil en dos semanas.
 *   filas: [fecha, destino, persona, producto, bandejas, gramos, lb válidas, horas, mesa, posición, primera, última]
 * La mesa y la posición solo vienen en el renglón '*' (el total de la persona en ese día y destino).
 */
// CACHÉ (usuario, 18 dic 2026: "la consulta está pesada"). Medido: la base trabaja ~0.2 s, pero traer
// ~1,650 renglones por la red tarda 1.5–2.5 s, y revisar las firmas (bandejas + marcajes) ~1 s más.
// Un día cerrado casi nunca cambia, así que sus renglones se guardan en memoria con su firma: en cada
// consulta solo se lee ResumenEmpanizadoControl (una fila por día) y se traen únicamente los días nuevos o
// cuya firma cambió (alguien corrigió una bandeja o un marcaje). La revisión de firmas contra Pesada y
// Transferencias (actualizarResumen) se hace a lo sumo cada 10 min por rango. Memoria: ~150 KB por 2 semanas.
const cacheDias = new Map<string, { firma: string; filas: any[] }>();
const cacheNombres = new Map<string, string>();
const revisado = new Map<string, number>();
const REVISAR_CADA_MS = 10 * 60 * 1000;
let mesasCache: { en: number; mesas: any[] } | null = null;

export async function historico(client: any, desde: string, hasta: string) {
  const tope = diaAnterior(hoyGT());
  if (hasta > tope) hasta = tope;
  if (desde < HISTORICO_DESDE) desde = HISTORICO_DESDE;
  const clave = `${desde}|${hasta}`;
  let pendientes = 0;
  if (!revisado.has(clave) || Date.now() - revisado.get(clave)! > REVISAR_CADA_MS) {
    // Casi siempre ya está todo (el Análisis del día pone al día el de ayer); a lo sumo 5 días por llamada.
    pendientes = (await actualizarResumen(client, desde, hasta, { max: 5 })).pendientes;
    if (!pendientes) revisado.set(clave, Date.now());
  }
  const control: any[] = await client.$queryRawUnsafe(
    `SELECT DATE_FORMAT(Fecha, '%Y-%m-%d') AS f, Firma FROM ResumenEmpanizadoControl WHERE Fecha BETWEEN ? AND ? ORDER BY Fecha`, desde, hasta);
  const faltan = control.filter(c => cacheDias.get(c.f)?.firma !== c.Firma);
  if (faltan.length) {
    const rows: any[] = await client.$queryRawUnsafe(`
      SELECT DATE_FORMAT(Fecha, '%Y-%m-%d') AS f, Destino AS d, PersonaCodigo AS c, Producto AS p, Bandejas AS b,
             PesoG AS g, LbValida AS lb, Horas AS h, MesaCodigo AS m, Posicion AS pos,
             TIME_FORMAT(Primera, '%H:%i') AS i, TIME_FORMAT(Ultima, '%H:%i') AS u
        FROM ResumenEmpanizadoDia
       WHERE Fecha IN (${faltan.map(() => "?").join(",")})
       ORDER BY Fecha, PersonaCodigo`, ...faltan.map(c => c.f));
    const porDia = new Map<string, any[]>(faltan.map(c => [c.f, []]));
    for (const x of rows) porDia.get(x.f)?.push([x.f, x.d, x.c, x.p, Number(x.b), Number(x.g), Number(x.lb), Number(x.h),
                                                  x.m ?? null, x.pos == null ? null : Number(x.pos), x.i ?? null, x.u ?? null]);
    for (const c of faltan) cacheDias.set(c.f, { firma: c.Firma, filas: porDia.get(c.f)! });
    // Lo muy viejo sale de la memoria.
    const limite = new Date(Date.parse(tope) - 120 * 86400000).toISOString().slice(0, 10);
    for (const f of cacheDias.keys()) if (f < limite) cacheDias.delete(f);
  }
  const filas = control.flatMap(c => cacheDias.get(c.f)?.filas ?? []);

  if (!mesasCache || Date.now() - mesasCache.en > REVISAR_CADA_MS) {
    const m: any[] = await client.$queryRawUnsafe(`SELECT Codigo, Nombre, Tipo, Orden FROM MesasEmpanizado ORDER BY Orden, Nombre`);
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
    desde, hasta, pendientes, filas,
    personas: Object.fromEntries(codigos.map(c => [c, cacheNombres.get(c)])),
    mesas: mesasCache.mesas,
  };
}
