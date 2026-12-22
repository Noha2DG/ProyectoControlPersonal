// Clasificado Cola — verifica la TALLA de lo que llega (cola de Descongelado, Pelado, Descabezado, una
// remisión de bodega…). Diseño acordado con el usuario el 16 dic 2026:
//   - Se pesa canasta por canasta hacia un TERMO; cada termo es UN lote y UNA talla, y la talla la da QC.
//     Solo cuentan los pesos (sin número de canastas, sin tara: el peso tecleado ya es neto).
//   - Solo se clasifica la talla: la clase no cambia.
//   - Se trabajan a la vez termos de lotes distintos, y no todo se termina el mismo día: lo que no se
//     clasificó se queda al piso y un termo puede quedar abierto de un día para otro.
//   - Lo clasificado tiene varios destinos; el encargado lo escoge al mandar el termo (no se propone).
//   - Hay descarte; no hay broken.
//   - Se pueden UNIR lotes (como en Destajo/Empanizado): salen con el código del que escoja el encargado.
//   - Solo se clasifica, así que debería salir el mismo peso que entró: ±2 % (TOLERANCIA).
//
// "TOMAR DEL PISO POR LOTE" (usuario, 16 dic 2026, como Materia Prima en Pelado): Descongelado manda por
// termo; el encargado toma el lote del piso (todos sus termos o los que escoja) y el piso baja AL TOMAR.
// De lo tomado salen los termos clasificados; lo que no se clasificó se baja al piso y se toma otro día.
// EL PROCESO FÍSICO (usuario, 17 dic 2026): un termo que llega (de Descongelado u otra área) trae una talla
// de referencia, pero al clasificarlo se reparte en 4 tallas o más, y cada talla va en su propio termo. Un
// termo de talla a medio llenar se termina con lo del siguiente termo que se toma del piso. Por eso:
//   · TOMAR es por termo del piso, COMPLETO, y NO va a un termo: entra al lote como "sin clasificar".
//   · Los termos (uno por talla) se abren en el lote con "+ Termo" y reciben canastas de cualquier termo
//     tomado del mismo lote; siguen abiertos hasta llenarse (210 kg, solo aviso) o mandarse.
//   · Un termo es de UN lote; para mezclar lotes está "Unir".
// (Ese mismo día se probó "tomar a un termo destino", que no sirve: un termo del piso no va a un solo termo.
// ClasificadoMovimiento.TermoId en TOMAR queda NULL.)
// TOPE AL PESAR, POR LOTE (usuario, 17 dic 2026): lo pesado en los termos del lote no pasa de lo tomado
// que falta clasificar + 2 % de lo tomado (antes solo se frenaba al mandar y se llegó a pesar 3,770 kg de
// 1,991.70 tomados). Un termo NO tiene tope propio: puede pesar más o menos de lo que recibió; el cuadre
// es del lote. (Se probó un tope por termo el mismo día y el usuario lo quitó.)
// CÓDIGO DEL LOTE = EL DEL DÍA DE PROCESO (usuario, 17 dic 2026: "la misma función del destajo"): al
// tomar del piso, el lote de Clasificado sale con el código del día en que se toma, armado como en
// Destajo (letra del año + día ISO + semana ISO + piscina [+ ciclo]): G646Q014 tomado el jueves 17 dic es
// G451Q014. Lo que llega al piso conserva su código de origen (ClasificadoLoteOrigen); lo que se manda y el
// cuadre van con el del día. Si ese día ya hay un lote abierto con ese código y clase, el origen nuevo se le
// suma, como Destajo suma al lote del día. Lo que se BAJA al piso vuelve con su código de ORIGEN, para que al
// retomarlo caiga en el mismo lote abierto. Código ilegible o sin el ciclo que pide la piscina: se queda con
// el de origen.
// Cada operación escribe en el kardex (MovimientoPiso) y deja enlazados sus renglones en
// ClasificadoMovimiento (Operacion + Grupo, para deshacerla completa):
//   TOMAR     CONSUMO   piso CLASIFICADO_COLA → hoja del día    por termo de Descongelado, talla de la ETIQUETA
//   MANDAR    TRASLADO  hoja → piso del destino                el termo completo con la talla de QC, el
//                                                                número de termo y el código del lote
//   DESCARTE  DESCARTE  hoja → nada                            merma real, anotada (no es diferencia)
//   BAJAR     BAJADO    hoja → piso CLASIFICADO_COLA           lo que no se clasificó vuelve al piso
//   TERMINAR  MERMA     hoja → nada  (o GANANCIA nada → hoja)  lo que el sistema dice que sigue en proceso
// La hoja (HojaProceso, BodegaCodigo = CLASIFICADO_COLA, una por día, se abre sola) solo sirve para que el
// producto cambie de talla en el kardex; nunca hay que cerrarla. Un lote puede durar varios días.
//
// CUADRE del lote (se acumula hasta "Terminar"):
//   Entró = Tomado − Bajado        En proceso = Entró − Mandado − Descarte (− Merma + Ganancia al terminar)
//   Sin clasificar = En proceso − lo pesado en termos abiertos
//   Diferencia % = En proceso al terminar ÷ Entró
// Fuera de ±2 % pide confirmar y queda marcado (no bloquea), como la alarma de Descongelado. Al mandar, lo
// mandado puede pasar de lo que entró solo hasta ese 2 %.
import { saldoLineas, fueraDeTransaccion, MOTIVO_SIN_CLASIFICAR } from "./destajoPiso.ts";
import { cargarPiscinas, descomponerCodigoLote, componerCodigoLote, piscinaRequiereCiclo } from "./codigoLote.ts";

export const BODEGA = "CLASIFICADO_COLA";
export const TOLERANCIA = 2;   // % entre lo que entra y lo que sale (usuario, 16 dic 2026)
// Destinos: toda bodega con piso, menos las de antes en el flujo que no reciben cola y la misma.
const NO_SON_DESTINO = ["RECEPCION", "DESCONGELADO", "DESCABEZADO", BODEGA];
// Una canasta no pesa esto: es un error de dedo (2540 por 25.40).
export const MAX_PESO = 150;
// Lo que cabe en un termo (usuario, 17 dic 2026). NO es un tope, porque puede llevar más: la pantalla solo
// avisa que está lleno.
export const CAPACIDAD_TERMO = 210;

export class ErrorClasificado extends Error {
  constructor(public status: number, mensaje: string, public extra?: Record<string, any>) { super(mensaje); }
}

const r2 = (n: number) => Number(Number(n).toFixed(2));
const enLista = (xs: any[]) => xs.map(() => "?").join(",");
const claveLinea = (x: any) =>
  `${x.RemisionId == null || x.RemisionId === "" ? "" : Number(x.RemisionId)}|${x.Lote}|${x.Clase}|${Number(x.Talla)}|${x.FechaLote ?? ""}`;
