// Materia Prima de Destajo tomada del inventario al piso.
//
// El lote de Destajo ya no se teclea cuando el producto viene de bodega: el encargado de Pelado o
// Descabezado lo ESCOGE de lo que tiene al piso (lo que Descongelado le trasladó, o lo que una
// remisión le cargó directo). El código, la clase y el peso salen de ahí —  el peso es el de la
// báscula de Descongelado, no uno tecleado. Antes se rehacía a mano: G240K025 con 976.1 kg en el piso
// se capturaba como G243K025 con 976.1 kg en Materia Prima.
//
// Lo JALA Pelado, no lo empuja Descongelado. La versión que creaba el lote sola al descongelar
// (41c50a2, revertida el 13 oct 2026) dejaba lotes que nadie había pedido; acá el lote nace cuando
// el encargado decide trabajarlo.
//
// Todo vive en el kardex del piso (MovimientoPiso), enlazado al lote con LoteProceso/ClaseProceso:
//   DESTAJO   piso de la bodega → lote de Destajo   (BodegaOrigen = la bodega)
//   BAJADO    mesa → piso de la bodega              (BodegaDestino = la bodega; se retoma otro día).
//             Motivo "Sobrante" (no se terminó) o "Rojo" (se separa y se vuelve a revisar).
//   DESCARTE  mesa → nada                           (sin bodega: es merma, no inventario)
//   COLA      lote entero → por trasladar → piso de Pelado o Clasificado Cola al cerrar la
//             transacción de Descabezado (un renglón por termo; ver registrarCola y cerrarTransaccion)
//   PROCESADO lote → piso del siguiente proceso      (lo pelado, al cerrar la transacción)
// UNIFICAR junta varias líneas de la misma finca en el lote de una de ellas (la de más kilos por
// omisión); cada línea sigue diciendo en el kardex de qué lote de origen vino.
// No hace falta ninguna columna nueva: las de enlace quedaron puestas con el esquema de 41c50a2.
//
// RENDIMIENTO del lote = Procesado ÷ (Ingreso − Bajado). Lo bajado (sobrante o rojo) no se trabajó,
// así que no cuenta; el descarte sí se trabajó y se perdió, así que se queda dentro como merma.
// El rojo NO es descarte: se separa, vuelve al piso y se revisa otra vez.
//
// LOTE ENTERO (C20 → cola en Descabezado): el pesaje por persona es la CABEZA (lo que se paga), así
// que Procesado ÷ Ingreso daba ~35 % y no era un rendimiento. La cola no va a nadie: se pesa por termo
// y entra al piso de Pelado como inventario. Su rendimiento es Cola ÷ (Ingreso − Bajado), y el total
// (Cabeza + Cola) ÷ (Ingreso − Bajado) sirve de cuadre.
import {
  componerCodigoLote, descomponerCodigoLote, piscinaRequiereCiclo, cargarPiscinas, noSeUnifica, problemaAlUnificar,
  type Piscina,
} from "./codigoLote.ts";
import { nowGT } from "./dateGT.ts";

// Bodegas cuyo piso alimenta Destajo. Pelado y Descabezado son dos áreas con piso propio desde el
// 20 oct 2026 (scripts/separarPeladoDescabezado.ts).
export const BODEGAS_CON_DESTAJO = ["PELADO", "DESCABEZADO"];

// Lotes entero que se descabezan, y las clases de cola que salen de ellos (decisión del usuario,
// 21 oct 2026; C26 —entero IQF— se agregó el mismo día). La cola va siempre al piso de Pelado.
export const CLASES_ENTERO = ["C20", "C23", "C24", "C25", "C26", "L20", "L21", "L22"];
export const CLASES_COLA = ["D30", "D33", "D34", "D35"];

// ── Al cerrar una transacción, lo producido pasa al piso del siguiente proceso ──────────────────
// Descabezado: la cola de sus termos va a Pelado o a Clasificado Cola. Pelado: depende del cliente,
// así que el encargado escoge entre las bodegas con piso que siguen en el flujo (nunca hacia atrás);
// no se propone ninguna. Lo que reciben queda en su inventario al piso y se depura bodega por bodega
// (Tratamiento incluido, aunque su pantalla aún no esté en producción: usuario, 6 nov 2026).
export const DESTINOS_COLA = ["PELADO", "CLASIFICADO_COLA"];
const NO_SON_DESTINO_DE_PELADO = ["RECEPCION", "DESCONGELADO", "PELADO", "DESCABEZADO"];
// La transacción de un descabezado produce una clase de cola (D, o M en gambón): lo pesado ahí es
// CABEZA, que no se traslada. Lo que pasa al siguiente proceso es la cola de los termos.
const FAMILIAS_DE_COLA = ["D", "M"];
/**
 * La cola que le corresponde a un entero por omisión: sifón → cola sifón (D35), entero-R → cola-R
 * (D33), el resto D30. Un lote de piscina sifón (G343EM-SIFON) es sifón aunque su clase sea otra,
 * como el C26 —entero IQF—. Es solo la sugerencia: el encargado escoge la clase al registrar.
 */
export function claseColaSugerida(claseEntero: string, lote = "") {
  if (claseEntero === "C24" || /SIFON/i.test(lote)) return "D35";
  return claseEntero === "C25" ? "D33" : "D30";
}
export const esEntero = (clase: string) => CLASES_ENTERO.includes(String(clase));

const LB_POR_KG = 2.20462;

export class ErrorNegocio extends Error {
  status: number;
  constructor(status: number, mensaje: string) {
    super(mensaje);
    this.status = status;
  }
}

const enLista = (xs: any[]) => xs.map(() => "?").join(",");
const r2 = (n: number) => Number(n.toFixed(2));

// ── Cuadre del lote ─────────────────────────────────────────────────────────────────────────────
// Bajado y descarte en la unidad DEL LOTE: un lote manual en libras recibe libras. Se usa el peso
// tal como se capturó cuando la unidad coincide, para no perder centésimas yendo y viniendo de kilos.
const sumaAjuste = (tipo: string, alias: string) => `
  COALESCE((SELECT SUM(CASE WHEN m.UM = ${alias}.UM THEN m.Peso
                            WHEN ${alias}.UM = 'LB' THEN m.PesoKg * ${LB_POR_KG}
                            ELSE m.PesoKg END)
              FROM MovimientoPiso m
             WHERE m.LoteProceso = ${alias}.Lote AND m.ClaseProceso = ${alias}.Clase AND m.Tipo = '${tipo}'), 0)`;

/** Columnas SQL Bajado, Descarte y Cola de un lote, para pegar en un SELECT sobre Lotes con alias `alias`. */
export function sqlAjustesLote(alias = "l") {
  return `ROUND(${sumaAjuste("BAJADO", alias)}, 2) AS Bajado, ROUND(${sumaAjuste("DESCARTE", alias)}, 2) AS Descarte, ` +
         `ROUND(${sumaAjuste("COLA", alias)}, 2) AS Cola`;
}

/** Rendimiento sobre lo trabajado: lo bajado al piso no se trabajó; el descarte sí (es merma). */
export function rendimientoLote(ingreso: number, bajado: number, procesado: number) {
  const trabajado = ingreso - bajado;
  return trabajado > 0 ? (procesado / trabajado) * 100 : 0;
}

/**
 * Los números de un lote entero: lo pesado es CABEZA, la cola sale de los termos. El rendimiento del
 * lote es el de cola; el total (cabeza + cola) es el cuadre contra lo trabajado.
 */
export function rendimientosEntero(ingreso: number, bajado: number, cabeza: number, cola: number, descarte: number) {
  const trabajado = ingreso - bajado;
  const pct = (x: number) => (trabajado > 0 ? (x / trabajado) * 100 : 0);
  return {
    Cabeza: r2(cabeza), Total: r2(cabeza + cola),
    RendimientoCabeza: pct(cabeza), RendimientoCola: pct(cola), RendimientoTotal: pct(cabeza + cola),
    Diferencia: r2(trabajado - descarte - cabeza - cola),
  };
}