const diaSiguiente = (f: string) => {
  const d = new Date(`${f}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10);
};
const fechaOk = (f: string) => /^\d{4}-\d{2}-\d{2}$/.test(String(f));
/** Los kilos de un termo al piso (o, si la línea llegó sin termo, lo que tiene sin termo): se toma o se manda completo. */
const kgCompletoAlPiso = (s: any, termo: string | null) => {
  const det: any[] = s?.TermosDetalle ?? [];
  return r2(Number(termo ? det.find(x => x.Termo === termo)?.Kg ?? 0 : det.length ? det.find(x => x.Termo == null)?.Kg ?? 0 : s?.Kg ?? 0));
};

/**
 * Corre consultas que no dependen entre sí a la vez. Cada ida y vuelta a la base cuesta (100–300 ms
 * desde la PC de desarrollo); en fila, el tablero hacía 11 (medido el 16 dic 2026: 1.6–3.8 s). Dentro
 * de una transacción van en fila: es una sola conexión.
 */
async function juntas(client: any, fns: (() => Promise<any>)[]): Promise<any[]> {
  if (fueraDeTransaccion(client)) return Promise.all(fns.map(f => f()));
  const out: any[] = [];
  for (const f of fns) out.push(await f());
  return out;
}

// ── Catálogos ───────────────────────────────────────────────────────────────────────────────────
export async function catalogos(client: any) {
  // "La tabla de tallas de siempre" (usuario): todas las activas. Las dos escalas repiten descripciones
  // (225 y 326 son 31/35), así que la pantalla muestra el código junto a la descripción.
  const [tallas, destinos] = await juntas(client, [
    () => client.$queryRawUnsafe(`SELECT Codigo, Descripcion FROM Tallas WHERE Activo = 1 ORDER BY Codigo`),
    () => client.$queryRawUnsafe(`
      SELECT Codigo, Nombre FROM BodegaVirtual
       WHERE Activo = 1 AND LlevaPiso = 1 AND Codigo NOT IN (${enLista(NO_SON_DESTINO)}) ORDER BY Orden, Nombre`, ...NO_SON_DESTINO),
  ]) as any[][];
  return {
    Clientes: await clientesActivos(client),
    Tallas: tallas.map(t => ({ Codigo: Number(t.Codigo), Descripcion: String(t.Descripcion) })),
    Destinos: destinos.map(d => ({ Codigo: String(d.Codigo), Nombre: String(d.Nombre) })),
    Tolerancia: TOLERANCIA, MaxPeso: MAX_PESO, CapacidadTermo: CAPACIDAD_TERMO,
  };
}

// ── Cliente del lote ────────────────────────────────────────────────────────────────────────────
// El cliente se elige POR LOTE (usuario, 22 dic 2026), obligatorio, solo el cliente (sin pedido), de los
// que tienen pedido activo: la misma lista de Tratamiento. Al mandar un termo se le copia el del lote, así
// lo ya mandado conserva el suyo si después se cambia ("lo mandado queda con el anterior").
export async function clientesActivos(client: any) {
  const pedidos: any[] = await client.$queryRawUnsafe(`
    SELECT p.CodigoPedido, p.Descripcion, c.Codigo, c.RazonSocial
      FROM Pedidos p JOIN Clientes c ON c.Codigo = p.CodigoCliente
     WHERE p.Estatus = 'Proceso' AND c.Estatus = 'Activo'
     ORDER BY c.RazonSocial, p.FechaInicio DESC, p.CodigoPedido`);
  const m = new Map<number, { Codigo: number; RazonSocial: string; Pedidos: any[] }>();
  for (const x of pedidos) {
    const k = Number(x.Codigo);
    if (!m.has(k)) m.set(k, { Codigo: k, RazonSocial: String(x.RazonSocial), Pedidos: [] });
    m.get(k)!.Pedidos.push({ CodigoPedido: x.CodigoPedido, Descripcion: x.Descripcion });
  }
  return [...m.values()];
}

async function validarCliente(tx: any, cliente: any) {
  const codigo = Number(cliente);
  if (!codigo) throw new ErrorClasificado(400, "Escoja para qué cliente se clasifica el lote");
  const [c]: any[] = await tx.$queryRawUnsafe(`SELECT Codigo, RazonSocial, Estatus FROM Clientes WHERE Codigo = ?`, codigo);
  if (!c) throw new ErrorClasificado(400, `El cliente ${codigo} no existe`);
  if (c.Estatus !== "Activo") throw new ErrorClasificado(400, `${c.RazonSocial} no está activo`);
  return codigo;
}

/** Cambia el cliente del lote. Lo ya mandado conserva el que tenía. */
export async function cambiarCliente(tx: any, loteId: number, cliente: any) {
  const lote = await loteBloqueado(tx, loteId);
  abierto(lote);
  const codigo = await validarCliente(tx, cliente);
  await tx.$executeRawUnsafe(`UPDATE ClasificadoLote SET ClienteCodigo = ? WHERE LoteId = ?`, codigo, loteId);
  return { ok: true, LoteId: loteId, ClienteCodigo: codigo };
}

// ── Lotes que se clasifican ─────────────────────────────────────────────────────────────────────
async function lotesAbiertos(client: any) {
  const rows: any[] = await client.$queryRawUnsafe(`
    SELECT cl.LoteId, cl.Lote, cl.Clase, DATE_FORMAT(cl.CreadoEn, '%Y-%m-%d %H:%i') AS CreadoEn, o.LoteOrigen,
           cl.ClienteCodigo, cli.RazonSocial AS Cliente
      FROM ClasificadoLote cl JOIN ClasificadoLoteOrigen o ON o.LoteId = cl.LoteId
      LEFT JOIN Clientes cli ON cli.Codigo = cl.ClienteCodigo
     WHERE cl.Estado = 'Abierto' ORDER BY cl.LoteId, o.UnidoEn, o.LoteOrigen`);
  const m = new Map<number, any>();
  for (const r of rows) {
    const id = Number(r.LoteId);
    if (!m.has(id)) m.set(id, { LoteId: id, Lote: String(r.Lote), Clase: String(r.Clase), CreadoEn: r.CreadoEn, Origenes: [] as string[],
                                ClienteCodigo: r.ClienteCodigo == null ? null : Number(r.ClienteCodigo), Cliente: r.Cliente ?? null });
    m.get(id).Origenes.push(String(r.LoteOrigen));
  }
  return [...m.values()];
}

async function loteBloqueado(tx: any, loteId: number) {
  const [l]: any[] = await tx.$queryRawUnsafe(
    `SELECT LoteId, Lote, Clase, Estado, ClienteCodigo FROM ClasificadoLote WHERE LoteId = ? FOR UPDATE`, loteId);
  if (!l) throw new ErrorClasificado(404, "Ese lote ya no se está clasificando");
  const origenes: any[] = await tx.$queryRawUnsafe(
    `SELECT LoteOrigen FROM ClasificadoLoteOrigen WHERE LoteId = ? ORDER BY UnidoEn, LoteOrigen`, loteId);
  return { LoteId: Number(l.LoteId), Lote: String(l.Lote), Clase: String(l.Clase), Estado: String(l.Estado),
           ClienteCodigo: l.ClienteCodigo == null ? null : Number(l.ClienteCodigo), Origenes: origenes.map(o => String(o.LoteOrigen)) };
}

const abierto = (l: { Estado: string; Lote: string }) => {
  if (l.Estado !== "Abierto") throw new ErrorClasificado(400, `El lote ${l.Lote} ya se terminó: reábralo para cambiarlo`);
};

/** El lote abierto que tiene a ese lote del piso (el propio o uno al que se unió). */
async function loteQueTiene(tx: any, lote: string, clase: string) {
  const [r]: any[] = await tx.$queryRawUnsafe(`
    SELECT cl.LoteId FROM ClasificadoLote cl JOIN ClasificadoLoteOrigen o ON o.LoteId = cl.LoteId
     WHERE cl.Estado = 'Abierto' AND cl.Clase = ? AND o.LoteOrigen = ? LIMIT 1`, clase, lote);
  return r ? Number(r.LoteId) : null;
}

/** El código del lote en el día de proceso, como lo arma Destajo; ilegible o sin ciclo → el de origen. */
export async function codigoDelDia(client: any, origen: string, fecha: string, piscinas?: any[]) {
  const d = descomponerCodigoLote(origen, piscinas ?? await cargarPiscinas(client));
  if (!d || (piscinaRequiereCiclo(d.piscina.Nombre, d.piscina.CodigoFinca) && !d.ciclo)) return origen;
  return componerCodigoLote(d.piscina.Nombre, fecha, d.ciclo ? String(d.ciclo) : "");
}

/** El lote abierto con ese código y clase (el del día, que ya se empezó con otro origen). */
async function loteAbiertoConCodigo(tx: any, codigo: string, clase: string) {
  const [r]: any[] = await tx.$queryRawUnsafe(
    `SELECT LoteId FROM ClasificadoLote WHERE Estado = 'Abierto' AND Lote = ? AND Clase = ? ORDER BY LoteId LIMIT 1 FOR UPDATE`, codigo, clase);
  return r ? Number(r.LoteId) : null;
}

/** Las líneas del piso de un lote que se clasifica (las de todos sus orígenes, de su clase). */
async function lineasDe(tx: any, l: { Clase: string; Origenes: string[] }) {
  if (!l.Origenes.length) return [];
  return (await saldoLineas(tx, BODEGA, l.Origenes)).filter((x: any) => x.Clase === l.Clase);
}

/** Lo que ya escribió el lote en el kardex, por tipo. */
async function movidoPorLote(client: any, loteIds: number[]) {
  const out = new Map<number, Record<string, number>>();
  if (!loteIds.length) return out;
  const rows: any[] = await client.$queryRawUnsafe(`
    SELECT cm.LoteId, m.Tipo, ROUND(SUM(m.PesoKg), 2) AS Kg
      FROM ClasificadoMovimiento cm JOIN MovimientoPiso m ON m.MovimientoId = cm.MovimientoId
     WHERE cm.LoteId IN (${enLista(loteIds)}) GROUP BY cm.LoteId, m.Tipo`, ...loteIds);
  for (const r of rows) {
    const id = Number(r.LoteId);
    if (!out.has(id)) out.set(id, {});
    out.get(id)![String(r.Tipo)] = Number(r.Kg);
  }
  return out;
}

/**
 * Para el tablero, de todos los lotes abiertos en una consulta: lo movido por tipo (como movidoPorLote)
 * y las tallas de la etiqueta de lo que se tomó.
 */
async function movidoAbiertos(client: any) {
  const rows: any[] = await client.$queryRawUnsafe(`
    SELECT cm.LoteId, m.Tipo, IF(cm.Operacion = 'TOMAR', m.Talla, NULL) AS TallaTomada, ta.Descripcion AS DescripcionTalla,
           ROUND(SUM(m.PesoKg), 2) AS Kg
      FROM ClasificadoLote cl
      JOIN ClasificadoMovimiento cm ON cm.LoteId = cl.LoteId
      JOIN MovimientoPiso m ON m.MovimientoId = cm.MovimientoId
      LEFT JOIN Tallas ta ON ta.Codigo = IF(cm.Operacion = 'TOMAR', m.Talla, NULL)
     WHERE cl.Estado = 'Abierto'
     GROUP BY cm.LoteId, m.Tipo, TallaTomada, ta.Descripcion`);
  const mov = new Map<number, Record<string, number>>();
  const tallas = new Map<number, Map<number, string>>();
  for (const r of rows) {
    const id = Number(r.LoteId), tipo = String(r.Tipo);
    if (!mov.has(id)) mov.set(id, {});
    const m = mov.get(id)!;
    m[tipo] = (m[tipo] ?? 0) + Number(r.Kg);
    if (r.TallaTomada != null) {
      if (!tallas.has(id)) tallas.set(id, new Map());
      tallas.get(id)!.set(Number(r.TallaTomada), String(r.DescripcionTalla ?? ""));
    }
  }
  return { mov, tallas };
}

/** Las cuentas del lote a partir de su kardex (ver el cuadre al inicio del archivo). */
function cuentas(mov: Record<string, number> | undefined) {
  const k = (t: string) => mov?.[t] ?? 0;
  const Tomado = r2(k("CONSUMO")), Bajado = r2(k("BAJADO"));
  const Entro = r2(Tomado - Bajado);
  const Mandado = r2(k("TRASLADO")), Descarte = r2(k("DESCARTE")), Merma = r2(k("MERMA")), Ganancia = r2(k("GANANCIA"));
  return {
    Tomado, Bajado, Entro, Mandado, Descarte, Merma, Ganancia,
    EnProceso: r2(Entro - Mandado - Descarte - Merma + Ganancia),
    Diferencia: r2(Merma - Ganancia),
  };
}

async function kgEnTermos(tx: any, loteId: number) {
  const [e]: any[] = await tx.$queryRawUnsafe(`
    SELECT ROUND(COALESCE(SUM(p.Kg), 0), 2) AS kg FROM ClasificadoPeso p
      JOIN ClasificadoTermo t ON t.TermoId = p.TermoId WHERE t.LoteId = ? AND t.Estado = 'Abierto'`, loteId);
  return Number(e.kg);
}

/** Cuentas de un lote abierto, con lo que está en termos y lo que falta clasificar. */
async function cuentasLote(tx: any, loteId: number) {
  const c = cuentas((await movidoPorLote(tx, [loteId])).get(loteId));
  const enTermos = await kgEnTermos(tx, loteId);
  return { ...c, EnTermos: enTermos, SinClasificar: r2(c.EnProceso - enTermos) };
}

/**
 * Talla de la etiqueta (la de más kilos de lo tomado) y fecha del lote para lo que sale sin talla de QC
 * (descarte, bajado, merma) y para la fecha de lo mandado: la del propio lote si se tomó de él.
 */
async function datosDeLote(tx: any, lote: { LoteId: number; Lote: string; Origenes?: string[] }) {
  const rows: any[] = await tx.$queryRawUnsafe(`
    SELECT m.Lote, m.Talla, DATE_FORMAT(m.FechaLote, '%Y-%m-%d') AS FechaLote, SUM(m.PesoKg) AS Kg
      FROM ClasificadoMovimiento cm JOIN MovimientoPiso m ON m.MovimientoId = cm.MovimientoId
     WHERE cm.LoteId = ? AND cm.Operacion = 'TOMAR' GROUP BY m.Lote, m.Talla, m.FechaLote`, lote.LoteId);
  const porTalla = new Map<number, number>();
  for (const r of rows) porTalla.set(Number(r.Talla), (porTalla.get(Number(r.Talla)) ?? 0) + Number(r.Kg));
  const talla = [...porTalla.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 900;
  // El lote de origen principal (el de más kilos tomados): con él vuelve al piso lo que se baja. Antes del
  // código del día (17 dic 2026) el lote se llamaba como su origen, y sigue sirviendo.
  const porOrigen = new Map<string, number>();
  for (const r of rows) porOrigen.set(String(r.Lote), (porOrigen.get(String(r.Lote)) ?? 0) + Number(r.Kg));
  const origen = [...porOrigen.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? lote.Origenes?.[0] ?? lote.Lote;
  const propias = rows.filter(r => r.Lote === origen).map(r => r.FechaLote).filter(Boolean).sort();
  const todas = rows.map(r => r.FechaLote).filter(Boolean).sort();
  return { Talla: talla, Origen: origen, FechaLote: (propias[0] ?? todas[0] ?? null) as string | null };
}

// ── Tablero: lo que hay al piso, por lote, con sus termos abiertos ─────────────────────────────
async function termosAbiertos(client: any) {
  const [termos, pesos] = await juntas(client, [() => client.$queryRawUnsafe(`
    SELECT t.TermoId, t.LoteId, t.NumeroTermo, t.Talla, ta.Descripcion AS DescripcionTalla,
           DATE_FORMAT(t.AbiertoEn, '%Y-%m-%d %H:%i') AS AbiertoEn, t.AbiertoPor, t.TallaPor,
           cl.Lote, cl.Clase, c.Descripcion AS DescripcionClase
      FROM ClasificadoTermo t
      JOIN ClasificadoLote cl ON cl.LoteId = t.LoteId
      LEFT JOIN Clase c ON c.Clase = cl.Clase
      LEFT JOIN Tallas ta ON ta.Codigo = t.Talla
     WHERE t.Estado = 'Abierto' ORDER BY t.AbiertoEn, t.TermoId`),
    () => client.$queryRawUnsafe(`
      SELECT p.PesoId, p.TermoId, p.Kg, DATE_FORMAT(p.FechaHora, '%Y-%m-%d %H:%i') AS FechaHora, p.RegistradoPor
        FROM ClasificadoTermo t JOIN ClasificadoPeso p ON p.TermoId = t.TermoId
       WHERE t.Estado = 'Abierto' ORDER BY p.PesoId`),
  ]) as any[][];
  const de = new Map<number, any[]>();
  for (const p of pesos) {
    const id = Number(p.TermoId);
    if (!de.has(id)) de.set(id, []);
    de.get(id)!.push({ PesoId: Number(p.PesoId), Kg: Number(p.Kg), FechaHora: p.FechaHora, RegistradoPor: p.RegistradoPor });
  }
  return termos.map(t => {
    const ps = de.get(Number(t.TermoId)) ?? [];
    return {
      TermoId: Number(t.TermoId), LoteId: Number(t.LoteId), NumeroTermo: String(t.NumeroTermo),
      Talla: t.Talla == null ? null : Number(t.Talla), DescripcionTalla: t.DescripcionTalla ?? null,
      Lote: String(t.Lote), Clase: String(t.Clase), DescripcionClase: t.DescripcionClase ?? t.Clase,
      AbiertoEn: t.AbiertoEn, AbiertoPor: t.AbiertoPor, TallaPor: t.TallaPor,
      Pesos: ps, Kg: r2(ps.reduce((a, p) => a + p.Kg, 0)),
    };
  });
}

/** Lo mandado (termos) y lo descartado en un día. */
async function delDia(client: any, fecha: string) {
  const sig = diaSiguiente(fecha);
  const [mandados, ops, sinClasificar] = await juntas(client, [() => client.$queryRawUnsafe(`
    SELECT t.TermoId, t.LoteId, t.NumeroTermo, t.Talla, ta.Descripcion AS DescripcionTalla, t.Kg, t.BodegaDestino,
           bv.Nombre AS NombreDestino, DATE_FORMAT(t.MandadoEn, '%Y-%m-%d %H:%i') AS MandadoEn, t.MandadoPor,
           cl.Lote, cl.Clase, c.Descripcion AS DescripcionClase, cl.Estado AS EstadoLote, t.ClienteCodigo, cli.RazonSocial AS Cliente
      FROM ClasificadoTermo t
      JOIN ClasificadoLote cl ON cl.LoteId = t.LoteId
      LEFT JOIN Clase c ON c.Clase = cl.Clase
      LEFT JOIN Tallas ta ON ta.Codigo = t.Talla
      LEFT JOIN BodegaVirtual bv ON bv.Codigo = t.BodegaDestino
      LEFT JOIN Clientes cli ON cli.Codigo = t.ClienteCodigo
     WHERE t.Estado = 'Mandado' AND t.MandadoEn >= ? AND t.MandadoEn < ?
     ORDER BY t.MandadoEn DESC, t.TermoId DESC`, fecha, sig),
  // Tomas, descartes y bajados del día, uno por operación (Grupo).
  () => client.$queryRawUnsafe(`
    SELECT cm.Operacion, cm.Grupo, cm.LoteId, cl.Lote, cl.Clase, cl.Estado AS EstadoLote, ROUND(SUM(m.PesoKg), 2) AS Kg,
           MIN(m.Motivo) AS Motivo, MIN(m.RegistradoPor) AS RegistradoPor, DATE_FORMAT(MIN(m.FechaHora), '%Y-%m-%d %H:%i') AS FechaHora,
           GROUP_CONCAT(DISTINCT m.NumeroTermo ORDER BY m.MovimientoId SEPARATOR ', ') AS Termos
      FROM ClasificadoMovimiento cm
      JOIN MovimientoPiso m ON m.MovimientoId = cm.MovimientoId
      JOIN ClasificadoLote cl ON cl.LoteId = cm.LoteId
     WHERE cm.Operacion IN ('TOMAR', 'DESCARTE', 'BAJAR') AND m.FechaProduccion = ?
     GROUP BY cm.Operacion, cm.Grupo, cm.LoteId, cl.Lote, cl.Clase, cl.Estado ORDER BY cm.Grupo DESC`, fecha),
  // Lo mandado del piso sin clasificar (mandarDelPiso).
  () => client.$queryRawUnsafe(`
    SELECT m.MovimientoId, m.Lote, m.Clase, m.Talla, ta.Descripcion AS DescripcionTalla, m.PesoKg AS Kg, m.NumeroTermo,
           m.BodegaDestino, bv.Nombre AS NombreDestino, m.Motivo, m.RegistradoPor, DATE_FORMAT(m.FechaHora, '%Y-%m-%d %H:%i') AS FechaHora
      FROM MovimientoPiso m
      LEFT JOIN Tallas ta ON ta.Codigo = m.Talla
      LEFT JOIN BodegaVirtual bv ON bv.Codigo = m.BodegaDestino
     WHERE m.Tipo = 'TRASLADO' AND m.BodegaOrigen = ? AND m.FechaProduccion = ? AND m.Motivo LIKE ?
     ORDER BY m.MovimientoId DESC`, BODEGA, fecha, `${MOTIVO_SIN_CLASIFICAR}%`),
  ]) as any[][];
  const de = (op: string) => ops.filter(o => o.Operacion === op)
    .map(o => ({ ...o, Grupo: Number(o.Grupo), LoteId: Number(o.LoteId), Kg: Number(o.Kg) }));
  return {
    Mandados: mandados.map(t => ({ ...t, TermoId: Number(t.TermoId), LoteId: Number(t.LoteId), Talla: Number(t.Talla), Kg: Number(t.Kg) })),
    Tomas: de("TOMAR"), Descartes: de("DESCARTE"), Bajados: de("BAJAR"),
    MandadosPiso: sinClasificar.map(m => ({ ...m, MovimientoId: Number(m.MovimientoId), Talla: Number(m.Talla), Kg: Number(m.Kg) })),
  };
}

export async function tablero(client: any, fecha: string) {
  if (!fechaOk(fecha)) throw new ErrorClasificado(400, "Fecha inválida");
  // Terminados en los últimos 7 días: para ver su cuadre o reabrirlos.
  const desde = new Date(Date.parse(`${fecha}T12:00:00Z`) - 7 * 86400000).toISOString().slice(0, 10);
  // Todo es independiente: una sola tanda de consultas (antes eran 11 en fila).
  const [lineas, abiertos, termos, dia, movidos, piscinas, terminados] = await juntas(client, [
    () => saldoLineas(client, BODEGA), () => lotesAbiertos(client), () => termosAbiertos(client), () => delDia(client, fecha),
    () => movidoAbiertos(client), () => cargarPiscinas(client),
    () => client.$queryRawUnsafe(`
      SELECT cl.LoteId, cl.Lote, cl.Clase, c.Descripcion AS DescripcionClase, DATE_FORMAT(cl.TerminadoEn, '%Y-%m-%d %H:%i') AS TerminadoEn,
             cl.TerminadoPor, cl.Entro, cl.Mandado, cl.Descarte, cl.Merma, cl.Ganancia, cl.FueraDeRango
        FROM ClasificadoLote cl LEFT JOIN Clase c ON c.Clase = cl.Clase
       WHERE cl.Estado = 'Terminado' AND cl.TerminadoEn >= ? AND cl.TerminadoEn < ?
       ORDER BY cl.TerminadoEn DESC`, desde, diaSiguiente(fecha)),
  ]) as [any[], Awaited<ReturnType<typeof lotesAbiertos>>, Awaited<ReturnType<typeof termosAbiertos>>,
         Awaited<ReturnType<typeof delDia>>, Awaited<ReturnType<typeof movidoAbiertos>>, any[], any[]];
  const { mov, tallas: tallaTomada } = movidos;
  const finca = (lote: string) => descomponerCodigoLote(lote, piscinas)?.piscina.CodigoFinca ?? null;
  const codigoHoy = (lote: string) => {
    const d = descomponerCodigoLote(lote, piscinas);
    if (!d || (piscinaRequiereCiclo(d.piscina.Nombre, d.piscina.CodigoFinca) && !d.ciclo)) return lote;
    return componerCodigoLote(d.piscina.Nombre, fecha, d.ciclo ? String(d.ciclo) : "");
  };

  // Cada línea del piso va al lote abierto que la tiene; las demás, a un lote "sin empezar" por Lote+Clase.
  const grupos = new Map<string, any>();
  const nuevo = (k: string, base: any) => {
    if (!grupos.has(k)) grupos.set(k, { ...base, Lineas: [], Termos: [], VieneDe: new Set<string>() });
    return grupos.get(k);
  };
  for (const l of abiertos) nuevo(`L${l.LoteId}`, { ...l, DescripcionClase: null });
  const deAbierto = new Map<string, number>();
  for (const l of abiertos) for (const o of l.Origenes) deAbierto.set(`${o}|${l.Clase}`, l.LoteId);
  for (const x of lineas as any[]) {
    const id = deAbierto.get(`${x.Lote}|${x.Clase}`);
    const g = id != null ? grupos.get(`L${id}`)
      : nuevo(`P${x.Lote}|${x.Clase}`, { LoteId: null, Lote: String(x.Lote), Clase: String(x.Clase), Origenes: [String(x.Lote)], CreadoEn: null });
    g.DescripcionClase ??= x.DescripcionClase;
    const vd: string[] = x.VieneDe ?? [];
    vd.forEach(v => g.VieneDe.add(v));
    g.Lineas.push({ ...x, Clave: claveLinea(x), VieneDe: vd.join(" + ") || "OTRO" });
  }
  for (const t of termos) grupos.get(`L${t.LoteId}`)?.Termos.push(t);

  // Talla de la etiqueta de lo que ya se tomó (los lotes abiertos sin nada al piso también la muestran):
  // viene en tallaTomada, de movidoAbiertos.
  const Lotes = [...grupos.values()].map(g => {
    const AlPiso = r2(g.Lineas.reduce((a: number, x: any) => a + x.Kg, 0));
    const EnTermos = r2(g.Termos.reduce((a: number, t: any) => a + t.Kg, 0));
    const ingresos = g.Lineas.map((x: any) => x.FechaIngreso).filter(Boolean).sort();
    const tallas = new Map<number, string>(g.LoteId == null ? [] : tallaTomada.get(g.LoteId) ?? []);
    for (const x of g.Lineas) tallas.set(Number(x.Talla), String(x.DescripcionTalla));
    const c = g.LoteId == null ? null : cuentas(mov.get(g.LoteId));
    return {
      LoteId: g.LoteId, Lote: g.Lote, Clase: g.Clase, DescripcionClase: g.DescripcionClase ?? g.Termos[0]?.DescripcionClase ?? g.Clase,
      // Sin empezar: con qué código saldría si se toma hoy.
      CodigoDelDia: g.LoteId == null ? codigoHoy(g.Lote) : null,
      Origenes: g.Origenes, Finca: finca(g.Lote), CreadoEn: g.CreadoEn,
      ClienteCodigo: g.ClienteCodigo ?? null, Cliente: g.Cliente ?? null,
      // Al piso = lo que todavía no se toma; En proceso = lo tomado que no ha salido (en termos o sin clasificar).
      AlPiso, EnTermos, EnProceso: c?.EnProceso ?? 0, SinClasificar: c ? r2(c.EnProceso - EnTermos) : 0,
      TallasEtiqueta: [...tallas.entries()].map(([Codigo, Descripcion]) => ({ Codigo, Descripcion })),
      VieneDe: [...g.VieneDe], FechaIngreso: ingresos[0] ?? null,
      DiasAlPiso: ingresos[0] ? Math.max(0, Math.round((Date.parse(fecha) - Date.parse(ingresos[0])) / 86400000)) : null,
      Lineas: g.Lineas, Termos: g.Termos, Cuadre: c,
    };
  }).sort((a, b) => (b.LoteId != null ? 1 : 0) - (a.LoteId != null ? 1 : 0)
    || String(a.FechaIngreso ?? "9").localeCompare(String(b.FechaIngreso ?? "9")) || a.Lote.localeCompare(b.Lote));

  const s = (k: string, xs: any[]) => r2(xs.reduce((a, x) => a + (x[k] ?? 0), 0));
  return {
    Fecha: fecha, Lotes, ...dia,
    Terminados: terminados.map(t => conPct({ ...t, LoteId: Number(t.LoteId), Entro: Number(t.Entro), Mandado: Number(t.Mandado),
      Descarte: Number(t.Descarte), Merma: Number(t.Merma), Ganancia: Number(t.Ganancia), FueraDeRango: Number(t.FueraDeRango) === 1 })),
    Totales: {
      AlPiso: s("AlPiso", Lotes), EnProceso: s("EnProceso", Lotes), EnTermos: s("EnTermos", Lotes), TermosAbiertos: termos.length,
      MandadoHoy: s("Kg", dia.Mandados), TermosHoy: dia.Mandados.length, DescarteHoy: s("Kg", dia.Descartes),
      TomadoHoy: s("Kg", dia.Tomas), BajadoHoy: s("Kg", dia.Bajados),
    },
  };
}

const conPct = (x: any) => ({ ...x, Diferencia: r2(x.Merma - x.Ganancia),
  Pct: x.Entro > 0 ? r2((x.Merma - x.Ganancia) / x.Entro * 100) : 0 });

// ── Termos ──────────────────────────────────────────────────────────────────────────────────────
async function termoBloqueado(tx: any, termoId: number) {
  const [t]: any[] = await tx.$queryRawUnsafe(`
    SELECT TermoId, LoteId, NumeroTermo, Talla, Estado, BodegaDestino, Kg FROM ClasificadoTermo WHERE TermoId = ? FOR UPDATE`, termoId);
  if (!t) throw new ErrorClasificado(404, "Ese termo ya no existe");
  return { ...t, TermoId: Number(t.TermoId), LoteId: Number(t.LoteId), NumeroTermo: String(t.NumeroTermo),
           Talla: t.Talla == null ? null : Number(t.Talla), Kg: t.Kg == null ? null : Number(t.Kg) };
}

async function validarTalla(tx: any, talla: any) {
  const n = Number(talla);
  const [ta]: any[] = await tx.$queryRawUnsafe(`SELECT Codigo FROM Tallas WHERE Codigo = ? AND Activo = 1`, n);
  if (!Number.isInteger(n) || !ta) throw new ErrorClasificado(400, "Esa talla no existe");
  return n;
}

async function numeroLibre(tx: any, numero: string, salvo?: number) {
  const [o]: any[] = await tx.$queryRawUnsafe(`
    SELECT t.TermoId, cl.Lote FROM ClasificadoTermo t JOIN ClasificadoLote cl ON cl.LoteId = t.LoteId
     WHERE t.Estado = 'Abierto' AND t.NumeroTermo = ? AND t.TermoId <> ? LIMIT 1`, numero, salvo ?? 0);
  if (o) throw new ErrorClasificado(400, `El termo ${numero} ya está abierto (lote ${o.Lote})`);
}

const limpiarNumero = (n: any) => String(n ?? "").trim().toUpperCase().slice(0, 20);

/**
 * Abre un termo para un lote. Si el lote del piso todavía no se clasifica, aquí empieza (se crea su
 * ClasificadoLote); si ya está en uno (propio o unido a otro), el termo va a ese.
 */
export async function abrirTermo(tx: any, p: { LoteId?: any; Lote?: string; Clase?: string; NumeroTermo: any; Talla?: any; operador: string }) {
  await tx.$queryRawUnsafe(`SELECT Codigo FROM BodegaVirtual WHERE Codigo = ? FOR UPDATE`, BODEGA);
  const numero = limpiarNumero(p.NumeroTermo);
  if (!numero) throw new ErrorClasificado(400, "Anote el número del termo");
  await numeroLibre(tx, numero);
  // Cada talla va en su termo (usuario, 17 dic 2026): sin talla no se abre.
  if (p.Talla == null || p.Talla === "") throw new ErrorClasificado(400, "Escoja la talla del termo: cada talla va en su termo");
  const talla = await validarTalla(tx, p.Talla);
  const loteId = await loteAbiertoDe(tx, p);
  const lote = await loteBloqueado(tx, loteId);
  abierto(lote);
  if ((await cuentasLote(tx, loteId)).Entro <= 0.005) throw new ErrorClasificado(400, `Tome primero ${lote.Lote} del piso`);
  await tx.$executeRawUnsafe(`
    INSERT INTO ClasificadoTermo (LoteId, NumeroTermo, Talla, AbiertoPor, TallaPor, TallaEn)
    VALUES (?, ?, ?, ?, ?, NOW())`, loteId, numero, talla, p.operador, p.operador);
  const [{ id }]: any[] = await tx.$queryRawUnsafe(`SELECT LAST_INSERT_ID() AS id`);
  return { ok: true, TermoId: Number(id), LoteId: loteId };
}

/** El lote abierto: el LoteId que manden o el que ya tiene ese Lote+Clase del piso. No lo crea. */
async function loteAbiertoDe(tx: any, p: { LoteId?: any; Lote?: string; Clase?: string }) {
  if (p.LoteId != null && p.LoteId !== "") return Number(p.LoteId);
  const lote = String(p.Lote ?? "").trim(), clase = String(p.Clase ?? "").trim();
  const id = lote && clase ? await loteQueTiene(tx, lote, clase) : null;
  if (id == null) throw new ErrorClasificado(400, `Tome primero ${lote || "el lote"} del piso`);
  return id;
}

/**
 * El lote en que se trabaja: el LoteId que manden o, con Lote+Clase de un lote del piso, el lote abierto
 * que ya lo tiene (propio o unido a otro); si todavía no se clasifica, aquí empieza (al tomarlo).
 */
async function loteDeTrabajo(tx: any, p: { LoteId?: any; Lote?: string; Clase?: string; fecha: string; operador: string }) {
  if (p.LoteId != null && p.LoteId !== "") return Number(p.LoteId);
  const lote = String(p.Lote ?? "").trim(), clase = String(p.Clase ?? "").trim();
  if (!lote || !clase) throw new ErrorClasificado(400, "Escoja el lote");
  const ya = await loteQueTiene(tx, lote, clase);
  if (ya != null) return ya;
  const hay = (await saldoLineas(tx, BODEGA, [lote])).filter((x: any) => x.Clase === clase);
  if (!hay.length) throw new ErrorClasificado(400, `${lote} ${clase} no está al piso de Clasificado Cola`);
  // Con el código del día; si ya hay un lote abierto con él, este origen se le suma (como Destajo).
  const codigo = await codigoDelDia(tx, lote, p.fecha);
  let id = await loteAbiertoConCodigo(tx, codigo, clase);
  if (id == null) {
    await tx.$executeRawUnsafe(`INSERT INTO ClasificadoLote (Lote, Clase, CreadoPor) VALUES (?, ?, ?)`, codigo, clase, p.operador);
    const [r]: any[] = await tx.$queryRawUnsafe(`SELECT LAST_INSERT_ID() AS id`);
    id = Number(r.id);
  }
  await tx.$executeRawUnsafe(`INSERT IGNORE INTO ClasificadoLoteOrigen (LoteId, LoteOrigen, UnidoPor) VALUES (?, ?, ?)`, id, lote, p.operador);
  return id;
}

/** Cambia el número del termo o la talla que dio QC (solo mientras está abierto). */
export async function editarTermo(tx: any, termoId: number, p: { NumeroTermo?: any; Talla?: any; operador: string }) {
  const t = await termoBloqueado(tx, termoId);
  if (t.Estado !== "Abierto") throw new ErrorClasificado(400, `El termo ${t.NumeroTermo} ya se mandó: regréselo para cambiarlo`);
  if (p.NumeroTermo !== undefined) {
    const numero = limpiarNumero(p.NumeroTermo);
    if (!numero) throw new ErrorClasificado(400, "Anote el número del termo");
    await numeroLibre(tx, numero, termoId);
    await tx.$executeRawUnsafe(`UPDATE ClasificadoTermo SET NumeroTermo = ? WHERE TermoId = ?`, numero, termoId);
  }
  if (p.Talla !== undefined) {
    // Se puede corregir, no quitar: la talla es obligatoria.
    if (p.Talla == null || p.Talla === "") throw new ErrorClasificado(400, "La talla del termo es obligatoria: escoja otra para corregirla");
    const talla = await validarTalla(tx, p.Talla);
    await tx.$executeRawUnsafe(`UPDATE ClasificadoTermo SET Talla = ?, TallaPor = ?, TallaEn = NOW() WHERE TermoId = ?`, talla, p.operador, termoId);
  }
  return { ok: true };
}

/** Un lote abierto sin nada (ni termos ni kardex) y con un solo lote del piso no se guarda. */
async function limpiarLoteVacio(tx: any, loteId: number) {
  const [r]: any[] = await tx.$queryRawUnsafe(`
    SELECT (SELECT COUNT(*) FROM ClasificadoTermo WHERE LoteId = ?) AS termos,
           (SELECT COUNT(*) FROM ClasificadoMovimiento WHERE LoteId = ?) AS movs,
           (SELECT COUNT(*) FROM ClasificadoLoteOrigen WHERE LoteId = ?) AS origenes`, loteId, loteId, loteId);
  if (Number(r.termos) === 0 && Number(r.movs) === 0 && Number(r.origenes) <= 1) {
    await tx.$executeRawUnsafe(`DELETE FROM ClasificadoLote WHERE LoteId = ? AND Estado = 'Abierto'`, loteId);
  }
}

/** Borra un termo abierto (con sus pesos): se abrió por error. */
export async function borrarTermo(tx: any, termoId: number) {
  const t = await termoBloqueado(tx, termoId);
  if (t.Estado !== "Abierto") throw new ErrorClasificado(400, `El termo ${t.NumeroTermo} ya se mandó: regréselo primero`);
  // Sus pesos vuelven a quedar sin clasificar en el lote (para otro termo o bajarlos).
  await tx.$executeRawUnsafe(`DELETE FROM ClasificadoTermo WHERE TermoId = ?`, termoId);
  await limpiarLoteVacio(tx, t.LoteId);
  return { ok: true };
}

// ── Pesos ───────────────────────────────────────────────────────────────────────────────────────
export async function agregarPeso(tx: any, termoId: number, p: { Kg: any; operador: string }) {
  const kg = r2(Number(p.Kg));
  if (!(kg > 0)) throw new ErrorClasificado(400, "El peso debe ser mayor que cero");
  if (kg > MAX_PESO) throw new ErrorClasificado(400, `${kg} kg no es el peso de una canasta (máximo ${MAX_PESO}): revise el número`);
  // El mismo candado que tomar, bajar, descartar y mandar: los topes se miden contra lo que ellos cambian.
  await tx.$queryRawUnsafe(`SELECT Codigo FROM BodegaVirtual WHERE Codigo = ? FOR UPDATE`, BODEGA);
  const [t]: any[] = await tx.$queryRawUnsafe(`
    SELECT t.TermoId, t.LoteId, t.NumeroTermo, t.Estado, cl.Lote,
           (SELECT COALESCE(SUM(p.Kg), 0) FROM ClasificadoPeso p JOIN ClasificadoTermo o ON o.TermoId = p.TermoId
             WHERE o.LoteId = t.LoteId AND o.Estado = 'Abierto') AS EnTermos,
           (SELECT COALESCE(SUM(CASE m.Tipo WHEN 'CONSUMO' THEN m.PesoKg WHEN 'BAJADO' THEN -m.PesoKg ELSE 0 END), 0)
              FROM ClasificadoMovimiento cm JOIN MovimientoPiso m ON m.MovimientoId = cm.MovimientoId WHERE cm.LoteId = t.LoteId) AS Entro,
           (SELECT COALESCE(SUM(CASE WHEN m.Tipo IN ('TRASLADO', 'DESCARTE', 'MERMA') THEN m.PesoKg
                                     WHEN m.Tipo = 'GANANCIA' THEN -m.PesoKg ELSE 0 END), 0)
              FROM ClasificadoMovimiento cm JOIN MovimientoPiso m ON m.MovimientoId = cm.MovimientoId WHERE cm.LoteId = t.LoteId) AS Salio
      FROM ClasificadoTermo t JOIN ClasificadoLote cl ON cl.LoteId = t.LoteId WHERE t.TermoId = ? FOR UPDATE`, termoId);
  if (!t) throw new ErrorClasificado(404, "Ese termo ya no existe");
  if (t.Estado !== "Abierto") throw new ErrorClasificado(400, `El termo ${t.NumeroTermo} ya se mandó`);
  // El tope es del LOTE, no del termo: lo pesado en sus termos no pasa de lo tomado que falta clasificar
  // + 2 % de lo tomado.
  const entro = r2(Number(t.Entro)), enProceso = r2(entro - Number(t.Salio)), enTermos = r2(Number(t.EnTermos) + kg);
  const maximo = r2(enProceso + entro * TOLERANCIA / 100);
  if (enTermos > maximo + 0.005) {
    throw new ErrorClasificado(400, entro <= 0 ? `Tome primero ${t.Lote} del piso` :
      `Con este peso, los termos de ${t.Lote} llevarían ${enTermos.toFixed(2)} kg y de lo tomado del piso faltan por clasificar ` +
      `${enProceso.toFixed(2)} kg: pasa del ${TOLERANCIA} % (máximo ${Math.max(0, maximo).toFixed(2)}). Tome más del piso o revise los pesos.`);
  }
  await tx.$executeRawUnsafe(`INSERT INTO ClasificadoPeso (TermoId, Kg, RegistradoPor) VALUES (?, ?, ?)`, termoId, kg, p.operador);
  // Se hace canasta por canasta: el id y el total del termo en una sola consulta. La pantalla pinta el
  // peso con esto, sin recargar el tablero.
  const [r]: any[] = await tx.$queryRawUnsafe(`
    SELECT LAST_INSERT_ID() AS id, DATE_FORMAT(NOW(), '%Y-%m-%d %H:%i') AS FechaHora,
           (SELECT ROUND(SUM(Kg), 2) FROM ClasificadoPeso WHERE TermoId = ?) AS kg`, termoId);
  return { ok: true, PesoId: Number(r.id), TermoId: termoId, Kg: kg, Total: Number(r.kg), FechaHora: r.FechaHora, RegistradoPor: p.operador };
}

export async function quitarPeso(tx: any, pesoId: number) {
  const [t]: any[] = await tx.$queryRawUnsafe(`
    SELECT t.TermoId, t.NumeroTermo, t.Estado, p.Kg FROM ClasificadoPeso p JOIN ClasificadoTermo t ON t.TermoId = p.TermoId
     WHERE p.PesoId = ? FOR UPDATE`, pesoId);
  if (!t) throw new ErrorClasificado(404, "Ese peso ya no existe");
  if (t.Estado !== "Abierto") throw new ErrorClasificado(400, `El termo ${t.NumeroTermo} ya se mandó: regréselo para corregir`);
  await tx.$executeRawUnsafe(`DELETE FROM ClasificadoPeso WHERE PesoId = ?`, pesoId);
  return { ok: true, PesoId: pesoId, TermoId: Number(t.TermoId), Kg: Number(t.Kg) };
}

// ── Kardex ──────────────────────────────────────────────────────────────────────────────────────
async function hojaDelDia(tx: any, fecha: string, operador: string) {
  const buscar = async () => (await tx.$queryRawUnsafe(
    `SELECT HojaId FROM HojaProceso WHERE BodegaCodigo = ? AND FechaProduccion = ? ORDER BY HojaId LIMIT 1`, BODEGA, fecha) as any[])[0];
  let h = await buscar();
  if (!h) {
    await tx.$executeRawUnsafe(`
      INSERT INTO HojaProceso (BodegaCodigo, FechaProduccion, HoraInicio, Estatus, CreadoPor, Observaciones)
      VALUES (?, ?, NOW(), 'Abierta', ?, 'Clasificado Cola: la hoja del día solo cambia la talla en el kardex; no se cierra')`,
      BODEGA, fecha, operador);
    h = await buscar();
  }
  return Number(h.HojaId);
}

type Mov = {
  Tipo: string; fecha: string; BodegaOrigen?: string | null; BodegaDestino?: string | null; HojaOrigenId?: number | null;
  HojaDestinoId?: number | null; RemisionId?: number | null; Lote: string; Clase: string; Talla: number; FechaLote?: string | null;
  Kg: number; NumeroTermo?: string | null; Motivo: string; ConsumoId?: number | null; operador: string;
};
async function insertarMov(tx: any, m: Mov) {
  await tx.$executeRawUnsafe(`
    INSERT INTO MovimientoPiso (Tipo, FechaProduccion, BodegaOrigen, BodegaDestino, HojaOrigenId, HojaDestinoId, RemisionId,
                                Lote, Clase, Talla, FechaLote, Peso, UM, PesoKg, NumeroTermo, Motivo, ConsumoId, RegistradoPor)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'KG', ?, ?, ?, ?, ?)`,
    m.Tipo, m.fecha, m.BodegaOrigen ?? null, m.BodegaDestino ?? null, m.HojaOrigenId ?? null, m.HojaDestinoId ?? null,
    m.RemisionId ?? null, m.Lote, m.Clase, m.Talla, m.FechaLote ?? null, m.Kg, m.Kg, m.NumeroTermo ?? null,
    m.Motivo.slice(0, 200), m.ConsumoId ?? null, m.operador.slice(0, 100));
  const [{ id }]: any[] = await tx.$queryRawUnsafe(`SELECT LAST_INSERT_ID() AS id`);
  return Number(id);
}
async function enlazar(tx: any, movimientoId: number, loteId: number, termoId: number | null, operacion: string, grupo: number) {
  await tx.$executeRawUnsafe(
    `INSERT INTO ClasificadoMovimiento (MovimientoId, LoteId, TermoId, Operacion, Grupo) VALUES (?, ?, ?, ?, ?)`,
    movimientoId, loteId, termoId, operacion, grupo);
}

/** Borra del kardex lo que escribió una operación (el enlace se va en cascada). El TRASLADO apunta a su
 *  CONSUMO (fk_movpiso_consumo), así que el CONSUMO se borra al final. */
async function borrarOperacion(tx: any, filtro: string, ...args: any[]) {
  const rows: any[] = await tx.$queryRawUnsafe(`
    SELECT m.MovimientoId, m.Tipo FROM ClasificadoMovimiento cm JOIN MovimientoPiso m ON m.MovimientoId = cm.MovimientoId
     WHERE ${filtro}`, ...args);
  const orden = [...rows].sort((a, b) => (a.Tipo === "CONSUMO" ? 1 : 0) - (b.Tipo === "CONSUMO" ? 1 : 0));
  for (const r of orden) await tx.$executeRawUnsafe(`DELETE FROM MovimientoPiso WHERE MovimientoId = ?`, Number(r.MovimientoId));
  return rows.length;
}

// ── Tomar del piso ──────────────────────────────────────────────────────────────────────────────
// Una línea por termo de Descongelado (sin termo = de la línea, para lo que llegó sin termo).
type LineaToma = { RemisionId?: any; Lote: string; Clase: string; Talla: any; FechaLote?: string | null; Kg: any; Termo?: string | null };

/**
 * Toma del piso el lote (y los que se le unieron): sin Lineas, TODO lo que tenga al piso, termo por termo;
 * con Lineas, solo lo escogido. El piso baja aquí. Si el lote del piso todavía no se clasifica, empieza.
 */
export async function tomar(tx: any, p: { LoteId?: any; Lote?: string; Clase?: string; Lineas?: LineaToma[] | null;
                                          ClienteCodigo?: any; fecha: string; operador: string }) {
  await tx.$queryRawUnsafe(`SELECT Codigo FROM BodegaVirtual WHERE Codigo = ? FOR UPDATE`, BODEGA);
  const loteId = await loteDeTrabajo(tx, p);
  const lote = await loteBloqueado(tx, loteId);
  abierto(lote);
  // Al tomar el primer termo se escoge el cliente del lote (obligatorio); después se cambia con "Cliente…".
  if (lote.ClienteCodigo == null) {
    const codigo = await validarCliente(tx, p.ClienteCodigo);
    await tx.$executeRawUnsafe(`UPDATE ClasificadoLote SET ClienteCodigo = ? WHERE LoteId = ?`, codigo, loteId);
    lote.ClienteCodigo = codigo;
  }
  const piso = await lineasDe(tx, lote);
  const hay = new Map(piso.map((x: any) => [claveLinea(x), x]));

  let lineas: { RemisionId: number | null; Lote: string; Clase: string; Talla: number; FechaLote: string | null; Kg: number; Termo: string | null }[];
  if (!p.Lineas?.length) {
    // Por lote: cada termo que llegó con lo que le queda; lo que no trae termo, de la línea.
    lineas = piso.flatMap((x: any) => {
      const base = { RemisionId: x.RemisionId == null ? null : Number(x.RemisionId), Lote: String(x.Lote), Clase: String(x.Clase),
                     Talla: Number(x.Talla), FechaLote: x.FechaLote ?? null };
      const det = (x.TermosDetalle ?? []).filter((t: any) => t.Kg > 0.001);
      return det.length ? det.map((t: any) => ({ ...base, Kg: r2(t.Kg), Termo: t.Termo ?? null })) : [{ ...base, Kg: r2(x.Kg), Termo: null }];
    });
  } else {
    lineas = p.Lineas.map(l => ({
      RemisionId: l.RemisionId == null || l.RemisionId === "" ? null : Number(l.RemisionId), Lote: String(l.Lote).trim(),
      Clase: String(l.Clase).trim(), Talla: Number(l.Talla), FechaLote: l.FechaLote || null, Kg: r2(Number(l.Kg)),
      Termo: l.Termo == null || String(l.Termo).trim() === "" ? null : String(l.Termo).trim(),
    }));
    // Contra un saldo que va bajando: la línea y, si se escogió, el termo (igual que Pelado).
    const usado = new Map<string, number>();
    for (const l of lineas) {
      if (!(l.Kg > 0)) throw new ErrorClasificado(400, `${l.Lote}: los kilos deben ser mayores que cero`);
      if (l.Clase !== lote.Clase || !lote.Origenes.includes(l.Lote)) throw new ErrorClasificado(400, `${l.Lote} ${l.Clase} no es de ${lote.Lote}`);
      const k = claveLinea(l), s: any = hay.get(k);
      const queda = (s?.Kg ?? 0) - (usado.get(k) ?? 0);
      if (l.Kg > queda + 0.001) {
        throw new ErrorClasificado(400, `De ${l.Lote} solo quedan ${Math.max(queda, 0).toFixed(2)} kg al piso; está tomando ${l.Kg.toFixed(2)} kg`);
      }
      usado.set(k, (usado.get(k) ?? 0) + l.Kg);
      if (l.Termo) {
        const kt = `${k}#${l.Termo}`;
        const t = (s?.TermosDetalle ?? []).find((x: any) => x.Termo === l.Termo);
        if (!t) throw new ErrorClasificado(400, `${l.Lote}: el termo ${l.Termo} ya no está al piso`);
        const quedaTermo = t.Kg - (usado.get(kt) ?? 0);
        if (l.Kg > quedaTermo + 0.001) {
          throw new ErrorClasificado(400, `Del termo ${l.Termo} (${l.Lote}) solo quedan ${Math.max(quedaTermo, 0).toFixed(2)} kg; está tomando ${l.Kg.toFixed(2)} kg`);
        }
        usado.set(kt, (usado.get(kt) ?? 0) + l.Kg);
      }
      // Se toma COMPLETO (usuario, 17 dic 2026: "los kilos se toman completos, no se modifican"): los
      // kilos del termo, o los de la línea si llegó sin termo.
      const completo = kgCompletoAlPiso(s, l.Termo);
      if (Math.abs(l.Kg - completo) > 0.005) {
        throw new ErrorClasificado(400, `${l.Termo ? `El termo ${l.Termo}` : `Lo de ${l.Lote} sin termo`} se toma completo: ` +
          `tiene ${completo.toFixed(2)} kg al piso, no ${l.Kg.toFixed(2)}. Recargue la pantalla.`);
      }
    }
  }
  if (!lineas.length) throw new ErrorClasificado(400, `De ${lote.Lote} no queda nada al piso`);

  const hoja = await hojaDelDia(tx, p.fecha, p.operador);
  let grupo = 0;
  for (const l of lineas) {
    const id = await insertarMov(tx, { Tipo: "CONSUMO", fecha: p.fecha, BodegaOrigen: BODEGA, HojaDestinoId: hoja,
      RemisionId: l.RemisionId, Lote: l.Lote, Clase: l.Clase, Talla: l.Talla, FechaLote: l.FechaLote, Kg: l.Kg,
      NumeroTermo: l.Termo, Motivo: `Clasificado Cola: tomado del piso para clasificar (${lote.Lote})`, operador: p.operador });
    grupo ||= id;
    await enlazar(tx, id, loteId, null, "TOMAR", grupo);
  }
  return { ok: true, LoteId: loteId, Grupo: grupo, Kg: r2(lineas.reduce((a, l) => a + l.Kg, 0)) };
}

/** Deshace una toma (se tomó el lote equivocado): vuelve al piso si todavía no se clasificó nada de ella. */
export async function quitarToma(tx: any, grupo: number) {
  await tx.$queryRawUnsafe(`SELECT Codigo FROM BodegaVirtual WHERE Codigo = ? FOR UPDATE`, BODEGA);
  const [d]: any[] = await tx.$queryRawUnsafe(`
    SELECT cm.LoteId, ROUND(SUM(m.PesoKg), 2) AS Kg FROM ClasificadoMovimiento cm JOIN MovimientoPiso m ON m.MovimientoId = cm.MovimientoId
     WHERE cm.Operacion = 'TOMAR' AND cm.Grupo = ? GROUP BY cm.LoteId`, grupo);
  if (!d) throw new ErrorClasificado(404, "Esa toma ya no existe");
  const lote = await loteBloqueado(tx, Number(d.LoteId));
  abierto(lote);
  const c = await cuentasLote(tx, lote.LoteId);
  if (Number(d.Kg) > c.SinClasificar + 0.001) {
    throw new ErrorClasificado(400, `De ${lote.Lote} ya se clasificó, descartó o bajó parte de lo tomado ` +
      `(sin clasificar quedan ${Math.max(0, c.SinClasificar).toFixed(2)} kg): no se puede quitar la toma de ${Number(d.Kg).toFixed(2)} kg`);
  }
  await borrarOperacion(tx, `cm.Operacion = 'TOMAR' AND cm.Grupo = ?`, grupo);
  await limpiarLoteVacio(tx, lote.LoteId);
  return { ok: true };
}