/** Ingreso, procesado, bajado y descarte de un lote, con la fila del lote bloqueada. */
export async function cuadreLote(tx: any, lote: string, clase: string) {
  const [l]: any[] = await tx.$queryRawUnsafe(`
    SELECT l.Lote, l.Clase, l.PesoIngreso, l.UM, l.Origen, DATE_FORMAT(COALESCE(l.FechaProduccion, l.Fecha), '%Y-%m-%d') AS FechaProduccion,
           COALESCE((SELECT SUM(pd.Peso) FROM PesajeDetalle pd
                       JOIN TransaccionesProduccion tp ON tp.TransaccionId = pd.TransaccionId
                      WHERE tp.Lote = l.Lote AND tp.ClaseOrigen = l.Clase), 0) AS Procesado,
           (SELECT COUNT(*) FROM TransaccionesProduccion tp WHERE tp.Lote = l.Lote AND tp.ClaseOrigen = l.Clase) AS Transacciones,
           ${sqlAjustesLote("l")}
      FROM Lotes l WHERE l.Lote = ? AND l.Clase = ? FOR UPDATE`, lote, clase);
  if (!l) throw new ErrorNegocio(404, `No existe el lote ${lote} ${clase}`);
  const c = {
    Lote: String(l.Lote), Clase: String(l.Clase), UM: String(l.UM), Origen: String(l.Origen),
    FechaProduccion: String(l.FechaProduccion),
    Ingreso: Number(l.PesoIngreso), Procesado: Number(l.Procesado), Transacciones: Number(l.Transacciones),
    Bajado: Number(l.Bajado), Descarte: Number(l.Descarte), Cola: Number(l.Cola),
  };
  return { ...c, Pendiente: r2(c.Ingreso - c.Bajado - c.Descarte - c.Procesado) };
}

// Kilos a la unidad del lote, y peso capturado en la unidad del lote a kilos.
const aUnidadLote = (kg: number, um: string) => (um === "LB" ? kg * LB_POR_KG : kg);
const aKg = (peso: number, um: string) => r2(um === "LB" ? peso / LB_POR_KG : peso);

// ── Saldo al piso ───────────────────────────────────────────────────────────────────────────────
// La llave es la misma con la que Descongelado agrupa su saldo (remisión, lote, clase, talla y fecha
// del lote): una toma tiene que caer exactamente sobre la fila de la que sale, o la pantalla del
// piso mostraría un +976 y un −976 en dos renglones en vez de un saldo en cero.
const claveLinea = (x: any) =>
  `${x.RemisionId == null || x.RemisionId === "" ? "" : Number(x.RemisionId)}|${x.Lote}|${x.Clase}|${Number(x.Talla)}|${x.FechaLote ?? ""}`;

// Quién mandó cada entrada al piso: el área de la hoja de la que salió (Descongelado, Clasificado Cola…),
// la bodega en un traslado de piso a piso, o lo que dice el tipo. Pelado marca lo que no viene de
// Descongelado (usuario, 16 dic 2026: "no me aparece quién me lo envió").
const ORIGEN_ENTRADA = `COALESCE(
  (SELECT h.BodegaCodigo FROM HojaProceso h WHERE h.HojaId = mp.HojaOrigenId),
  mp.BodegaOrigen,
  CASE WHEN mp.Tipo = 'COLA' THEN 'DESCABEZADO' WHEN mp.Tipo = 'PROCESADO' THEN 'PELADO'
       WHEN mp.RemisionId IS NOT NULL THEN 'BODEGA' ELSE 'OTRO' END)`;

// Lo que Clasificado Cola manda a otra área sin clasificar (lib/clasificadoCola.ts, mandarDelPiso) lleva este
// motivo; el piso que lo recibe lo marca "MP no se clasificó" (usuario, 17 dic 2026).
export const MOTIVO_SIN_CLASIFICAR = "Clasificado Cola: mandado sin clasificar";

// Fuera de una transacción las consultas pueden ir a la vez: el cliente de una transacción de Prisma no
// trae $transaction, y ahí van en fila (una sola conexión).
export const fueraDeTransaccion = (client: any) => typeof client?.$transaction === "function";

// Exportada: Empanizado (lib/empanizado.ts) usa este mismo saldo con sus termos (23 nov 2026).
export async function saldoLineas(client: any, bodega: string, lotes?: string[]) {
  const filtro = lotes?.length ? `AND Lote IN (${enLista(lotes)})` : "";
  const args = lotes?.length ? [`${MOTIVO_SIN_CLASIFICAR}%`, bodega, ...lotes, bodega, ...lotes] : [`${MOTIVO_SIN_CLASIFICAR}%`, bodega, bodega];
  const leer = () => client.$queryRawUnsafe(`
    SELECT t.RemisionId, rm.Folio AS FolioRemision, t.Lote, t.Clase, cl.Descripcion AS DescripcionClase,
           t.Talla, ta.Descripcion AS DescripcionTalla, DATE_FORMAT(t.FechaLote, '%Y-%m-%d') AS FechaLote,
           DATE_FORMAT(MIN(CASE WHEN t.Delta > 0 THEN t.FechaProduccion END), '%Y-%m-%d') AS FechaIngreso,
           ROUND(SUM(t.Delta), 2) AS Kg, SUM(t.Masters) AS Masters, MAX(t.KgPorMaster) AS KgPorMaster,
           MAX(t.EsBajado) AS EsBajado, MAX(t.EsRojo) AS EsRojo, MAX(t.EsCola) AS EsCola, MAX(t.NoClasificado) AS NoClasificado,
           GROUP_CONCAT(DISTINCT t.Origen ORDER BY t.Origen) AS VieneDe
           -- Los termos de la línea y lo que queda en cada uno: termosDeLineas, abajo.
      FROM (
        SELECT RemisionId, Lote, Clase, Talla, FechaLote, FechaProduccion,  PesoKg AS Delta,  Masters, KgPorMaster,
               Tipo = 'BAJADO' AS EsBajado, Tipo = 'BAJADO' AND Motivo LIKE 'Rojo%' AS EsRojo, Tipo = 'COLA' AS EsCola,
               COALESCE(BodegaOrigen = 'CLASIFICADO_COLA' AND Motivo LIKE ?, 0) AS NoClasificado,
               ${ORIGEN_ENTRADA} AS Origen
          FROM MovimientoPiso mp WHERE BodegaDestino = ? ${filtro}
        UNION ALL
        SELECT RemisionId, Lote, Clase, Talla, FechaLote, FechaProduccion, -PesoKg, -Masters, KgPorMaster, 0, 0, 0, 0, NULL
          FROM MovimientoPiso WHERE BodegaOrigen = ? ${filtro}
      ) t
      JOIN Clase cl ON cl.Clase = t.Clase
      JOIN Tallas ta ON ta.Codigo = t.Talla
      LEFT JOIN Remisiones rm ON rm.RemisionId = t.RemisionId
     GROUP BY t.RemisionId, rm.Folio, rm.ConfirmadaEn, t.Lote, t.Clase, cl.Descripcion, t.Talla, ta.Descripcion, t.FechaLote
    HAVING Kg > 0.001
     ORDER BY t.FechaLote IS NULL, t.FechaLote, rm.ConfirmadaEn, t.Lote, t.Clase, t.Talla`, ...args) as Promise<any[]>;
  const [rows, porTermo]: [any[], Map<string, TermoLinea[]>] = fueraDeTransaccion(client)
    ? await Promise.all([leer(), termosDeLineas(client, bodega, lotes)])
    : [await leer(), await termosDeLineas(client, bodega, lotes)];
  return rows.map(r => {
    const l = {
      ...r,
      RemisionId: r.RemisionId == null ? null : Number(r.RemisionId),
      Talla: Number(r.Talla), Kg: Number(r.Kg),
      Masters: r.Masters == null ? null : Number(r.Masters),
      KgPorMaster: r.KgPorMaster == null ? null : Number(r.KgPorMaster),
      EsBajado: Number(r.EsBajado) === 1,
      EsRojo: Number(r.EsRojo) === 1,
      EsCola: Number(r.EsCola) === 1,
      NoClasificado: Number(r.NoClasificado) === 1,
      VieneDe: r.VieneDe ? String(r.VieneDe).split(",") : [] as string[],
    };
    const det = porTermo.get(claveLinea(l)) ?? [];
    // Sin ningún termo identificado (remisión directa, o lo que llegó antes de pesar por termo) la
    // línea se toma entera, como siempre.
    const TermosDetalle = det.some(t => t.Termo != null) ? det : [];
    return { ...l, TermosDetalle, Termos: TermosDetalle.filter(t => t.Termo != null).map(t => t.Termo).join(", ") || null };
  });
}

// ── Termos de cada línea del piso ───────────────────────────────────────────────────────────────
// Desde que Descongelado pesa termo por termo (5eb34ac), cada traslado al piso apunta a su pesada
// (PesadaId → la fila CONSUMO que guarda el número de termo). Lo bajado de la mesa y la cola traen
// el termo en la propia fila. Al tomar del piso, la fila DESTAJO guarda de qué termo salió.
//
// Lo que sale SIN termo (tomas de antes, ajustes) se descuenta de los termos más viejos primero, así
// que la suma de los termos siempre es el saldo de la línea.
type TermoLinea = { Termo: string | null; Kg: number };