// ── Bajar al piso ───────────────────────────────────────────────────────────────────────────────
/**
 * Lo tomado que no se clasificó regresa al piso con los kilos que se anoten (y el termo en que queda),
 * con el código del lote, y se vuelve a tomar otro día. No cuenta como diferencia.
 */
// Bajar al piso y descarte van POR LOTE, no por termo, y el lote se cuadra al final (usuario, 17 dic 2026):
// se pueden anotar aunque todo lo tomado ya esté en termos, con el mismo margen que al pesar
// (lo tomado sin clasificar + 2 % de lo tomado).
const margenLote = (c: { SinClasificar: number; Entro: number }) => r2(c.SinClasificar + c.Entro * TOLERANCIA / 100);

export async function bajar(tx: any, loteId: number, p: { Kg: any; Termo?: string | null; fecha: string; operador: string }) {
  await tx.$queryRawUnsafe(`SELECT Codigo FROM BodegaVirtual WHERE Codigo = ? FOR UPDATE`, BODEGA);
  const kg = r2(Number(p.Kg));
  if (!(kg > 0)) throw new ErrorClasificado(400, "Anote los kilos que se bajan al piso");
  const lote = await loteBloqueado(tx, loteId);
  abierto(lote);
  const c = await cuentasLote(tx, loteId);
  if (!(c.Entro > 0)) throw new ErrorClasificado(400, `Tome primero ${lote.Lote} del piso`);
  if (kg > margenLote(c) + 0.001) {
    throw new ErrorClasificado(400, `De ${lote.Lote} se pueden bajar hasta ${Math.max(0, margenLote(c)).toFixed(2)} kg ` +
      `(sin clasificar ${c.SinClasificar.toFixed(2)} + ${TOLERANCIA} % de lo tomado): no ${kg.toFixed(2)} kg`);
  }
  const d = await datosDeLote(tx, lote);
  const termo = String(p.Termo ?? "").trim().toUpperCase().slice(0, 20) || null;
  const hoja = await hojaDelDia(tx, p.fecha, p.operador);
  const id = await insertarMov(tx, { Tipo: "BAJADO", fecha: p.fecha, HojaOrigenId: hoja, BodegaDestino: BODEGA,
    Lote: d.Origen, Clase: lote.Clase, Talla: d.Talla, FechaLote: d.FechaLote, Kg: kg, NumeroTermo: termo,
    Motivo: `Clasificado Cola: no se clasificó, vuelve al piso (${lote.Lote})`, operador: p.operador });
  await enlazar(tx, id, loteId, null, "BAJAR", id);
  return { ok: true, Grupo: id, Kg: kg };
}