async function termosDeLineas(client: any, bodega: string, lotes?: string[]) {
  const filtro = lotes?.length ? `AND m.Lote IN (${enLista(lotes)})` : "";
  const args = lotes?.length ? [bodega, ...lotes, bodega, ...lotes] : [bodega, bodega];
  const rows: any[] = await client.$queryRawUnsafe(`
    SELECT t.RemisionId, t.Lote, t.Clase, t.Talla, DATE_FORMAT(t.FechaLote, '%Y-%m-%d') AS FechaLote, t.Termo,
           SUM(CASE WHEN t.Delta > 0 THEN t.Delta ELSE 0 END) AS Entro,
           SUM(CASE WHEN t.Delta < 0 THEN -t.Delta ELSE 0 END) AS Salio,
           MIN(CASE WHEN t.Delta > 0 THEN t.MovimientoId END) AS PrimeraEntrada
      FROM (
        SELECT m.MovimientoId, m.RemisionId, m.Lote, m.Clase, m.Talla, m.FechaLote, m.PesoKg AS Delta,
               NULLIF(TRIM(COALESCE(m.NumeroTermo, p.NumeroTermo)), '') AS Termo
          FROM MovimientoPiso m
          LEFT JOIN MovimientoPiso p ON p.MovimientoId = m.PesadaId
         WHERE m.BodegaDestino = ? ${filtro}
        UNION ALL
        SELECT m.MovimientoId, m.RemisionId, m.Lote, m.Clase, m.Talla, m.FechaLote, -m.PesoKg,
               NULLIF(TRIM(m.NumeroTermo), '')
          FROM MovimientoPiso m WHERE m.BodegaOrigen = ? ${filtro}
      ) t
     GROUP BY t.RemisionId, t.Lote, t.Clase, t.Talla, t.FechaLote, t.Termo`, ...args);

  const grupos = new Map<string, any[]>();
  for (const r of rows) {
    const k = claveLinea({ ...r, RemisionId: r.RemisionId == null ? null : Number(r.RemisionId) });
    if (!grupos.has(k)) grupos.set(k, []);
    grupos.get(k)!.push(r);
  }
  const out = new Map<string, TermoLinea[]>();
  for (const [k, lista] of grupos) {
    // Lo que salió sin termo, y lo que salió de un termo por encima de lo que entró en él.
    let sinDueno = 0;
    const cubetas = lista.map(r => {
      const termo = r.Termo == null ? null : String(r.Termo);
      let queda = Number(r.Entro);
      if (termo == null) sinDueno += Number(r.Salio);
      else queda -= Number(r.Salio);
      if (queda < 0) { sinDueno -= queda; queda = 0; }
      return { Termo: termo, Kg: queda, orden: r.PrimeraEntrada == null ? Infinity : Number(r.PrimeraEntrada) };
    }).sort((a, b) => a.orden - b.orden);
    for (const c of cubetas) {
      const quita = Math.min(c.Kg, sinDueno);
      c.Kg -= quita; sinDueno -= quita;
    }
    out.set(k, cubetas.filter(c => c.Kg > 0.001)
      .sort((a, b) => (a.Termo == null ? 1 : 0) - (b.Termo == null ? 1 : 0) ||
                      String(a.Termo).localeCompare(String(b.Termo), "es", { numeric: true }))
      .map(c => ({ Termo: c.Termo, Kg: r2(c.Kg) })));
  }
  return out;
}

// Año del ciclo: el del lote de ORIGEN (su letra), no el de hoy. El ciclo es la siembra de la que
// salió el camarón, y un lote de diciembre procesado en enero sigue siendo de ella.
const anioDeCodigo = (lote: string, respaldo: string) => {
  const c = String(lote || "").toUpperCase().charCodeAt(0);
  return c >= 65 && c <= 90 ? 2020 + (c - 65) : Number(respaldo.slice(0, 4));
};

/** Lo que una bodega con destajo tiene al piso, con el lote de Destajo que le tocaría hoy. */
export async function saldoParaDestajo(client: any, bodega: string, fecha: string) {
  if (!BODEGAS_CON_DESTAJO.includes(bodega)) throw new ErrorNegocio(400, `${bodega} no alimenta Destajo`);
  const [lineas, piscinas, fincas] = [
    await saldoLineas(client, bodega),
    await cargarPiscinas(client),
    await client.$queryRawUnsafe(`SELECT Codigo, Descripcion FROM Finca`) as any[],
  ];
  const nombreFinca = new Map(fincas.map((f: any) => [String(f.Codigo), String(f.Descripcion)]));
  // Lotes que ya existen hoy, para avisar en pantalla antes de que el servidor lo rechace.
  const hoy: any[] = await client.$queryRawUnsafe(
    `SELECT Lote, Clase, Origen FROM Lotes WHERE Fecha = ?`, fecha);
  const existentes = new Map(hoy.map(x => [`${x.Lote}|${x.Clase}`, String(x.Origen)]));

  return lineas.map(l => {
    const d = descomponerCodigoLote(String(l.Lote), piscinas);
    const legible = !!d && !(piscinaRequiereCiclo(d.piscina.Nombre, d.piscina.CodigoFinca) && !d.ciclo);
    const loteDestajo = legible ? componerCodigoLote(d!.piscina.Nombre, fecha, d!.ciclo ? String(d!.ciclo) : "") : null;
    return {
      ...l,
      Clave: claveLinea(l),
      DiasAlPiso: l.FechaIngreso ? Math.max(0, Math.round((Date.parse(fecha) - Date.parse(l.FechaIngreso)) / 86400000)) : 0,
      Legible: legible,
      PiscinaId: d?.piscina.PiscinaId ?? null,
      NombrePiscina: d?.piscina.Nombre ?? null,
      CodigoFinca: d?.piscina.CodigoFinca ?? null,
      NombreFinca: d ? nombreFinca.get(d.piscina.CodigoFinca) ?? d.piscina.CodigoFinca : null,
      Ciclo: d?.ciclo ?? null,
      NoUnificable: !!d && noSeUnifica(d.piscina),
      LoteDestajo: loteDestajo,
      ExisteHoy: loteDestajo ? existentes.get(`${loteDestajo}|${l.Clase}`) ?? null : null,
    };
  });
}

// ── Tomar del piso ──────────────────────────────────────────────────────────────────────────────
type LineaToma = {
  RemisionId: number | null; Lote: string; Clase: string; Talla: number; FechaLote: string | null;
  Kg: number; PiscinaId?: number | null; Ciclo?: number | null;
  // El termo del que se toma (de TermosDetalle). Sin termo se toma de la línea, como antes.
  Termo?: string | null;
};

/**
 * Crea (o suma a) los lotes de Destajo del día con lo que el encargado escogió del piso, y saca ese
 * producto del piso.
 *
 * Con `unificar`, todas las líneas van a UN lote por clase: el de la línea `baseLote` que escoge el
 * encargado entre las marcadas —  en la planta se usa uno de los que se están trabajando, casi siempre
 * el de más libras. Lo escoge siempre él: no hay valor por omisión. Es para las tandas de pocas
 * libras de muchos lotes. Lo absorbido no se pierde: cada línea guarda de qué lote de origen vino.
 */
export async function tomarDelPiso(
  tx: any, p: { bodega: string; lineas: LineaToma[]; unificar: boolean; baseLote?: string | null;
                fecha: string; operador: string }
) {
  const { bodega, fecha, operador } = p;
  if (!BODEGAS_CON_DESTAJO.includes(bodega)) throw new ErrorNegocio(400, `${bodega} no alimenta Destajo`);
  if (!p.lineas.length) throw new ErrorNegocio(400, "No escogió nada del piso");

  const { lineas, hay } = await validarDisponible(tx, bodega, p.lineas);

  // Lo bajado de una mesa lleva el código del lote de Destajo, cuya letra es la fecha en que se
  // trabajó y no la del origen: el año del ciclo se toma del lote del que se bajó.
  const bajados = lineas.filter(l => hay.get(claveLinea(l))?.EsBajado);
  const anioBajado = new Map<string, number>();
  if (bajados.length) {
    const rows: any[] = await tx.$queryRawUnsafe(`
      SELECT l.Lote, l.Clase, ci.Anio FROM Lotes l JOIN Ciclo ci ON ci.CicloId = l.CicloId
       WHERE (l.Lote, l.Clase) IN (${bajados.map(() => "(?, ?)").join(",")})`,
      ...bajados.flatMap(l => [l.Lote, l.Clase]));
    for (const r of rows) anioBajado.set(`${r.Lote}|${r.Clase}`, Number(r.Anio));
  }
  return crearLotesDeToma(tx, p, lineas, hay, anioBajado);
}

/**
 * Bloquea el piso, normaliza las líneas pedidas y revisa que cada una (y cada termo) alcance contra un
 * saldo que va bajando. La usan "Crear lotes" y "Mandar a otra área".
 */