/** Deshace un bajado, mientras siga al piso (nadie lo volvió a tomar). */
export async function quitarBajado(tx: any, grupo: number) {
  await tx.$queryRawUnsafe(`SELECT Codigo FROM BodegaVirtual WHERE Codigo = ? FOR UPDATE`, BODEGA);
  const [m]: any[] = await tx.$queryRawUnsafe(`
    SELECT cm.LoteId, m.Lote, m.Clase, m.Talla, DATE_FORMAT(m.FechaLote, '%Y-%m-%d') AS FechaLote, m.PesoKg, m.NumeroTermo
      FROM ClasificadoMovimiento cm JOIN MovimientoPiso m ON m.MovimientoId = cm.MovimientoId
     WHERE cm.Operacion = 'BAJAR' AND cm.Grupo = ? LIMIT 1`, grupo);
  if (!m) throw new ErrorClasificado(404, "Ese bajado ya no existe");
  abierto(await loteBloqueado(tx, Number(m.LoteId)));
  const linea: any = (await saldoLineas(tx, BODEGA, [String(m.Lote)])).find((x: any) => claveLinea(x) === claveLinea({ ...m, RemisionId: null }));
  const queda = m.NumeroTermo ? (linea?.TermosDetalle ?? []).find((x: any) => x.Termo === m.NumeroTermo)?.Kg ?? 0 : linea?.Kg ?? 0;
  if (queda < Number(m.PesoKg) - 0.001) throw new ErrorClasificado(400, `Lo bajado de ${m.Lote} ya se volvió a tomar del piso: no se puede quitar`);
  await borrarOperacion(tx, `cm.Operacion = 'BAJAR' AND cm.Grupo = ?`, grupo);
  return { ok: true };
}