async function validarDisponible(tx: any, bodega: string, pedidas: LineaToma[]) {
  // Dos encargados tomando a la vez del mismo piso: la disponibilidad se calcula sumando y no se
  // puede bloquear sola, así que se serializa sobre la fila de la bodega.
  await tx.$queryRawUnsafe(`SELECT Codigo FROM BodegaVirtual WHERE Codigo = ? FOR UPDATE`, bodega);

  const lineas = pedidas.map(l => {
    const kg = r2(Number(l.Kg));
    if (!(kg > 0)) throw new ErrorNegocio(400, `${l.Lote} ${l.Clase}: los kilos deben ser mayores que cero`);
    const termo = l.Termo == null ? "" : String(l.Termo).trim();
    return { ...l, Kg: kg, Talla: Number(l.Talla) || 900,
             RemisionId: l.RemisionId == null || (l.RemisionId as any) === "" ? null : Number(l.RemisionId),
             FechaLote: l.FechaLote || null, Termo: termo || null };
  });

  // Disponibilidad contra un saldo que va bajando: la misma línea dos veces en la petición mide la
  // segunda contra lo que dejó la primera.
  const saldo = await saldoLineas(tx, bodega, [...new Set(lineas.map(l => l.Lote))]);
  const hay = new Map(saldo.map(s => [claveLinea(s), s]));
  const usado = new Map<string, number>();
  for (const l of lineas) {
    const k = claveLinea(l);
    const s = hay.get(k);
    const queda = (s?.Kg ?? 0) - (usado.get(k) ?? 0);
    if (l.Kg > queda + 0.001) {
      throw new ErrorNegocio(400, `De ${l.Lote} ${l.Clase} solo quedan ${Math.max(queda, 0).toFixed(2)} kg al piso; está tomando ${l.Kg.toFixed(2)} kg.`);
    }
    usado.set(k, (usado.get(k) ?? 0) + l.Kg);
    if (l.Termo) {
      const kt = `${k}#${l.Termo}`;
      const t = s?.TermosDetalle.find(x => x.Termo === l.Termo);
      if (!t) throw new ErrorNegocio(400, `${l.Lote} ${l.Clase}: el termo ${l.Termo} ya no está al piso`);
      const quedaTermo = t.Kg - (usado.get(kt) ?? 0);
      if (l.Kg > quedaTermo + 0.001) {
        throw new ErrorNegocio(400, `Del termo ${l.Termo} (${l.Lote} ${l.Clase}) solo quedan ${Math.max(quedaTermo, 0).toFixed(2)} kg; está tomando ${l.Kg.toFixed(2)} kg.`);
      }
      usado.set(kt, (usado.get(kt) ?? 0) + l.Kg);
    }
  }
  return { lineas, hay };
}

type LineaValida = Awaited<ReturnType<typeof validarDisponible>>["lineas"][number];
type SaldoLinea = Awaited<ReturnType<typeof saldoLineas>>[number];

async function crearLotesDeToma(
  tx: any, p: { bodega: string; unificar: boolean; baseLote?: string | null; fecha: string; operador: string },
  lineas: LineaValida[], hay: Map<string, SaldoLinea>, anioBajado: Map<string, number>,
) {
  const { bodega, fecha, operador } = p;
  // A qué lote de Destajo va cada línea.
  const piscinas = await cargarPiscinas(tx);
  const porId = new Map(piscinas.map(x => [x.PiscinaId, x]));
  const destinos = lineas.map(l => {
    let piscina: Piscina | undefined, ciclo: number | null = null;
    if (l.PiscinaId) {
      // El encargado escogió la piscina de un código que no se pudo leer.
      piscina = porId.get(Number(l.PiscinaId));
      if (!piscina) throw new ErrorNegocio(400, `${l.Lote}: la piscina escogida no existe`);
      ciclo = l.Ciclo ? Number(l.Ciclo) : null;
    } else {
      const d = descomponerCodigoLote(l.Lote, piscinas);
      if (!d) throw new ErrorNegocio(400, `No se reconoce la piscina del lote ${l.Lote}: escójala a mano`);
      piscina = d.piscina; ciclo = d.ciclo;
    }
    return { l, piscina, ciclo, anio: anioBajado.get(`${l.Lote}|${l.Clase}`) ?? anioDeCodigo(l.Lote, fecha) };
  });
  const sinCiclo = (d: { l: { Lote: string }; piscina: Piscina; ciclo: number | null }) =>
    piscinaRequiereCiclo(d.piscina.Nombre, d.piscina.CodigoFinca) && !d.ciclo;

  let base: (typeof destinos)[number] | null = null;
  if (p.unificar) {
    const problema = problemaAlUnificar(destinos.map(d => ({ Lote: d.l.Lote, piscina: d.piscina })));
    if (problema) throw new ErrorNegocio(400, problema);
    // El lote que da el código: siempre el que escogió el encargado entre los marcados.
    if (!p.baseLote) throw new ErrorNegocio(400, "Escoja con cuál lote se unifica");
    const elegido = destinos.find(d => d.l.Lote === p.baseLote);
    if (!elegido) throw new ErrorNegocio(400, `El lote ${p.baseLote} no está entre los que escogió para unificar`);
    base = elegido;
    if (sinCiclo(base)) {
      throw new ErrorNegocio(400, `${base.l.Lote}: la piscina ${base.piscina.Nombre} lleva ciclo y el código no lo trae; escoja otro lote para unificar`);
    }
  } else {
    const d = destinos.find(sinCiclo);
    if (d) throw new ErrorNegocio(400, `${d.l.Lote}: la piscina ${d.piscina.Nombre} lleva ciclo y el código no lo trae`);
  }

  // Agrupar por lote de Destajo (código + clase).
  const grupos = new Map<string, { lote: string; clase: string; piscina: Piscina; ciclo: number | null;
                                   anio: number; lineas: typeof lineas }>();
  for (const d of destinos) {
    const { piscina, ciclo, anio } = base ?? d;
    const lote = componerCodigoLote(piscina.Nombre, fecha, ciclo ? String(ciclo) : "");
    const k = `${lote}|${d.l.Clase}`;
    if (!grupos.has(k)) grupos.set(k, { lote, clase: d.l.Clase, piscina, ciclo, anio, lineas: [] });
    grupos.get(k)!.lineas.push(d.l);
  }

  // Un lote MANUAL de hoy con el mismo código casi siempre es este mismo producto tecleado a mano
  // (pasaba con G243K025). Sumarle el piso contaría el peso dos veces.
  const claves = [...grupos.values()];
  const existentes: any[] = await tx.$queryRawUnsafe(
    `SELECT Lote, Clase, Origen, PesoIngreso, UM FROM Lotes
      WHERE (Lote, Clase) IN (${claves.map(() => "(?, ?)").join(",")}) FOR UPDATE`,
    ...claves.flatMap(g => [g.lote, g.clase]));
  for (const e of existentes) {
    if (String(e.Origen) === "MANUAL") {
      throw new ErrorNegocio(400,
        `Ya existe el lote ${e.Lote} ${e.Clase} capturado a mano con ${Number(e.PesoIngreso).toFixed(2)} ${e.UM}. ` +
        `Si es este mismo producto, elimínelo o corríjalo antes de tomarlo del piso.`);
    }
  }
  const umDe = new Map(existentes.map(e => [`${e.Lote}|${e.Clase}`, String(e.UM)]));

  const creados: { Lote: string; Clase: string; Kg: number; Lineas: number }[] = [];
  for (const g of claves) {
    let cicloId: number | null = null;
    if (g.ciclo) {
      await tx.$executeRawUnsafe(`INSERT IGNORE INTO Ciclo (PiscinaId, Anio, Ciclo) VALUES (?, ?, ?)`,
        g.piscina.PiscinaId, g.anio, g.ciclo);
      const [c]: any[] = await tx.$queryRawUnsafe(
        `SELECT CicloId FROM Ciclo WHERE PiscinaId = ? AND Anio = ? AND Ciclo = ? LIMIT 1`, g.piscina.PiscinaId, g.anio, g.ciclo);
      cicloId = c?.CicloId ? Number(c.CicloId) : null;
    }
    const kg = r2(g.lineas.reduce((s, l) => s + l.Kg, 0));
    const tallas = [...new Set(g.lineas.map(l => l.Talla).filter(t => t !== 900))];
    const um = umDe.get(`${g.lote}|${g.clase}`) ?? "KG";
    await tx.$executeRawUnsafe(`
      INSERT INTO Lotes (Lote, CicloId, PiscinaId, Clase, TallaReferencia, Fecha, FechaProduccion,
                         PesoIngreso, UM, RegistradoPor, Origen)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'KG', ?, 'PISO')
      ON DUPLICATE KEY UPDATE PesoIngreso = ROUND(PesoIngreso + ?, 2), Activo = 1`,
      g.lote, cicloId, g.piscina.PiscinaId, g.clase, tallas.length === 1 ? tallas[0] : null,
      fecha, fecha, kg, operador, r2(aUnidadLote(kg, um)));
    creados.push({ Lote: g.lote, Clase: g.clase, Kg: kg, Lineas: g.lineas.length });
  }

  // La salida del piso, una fila por línea escogida, enlazada a su lote de Destajo. Los masters se
  // descuentan en proporción cuando la línea los trae (remisión directa); lo que llega de
  // Descongelado viene pesado y sin masters.
  const filas: string[] = [], args: any[] = [];
  for (const g of claves) {
    for (const l of g.lineas) {
      const s = hay.get(claveLinea(l));
      let masters: number | null = null;
      if (s?.Masters && s.KgPorMaster) {
        masters = l.Kg >= s.Kg - 0.001 ? s.Masters : Math.min(s.Masters, Math.round(l.Kg / s.KgPorMaster));
      }
      filas.push("('DESTAJO',?,?,?,?,?,?,?,'KG',?,?,?,?,?,?,?,?)");
      args.push(fecha, bodega, l.Lote, l.Clase, l.Talla, l.FechaLote, l.Kg, l.Kg, masters,
                s?.KgPorMaster ?? null, l.RemisionId, l.Termo, g.lote, g.clase, operador);
    }
  }
  await tx.$executeRawUnsafe(`
    INSERT INTO MovimientoPiso (Tipo, FechaProduccion, BodegaOrigen, Lote, Clase, Talla, FechaLote,
                                Peso, UM, PesoKg, Masters, KgPorMaster, RemisionId, NumeroTermo, LoteProceso, ClaseProceso, RegistradoPor)
    VALUES ${filas.join(",")}`, ...args);

  return { ok: true, lotes: creados };
}