// ── Mandar un termo a su destino ────────────────────────────────────────────────────────────────
export async function mandar(tx: any, termoId: number, p: { Destino: any; fecha: string; operador: string }) {
  await tx.$queryRawUnsafe(`SELECT Codigo FROM BodegaVirtual WHERE Codigo = ? FOR UPDATE`, BODEGA);
  const t = await termoBloqueado(tx, termoId);
  if (t.Estado !== "Abierto") throw new ErrorClasificado(400, `El termo ${t.NumeroTermo} ya se mandó`);
  if (t.Talla == null) throw new ErrorClasificado(400, `Al termo ${t.NumeroTermo} le falta la talla que da QC`);
  const destino = String(p.Destino ?? "").trim();
  const { Destinos } = await catalogos(tx);
  if (!Destinos.some(d => d.Codigo === destino)) throw new ErrorClasificado(400, "Escoja a dónde va el termo");
  const [s]: any[] = await tx.$queryRawUnsafe(`SELECT ROUND(COALESCE(SUM(Kg), 0), 2) AS kg FROM ClasificadoPeso WHERE TermoId = ?`, termoId);
  const kg = Number(s.kg);
  if (!(kg > 0)) throw new ErrorClasificado(400, `El termo ${t.NumeroTermo} no tiene pesos`);

  const lote = await loteBloqueado(tx, t.LoteId);
  abierto(lote);
  if (lote.ClienteCodigo == null) throw new ErrorClasificado(400, `Escoja primero el cliente de ${lote.Lote} (botón "Cliente…")`);
  // Lo mandado puede pasar de lo que entró (tomado − bajado − descarte) solo hasta el 2 %.
  const c = cuentas((await movidoPorLote(tx, [lote.LoteId])).get(lote.LoteId));
  const exceso = r2(c.Mandado + c.Descarte + kg - c.Entro);
  if (exceso > 0.005 && (c.Entro <= 0 || exceso > r2(c.Entro * TOLERANCIA / 100) + 0.005)) {
    throw new ErrorClasificado(400,
      `Con el termo ${t.NumeroTermo} (${kg.toFixed(2)} kg) de ${lote.Lote} saldrían ${exceso.toFixed(2)} kg más de lo que se tomó ` +
      `(${c.Entro.toFixed(2)} kg): pasa del ${TOLERANCIA} %. Tome del piso lo que falta o revise los pesos.`);
  }

  const hoja = await hojaDelDia(tx, p.fecha, p.operador);
  const d = await datosDeLote(tx, lote);
  const traslado = await insertarMov(tx, { Tipo: "TRASLADO", fecha: p.fecha, HojaOrigenId: hoja, BodegaDestino: destino,
    Lote: lote.Lote, Clase: lote.Clase, Talla: t.Talla, FechaLote: d.FechaLote, Kg: kg, NumeroTermo: t.NumeroTermo,
    Motivo: `Clasificado Cola · termo ${t.NumeroTermo}`, operador: p.operador });
  await enlazar(tx, traslado, lote.LoteId, termoId, "MANDAR", termoId);
  await tx.$executeRawUnsafe(`
    UPDATE ClasificadoTermo SET Estado = 'Mandado', BodegaDestino = ?, Kg = ?, MandadoPor = ?, MandadoEn = NOW(), ClienteCodigo = ?
     WHERE TermoId = ?`, destino, kg, p.operador, lote.ClienteCodigo, termoId);
  return { ok: true, Kg: kg, Ganancia: exceso > 0.005 ? exceso : 0, Destino: destino, MovimientoId: traslado };
}

/** Deshace "Mandar": el termo vuelve a estar abierto, mientras el destino no lo haya tomado. */
export async function regresar(tx: any, termoId: number) {
  await tx.$queryRawUnsafe(`SELECT Codigo FROM BodegaVirtual WHERE Codigo = ? FOR UPDATE`, BODEGA);
  const t = await termoBloqueado(tx, termoId);
  if (t.Estado !== "Mandado") throw new ErrorClasificado(400, `El termo ${t.NumeroTermo} no se ha mandado`);
  abierto(await loteBloqueado(tx, t.LoteId));
  const [tr]: any[] = await tx.$queryRawUnsafe(`
    SELECT m.Lote, m.Clase, m.Talla, DATE_FORMAT(m.FechaLote, '%Y-%m-%d') AS FechaLote, m.PesoKg, m.BodegaDestino
      FROM ClasificadoMovimiento cm JOIN MovimientoPiso m ON m.MovimientoId = cm.MovimientoId
     WHERE cm.TermoId = ? AND cm.Operacion = 'MANDAR' AND m.Tipo = 'TRASLADO'`, termoId);
  if (tr) {
    const linea = (await saldoLineas(tx, String(tr.BodegaDestino), [String(tr.Lote)]))
      .find((x: any) => claveLinea(x) === claveLinea({ ...tr, RemisionId: null }));
    const enTermo = linea?.TermosDetalle?.find((x: any) => x.Termo === t.NumeroTermo)?.Kg ?? 0;
    if (enTermo < Number(tr.PesoKg) - 0.001) {
      throw new ErrorClasificado(400, `${tr.BodegaDestino} ya usó el termo ${t.NumeroTermo}: no se puede regresar`);
    }
  }
  await borrarOperacion(tx, `cm.TermoId = ? AND cm.Operacion = 'MANDAR'`, termoId);
  await tx.$executeRawUnsafe(`
    UPDATE ClasificadoTermo SET Estado = 'Abierto', BodegaDestino = NULL, Kg = NULL, MandadoPor = NULL, MandadoEn = NULL, ClienteCodigo = NULL
     WHERE TermoId = ?`, termoId);
  return { ok: true };
}

// ── Mandar del piso a otra área, sin clasificar ────────────────────────────────────────────────
/**
 * Materia prima que no se alcanzó a clasificar y hay que mandar a otra área (usuario, 17 dic 2026), como
 * "Mandar a otra área" de Pelado: el termo del piso sale COMPLETO y sin clasificar, con el mismo lote,
 * clase, talla de la etiqueta, fecha, remisión y número de termo. Es un TRASLADO con BodegaOrigen =
 * CLASIFICADO_COLA: baja el piso de aquí y entra al del destino, que lo ve "de Clasificado Cola". No pasa
 * por un lote de clasificado: lo tomado que no se pesó primero se baja al piso y luego se manda.
 */
export async function mandarDelPiso(tx: any, p: { Linea: LineaToma | null; Destino: any; Nota?: any; fecha: string; operador: string }) {
  await tx.$queryRawUnsafe(`SELECT Codigo FROM BodegaVirtual WHERE Codigo = ? FOR UPDATE`, BODEGA);
  const destino = String(p.Destino ?? "").trim();
  const dest = (await catalogos(tx)).Destinos.find(d => d.Codigo === destino);
  if (!dest) throw new ErrorClasificado(400, "Escoja a qué área se manda");
  const x = p.Linea;
  if (!x?.Lote) throw new ErrorClasificado(400, "Escoja el termo del piso");
  const l = {
    RemisionId: x.RemisionId == null || x.RemisionId === "" ? null : Number(x.RemisionId), Lote: String(x.Lote).trim(),
    Clase: String(x.Clase).trim(), Talla: Number(x.Talla), FechaLote: x.FechaLote || null, Kg: r2(Number(x.Kg)),
    Termo: x.Termo == null || String(x.Termo).trim() === "" ? null : String(x.Termo).trim(),
  };
  const s: any = (await saldoLineas(tx, BODEGA, [l.Lote])).find((y: any) => claveLinea(y) === claveLinea(l));
  if (!s) throw new ErrorClasificado(400, `${l.Lote} ya no está al piso. Recargue la pantalla.`);
  if (l.Termo && !(s.TermosDetalle ?? []).some((t: any) => t.Termo === l.Termo && t.Kg > 0.001)) {
    throw new ErrorClasificado(400, `El termo ${l.Termo} (${l.Lote}) ya no está al piso. Recargue la pantalla.`);
  }
  const completo = kgCompletoAlPiso(s, l.Termo);
  if (!(completo > 0) || Math.abs(l.Kg - completo) > 0.005) {
    throw new ErrorClasificado(400, `${l.Termo ? `El termo ${l.Termo}` : `Lo de ${l.Lote} sin termo`} se manda completo: ` +
      `tiene ${completo.toFixed(2)} kg al piso, no ${l.Kg.toFixed(2)}. Recargue la pantalla.`);
  }
  const nota = String(p.Nota ?? "").trim();
  const id = await insertarMov(tx, { Tipo: "TRASLADO", fecha: p.fecha, BodegaOrigen: BODEGA, BodegaDestino: destino,
    RemisionId: l.RemisionId, Lote: l.Lote, Clase: l.Clase, Talla: l.Talla, FechaLote: l.FechaLote, Kg: completo, NumeroTermo: l.Termo,
    Motivo: `${MOTIVO_SIN_CLASIFICAR} a ${dest.Nombre}${nota ? `: ${nota}` : ""}`, operador: p.operador });
  return { ok: true, MovimientoId: id, Kg: completo, Destino: dest.Nombre };
}

/** Deshace un envío sin clasificar (se mandó al área equivocada): vuelve al piso si el destino no lo ha usado. */
export async function quitarMandadoDelPiso(tx: any, movimientoId: number) {
  await tx.$queryRawUnsafe(`SELECT Codigo FROM BodegaVirtual WHERE Codigo = ? FOR UPDATE`, BODEGA);
  const [m]: any[] = await tx.$queryRawUnsafe(`
    SELECT m.MovimientoId, m.RemisionId, m.Lote, m.Clase, m.Talla, DATE_FORMAT(m.FechaLote, '%Y-%m-%d') AS FechaLote, m.PesoKg,
           m.NumeroTermo, m.BodegaDestino, bv.Nombre AS NombreDestino
      FROM MovimientoPiso m LEFT JOIN BodegaVirtual bv ON bv.Codigo = m.BodegaDestino
     WHERE m.MovimientoId = ? AND m.Tipo = 'TRASLADO' AND m.BodegaOrigen = ? AND m.Motivo LIKE ?`,
    movimientoId, BODEGA, `${MOTIVO_SIN_CLASIFICAR}%`);
  if (!m) throw new ErrorClasificado(404, "Ese envío ya no existe");
  const linea: any = (await saldoLineas(tx, String(m.BodegaDestino), [String(m.Lote)])).find((x: any) => claveLinea(x) === claveLinea(m));
  const queda = m.NumeroTermo ? (linea?.TermosDetalle ?? []).find((x: any) => x.Termo === m.NumeroTermo)?.Kg ?? 0 : linea?.Kg ?? 0;
  if (queda < Number(m.PesoKg) - 0.001) {
    throw new ErrorClasificado(400, `${m.NombreDestino ?? m.BodegaDestino} ya usó ${m.NumeroTermo ? `el termo ${m.NumeroTermo}` : "lo mandado"}: no se puede quitar`);
  }
  await tx.$executeRawUnsafe(`DELETE FROM MovimientoPiso WHERE MovimientoId = ?`, movimientoId);
  return { ok: true };
}

// ── Descarte ────────────────────────────────────────────────────────────────────────────────────
/** Producto que se tira al clasificar: sale de lo tomado sin clasificar y no va a ninguna parte. */
export async function descartar(tx: any, p: { LoteId?: any; Lote?: string; Clase?: string; Kg: any; Motivo?: string | null;
                                              fecha: string; operador: string }) {
  await tx.$queryRawUnsafe(`SELECT Codigo FROM BodegaVirtual WHERE Codigo = ? FOR UPDATE`, BODEGA);
  const kg = r2(Number(p.Kg));
  if (!(kg > 0)) throw new ErrorClasificado(400, "Anote los kilos del descarte");
  const loteId = await loteAbiertoDe(tx, p);
  const lote = await loteBloqueado(tx, loteId);
  abierto(lote);
  const c = await cuentasLote(tx, loteId);
  if (!(c.Entro > 0)) throw new ErrorClasificado(400, `Tome primero ${lote.Lote} del piso`);
  if (kg > margenLote(c) + 0.001) {
    throw new ErrorClasificado(400, `De ${lote.Lote} se pueden descartar hasta ${Math.max(0, margenLote(c)).toFixed(2)} kg ` +
      `(sin clasificar ${c.SinClasificar.toFixed(2)} + ${TOLERANCIA} % de lo tomado): no ${kg.toFixed(2)} kg`);
  }
  const motivo = String(p.Motivo ?? "").trim();
  const d = await datosDeLote(tx, lote);
  const hoja = await hojaDelDia(tx, p.fecha, p.operador);
  const id = await insertarMov(tx, { Tipo: "DESCARTE", fecha: p.fecha, HojaOrigenId: hoja, Lote: lote.Lote, Clase: lote.Clase,
    Talla: d.Talla, FechaLote: d.FechaLote, Kg: kg, Motivo: `Descarte en Clasificado Cola${motivo ? `: ${motivo}` : ""}`, operador: p.operador });
  await enlazar(tx, id, lote.LoteId, null, "DESCARTE", id);
  return { ok: true, Grupo: id, Kg: kg };
}

export async function quitarDescarte(tx: any, grupo: number) {
  const [d]: any[] = await tx.$queryRawUnsafe(
    `SELECT LoteId FROM ClasificadoMovimiento WHERE Operacion = 'DESCARTE' AND Grupo = ? LIMIT 1`, grupo);
  if (!d) throw new ErrorClasificado(404, "Ese descarte ya no existe");
  abierto(await loteBloqueado(tx, Number(d.LoteId)));
  await borrarOperacion(tx, `cm.Operacion = 'DESCARTE' AND cm.Grupo = ?`, grupo);
  await limpiarLoteVacio(tx, Number(d.LoteId));
  return { ok: true };
}

// ── Unir lotes ──────────────────────────────────────────────────────────────────────────────────
/**
 * Une lotes del piso (y los que ya se clasifican) en uno solo, que sale con el código que escoja el
 * encargado (Base), como "Unificar" de Destajo y "Unir a…" de Empanizado: misma clase y misma finca.
 * Si uno de ellos ya tiene termos o kardex, los demás se le unen y conserva su código: lo que ya salió,
 * salió con él.
 */
export async function unir(tx: any, p: { Lotes: { Lote: string; Clase: string }[]; Base?: string | null; fecha: string; operador: string }) {
  await tx.$queryRawUnsafe(`SELECT Codigo FROM BodegaVirtual WHERE Codigo = ? FOR UPDATE`, BODEGA);
  const pedidos = [...new Map((p.Lotes ?? []).map(x => [`${String(x.Lote).trim()}|${String(x.Clase).trim()}`,
    { Lote: String(x.Lote).trim(), Clase: String(x.Clase).trim() }])).values()];
  if (pedidos.length < 2) throw new ErrorClasificado(400, "Escoja por lo menos dos lotes para unir");
  const clases = [...new Set(pedidos.map(x => x.Clase))];
  if (clases.length > 1) throw new ErrorClasificado(400, "Solo se unen lotes de la misma clase: aquí solo se clasifica la talla");
  const clase = clases[0];

  // A qué lote abierto pertenece cada uno; los que no están en ninguno tienen que estar al piso.
  const ids = new Set<number>(), sueltos: string[] = [];
  for (const x of pedidos) {
    const id = await loteQueTiene(tx, x.Lote, clase);
    if (id != null) ids.add(id);
    else {
      const hay = (await saldoLineas(tx, BODEGA, [x.Lote])).some((l: any) => l.Clase === clase);
      if (!hay) throw new ErrorClasificado(400, `${x.Lote} ${clase} no está al piso de Clasificado Cola`);
      sueltos.push(x.Lote);
    }
  }
  const lotes = [];
  for (const id of ids) lotes.push(await loteBloqueado(tx, id));
  const conActividad: any[] = [];
  for (const l of lotes) {
    const [r]: any[] = await tx.$queryRawUnsafe(`
      SELECT (SELECT COUNT(*) FROM ClasificadoTermo WHERE LoteId = ?) + (SELECT COUNT(*) FROM ClasificadoMovimiento WHERE LoteId = ?) AS n`,
      l.LoteId, l.LoteId);
    if (Number(r.n) > 0) conActividad.push(l);
  }
  if (conActividad.length > 1) {
    throw new ErrorClasificado(400, `${conActividad.map(l => l.Lote).join(" y ")} ya se están clasificando por separado: no se pueden unir`);
  }
  const todos = [...new Set([...sueltos, ...lotes.flatMap(l => l.Origenes)])];
  if (todos.length < 2) throw new ErrorClasificado(400, "Esos lotes ya están unidos");

  // Misma finca, cuando el código se puede leer (como Empanizado: la maquila y la importación sí se unen
  // cuando un contenedor se acaba y empieza el otro).
  const piscinas = await cargarPiscinas(tx);
  const fincas = [...new Set(todos.map(l => descomponerCodigoLote(l, piscinas)?.piscina.CodigoFinca).filter(Boolean))];
  if (fincas.length > 1) throw new ErrorClasificado(400, `Solo se unen lotes de la misma finca (escogió de ${fincas.join(", ")})`);

  // Base = el lote de ORIGEN que da el código; el lote unido sale con el código del día de ese origen.
  // Si uno ya se clasifica, conserva el suyo (el que ya salió, salió con él).
  const fijo = conActividad[0] ?? null;
  const pedido = String(p.Base ?? "").trim();
  if (fijo && pedido && pedido !== fijo.Lote && !fijo.Origenes.includes(pedido)) {
    throw new ErrorClasificado(400, `${fijo.Lote} ya se está clasificando: los demás se unen a ${fijo.Lote}`);
  }
  if (!fijo && !pedido) throw new ErrorClasificado(400, "Escoja con qué código sale el lote unido");
  if (!fijo && !todos.includes(pedido)) throw new ErrorClasificado(400, `${pedido} no es uno de los lotes que se unen`);
  const base = fijo ? fijo.Lote : await codigoDelDia(tx, pedido, p.fecha, piscinas);

  let destino = fijo ?? lotes.find(l => l.Origenes.includes(pedido)) ?? lotes[0] ?? null;
  if (!destino) {
    await tx.$executeRawUnsafe(`INSERT INTO ClasificadoLote (Lote, Clase, CreadoPor) VALUES (?, ?, ?)`, base, clase, p.operador);
    const [{ id }]: any[] = await tx.$queryRawUnsafe(`SELECT LAST_INSERT_ID() AS id`);
    destino = { LoteId: Number(id), Lote: base, Clase: clase, Estado: "Abierto", ClienteCodigo: null, Origenes: [] };
  }
  for (const l of lotes) {
    if (l.LoteId === destino.LoteId) continue;
    await tx.$executeRawUnsafe(`DELETE FROM ClasificadoLote WHERE LoteId = ?`, l.LoteId);   // sin actividad: no tiene termos ni kardex
  }
  for (const o of todos) {
    await tx.$executeRawUnsafe(`INSERT IGNORE INTO ClasificadoLoteOrigen (LoteId, LoteOrigen, UnidoPor) VALUES (?, ?, ?)`,
      destino.LoteId, o, p.operador);
  }
  if (destino.Lote !== base) await tx.$executeRawUnsafe(`UPDATE ClasificadoLote SET Lote = ? WHERE LoteId = ?`, base, destino.LoteId);
  // Queda con el cliente del lote al que se unen; si ese no tenía, con el primero de los otros que tenga.
  const cliente = destino.ClienteCodigo ?? lotes.find(l => l.ClienteCodigo != null)?.ClienteCodigo ?? null;
  if (cliente != null && cliente !== destino.ClienteCodigo) {
    await tx.$executeRawUnsafe(`UPDATE ClasificadoLote SET ClienteCodigo = ? WHERE LoteId = ?`, cliente, destino.LoteId);
  }
  return { ok: true, LoteId: destino.LoteId, Lote: base, Origenes: todos };
}

/** Saca un lote de una unión, mientras no se haya clasificado nada de él. */
export async function separar(tx: any, loteId: number, loteOrigen: string) {
  await tx.$queryRawUnsafe(`SELECT Codigo FROM BodegaVirtual WHERE Codigo = ? FOR UPDATE`, BODEGA);
  const l = await loteBloqueado(tx, loteId);
  abierto(l);
  const o = String(loteOrigen ?? "").trim();
  if (!l.Origenes.includes(o)) throw new ErrorClasificado(400, `${o} no está unido a ${l.Lote}`);
  if (o === l.Lote) throw new ErrorClasificado(400, `${o} da el código al lote unido: separe los otros`);
  const [r]: any[] = await tx.$queryRawUnsafe(`
    SELECT COUNT(*) AS n FROM ClasificadoMovimiento cm JOIN MovimientoPiso m ON m.MovimientoId = cm.MovimientoId
     WHERE cm.LoteId = ? AND m.Lote = ? AND m.BodegaOrigen = ?`, loteId, o, BODEGA);
  if (Number(r.n) > 0) throw new ErrorClasificado(400, `Ya se clasificó producto de ${o} dentro de ${l.Lote}: no se puede separar`);
  await tx.$executeRawUnsafe(`DELETE FROM ClasificadoLoteOrigen WHERE LoteId = ? AND LoteOrigen = ?`, loteId, o);
  return { ok: true };
}

// ── Terminar el lote ────────────────────────────────────────────────────────────────────────────
/**
 * Da el lote por terminado: lo que el sistema diga que sigue en proceso (tomado y sin salir) es la
 * diferencia: MERMA si falta, GANANCIA si salió de más. Lo que sigue al piso sin tomar no se toca. Fuera
 * de ±2 % pide confirmar (409 con FueraDeRango) y queda marcado.
 */
export async function terminar(tx: any, loteId: number, p: { Confirmar?: boolean; fecha: string; operador: string }) {
  await tx.$queryRawUnsafe(`SELECT Codigo FROM BodegaVirtual WHERE Codigo = ? FOR UPDATE`, BODEGA);
  const lote = await loteBloqueado(tx, loteId);
  abierto(lote);
  const abiertos: any[] = await tx.$queryRawUnsafe(
    `SELECT NumeroTermo FROM ClasificadoTermo WHERE LoteId = ? AND Estado = 'Abierto' ORDER BY TermoId`, loteId);
  if (abiertos.length) {
    throw new ErrorClasificado(400, `${lote.Lote} tiene ${abiertos.length} termo${abiertos.length !== 1 ? "s" : ""} abierto${abiertos.length !== 1 ? "s" : ""} ` +
      `(${abiertos.map(t => t.NumeroTermo).join(", ")}): mándelos o bórrelos antes de terminar`);
  }
  const c = cuentas((await movidoPorLote(tx, [loteId])).get(loteId));
  if (c.Tomado <= 0.005 && c.Mandado <= 0.005) {
    await tx.$executeRawUnsafe(`DELETE FROM ClasificadoLote WHERE LoteId = ?`, loteId);
    return { ok: true, Borrado: true };
  }
  const dif = c.EnProceso;   // + falta (merma), − salió de más (ganancia)
  const pct = c.Entro > 0 ? r2(dif / c.Entro * 100) : 0;
  const fuera = Math.abs(pct) > TOLERANCIA + 1e-9;
  const merma = dif > 0 ? dif : 0, ganancia = dif < 0 ? r2(-dif) : 0;
  const resumen = { Lote: lote.Lote, Tomado: c.Tomado, Bajado: c.Bajado, Entro: c.Entro, Mandado: c.Mandado, Descarte: c.Descarte,
                    Merma: merma, Ganancia: ganancia, Diferencia: dif, Pct: pct, FueraDeRango: fuera, Tolerancia: TOLERANCIA };
  if (fuera && !p.Confirmar) {
    throw new ErrorClasificado(409, `${lote.Lote}: la diferencia es ${pct.toFixed(2)} %, fuera de ±${TOLERANCIA} %`, resumen);
  }
  if (Math.abs(dif) >= 0.005) {
    const d = await datosDeLote(tx, lote);
    const hoja = await hojaDelDia(tx, p.fecha, p.operador);
    const id = await insertarMov(tx, { Tipo: dif > 0 ? "MERMA" : "GANANCIA", fecha: p.fecha,
      ...(dif > 0 ? { HojaOrigenId: hoja } : { HojaDestinoId: hoja }), Lote: lote.Lote, Clase: lote.Clase, Talla: d.Talla,
      FechaLote: d.FechaLote, Kg: Math.abs(dif),
      Motivo: dif > 0 ? `Clasificado Cola: tomado − bajado − mandado − descarte al terminar ${lote.Lote}`
                      : `Clasificado Cola: salió más de lo tomado al terminar ${lote.Lote}`, operador: p.operador });
    await enlazar(tx, id, loteId, null, "TERMINAR", loteId);
  }
  await tx.$executeRawUnsafe(`
    UPDATE ClasificadoLote SET Estado = 'Terminado', TerminadoPor = ?, TerminadoEn = NOW(),
           Entro = ?, Mandado = ?, Descarte = ?, Merma = ?, Ganancia = ?, FueraDeRango = ? WHERE LoteId = ?`,
    p.operador, c.Entro, c.Mandado, c.Descarte, merma, ganancia, fuera ? 1 : 0, loteId);
  return { ok: true, ...resumen };
}

/** Reabre un lote terminado: se borra la diferencia del cierre y lo que quedaba vuelve a estar en proceso. */
export async function reabrir(tx: any, loteId: number) {
  await tx.$queryRawUnsafe(`SELECT Codigo FROM BodegaVirtual WHERE Codigo = ? FOR UPDATE`, BODEGA);
  const l = await loteBloqueado(tx, loteId);
  if (l.Estado !== "Terminado") throw new ErrorClasificado(400, `${l.Lote} no está terminado`);
  for (const o of l.Origenes) {
    const otro = await loteQueTiene(tx, o, l.Clase);
    if (otro != null) throw new ErrorClasificado(400, `${o} ya se está clasificando en otro lote: termínelo antes de reabrir ${l.Lote}`);
  }
  await borrarOperacion(tx, `cm.LoteId = ? AND cm.Operacion = 'TERMINAR'`, loteId);
  await tx.$executeRawUnsafe(`
    UPDATE ClasificadoLote SET Estado = 'Abierto', TerminadoPor = NULL, TerminadoEn = NULL, Entro = NULL, Mandado = NULL,
           Descarte = NULL, Merma = NULL, Ganancia = NULL, FueraDeRango = NULL WHERE LoteId = ?`, loteId);
  return { ok: true };
}