// ── Mandar a otra área ──────────────────────────────────────────────────────────────────────────
// Lo que está al piso y no se va a pelar (usuario, 16 dic 2026: un sobrante bajado de la mesa que se
// llevaron al Túnel sin trabajarlo) se traslada COMPLETO, sin crear lote, al piso de otra área: un
// TRASLADO con el mismo lote, clase, talla, fecha, remisión y termo. Allí aparece como cualquier otra
// entrada y lo toma el área que lo recibe. Antes se resolvía con un ajuste, que lo daba por perdido.
//
// Destino: cualquier bodega virtual activa con piso, salvo ésta y las que tienen su propia forma de
// entrar (Recepción y Descongelado: por remisión; Sobrantes: con código SB-####).
const NO_RECIBEN_TRASLADO = ["RECEPCION", "DESCONGELADO", "BODEGA_SOBRANTES"];

export async function destinosTraslado(client: any, bodega: string) {
  const fuera = [...NO_RECIBEN_TRASLADO, bodega];
  return client.$queryRawUnsafe(`
    SELECT Codigo, Nombre FROM BodegaVirtual
     WHERE Activo = 1 AND LlevaPiso = 1 AND Codigo NOT IN (${enLista(fuera)})
     ORDER BY Orden, Nombre`, ...fuera) as Promise<any[]>;
}

export async function mandarDelPiso(
  tx: any, p: { bodega: string; destino: string; lineas: LineaToma[]; nota?: string | null; fecha: string; operador: string }
) {
  const { bodega, destino, fecha, operador } = p;
  if (!BODEGAS_CON_DESTAJO.includes(bodega)) throw new ErrorNegocio(400, `${bodega} no alimenta Destajo`);
  if (!p.lineas.length) throw new ErrorNegocio(400, "No escogió nada del piso");
  const [dest] = (await destinosTraslado(tx, bodega)).filter((d: any) => d.Codigo === destino);
  if (!dest) throw new ErrorNegocio(400, "Escoja a qué área se manda");
  const [orig]: any[] = await tx.$queryRawUnsafe(`SELECT Nombre FROM BodegaVirtual WHERE Codigo = ?`, bodega);

  const { lineas, hay } = await validarDisponible(tx, bodega, p.lineas);
  const nota = p.nota ? String(p.nota).trim() : "";
  const motivo = `Mandado del piso de ${orig?.Nombre ?? bodega} a ${dest.Nombre}${nota ? `: ${nota}` : ""}`.slice(0, 200);

  const filas: string[] = [], args: any[] = [];
  for (const l of lineas) {
    const s = hay.get(claveLinea(l));
    let masters: number | null = null;
    if (s?.Masters && s.KgPorMaster) {
      masters = l.Kg >= s.Kg - 0.001 ? s.Masters : Math.min(s.Masters, Math.round(l.Kg / s.KgPorMaster));
    }
    filas.push("('TRASLADO',?,?,?,?,?,?,?,?,?,?,'KG',?,?,?,?,?,?)");
    args.push(fecha, nowGT(), bodega, destino, l.RemisionId, l.Lote, l.Clase, l.Talla, l.FechaLote, l.Kg, l.Kg,
              masters, s?.KgPorMaster ?? null, l.Termo, motivo, operador);
  }
  await tx.$executeRawUnsafe(`
    INSERT INTO MovimientoPiso (Tipo, FechaProduccion, FechaHora, BodegaOrigen, BodegaDestino, RemisionId, Lote, Clase, Talla,
                                FechaLote, Peso, UM, PesoKg, Masters, KgPorMaster, NumeroTermo, Motivo, RegistradoPor)
    VALUES ${filas.join(",")}`, ...args);
  return { ok: true, Destino: dest.Nombre, Lineas: lineas.length, Kg: r2(lineas.reduce((x, l) => x + l.Kg, 0)) };
}

// ── Bajar al piso y descarte ────────────────────────────────────────────────────────────────────
type Ajuste = { lote: string; clase: string; peso: number; talla?: number | null; nota?: string | null;
                bodega?: string | null; motivo?: string | null; termo?: string | null; fecha: string; operador: string };

// El número de termo se teclea (texto libre, como en la cola).
function leerTermo(t: unknown) {
  const termo = String(t ?? "").trim();
  if (!termo) throw new ErrorNegocio(400, "Falta el número de termo");
  if (termo.length > 20) throw new ErrorNegocio(400, "El número de termo es demasiado largo");
  return termo;
}

// "Rojo: se ve oscuro" — el motivo va primero para que el saldo reconozca el rojo (Motivo LIKE 'Rojo%').
const textoMotivo = (a: Ajuste) =>
  [a.motivo, a.nota].map(x => (x ? String(x).trim() : "")).filter(Boolean).join(": ").slice(0, 200) || null;
const MOTIVOS_BAJADO = ["Sobrante", "Rojo"];

// El techo de un ajuste: no se puede bajar ni descartar más de lo que queda sin pesar en el lote.
function validarAjuste(c: Awaited<ReturnType<typeof cuadreLote>>, peso: number, que: string) {
  if (!(peso > 0)) throw new ErrorNegocio(400, "El peso debe ser mayor que cero");
  if (peso > c.Pendiente + 0.001) {
    throw new ErrorNegocio(400, `Al lote ${c.Lote} ${c.Clase} solo le quedan ${Math.max(c.Pendiente, 0).toFixed(2)} ${c.UM} sin pesar; no se pueden ${que} ${peso.toFixed(2)}.`);
  }
}

/**
 * Lo que no se terminó en la mesa (Sobrante) o lo que se separa para revisarlo otra vez (Rojo) vuelve
 * al piso de la bodega; se retoma otro día desde "Tomar del piso".
 *
 * Lleva el número del termo en que se queda al piso (usuario, 9 nov 2026): sale en "Tomar del piso"
 * y en el Reporte Termos como materia prima bajada de las mesas.
 */