// ── Cuadre de un lote y reporte del día ─────────────────────────────────────────────────────────
/** Todo de un lote: cuánto entró por talla de la etiqueta y cuánto salió por talla de QC, y a dónde. */
export async function cuadreLote(client: any, loteId: number) {
  const porTipo = (tipo: string, campo: string) => client.$queryRawUnsafe(`
    SELECT ${campo} AS Clave, ROUND(SUM(m.PesoKg), 2) AS Kg, COUNT(*) AS N
      FROM ClasificadoMovimiento cm JOIN MovimientoPiso m ON m.MovimientoId = cm.MovimientoId
     WHERE cm.LoteId = ? AND m.Tipo = ? GROUP BY ${campo}`, loteId, tipo);
  // Todo depende solo del LoteId: una tanda (antes eran 12 consultas en fila). Lo que sigue al piso
  // necesita los orígenes y va después.
  const [[l], origenes, movido, enTermosAhora, salidaTalla, entradaTalla, salidaDestino, tallas, destinos, termos] = await juntas(client, [
    () => client.$queryRawUnsafe(`
      SELECT cl.LoteId, cl.Lote, cl.Clase, c.Descripcion AS DescripcionClase, cl.Estado, DATE_FORMAT(cl.CreadoEn, '%Y-%m-%d %H:%i') AS CreadoEn,
             DATE_FORMAT(cl.TerminadoEn, '%Y-%m-%d %H:%i') AS TerminadoEn, cl.TerminadoPor, cl.FueraDeRango, cli.RazonSocial AS Cliente
        FROM ClasificadoLote cl LEFT JOIN Clase c ON c.Clase = cl.Clase LEFT JOIN Clientes cli ON cli.Codigo = cl.ClienteCodigo
       WHERE cl.LoteId = ?`, loteId),
    () => client.$queryRawUnsafe(`SELECT LoteOrigen FROM ClasificadoLoteOrigen WHERE LoteId = ? ORDER BY UnidoEn, LoteOrigen`, loteId),
    () => movidoPorLote(client, [loteId]),
    () => kgEnTermos(client, loteId),
    () => porTipo("TRASLADO", "m.Talla"),
    () => porTipo("CONSUMO", "m.Talla"),
    () => porTipo("TRASLADO", "m.BodegaDestino"),
    () => client.$queryRawUnsafe(`SELECT Codigo, Descripcion FROM Tallas`),
    () => client.$queryRawUnsafe(`SELECT Codigo, Nombre FROM BodegaVirtual`),
    () => client.$queryRawUnsafe(`
      SELECT t.TermoId, t.NumeroTermo, t.Talla, t.Estado, t.Kg, t.BodegaDestino, DATE_FORMAT(t.MandadoEn, '%Y-%m-%d %H:%i') AS MandadoEn,
             (SELECT COUNT(*) FROM ClasificadoPeso p WHERE p.TermoId = t.TermoId) AS Pesos,
             (SELECT ROUND(SUM(p.Kg), 2) FROM ClasificadoPeso p WHERE p.TermoId = t.TermoId) AS KgPesos, cli.RazonSocial AS Cliente
        FROM ClasificadoTermo t LEFT JOIN Clientes cli ON cli.Codigo = t.ClienteCodigo
       WHERE t.LoteId = ? ORDER BY t.MandadoEn IS NULL, t.MandadoEn, t.TermoId`, loteId),
  ]) as any[];
  if (!l) throw new ErrorClasificado(404, "Lote no encontrado");
  const lote = { Clase: String(l.Clase), Origenes: (origenes as any[]).map(o => String(o.LoteOrigen)) };
  const alPiso = l.Estado === "Abierto" ? r2((await lineasDe(client, lote)).reduce((a: number, x: any) => a + x.Kg, 0)) : 0;
  const c = cuentas((movido as Map<number, Record<string, number>>).get(loteId));
  const enTermos = l.Estado === "Abierto" ? Number(enTermosAhora) : 0;
  // Abierto: la diferencia si se terminara ahora (lo que sigue en proceso); terminado: la que quedó.
  const dif = l.Estado === "Abierto" ? c.EnProceso : c.Diferencia;
  const nombreTalla = new Map((tallas as any[]).map(t => [Number(t.Codigo), String(t.Descripcion)]));
  const nombreDestino = new Map((destinos as any[]).map(d => [String(d.Codigo), String(d.Nombre)]));
  const salida = (salidaTalla as any[]).map(r => ({ Talla: Number(r.Clave), Descripcion: nombreTalla.get(Number(r.Clave)) ?? "",
    Kg: Number(r.Kg), Termos: Number(r.N), Pct: c.Mandado > 0 ? r2(Number(r.Kg) / c.Mandado * 100) : 0 })).sort((a, b) => b.Kg - a.Kg);
  // La talla con que venía (la de la etiqueta) de lo que se tomó del piso.
  const etiqueta = new Map<number, number>();
  for (const r of entradaTalla as any[]) etiqueta.set(Number(r.Clave), (etiqueta.get(Number(r.Clave)) ?? 0) + Number(r.Kg));
  return {
    LoteId: Number(l.LoteId), Lote: l.Lote, Clase: l.Clase, DescripcionClase: l.DescripcionClase, Estado: l.Estado,
    CreadoEn: l.CreadoEn, TerminadoEn: l.TerminadoEn, TerminadoPor: l.TerminadoPor, Origenes: lote.Origenes, Cliente: l.Cliente ?? null,
    ...c, AlPiso: alPiso, EnTermos: enTermos, SinClasificar: r2(c.EnProceso - enTermos),
    Diferencia: dif, Pct: c.Entro > 0 ? r2(dif / c.Entro * 100) : 0, Tolerancia: TOLERANCIA,
    FueraDeRango: Number(l.FueraDeRango) === 1,
    PorTalla: salida,
    TallaEtiqueta: [...etiqueta.entries()].map(([t, kg]) => ({ Talla: t, Descripcion: nombreTalla.get(t) ?? "", Kg: r2(kg) })).sort((a, b) => b.Kg - a.Kg),
    PorDestino: (salidaDestino as any[]).map(r => ({ Destino: String(r.Clave), Nombre: nombreDestino.get(String(r.Clave)) ?? r.Clave,
      Kg: Number(r.Kg), Termos: Number(r.N) })).sort((a, b) => b.Kg - a.Kg),
    Termos: (termos as any[]).map(t => ({ TermoId: Number(t.TermoId), NumeroTermo: t.NumeroTermo, Talla: t.Talla == null ? null : Number(t.Talla),
      DescripcionTalla: t.Talla == null ? null : nombreTalla.get(Number(t.Talla)) ?? "", Estado: t.Estado,
      Kg: t.Kg == null ? Number(t.KgPesos ?? 0) : Number(t.Kg), Destino: t.BodegaDestino, NombreDestino: t.BodegaDestino ? nombreDestino.get(t.BodegaDestino) : null,
      MandadoEn: t.MandadoEn, Pesos: Number(t.Pesos), Cliente: t.Cliente ?? null })),
  };
}

/** El reporte del día: lo mandado por lote y talla, por destino, los descartes y los lotes terminados. */
export async function reporte(client: any, fecha: string) {
  if (!fechaOk(fecha)) throw new ErrorClasificado(400, "Fecha inválida");
  const sig = diaSiguiente(fecha);
  const [filas, { Descartes, Tomas, Bajados }, terminados] = await juntas(client, [() => client.$queryRawUnsafe(`
    SELECT cl.LoteId, cl.Lote, cl.Clase, c.Descripcion AS DescripcionClase, t.Talla, ta.Descripcion AS DescripcionTalla,
           t.BodegaDestino, bv.Nombre AS NombreDestino, t.ClienteCodigo, cli.RazonSocial AS Cliente, COUNT(*) AS Termos, ROUND(SUM(t.Kg), 2) AS Kg
      FROM ClasificadoTermo t
      JOIN ClasificadoLote cl ON cl.LoteId = t.LoteId
      LEFT JOIN Clase c ON c.Clase = cl.Clase
      LEFT JOIN Tallas ta ON ta.Codigo = t.Talla
      LEFT JOIN BodegaVirtual bv ON bv.Codigo = t.BodegaDestino
      LEFT JOIN Clientes cli ON cli.Codigo = t.ClienteCodigo
     WHERE t.Estado = 'Mandado' AND t.MandadoEn >= ? AND t.MandadoEn < ?
     GROUP BY cl.LoteId, cl.Lote, cl.Clase, c.Descripcion, t.Talla, ta.Descripcion, t.BodegaDestino, bv.Nombre, t.ClienteCodigo, cli.RazonSocial`, fecha, sig),
    () => delDia(client, fecha),
    () => client.$queryRawUnsafe(`
      SELECT cl.LoteId, cl.Lote, cl.Clase, c.Descripcion AS DescripcionClase, DATE_FORMAT(cl.TerminadoEn, '%H:%i') AS Hora, cl.TerminadoPor,
             cl.Entro, cl.Mandado, cl.Descarte, cl.Merma, cl.Ganancia, cl.FueraDeRango
        FROM ClasificadoLote cl LEFT JOIN Clase c ON c.Clase = cl.Clase
       WHERE cl.Estado = 'Terminado' AND cl.TerminadoEn >= ? AND cl.TerminadoEn < ? ORDER BY cl.TerminadoEn`, fecha, sig),
  ]) as [any[], Awaited<ReturnType<typeof delDia>>, any[]];
  const lotes = new Map<number, any>();
  const destinos = new Map<string, any>();
  const clientes = new Map<string, any>();
  for (const f of filas) {
    const id = Number(f.LoteId), kg = Number(f.Kg), n = Number(f.Termos);
    if (!lotes.has(id)) lotes.set(id, { LoteId: id, Lote: f.Lote, Clase: f.Clase, DescripcionClase: f.DescripcionClase, Kg: 0, Termos: 0, Tallas: new Map(), Clientes: new Set<string>() });
    const l = lotes.get(id);
    l.Kg += kg; l.Termos += n;
    const cn = f.Cliente ?? "Sin cliente";
    l.Clientes.add(cn);
    if (!clientes.has(cn)) clientes.set(cn, { Cliente: cn, Kg: 0, Termos: 0, Lotes: new Set<string>() });
    const cc = clientes.get(cn); cc.Kg += kg; cc.Termos += n; cc.Lotes.add(String(f.Lote));
    const tk = Number(f.Talla);
    if (!l.Tallas.has(tk)) l.Tallas.set(tk, { Talla: tk, Descripcion: f.DescripcionTalla, Kg: 0, Termos: 0, Destinos: new Set<string>() });
    const t = l.Tallas.get(tk);
    t.Kg += kg; t.Termos += n; t.Destinos.add(String(f.NombreDestino ?? f.BodegaDestino));
    if (!destinos.has(f.BodegaDestino)) destinos.set(f.BodegaDestino, { Destino: f.BodegaDestino, Nombre: f.NombreDestino, Kg: 0, Termos: 0 });
    destinos.get(f.BodegaDestino).Kg += kg; destinos.get(f.BodegaDestino).Termos += n;
  }
  const PorLote = [...lotes.values()].map(l => ({
    ...l, Kg: r2(l.Kg), Clientes: [...l.Clientes].join(", "),
    Tallas: [...l.Tallas.values()].map((t: any) => ({ ...t, Kg: r2(t.Kg), Pct: l.Kg > 0 ? r2(t.Kg / l.Kg * 100) : 0, Destinos: [...t.Destinos].join(", ") }))
      .sort((a: any, b: any) => b.Kg - a.Kg),
  })).sort((a, b) => a.Lote.localeCompare(b.Lote));
  return {
    Fecha: fecha, Tolerancia: TOLERANCIA, PorLote,
    PorCliente: [...clientes.values()].map(c => ({ ...c, Kg: r2(c.Kg), Lotes: [...c.Lotes].sort().join(", ") })).sort((a, b) => b.Kg - a.Kg),
    PorDestino: [...destinos.values()].map(d => ({ ...d, Kg: r2(d.Kg) })).sort((a, b) => b.Kg - a.Kg),
    Descartes, Tomas, Bajados,
    Terminados: terminados.map(t => conPct({ ...t, LoteId: Number(t.LoteId), Entro: Number(t.Entro), Mandado: Number(t.Mandado),
      Descarte: Number(t.Descarte), Merma: Number(t.Merma), Ganancia: Number(t.Ganancia), FueraDeRango: Number(t.FueraDeRango) === 1 })),
    Totales: {
      Kg: r2(PorLote.reduce((a, l) => a + l.Kg, 0)), Termos: PorLote.reduce((a, l) => a + l.Termos, 0),
      Descarte: r2(Descartes.reduce((a: number, d: any) => a + d.Kg, 0)),
      Tomado: r2(Tomas.reduce((a: number, d: any) => a + d.Kg, 0)), Bajado: r2(Bajados.reduce((a: number, d: any) => a + d.Kg, 0)),
    },
  };
}