export async function bajarAlPiso(tx: any, a: Ajuste) {
  const termo = leerTermo(a.termo);
  const c = await cuadreLote(tx, a.lote, a.clase);
  const peso = r2(Number(a.peso));
  validarAjuste(c, peso, "bajar");
  const motivo = a.motivo ? String(a.motivo) : "Sobrante";
  if (!MOTIVOS_BAJADO.includes(motivo)) throw new ErrorNegocio(400, `Motivo de bajado no válido: ${motivo}`);

  // Por omisión, al piso del que salió el lote; un lote manual (fresco) no tiene, y va a Pelado.
  let bodega = a.bodega ? String(a.bodega) : null;
  if (!bodega) {
    const [o]: any[] = await tx.$queryRawUnsafe(
      `SELECT BodegaOrigen FROM MovimientoPiso WHERE LoteProceso = ? AND ClaseProceso = ? AND Tipo = 'DESTAJO' LIMIT 1`,
      a.lote, a.clase);
    bodega = o?.BodegaOrigen ? String(o.BodegaOrigen) : BODEGAS_CON_DESTAJO[0];
  }
  if (!BODEGAS_CON_DESTAJO.includes(bodega)) throw new ErrorNegocio(400, `${bodega} no recibe lo bajado de Destajo`);

  await tx.$executeRawUnsafe(`
    INSERT INTO MovimientoPiso (Tipo, FechaProduccion, BodegaDestino, Lote, Clase, Talla, FechaLote,
                                Peso, UM, PesoKg, Motivo, NumeroTermo, LoteProceso, ClaseProceso, RegistradoPor)
    VALUES ('BAJADO', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    a.fecha, bodega, c.Lote, c.Clase, Number(a.talla) || 900, c.FechaProduccion,
    peso, c.UM, aKg(peso, c.UM), textoMotivo({ ...a, motivo }), termo, c.Lote, c.Clase, a.operador);
  return { ok: true, Bodega: bodega };
}

/** Descarte: merma del lote. No va al piso y SÍ cuenta en el rendimiento. El rojo no es descarte. */
export async function registrarDescarte(tx: any, a: Ajuste) {
  const c = await cuadreLote(tx, a.lote, a.clase);
  const peso = r2(Number(a.peso));
  validarAjuste(c, peso, "descartar");
  if (/^rojo/i.test(String(a.motivo ?? ""))) {
    throw new ErrorNegocio(400, "El rojo no es descarte: se separa y se baja al piso para revisarlo otra vez");
  }
  const motivo = textoMotivo(a);
  await tx.$executeRawUnsafe(`
    INSERT INTO MovimientoPiso (Tipo, FechaProduccion, Lote, Clase, Talla, FechaLote,
                                Peso, UM, PesoKg, Motivo, LoteProceso, ClaseProceso, RegistradoPor)
    VALUES ('DESCARTE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    a.fecha, c.Lote, c.Clase, Number(a.talla) || 900, c.FechaProduccion,
    peso, c.UM, aKg(peso, c.UM), motivo, c.Lote, c.Clase, a.operador);
  return { ok: true };
}

// ── Cola de un lote entero ──────────────────────────────────────────────────────────────────────
/**
 * Un termo de cola que sale de un lote entero en Descabezado. No va a ninguna persona —  lo que se
 * paga es la cabeza, que ya está en el pesaje— : se pesa el termo lleno y queda POR TRASLADAR (sin
 * bodega) hasta que se cierra la transacción de Descabezado; ahí se escoge si va al piso de Pelado o
 * al de Clasificado Cola (cerrarTransaccion). Pelado la toma desde "Tomar del piso" (antes creaba el
 * D30 a mano con el mismo código).
 *
 * El número de termo se teclea: no es el mismo que se anota en el pesaje de cabeza.
 *
 * NO se resta de lo disponible para pesar ni del Pendiente: cabeza y cola se pesan por separado y
 * pueden sumar más que el ingreso (agua, hielo), y restarla podría trabar el pesaje de cabeza, que es
 * el pago.
 */
export async function registrarCola(
  tx: any, a: { lote: string; clase: string; peso: number; termo: string; claseCola: string;
                talla?: number | null; fecha: string; operador: string }
) {
  const c = await cuadreLote(tx, a.lote, a.clase);
  if (!esEntero(c.Clase)) throw new ErrorNegocio(400, `${c.Lote} ${c.Clase} no es un lote entero: no produce cola`);
  if (!CLASES_COLA.includes(a.claseCola)) {
    throw new ErrorNegocio(400, `La cola tiene que ser ${CLASES_COLA.join(", ")} (llegó ${a.claseCola || "vacía"})`);
  }
  const termo = leerTermo(a.termo);
  const peso = r2(Number(a.peso));
  if (!(peso > 0)) throw new ErrorNegocio(400, "El peso debe ser mayor que cero");
  // Techo de cordura, no de cuadre: la cola no puede pasar de lo que se trabajó del lote.
  const trabajado = c.Ingreso - c.Bajado;
  if (c.Cola + peso > trabajado + 0.001) {
    throw new ErrorNegocio(400,
      `La cola del lote ${c.Lote} quedaría en ${(c.Cola + peso).toFixed(2)} ${c.UM}, más que lo trabajado (${trabajado.toFixed(2)}).`);
  }

  await tx.$executeRawUnsafe(`
    INSERT INTO MovimientoPiso (Tipo, FechaProduccion, Lote, Clase, Talla, FechaLote,
                                Peso, UM, PesoKg, NumeroTermo, LoteProceso, ClaseProceso, RegistradoPor)
    VALUES ('COLA', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    a.fecha, c.Lote, a.claseCola, Number(a.talla) || 900, c.FechaProduccion,
    peso, c.UM, aKg(peso, c.UM), termo, c.Lote, c.Clase, a.operador);
  return { ok: true, PorTrasladar: true };
}

// Lo que un lote mandó a un piso (bajado, cola, procesado) tiene que seguir ahí para poder
// deshacerlo: si ya lo tomó otro lote, borrarlo dejaría ese saldo en negativo. La cola que todavía
// está por trasladar no está en ningún piso, así que siempre se puede quitar.
async function sigueAlPiso(tx: any, movimientoId: number) {
  const [b]: any[] = await tx.$queryRawUnsafe(`
    SELECT BodegaDestino, RemisionId, Lote, Clase, Talla, DATE_FORMAT(FechaLote, '%Y-%m-%d') AS FechaLote, PesoKg
      FROM MovimientoPiso WHERE MovimientoId = ?`, movimientoId);
  if (!b?.BodegaDestino) return true;
  const s = (await saldoLineas(tx, String(b.BodegaDestino), [String(b.Lote)])).find(x => claveLinea(x) === claveLinea(b));
  return (s?.Kg ?? 0) >= Number(b.PesoKg) - 0.001;
}

// ── Devolver el lote completo al piso ───────────────────────────────────────────────────────────
/**
 * Un lote tomado del piso no se elimina: se DEVUELVE. Todo regresa como estaba antes de tomarlo —
 * sus tomas vuelven al piso, se anulan sus bajados y descartes, se borran sus transacciones vacías
 * — y el lote desaparece. Solo mientras no tenga nada pesado: con pesaje ya no se puede devolver
 * todo, y lo que no se trabajó se baja con "Bajar al piso".
 */
export async function devolverLoteAlPiso(tx: any, lote: string, clase: string) {
  const c = await cuadreLote(tx, lote, clase);
  if (c.Origen === "MANUAL") throw new ErrorNegocio(400, `${lote} ${clase} se capturó a mano: no vino del piso`);
  if (c.Procesado > 0.001) {
    throw new ErrorNegocio(400,
      `${lote} ${clase} ya tiene ${c.Procesado.toFixed(2)} ${c.UM} pesados: no se puede devolver completo. ` +
      `Lo que no se trabajó se baja con "Bajar al piso".`);
  }

  // Lo bajado y la cola tienen que seguir al piso: si ya los tomó otro lote, devolver este dejaría
  // ese saldo en negativo.
  const movs = await movimientosDeLote(tx, lote, clase);
  for (const m of movs.filter(x => x.Tipo === "BAJADO" || x.Tipo === "COLA")) {
    if (!(await sigueAlPiso(tx, m.MovimientoId))) {
      throw new ErrorNegocio(400, m.Tipo === "COLA"
        ? `La cola de ${lote} ya la tomó Pelado; devuelva primero ese lote.`
        : `Lo que se bajó de ${lote} ya se volvió a tomar del piso; devuelva primero ese otro lote.`);
    }
  }

  // Transacciones sin pesaje (Procesado en cero ya lo garantiza): se van con sus termos, igual que
  // al eliminarlas a mano. Los movimientos se borran ANTES: la cola trasladada al cerrar una
  // transacción apunta a ella (MovimientoPiso.TransaccionId).
  const trans: any[] = await tx.$queryRawUnsafe(
    `SELECT TransaccionId FROM TransaccionesProduccion WHERE Lote = ? AND ClaseOrigen = ? FOR UPDATE`, lote, clase);
  const ids = trans.map(t => Number(t.TransaccionId));
  if (ids.length) {
    const [p]: any[] = await tx.$queryRawUnsafe(
      `SELECT COUNT(*) AS n FROM PesajeDetalle WHERE TransaccionId IN (${enLista(ids)})`, ...ids);
    if (Number(p.n) > 0) throw new ErrorNegocio(400, `${lote} ${clase} tiene pesajes registrados: no se puede devolver completo.`);
  }

  const kgAlPiso = r2(movs.filter(m => m.Tipo === "DESTAJO").reduce((t, m) => t + m.PesoKg, 0));
  await tx.$executeRawUnsafe(
    `DELETE FROM MovimientoPiso WHERE LoteProceso = ? AND ClaseProceso = ? AND Tipo IN ('DESTAJO', 'BAJADO', 'DESCARTE', 'COLA', 'PROCESADO')`,
    lote, clase);
  if (ids.length) {
    await tx.$executeRawUnsafe(`DELETE FROM Termos WHERE TransaccionId IN (${enLista(ids)})`, ...ids);
    await tx.$executeRawUnsafe(`DELETE FROM TransaccionesProduccion WHERE TransaccionId IN (${enLista(ids)})`, ...ids);
  }
  await tx.$executeRawUnsafe(`DELETE FROM Lotes WHERE Lote = ? AND Clase = ?`, lote, clase);
  return { ok: true, KgAlPiso: kgAlPiso, Transacciones: ids.length,
           Bajados: movs.filter(m => m.Tipo === "BAJADO").length, Descartes: movs.filter(m => m.Tipo === "DESCARTE").length };
}

// ── Movimientos de un lote y deshacer ───────────────────────────────────────────────────────────
export async function movimientosDeLote(client: any, lote: string, clase: string) {
  const rows: any[] = await client.$queryRawUnsafe(`
    SELECT m.MovimientoId, m.Tipo, DATE_FORMAT(m.FechaHora, '%Y-%m-%d %H:%i') AS FechaHora,
           DATE_FORMAT(m.FechaProduccion, '%Y-%m-%d') AS Fecha,
           m.Lote AS LoteOrigen, m.Clase, cl.Descripcion AS DescripcionClase, m.Talla, ta.Descripcion AS DescripcionTalla,
           m.Peso, m.UM, m.PesoKg, m.Motivo, m.NumeroTermo, m.TransaccionId, rm.Folio AS FolioRemision,
           COALESCE(m.BodegaOrigen, m.BodegaDestino) AS Bodega, b.Nombre AS NombreBodega, m.RegistradoPor
      FROM MovimientoPiso m
      JOIN Tallas ta ON ta.Codigo = m.Talla
      JOIN Clase cl ON cl.Clase = m.Clase
      LEFT JOIN Remisiones rm ON rm.RemisionId = m.RemisionId
      LEFT JOIN BodegaVirtual b ON b.Codigo = COALESCE(m.BodegaOrigen, m.BodegaDestino)
     WHERE m.LoteProceso = ? AND m.ClaseProceso = ? AND m.Tipo IN ('DESTAJO', 'BAJADO', 'DESCARTE', 'COLA', 'PROCESADO')
     ORDER BY m.MovimientoId`, lote, clase);
  return rows.map(r => ({ ...r, MovimientoId: Number(r.MovimientoId), Talla: Number(r.Talla),
                          Peso: Number(r.Peso), PesoKg: Number(r.PesoKg) }));
}

/**
 * Deshace una toma, un bajado o un descarte. Solo el encargado (permiso de edición de Destajo).
 *   toma     → el producto vuelve al piso y el lote baja su ingreso; si el lote nació del piso y se
 *              queda sin nada ni transacciones, se borra (es un lote que nunca existió).
 *   bajado   → solo mientras nadie lo haya vuelto a tomar del piso.
 *   cola     → igual: solo mientras Pelado no la haya tomado.
 *   descarte → siempre.
 */
export async function deshacerMovimiento(tx: any, movimientoId: number) {
  const [m]: any[] = await tx.$queryRawUnsafe(`
    SELECT MovimientoId, Tipo, BodegaOrigen, BodegaDestino, RemisionId, Lote, Clase, Talla,
           DATE_FORMAT(FechaLote, '%Y-%m-%d') AS FechaLote, Peso, UM, PesoKg, LoteProceso, ClaseProceso
      FROM MovimientoPiso WHERE MovimientoId = ? FOR UPDATE`, movimientoId);
  if (!m || !m.LoteProceso || !["DESTAJO", "BAJADO", "DESCARTE", "COLA"].includes(String(m.Tipo))) {
    throw new ErrorNegocio(404, "Ese movimiento no existe o no es de Materia Prima");
  }
  const lote = String(m.LoteProceso), clase = String(m.ClaseProceso);
  const c = await cuadreLote(tx, lote, clase);

  if (m.Tipo === "DESTAJO") {
    const resta = r2(aUnidadLote(Number(m.PesoKg), c.UM));
    const nuevo = r2(c.Ingreso - resta);
    const comprometido = c.Procesado + c.Bajado + c.Descarte + c.Cola;
    if (nuevo < comprometido - 0.001) {
      throw new ErrorNegocio(400,
        `No se puede devolver al piso: el lote ${lote} ${clase} quedaría con ${Math.max(nuevo, 0).toFixed(2)} ${c.UM} de ingreso ` +
        `y ya tiene ${comprometido.toFixed(2)} pesado, bajado, descartado o en cola.`);
    }
    await tx.$executeRawUnsafe(`DELETE FROM MovimientoPiso WHERE MovimientoId = ?`, movimientoId);
    const [q]: any[] = await tx.$queryRawUnsafe(
      `SELECT COUNT(*) AS n FROM MovimientoPiso WHERE LoteProceso = ? AND ClaseProceso = ?`, lote, clase);
    if (c.Origen === "PISO" && Number(q.n) === 0 && c.Transacciones === 0) {
      await tx.$executeRawUnsafe(`DELETE FROM Lotes WHERE Lote = ? AND Clase = ?`, lote, clase);
      return { ok: true, LoteBorrado: true };
    }
    await tx.$executeRawUnsafe(`UPDATE Lotes SET PesoIngreso = ? WHERE Lote = ? AND Clase = ?`, Math.max(nuevo, 0), lote, clase);
    return { ok: true, LoteBorrado: false };
  }

  if ((m.Tipo === "BAJADO" || m.Tipo === "COLA") && !(await sigueAlPiso(tx, movimientoId))) {
    throw new ErrorNegocio(400, m.Tipo === "COLA"
      ? "Esa cola ya la tomó Pelado del piso; deshaga primero esa toma."
      : "Lo bajado ya se volvió a tomar del piso; deshaga primero esa toma.");
  }
  await tx.$executeRawUnsafe(`DELETE FROM MovimientoPiso WHERE MovimientoId = ?`, movimientoId);
  return { ok: true };
}

// ── Cerrar y reabrir una transacción ────────────────────────────────────────────────────────────
/**
 * Qué se traslada al cerrar una transacción y a dónde puede ir. Pelado: lo pelado de ESTA transacción
 * (su clase de producto, su talla y lo pesado). Descabezado: la cola por trasladar del lote —  lo
 * pesado ahí es cabeza y no se traslada.
 */
export async function infoCierre(client: any, transaccionId: number) {
  const [t]: any[] = await client.$queryRawUnsafe(`
    SELECT tp.TransaccionId, tp.Lote, tp.ClaseOrigen, tp.ClasePT, cp.Descripcion AS DescripcionClasePT, cp.Familia AS FamiliaPT,
           tp.Talla, ta.Descripcion AS DescripcionTalla, pr.Descripcion AS DescripcionProceso, tp.Estado, l.UM,
           DATE_FORMAT(COALESCE(l.FechaProduccion, l.Fecha), '%Y-%m-%d') AS FechaLote,
           COALESCE((SELECT SUM(pd.Peso) FROM PesajeDetalle pd WHERE pd.TransaccionId = tp.TransaccionId), 0) AS Procesado
      FROM TransaccionesProduccion tp
      JOIN Clase cp ON cp.Clase = tp.ClasePT
      JOIN Tallas ta ON ta.Codigo = tp.Talla
      JOIN Procesos pr ON pr.Proceso = tp.Proceso
      JOIN Lotes l ON l.Lote = tp.Lote AND l.Clase = tp.ClaseOrigen
     WHERE tp.TransaccionId = ?`, transaccionId);
  if (!t) throw new ErrorNegocio(404, "Transacción no encontrada");
  const modo = FAMILIAS_DE_COLA.includes(String(t.FamiliaPT)) ? "DESCABEZADO" : "PELADO";

  const destinos: any[] = modo === "DESCABEZADO"
    ? await client.$queryRawUnsafe(
        `SELECT Codigo, Nombre FROM BodegaVirtual WHERE Activo = 1 AND LlevaPiso = 1 AND Codigo IN (${enLista(DESTINOS_COLA)})
          ORDER BY FIELD(Codigo, ${enLista(DESTINOS_COLA)})`, ...DESTINOS_COLA, ...DESTINOS_COLA)
    : await client.$queryRawUnsafe(
        `SELECT Codigo, Nombre FROM BodegaVirtual WHERE Activo = 1 AND LlevaPiso = 1 AND Codigo NOT IN (${enLista(NO_SON_DESTINO_DE_PELADO)})
          ORDER BY Orden, Nombre`, ...NO_SON_DESTINO_DE_PELADO);

  const colaPendiente: any[] = modo === "DESCABEZADO"
    ? (await client.$queryRawUnsafe(`
        SELECT m.MovimientoId, m.NumeroTermo, m.Clase, cl.Descripcion AS DescripcionClase, m.Talla, ta.Descripcion AS DescripcionTalla,
               m.Peso, m.UM, DATE_FORMAT(m.FechaHora, '%Y-%m-%d %H:%i') AS FechaHora
          FROM MovimientoPiso m
          JOIN Clase cl ON cl.Clase = m.Clase
          JOIN Tallas ta ON ta.Codigo = m.Talla
         WHERE m.Tipo = 'COLA' AND m.LoteProceso = ? AND m.ClaseProceso = ? AND m.BodegaDestino IS NULL
         ORDER BY m.MovimientoId`, t.Lote, t.ClaseOrigen) as any[])
        .map(c => ({ ...c, MovimientoId: Number(c.MovimientoId), Talla: Number(c.Talla), Peso: Number(c.Peso) }))
    : [];

  // Los termos que Tratamiento ya se llevó mientras la transacción seguía abierta (lib/tratamiento.ts,
  // tomarTermoDePelado): ya están en su piso, así que al cerrar solo se traslada el resto.
  const tomados: any[] = modo === "PELADO"
    ? await client.$queryRawUnsafe(`
        SELECT m.NumeroTermo, m.Peso, DATE_FORMAT(m.FechaHora, '%Y-%m-%d %H:%i') AS FechaHora
          FROM MovimientoPiso m
         WHERE m.Tipo = 'PROCESADO' AND m.TransaccionId = ? AND m.NumeroTermo IS NOT NULL
         ORDER BY m.MovimientoId`, transaccionId)
    : [];
  const termosTratamiento = tomados.map(x => ({ NumeroTermo: String(x.NumeroTermo), Peso: r2(Number(x.Peso)), FechaHora: x.FechaHora }));
  const kgTomado = r2(termosTratamiento.reduce((s, x) => s + x.Peso, 0));

  return {
    TransaccionId: Number(t.TransaccionId), Lote: String(t.Lote), ClaseOrigen: String(t.ClaseOrigen),
    ClasePT: String(t.ClasePT), DescripcionClasePT: t.DescripcionClasePT, Talla: Number(t.Talla),
    DescripcionTalla: t.DescripcionTalla, DescripcionProceso: t.DescripcionProceso, Estado: String(t.Estado),
    UM: String(t.UM), FechaLote: String(t.FechaLote), Procesado: r2(Number(t.Procesado)), Modo: modo,
    TermosTratamiento: termosTratamiento, TomadoTratamiento: kgTomado,
    PorTrasladar: r2(Math.max(0, Number(t.Procesado) - kgTomado)),
    Destinos: destinos.map(d => ({ Codigo: String(d.Codigo), Nombre: String(d.Nombre) })),
    DestinoSugerido: modo === "DESCABEZADO" ? DESTINOS_COLA[0] : null,
    ColaPendiente: colaPendiente,
  };
}

/**
 * Cierra la transacción y traslada lo producido al piso del siguiente proceso, en la misma
 * transacción de base de datos: o se cierra con su traslado, o no se cierra.
 *   Pelado      → un renglón PROCESADO con lo pesado de la transacción (su clase y talla) al destino.
 *   Descabezado → cada termo de cola por trasladar del lote va a Pelado o a Clasificado Cola.
 * El piso del que salió la materia prima ya se descontó al tomarla para el lote; lo que sale aquí es
 * lo que el lote produjo. Cerrar dos veces no traslada dos veces.
 */
export async function cerrarTransaccion(
  tx: any, transaccionId: number,
  o: { destino?: string | null; destinoCola?: string | null; destinosCola?: Record<string, string> | null },
  fecha: string, operador: string
) {
  const [bloq]: any[] = await tx.$queryRawUnsafe(
    `SELECT Estado FROM TransaccionesProduccion WHERE TransaccionId = ? FOR UPDATE`, transaccionId);
  if (!bloq) throw new ErrorNegocio(404, "Transacción no encontrada");
  if (String(bloq.Estado) === "Cerrada") return { ok: true, YaCerrada: true, Trasladado: [] as any[] };

  const info = await infoCierre(tx, transaccionId);
  const validos = new Map(info.Destinos.map(d => [d.Codigo, d.Nombre]));
  const trasladado: { Destino: string; NombreDestino: string; Kg: number; Termo?: string }[] = [];

  if (info.Modo === "PELADO") {
    // Solo lo que Tratamiento no se llevó termo por termo mientras la transacción estaba abierta.
    if (info.PorTrasladar > 0.001) {
      if (!o.destino) throw new ErrorNegocio(400, "Escoja a qué bodega va lo pelado");
      const destino = String(o.destino);
      if (!validos.has(destino)) throw new ErrorNegocio(400, `${destino} no es un destino válido para lo pelado`);
      await tx.$executeRawUnsafe(`
        INSERT INTO MovimientoPiso (Tipo, FechaProduccion, BodegaDestino, Lote, Clase, Talla, FechaLote,
                                    Peso, UM, PesoKg, LoteProceso, ClaseProceso, TransaccionId, RegistradoPor)
        VALUES ('PROCESADO', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        fecha, destino, info.Lote, info.ClasePT, info.Talla, info.FechaLote,
        info.PorTrasladar, info.UM, aKg(info.PorTrasladar, info.UM), info.Lote, info.ClaseOrigen, transaccionId, operador);
      trasladado.push({ Destino: destino, NombreDestino: validos.get(destino)!, Kg: aKg(info.PorTrasladar, info.UM) });
    }
  } else {
    for (const c of info.ColaPendiente) {
      const destino = String(o.destinosCola?.[String(c.MovimientoId)] || o.destinoCola || info.DestinoSugerido);
      if (!validos.has(destino)) throw new ErrorNegocio(400, `La cola solo va a ${[...validos.values()].join(" o ")} (llegó ${destino})`);
      // La jornada del movimiento es la del cierre: es cuando la cola llega al piso del destino.
      await tx.$executeRawUnsafe(`
        UPDATE MovimientoPiso SET BodegaDestino = ?, TransaccionId = ?, FechaProduccion = ?
         WHERE MovimientoId = ? AND Tipo = 'COLA' AND BodegaDestino IS NULL`, destino, transaccionId, fecha, c.MovimientoId);
      trasladado.push({ Destino: destino, NombreDestino: validos.get(destino)!, Kg: aKg(c.Peso, c.UM), Termo: c.NumeroTermo });
    }
  }

  await tx.$executeRawUnsafe(`UPDATE TransaccionesProduccion SET Estado = 'Cerrada' WHERE TransaccionId = ?`, transaccionId);
  return { ok: true, Modo: info.Modo, Trasladado: trasladado };
}

/**
 * Reabre la transacción y deshace lo que se trasladó al cerrarla: lo pelado sale del piso del
 * destino y la cola vuelve a quedar por trasladar. Solo mientras el siguiente proceso no lo haya
 * tomado de su piso.
 */
export async function reabrirTransaccion(tx: any, transaccionId: number) {
  const [bloq]: any[] = await tx.$queryRawUnsafe(
    `SELECT Estado FROM TransaccionesProduccion WHERE TransaccionId = ? FOR UPDATE`, transaccionId);
  if (!bloq) throw new ErrorNegocio(404, "Transacción no encontrada");
  // Solo lo que trasladó el CIERRE. Los termos que Tratamiento tomó con la transacción abierta
  // (PROCESADO con NumeroTermo) y sus consumos en la hoja no se tocan: no los movió el cierre.
  const movs: any[] = await tx.$queryRawUnsafe(
    `SELECT MovimientoId, Tipo FROM MovimientoPiso
      WHERE TransaccionId = ? AND ((Tipo = 'PROCESADO' AND NumeroTermo IS NULL) OR Tipo = 'COLA') FOR UPDATE`, transaccionId);
  for (const m of movs) {
    if (!(await sigueAlPiso(tx, Number(m.MovimientoId)))) {
      throw new ErrorNegocio(400, "Lo que se trasladó al cerrar esta transacción ya lo tomó el siguiente proceso: no se puede reabrir.");
    }
  }
  await tx.$executeRawUnsafe(
    `DELETE FROM MovimientoPiso WHERE TransaccionId = ? AND Tipo = 'PROCESADO' AND NumeroTermo IS NULL`, transaccionId);
  await tx.$executeRawUnsafe(
    `UPDATE MovimientoPiso SET BodegaDestino = NULL, TransaccionId = NULL WHERE TransaccionId = ? AND Tipo = 'COLA'`, transaccionId);
  await tx.$executeRawUnsafe(`UPDATE TransaccionesProduccion SET Estado = 'Abierta' WHERE TransaccionId = ?`, transaccionId);
  return { ok: true, Deshecho: movs.length };
}
