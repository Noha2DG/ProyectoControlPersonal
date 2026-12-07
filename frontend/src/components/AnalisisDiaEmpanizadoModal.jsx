import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { calcularLbHora, LB_POR_KG } from "../utils/destajo.js";

// Análisis del día de Empanizado (usuario, 2 dic 2026): explica por qué las libras del día quedaron arriba
// o abajo de LO NORMAL, para imprimir o guardar como PDF.
//
// CONTRA LO NORMAL, NO CONTRA AYER (usuario, 7 dic 2026): comparar día con día no dice si vamos bien (el
// día anterior pudo ser malo). Lo normal = el día promedio de los últimos 20 días trabajados desde el
// 23 nov 2026, el mismo histórico de "Ver por hora". Rendimiento: no se pide el /reporte de otro día; se
// usan el resumen guardado (GET /empanizado/historial, ~2 mil renglones ya sumados) y la curva por hora
// que ya trae /reporte (datos.historico, en caché por día en el servidor).
//
//   Libras = Personas × Horas por persona × Lb/hr
//
// La Lb/hr ponderada es la eficiencia (no depende de cuánta gente vino ni de cuánto duró el día); las
// personas y las horas son asistencia y jornada. La diferencia contra lo normal se reparte entre los
// factores en cadena (personas con la jornada y el ritmo normales, luego la jornada con el ritmo normal,
// luego el ritmo), así las partes suman exacto la diferencia.
//
// PRODUCTO (usuario, 2 dic 2026): cada producto tiene su propio ritmo (Plano ~4.7 lb/hr, Coco ~6.4), así
// que un día con más Plano baja la Lb/hr sin que nadie trabaje más lento. El efecto del ritmo se parte en dos:
//   cambio de producto       = Σ parte de horas de hoy × ritmo NORMAL de ese producto − ritmo normal
//   ritmo con mismo producto = lo que queda (cómo se trabajó cada producto)
// Un producto sin historia toma su propio ritmo de hoy como referencia (no suma al ritmo).
//
// DÍA EN CURSO: lo normal se lleva a la misma hora con la curva por hora (la parte de las libras de un día
// normal que a esta hora ya está pesada); personas y ritmo no se escalan.
//
// Todo con el MISMO cálculo de Lb/hora de "Producción por persona" (calcularLbHora de utils/destajo.js):
// libra válida (con tiempo medible) ÷ horas desde la entrada al área del día, sin pausas sin paga.
//
// PARA DECIDIR (usuario, 7 dic 2026): arriba van dos preguntas, con TODAS las libras pesadas (no solo las
// "con tiempo medible") y cortadas al MISMO MINUTO, igual que "Ver por hora":
//   1. ¿Vamos bien?            acumulado contra lo normal (histórico ponderado a esta hora)
//   2. ¿Cómo vamos a cerrar?   proyección con la curva histórica por hora
// Umbral de lo que importa: ±5 % en el acumulado; por hora ±10 % y al menos 15 lb. Lo que no lo pasa es
// variación normal y no se le busca causa. Los factores (personas × horas × ritmo) quedan como detalle.

const META_LBH = 4; // igual que la tabla del reporte
const AMBAR = "#D97706";
const num = (n, d = 2) => (n == null || !Number.isFinite(n) ? "—" : Number(n).toLocaleString("es-GT", { minimumFractionDigits: d, maximumFractionDigits: d }));
const ent = n => num(n, 0);
const pctCambio = (a, b) => (a > 0 ? (b / a - 1) * 100 : null);
const DIAS = ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"];
function etiquetaDia(iso) {
  const [a, m, d] = iso.split("-").map(Number);
  return `${DIAS[new Date(a, m - 1, d).getDay()]} ${String(d).padStart(2, "0")}/${String(m).padStart(2, "0")}`;
}
const exacto = { printColorAdjust: "exact", WebkitPrintColorAdjust: "exact" };

/**
 * Números de un día y un destino a partir de la respuesta de /empanizado/reporte. Con `corte` ('HH:MM')
 * solo cuentan las bandejas pesadas hasta esa hora del reloj (para comparar un día en curso).
 */
function estadisticasDia(datos, destino, productoDe, corte = null) {
  const t = datos?.tiempos;
  if (!t) return null;
  const deDestino = d => (d === "LOCAL" ? "LOCAL" : "EXPORTACION") === destino;
  const entradasDe = new Map();
  for (const [c, i, s] of t.entradas) (entradasDe.get(c) ?? entradasDe.set(c, []).get(c)).push([i, s]);
  const entrada = (c, h) => {
    let mejor = null;
    for (const [i, s] of entradasDe.get(c) ?? []) if (i <= h && (s == null || s >= h) && (mejor == null || i > mejor)) mejor = i;
    return mejor;
  };
  const bandejas = t.bandejas.filter(b => deDestino(b[3]) && (corte == null || String(b[1]).slice(11, 16) <= corte));
  const pesadas = bandejas.map(([c, h, g]) => ({ IdEmpleado: c, Nombre: c, FechaHora: h, Kilos: g / 1000, EntradaArea: entrada(c, h) }));
  const pausas = t.pausas.map(([c, i, s]) => ({ IdEmpleado: c, FechaHora: i, FechaSalida: s }));
  const filas = calcularLbHora(pesadas, () => ({ key: "EMPANIZADO", campos: {} }), pausas);
  const conTiempo = filas.filter(f => f.LbPorHora != null);
  const lb = conTiempo.reduce((s, f) => s + f.Lb, 0), horas = conTiempo.reduce((s, f) => s + f.Horas, 0);
  const tasas = conTiempo.map(f => f.LbPorHora).sort((a, b) => a - b);
  const media = tasas.length ? tasas.reduce((s, x) => s + x, 0) / tasas.length : null;
  const sd = tasas.length ? Math.sqrt(tasas.reduce((s, x) => s + (x - media) ** 2, 0) / tasas.length) : null;
  const mediana = !tasas.length ? null : tasas.length % 2 ? tasas[(tasas.length - 1) / 2] : (tasas[tasas.length / 2 - 1] + tasas[tasas.length / 2]) / 2;
  const horasReloj = bandejas.map(b => String(b[1]).slice(11, 16)).sort();
  // Por producto: la misma secuencia de bandejas con el producto como grupo (igual que "Ver por producto").
  const pesadasProd = bandejas.map(([c, hh, g, , k]) => ({ IdEmpleado: c, Nombre: c, FechaHora: hh, Kilos: g / 1000, EntradaArea: entrada(c, hh), Prod: productoDe(k) }));
  const filasProd = calcularLbHora(pesadasProd, p => ({ key: p.Prod, campos: { Prod: p.Prod } }), pausas).filter(f => f.LbPorHora != null);
  const productos = new Map();
  for (const f of filasProd) {
    const o = productos.get(f.Prod) ?? { lb: 0, horas: 0 };
    o.lb += f.Lb; o.horas += f.Horas;
    productos.set(f.Prod, o);
  }
  const horasProd = [...productos.values()].reduce((s, o) => s + o.horas, 0);
  for (const o of productos.values()) { o.ritmo = o.horas > 0 ? o.lb / o.horas : null; o.parte = horasProd > 0 ? o.horas / horasProd : 0; }
  return {
    personasTotal: filas.length,
    personas: conTiempo.length,
    sinTiempo: filas.length - conTiempo.length,
    bandejas: bandejas.length,
    lb, horas,
    lbSinTiempo: filas.reduce((s, f) => s + f.LbSinTiempo, 0),
    horasPorPersona: conTiempo.length ? horas / conTiempo.length : null,
    ritmo: horas > 0 ? lb / horas : null,
    mediana,
    bajoMeta: tasas.filter(x => Math.round(x * 100) / 100 < META_LBH).length,
    cv: media ? (sd / media) * 100 : null,
    primera: horasReloj[0] ?? null, ultima: horasReloj.at(-1) ?? null,
    productos,
  };
}

/**
 * Lo normal: el día promedio del historial (GET /empanizado/historial: por día y producto, '*' = total;
 * Lb y Horas son libras válidas y horas de calcularLbHora). Con la misma forma que estadisticasDia para
 * que analizar() lo use igual. Día en curso: libras y horas × `frac` = la parte de las libras de un día
 * normal que a esta hora ya está pesada (curva por hora de datos.historico).
 */
function normalDe(hist, av) {
  const tot = (hist ?? []).filter(x => x.Producto === "*" && x.Personas > 0);
  const fechas = new Set(tot.map(x => x.Fecha)), n = fechas.size;
  if (!n) return null;
  const frac = av?.corte && av.normalTotal > 0 && av.normalAcum != null ? Math.min(1, av.normalAcum / av.normalTotal) : 1;
  const suma = (xs, k) => xs.reduce((s, x) => s + x[k], 0);
  const personas = suma(tot, "Personas") / n, horas = (suma(tot, "Horas") / n) * frac, lb = (suma(tot, "Lb") / n) * frac;
  const productos = new Map();
  for (const x of hist) {
    if (x.Producto === "*" || !(x.Horas > 0) || !fechas.has(x.Fecha)) continue;
    const o = productos.get(x.Producto) ?? { lb: 0, horas: 0 };
    o.lb += (x.Lb / n) * frac; o.horas += (x.Horas / n) * frac;
    productos.set(x.Producto, o);
  }
  const horasProd = [...productos.values()].reduce((s, o) => s + o.horas, 0);
  for (const o of productos.values()) { o.ritmo = o.horas > 0 ? o.lb / o.horas : null; o.parte = horasProd > 0 ? o.horas / horasProd : 0; }
  return { dias: n, frac, personas, horas, lb, horasPorPersona: personas ? horas / personas : null, ritmo: horas > 0 ? lb / horas : null, productos };
}

/** `antes` = lo normal (normalDe), `hoy` = el día (estadisticasDia). */
function analizar(antes, hoy) {
  const P0 = antes.personas, H0 = antes.horasPorPersona ?? 0, R0 = antes.ritmo ?? 0;
  const P1 = hoy.personas, H1 = hoy.horasPorPersona ?? 0, R1 = hoy.ritmo ?? 0;
  // Ritmo que habría tenido hoy con la mezcla de productos de hoy pero el ritmo normal de cada producto.
  const ritmoProd = d => { const lb = [...d.productos.values()].reduce((s, o) => s + o.lb, 0), h = [...d.productos.values()].reduce((s, o) => s + o.horas, 0); return h > 0 ? lb / h : 0; };
  const conMezclaHoy = [...hoy.productos].reduce((s, [p, o]) => s + o.parte * (antes.productos.get(p)?.ritmo ?? o.ritmo ?? 0), 0);
  const mezclaR = hoy.productos.size ? conMezclaHoy - ritmoProd(antes) : 0;
  const ef = {
    personas: (P1 - P0) * H0 * R0,
    jornada: P1 * (H1 - H0) * R0,
    mezcla: hoy.horas * mezclaR,
    ritmo: hoy.horas * (R1 - R0 - mezclaR),
  };
  // Productos del día y de lo normal, ordenados por horas de hoy.
  const nombres = [...new Set([...hoy.productos.keys(), ...antes.productos.keys()])]
    .sort((x, y) => (hoy.productos.get(y)?.horas ?? 0) - (hoy.productos.get(x)?.horas ?? 0) || (antes.productos.get(y)?.horas ?? 0) - (antes.productos.get(x)?.horas ?? 0));
  const huboMezcla = nombres.length > 1 || Math.abs(ef.mezcla) >= 1;
  // Sin ningún producto del día en la historia, todo el cambio de ritmo cae en "producto" y el ritmo de la
  // gente no se puede comparar (no es "igual": no se sabe).
  const sinComun = ![...hoy.productos.keys()].some(p => antes.productos.has(p));
  return { ef, huboMezcla, sinComun, productos: nombres, conRitmoNormal: hoy.horas * R0 };
}

// Títulos de cada bloque = lo que pasó ese día (usuario, 2 dic 2026: "no todos los días evaluaremos lo
// mismo"). Cada uno nombra el hallazgo con sus números; si no hubo cambio que contar, lo dice.
const fmtPct = p => `${p >= 0 ? "+" : "−"}${num(Math.abs(p), 0)} %`;
function hallazgos(antes, hoy, a, sinEntrada = null) {
  // 1. Los tres factores: el que más cambió (en %).
  const cambios = [
    ["personas", pctCambio(antes.personas, hoy.personas)],
    ["jornada", pctCambio(antes.horasPorPersona, hoy.horasPorPersona)],
    ["ritmo", pctCambio(antes.ritmo, hoy.ritmo)],
  ].filter(([, p]) => p != null).sort((x, y) => Math.abs(y[1]) - Math.abs(x[1]));
  let factores = "Un día parecido a lo normal en los tres factores";
  const [k, p] = cambios[0] ?? [];
  if (k && Math.abs(p) >= 3) {
    const dP = hoy.personas - antes.personas;
    factores = {
      personas: `Vinieron ${ent(Math.abs(dP))} persona${Math.round(Math.abs(dP)) === 1 ? "" : "s"} ${dP < 0 ? "menos" : "más"} que lo normal (${fmtPct(p)}): fue lo que más se salió`,
      jornada: `La jornada por persona fue ${p < 0 ? "más corta" : "más larga"} que lo normal: ${num(hoy.horasPorPersona, 1)} h contra ${num(antes.horasPorPersona, 1)} (${fmtPct(p)})`,
      ritmo: `El ritmo quedó ${p < 0 ? "abajo" : "arriba"} de lo normal: ${num(hoy.ritmo)} lb/hr contra ${num(antes.ritmo)} (${fmtPct(p)})`,
    }[k];
    // Si el ritmo se salió sobre todo por el producto, se dice cuál producto pesó más de lo normal.
    const dR = (hoy.ritmo ?? 0) - (antes.ritmo ?? 0), dMezcla = hoy.horas > 0 ? a.ef.mezcla / hoy.horas : 0;
    if (k === "ritmo" && a.huboMezcla && dMezcla * dR > 0 && Math.abs(dMezcla) >= Math.abs(dR) * 0.5) {
      const crece = [...hoy.productos].map(([n, o]) => [n, o, o.parte - (antes.productos.get(n)?.parte ?? 0)]).sort((x, y) => y[2] - x[2])[0];
      factores = `El ritmo quedó ${p < 0 ? "abajo" : "arriba"} de lo normal (${num(hoy.ritmo)} contra ${num(antes.ritmo)} lb/hr) por el producto: ${num(crece[1].parte * 100, 0)} % de las horas fue ${crece[0]} (lo normal ${num((antes.productos.get(crece[0])?.parte ?? 0) * 100, 0)} %)`;
    }
  }
  // 2. Escalera: cuánto se separaron las libras de lo normal y qué parte explica la mayoría.
  // Con `sinEntrada` (libras sin entrada al área, neto contra lo normal) la escalera va de todas las
  // libras a todas las libras, igual que "¿Vamos bien?".
  const dif = hoy.lb - antes.lb + (sinEntrada?.neto ?? 0), signo = dif >= 0 ? 1 : -1;
  const nombre = {
    horas: v => (v < 0 ? "menos horas trabajadas" : "más horas trabajadas"),
    mezcla: () => "el cambio de producto",
    ritmo: v => (v < 0 ? "menor ritmo" : "mejor ritmo") + (a.huboMezcla ? " con el mismo producto" : ""),
    sinEntrada: v => `${v < 0 ? "menos" : "más"} libras de gente sin entrada al área`,
  };
  const pasosEsc = { horas: a.ef.personas + a.ef.jornada, mezcla: a.ef.mezcla, ritmo: a.ef.ritmo, ...(sinEntrada ? { sinEntrada: sinEntrada.neto } : {}) };
  const mayor = Object.entries(pasosEsc).filter(([, v]) => v * signo > 0).sort((x, y) => Math.abs(y[1]) - Math.abs(x[1]))[0];
  const escalera = Math.abs(dif) < 1 ? "Las libras quedaron casi iguales a lo normal"
    : `${ent(Math.abs(dif))} lb ${dif < 0 ? "menos" : "más"} que lo normal` + (mayor
      ? `: ${Math.abs(mayor[1]) >= Math.abs(dif) * 0.5 ? "la mayor parte" : "lo que más pesó"} fue ${nombre[mayor[0]](mayor[1])} (${mayor[1] < 0 ? "−" : "+"}${ent(Math.abs(mayor[1]))} lb)` : "");
  return { factores, escalera };
}

function Delta({ a, b, d = 0 }) {
  const p = pctCambio(a, b);
  if (p == null) return null;
  const sube = p >= 0;
  return (
    <span className="inline-block mt-1.5 text-[12px] font-bold px-2 py-0.5 rounded-full tabular-nums"
      style={{ background: sube ? "#dcfce7" : "#fee2e2", color: sube ? "#15803d" : "#b91c1c" }}>
      {sube ? "+" : "−"}{num(Math.abs(p), d)} %
    </span>
  );
}

function Factor({ t, antes, hoy, a, b, principal }) {
  return (
    <div className="flex-1 rounded-xl px-4 py-3 border" style={principal ? { background: "#fff7ed", borderColor: "#fdba74" } : { background: "#fafaf9", borderColor: "#e7e5e4" }}>
      <p className="text-[10px] uppercase tracking-[0.12em] font-bold" style={{ color: principal ? "#b45309" : "#78716c" }}>{t}</p>
      <p className="mt-1 flex items-baseline gap-1.5 tabular-nums">
        <span className="text-[16px] font-semibold text-stone-400">{antes}</span>
        <span className="text-stone-400">→</span>
        <span className="text-[26px] font-black leading-none" style={principal ? { color: "#b45309" } : undefined}>{hoy}</span>
      </p>
      <Delta a={a} b={b} />
    </div>
  );
}

// Escalera: libras del día anterior, cada efecto y las libras del día. Con un solo producto los dos días
// no hay paso de "cambio de producto".
// Personas y jornada van juntas como "horas trabajadas" (usuario, 3 dic 2026: quitar la jornada y
// resaltar lo que se gana o pierde por ritmo); en gris, y el ritmo en color fuerte.
// Último escalón gris "Sin entrada al área" (usuario, 7 dic 2026): libras de gente sin marcaje de entrada
// al área (no tienen horas medibles), neto entre los dos días; así empieza y termina en todas las libras.
function Escalera({ antes, hoy, ef, conMezcla, sinComun, sinEntrada = 0 }) {
  const horas = ef.personas + ef.jornada;
  const pasos = [
    [horas, [horas <= 0 ? "Menos horas" : "Más horas", "trabajadas"], false],
    ...(conMezcla ? [[ef.mezcla, ["Cambio de", "producto"], true]] : []),
    // Sin producto en común el ritmo con el mismo producto no existe: no se dibuja un "+0".
    ...(sinComun ? [] : [[ef.ritmo, conMezcla ? [ef.ritmo >= 0 ? "Mejor ritmo" : "Menor ritmo", "mismo producto"] : [ef.ritmo >= 0 ? "Mejor" : "Menor", "ritmo"], true]]),
    ...(Math.abs(sinEntrada) >= 1 ? [[sinEntrada, ["Sin entrada", "al área"], false]] : []),
  ];
  const W = 520, base = 220, top = 34, x0 = 24, ancho = pasos.length >= 4 ? 56 : conMezcla || pasos.length >= 3 ? 62 : 72;
  const paso = (W - 2 * x0 - ancho) / (pasos.length + 1);
  let corrido = antes;
  const puntos = [antes, hoy];
  let acumulado = antes;
  for (const [v] of pasos) { acumulado += v; puntos.push(acumulado); }
  const max = Math.max(...puntos, 1) * 1.05;
  const Y = v => base - (v / max) * (base - top);
  const n = pasos.length;
  const etiquetas = [["Lo", "normal"], ...pasos.map(([, e]) => e), ["Este", "día"]];
  return (
    <svg viewBox={`0 0 ${W} 262`} width="100%">
      <line x1="16" x2={W - 6} y1={base} y2={base} stroke="#e7e5e4" />
      <rect x={x0} y={Y(antes)} width={ancho} height={base - Y(antes)} rx="4" fill="#a8a29e" />
      <text x={x0 + ancho / 2} y={Y(antes) - 7} textAnchor="middle" fontSize="14" fontWeight="800" fill="#1c1917">{ent(antes)}</text>
      {pasos.map(([v, , esRitmo], i) => {
        const x = x0 + paso * (i + 1), desde = corrido, hasta = corrido + v;
        corrido = hasta;
        const y1 = Y(Math.max(desde, hasta)), alto = Math.max(Math.abs(Y(desde) - Y(hasta)), 2);
        const sube = v >= 0;
        return (
          <g key={i}>
            <line x1={x - paso + ancho} x2={x} y1={Y(desde)} y2={Y(desde)} stroke="#d6d3d1" strokeDasharray="3 3" />
            <rect x={x} y={y1} width={ancho} height={alto} rx="3"
              fill={esRitmo ? (sube ? "#16a34a" : "#dc2626") : "#d6d3d1"} stroke={esRitmo ? (sube ? "#14532d" : "#7f1d1d") : "none"} strokeWidth="1.5" />
            <text x={x + ancho / 2} y={sube ? y1 - 7 : y1 + alto + 16} textAnchor="middle" fontSize={esRitmo ? 16 : 13} fontWeight="800"
              fill={esRitmo ? (sube ? "#15803d" : "#b91c1c") : "#78716c"}>
              {sube ? "+" : "−"}{ent(Math.abs(v))}
            </text>
          </g>
        );
      })}
      <line x1={x0 + paso * n + ancho} x2={x0 + paso * (n + 1)} y1={Y(hoy)} y2={Y(hoy)} stroke="#d6d3d1" strokeDasharray="3 3" />
      <rect x={x0 + paso * (n + 1)} y={Y(hoy)} width={ancho} height={base - Y(hoy)} rx="4" fill={AMBAR} />
      <text x={x0 + paso * (n + 1) + ancho / 2} y={Y(hoy) - 7} textAnchor="middle" fontSize="14" fontWeight="800" fill="#1c1917">{ent(hoy)}</text>
      {etiquetas.map(([l1, l2], i) => (
        <text key={i} x={x0 + paso * i + ancho / 2} y={base + 18} textAnchor="middle" fontSize={conMezcla || pasos.length >= 3 ? 11 : 12} fill="#57534e">
          {l1}<tspan x={x0 + paso * i + ancho / 2} dy="14">{l2}</tspan>
        </text>
      ))}
    </svg>
  );
}

// ── Contra lo normal (paso 2, 2 dic 2026) ────────────────────────────────────────────────────────
// El día contra los últimos 20 días trabajados (resumen guardado, GET /empanizado/historial). El ritmo
// se compara con los días del MISMO producto; lo normal = promedio ± desviación de esos días. Un día
// en curso solo compara el ritmo y la gente bajo meta (personas, horas y libras aún no están completas).
function estadistica(vals) {
  const v = vals.filter(x => x != null && Number.isFinite(x));
  if (!v.length) return null;
  const media = v.reduce((s, x) => s + x, 0) / v.length;
  const sd = Math.sqrt(v.reduce((s, x) => s + (x - media) ** 2, 0) / v.length);
  return { n: v.length, media, sd };
}
const MIN_DIAS = 3; // con menos días de historia no se juzga
function contraLoNormal(hist, hoy, corte) {
  if (!hist) return null;
  const tot = hist.filter(x => x.Producto === "*" && x.Personas > 0);
  const filas = [];
  const fila = (t, v, est, fmt, masEsMejor = true, nota = null) => {
    if (v == null) return;
    let estado = "pocos", z = 0;
    if (est && est.n >= MIN_DIAS) {
      z = est.sd > 1e-9 ? (v - est.media) / est.sd : 0;
      estado = Math.abs(z) < 1 ? "normal" : Math.abs(z) < 2 ? "algo" : "fuera";
    }
    filas.push({ t, v, est, fmt, z, estado, bueno: masEsMejor ? z >= 0 : z <= 0, nota });
  };
  for (const [p, o] of hoy.productos) {
    const dias = hist.filter(x => x.Producto === p && x.Horas > 0);
    fila(`Lb/hr de ${p}`, o.ritmo, estadistica(dias.map(x => x.Lb / x.Horas)), v => num(v));
  }
  fila(`Personas bajo ${META_LBH} lb/hr`, hoy.personas ? hoy.bajoMeta / hoy.personas * 100 : null,
    estadistica(tot.map(x => x.BajoMeta / x.Personas * 100)), v => `${num(v, 0)} %`, false);
  if (!corte) {
    fila("Personas", hoy.personas, estadistica(tot.map(x => x.Personas)), v => ent(v));
    fila("Horas por persona", hoy.horasPorPersona, estadistica(tot.map(x => x.Horas / x.Personas)), v => num(v, 1));
    fila("Libras", hoy.lb, estadistica(tot.map(x => x.Lb)), v => ent(v));
  }
  const raros = filas.filter(f => f.estado === "fuera"), algo = filas.filter(f => f.estado === "algo");
  const dir = f => (f.z >= 0 ? "arriba" : "abajo");
  const titulo = !tot.length ? "Sin historia para comparar todavía"
    : raros.length ? `Fuera de lo normal en: ${raros.map(f => `${f.t.toLowerCase()} (${dir(f)})`).join(", ")}`
    : algo.length ? `Casi normal; se movió: ${algo.map(f => `${f.t.toLowerCase()} (${dir(f)})`).join(", ")}`
    : "Un día normal comparado con los últimos días";
  return { filas, titulo, dias: new Set(tot.map(x => x.Fecha)).size };
}
const ESTADO = {
  normal: { t: "Normal", bg: "#f5f5f4", fg: "#57534e" },
  pocos: { t: "Pocos días", bg: "#f5f5f4", fg: "#a8a29e" },
};

function ContraLoNormal({ hist, hoy, corte }) {
  const c = contraLoNormal(hist, hoy, corte);
  return (
    <div className="mt-3 rounded-2xl border border-stone-200 bg-white px-5 py-4" style={{ breakInside: "avoid" }}>
      <p className="text-[10px] uppercase tracking-[0.12em] font-bold text-stone-400">
        Contra lo normal{c ? ` · últimos ${c.dias} días trabajados` : ""}{corte ? " · día en curso: solo ritmo y gente bajo meta" : ""}
      </p>
      {!c ? <p className="text-[13px] text-stone-500 mt-1">Cargando la historia…</p> : (<>
        <p className="text-[15px] font-extrabold leading-snug">{c.titulo}</p>
        <table className="w-full mt-2 text-[12px] tabular-nums">
          <thead>
            <tr className="text-[10px] uppercase tracking-wider text-stone-500 border-b border-stone-200">
              <th className="text-left font-bold py-1">Parámetro</th><th className="text-right font-bold">Lo normal</th>
              <th className="text-right font-bold">Este día</th><th className="text-right font-bold pr-1">Estado</th>
            </tr>
          </thead>
          <tbody>
            {c.filas.map(f => {
              const e = f.estado === "normal" || f.estado === "pocos" ? ESTADO[f.estado]
                : { t: `${f.estado === "fuera" ? "Fuera de lo normal" : "Algo"} ${f.z >= 0 ? "arriba" : "abajo"}`,
                    bg: f.bueno ? "#dcfce7" : f.estado === "fuera" ? "#fee2e2" : "#fef3c7", fg: f.bueno ? "#15803d" : f.estado === "fuera" ? "#b91c1c" : "#b45309" };
              return (
                <tr key={f.t} className="border-b border-stone-100">
                  <td className="py-1 font-semibold">{f.t}</td>
                  <td className="text-right text-stone-500">{f.est && f.est.n >= MIN_DIAS ? `${f.fmt(f.est.media - f.est.sd)} – ${f.fmt(f.est.media + f.est.sd)}` : "—"}{f.est ? <span className="text-stone-400"> ({f.est.n} d)</span> : null}</td>
                  <td className="text-right font-bold">{f.fmt(f.v)}</td>
                  <td className="text-right pr-1"><span className="inline-block rounded-full px-2 py-0.5 text-[11px] font-bold" style={{ background: e.bg, color: e.fg }}>{e.t}</span></td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className="mt-1 text-[10px] text-stone-400">Lo normal = promedio ± una desviación de los días anteriores (el ritmo, solo los días con ese producto). "Algo": entre 1 y 2 desviaciones; "fuera de lo normal": más de 2. Con menos de {MIN_DIAS} días no se juzga.</p>
      </>)}
    </div>
  );
}


// ── Para decidir: avance, proyección y horas ──────────────────────────────────────────────────────────
const UMBRAL_DIA = 5;              // % del acumulado contra lo normal que ya importa
const UMBRAL_HORA = 10, MIN_LB_HORA = 15; // por hora: % y libras mínimas para marcarla
const aMin = hhmm => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
// Libras de todas las bandejas del destino por hora, hasta `corte` ('HH:MM') si hay.
function librasPorHora(datos, destino, corte = null) {
  const m = new Map();
  for (const [, t, g, d] of datos?.tiempos?.bandejas ?? []) {
    if ((d === "LOCAL" ? "LOCAL" : "EXPORTACION") !== destino) continue;
    const hm = String(t).slice(11, 16);
    if (corte && hm > corte) continue;
    const h = Number(hm.slice(0, 2));
    m.set(h, (m.get(h) ?? 0) + (g / 1000) * LB_POR_KG);
  }
  return m;
}
function calcularAvance(datos, destino, corte) {
  const hoy = librasPorHora(datos, destino);
  // Normal = libras promedio de cada hora en los días del histórico (los días sin esa hora cuentan 0).
  const H = datos?.historico?.dias ? datos.historico : null;
  const normal = new Map();
  for (const [d, h, , , g] of H?.horas ?? []) if ((d === "LOCAL" ? "LOCAL" : "EXPORTACION") === destino) normal.set(h, ((Number(g) || 0) / 1000) * LB_POR_KG / H.dias);
  // Fracción de cada hora ya transcurrida al corte (la hora en curso cuenta proporcional).
  const cM = corte ? aMin(corte) + 1 : null;
  const frac = h => (cM == null ? 1 : Math.max(0, Math.min(1, (cM - h * 60) / 60)));
  const horasTodas = [...new Set([...hoy.keys(), ...normal.keys()])].sort((a, b) => a - b);
  const filas = horasTodas.map(h => {
    const f = frac(h), n = normal.has(h) ? normal.get(h) * f : null;
    const lb = hoy.get(h) ?? 0, dif = n == null ? null : lb - n;
    const fuera = dif != null && Math.abs(dif) >= MIN_LB_HORA && n > 0 && Math.abs(dif / n) * 100 >= UMBRAL_HORA;
    return { h, f, lb, normal: n, dif, fuera, pendiente: f === 0 };
  }).filter(x => !x.pendiente || x.normal);
  const acum = [...hoy.values()].reduce((a, b) => a + b, 0);
  const normalAcum = H ? filas.reduce((t, x) => t + (x.normal ?? 0), 0) : null;
  const normalTotal = H ? [...normal.values()].reduce((a, b) => a + b, 0) : null;
  // Proyección: el día sigue la forma de la curva histórica (lo que va ÷ lo normal a esta hora × total
  // normal). Muy temprano (< 15 % del día normal) no se proyecta.
  const proyeccion = corte && normalAcum && normalTotal && normalAcum >= normalTotal * 0.15 ? (acum / normalAcum) * normalTotal : null;
  return { corte, filas, acum, normalAcum, normalTotal, proyeccion, dias: H?.dias ?? 0, desde: H?.desde, hasta: H?.hasta };
}
const signo = v => `${v >= 0 ? "+" : "−"}${ent(Math.abs(v))}`;
const estadoDe = p => (p == null ? null : p <= -UMBRAL_DIA ? "abajo" : p >= UMBRAL_DIA ? "arriba" : "normal");
const ESTADO_AV = {
  abajo: { t: "Abajo de lo normal", ic: "▼", bg: "#fee2e2", fg: "#b91c1c" },
  arriba: { t: "Arriba de lo normal", ic: "▲", bg: "#dcfce7", fg: "#15803d" },
  normal: { t: "Dentro de lo normal", ic: "●", bg: "#f5f5f4", fg: "#57534e" },
};
function textoAvance(av) {
  const p = av.normalAcum ? pctCambio(av.normalAcum, av.acum) : null;
  const est = estadoDe(p);
  const momento = av.corte ? `a las ${av.corte}` : "al cierre";
  const titulo = est == null ? `${ent(av.acum)} lb ${av.corte ? `a las ${av.corte}` : "en el día"}`
    : est === "normal" ? `Día dentro de lo normal ${momento}`
    : `Vamos ${ent(Math.abs(av.acum - av.normalAcum))} lb ${est === "abajo" ? "abajo" : "arriba"} de lo normal ${momento}`;
  const malas = av.filas.filter(x => x.fuera && x.dif < 0), buenas = av.filas.filter(x => x.fuera && x.dif > 0);
  const hs = xs => xs.map(x => `${x.h}:00`).join(", ");
  const horas = malas.length ? `Se perdió en ${hs(malas)}${buenas.length ? `; se ganó en ${hs(buenas)}` : ""}.`
    : buenas.length ? `Se ganó en ${hs(buenas)}.` : "Ninguna hora se salió de lo normal.";
  return { p, est, titulo, horas };
}
function Avance({ av }) {
  const { p, est, horas } = textoAvance(av);
  const e = ESTADO_AV[est ?? "normal"];
  return (
    <>
      <div className="grid grid-cols-3 gap-3" style={{ breakInside: "avoid" }}>
        {/* 1. ¿Vamos bien? */}
        <div className="col-span-2 rounded-2xl border border-stone-200 bg-white px-5 py-4">
          <p className="text-[10px] uppercase tracking-[0.12em] font-bold text-stone-400">1 · ¿Vamos bien? · libras {av.corte ? `hasta las ${av.corte}` : "del día"}</p>
          <div className="mt-1 flex items-end gap-5 flex-wrap">
            <div>
              <p className="text-[40px] font-black tabular-nums leading-none">{ent(av.acum)} <span className="text-[16px] font-bold text-stone-500">lb</span></p>
              {est && <span className="mt-2 inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[12px] font-bold" style={{ background: e.bg, color: e.fg }}>{e.ic} {e.t}</span>}
            </div>
            <table className="text-[13px] tabular-nums">
              <tbody>
                {av.normalAcum != null && (
                  <tr><td className="pr-3 text-stone-500">Lo normal {av.corte ? "a esta hora" : "del día"} <span className="text-[10px]">({av.dias} días)</span></td>
                    <td className="pr-3 text-right font-semibold">{ent(av.normalAcum)} lb</td>
                    <td className="text-right font-bold" style={{ color: ESTADO_AV[est].fg }}>{signo(av.acum - av.normalAcum)} lb ({fmtPct(p)})</td></tr>
                )}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-[12px] text-stone-600">{horas} {est === "normal" && "Una diferencia menor a ±5 % es variación normal: no hace falta buscarle causa."}</p>
        </div>
        {/* 2. ¿Cómo vamos a cerrar? */}
        <div className="rounded-2xl border border-stone-200 bg-white px-5 py-4">
          <p className="text-[10px] uppercase tracking-[0.12em] font-bold text-stone-400">2 · {av.corte ? "¿Cómo vamos a cerrar?" : "¿Cómo cerró?"}</p>
          {av.corte ? (av.proyeccion != null ? (<>
            <p className="mt-1 text-[12px] text-stone-500">A este paso cerramos en</p>
            <p className="text-[32px] font-black tabular-nums leading-none">≈ {ent(av.proyeccion)} <span className="text-[14px] font-bold text-stone-500">lb</span></p>
            <p className="mt-2 text-[12px] text-stone-600 tabular-nums">Lo normal al cierre: <b>{ent(av.normalTotal)} lb</b></p>
          </>) : <p className="mt-2 text-[13px] text-stone-500">Muy temprano para proyectar (menos del 15 % de un día normal).</p>)
            : (<>
              <p className="mt-1 text-[32px] font-black tabular-nums leading-none">{ent(av.acum)} <span className="text-[14px] font-bold text-stone-500">lb</span></p>
              <p className="mt-2 text-[12px] text-stone-600 tabular-nums">{av.normalTotal != null && <>Lo normal: <b>{ent(av.normalTotal)} lb</b> ({av.dias} días)</>}</p>
            </>)}
        </div>
      </div>
    </>
  );
}

// `antes` = lo normal (normalDe), no otro día.
export function ContenidoAnalisisDia({ fecha, antes, hoy, marca, corte, hist, av }) {
  const a = useMemo(() => analizar(antes, hoy), [antes, hoy]);
  const { titulo } = textoAvance(av);
  // Libras sin entrada al área (todas las libras − las que tienen horas medibles): lo normal a esta hora
  // (curva por hora − libras válidas normales) y el día.
  const sinEntrada = av?.normalAcum != null
    ? { antes: Math.max(av.normalAcum - antes.lb, 0), hoy: Math.max(av.acum - hoy.lb, 0) } : null;
  if (sinEntrada) sinEntrada.neto = sinEntrada.hoy - sinEntrada.antes;
  const h = hallazgos(antes, hoy, a, sinEntrada);
  const dH = etiquetaDia(fecha);
  const queNormal = `promedio de ${antes.dias} días trabajados${corte ? `, llevado a las ${corte}` : ""}`;
  const flecha = (x, y, menorEsMejor = false) => {
    if (x == null || y == null || Math.abs(y - x) < 1e-9) return null;
    const mejor = menorEsMejor ? y < x : y > x;
    return <span style={{ color: mejor ? "#15803d" : "#b91c1c" }}>{mejor ? " ▲" : " ▼"}</span>;
  };
  return (
    <div className="text-stone-900" style={exacto}>
      <div className="flex items-end justify-between gap-4 mb-3">
        <div>
          <p className="text-[10px] uppercase tracking-[0.2em] font-bold" style={{ color: "#b45309" }}>Empanizado · {marca} · análisis del día</p>
          <h1 className="text-[26px] font-black leading-tight">{titulo}</h1>
        </div>
        <div className="flex gap-2 shrink-0 text-[12px] font-semibold">
          <span className="rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-stone-600">Normal · {antes.dias} días</span>
          <span className="rounded-lg px-3 py-1.5 text-white" style={{ background: AMBAR }}>{dH}</span>
        </div>
      </div>

      <Avance av={av} />

      <div className="mt-3 rounded-2xl border border-stone-200 bg-white px-5 py-4" style={{ breakInside: "avoid", breakBefore: "page" }}>
        <p className="text-[10px] uppercase tracking-[0.12em] font-bold text-stone-400">Detalle · los tres factores contra lo normal ({queNormal}) · Libras = Personas × Horas por persona × Lb/hr (solo libras con tiempo medible)</p>
        <p className="text-[15px] font-extrabold">{h.factores}</p>
        <div className="mt-2.5 flex items-stretch gap-2">
          <Factor t="Personas" antes={ent(antes.personas)} hoy={ent(hoy.personas)} a={antes.personas} b={hoy.personas} />
          <span className="self-center text-2xl font-light text-stone-400">×</span>
          <Factor t="Horas por persona" antes={num(antes.horasPorPersona)} hoy={num(hoy.horasPorPersona)} a={antes.horasPorPersona} b={hoy.horasPorPersona} />
          <span className="self-center text-2xl font-light text-stone-400">×</span>
          <Factor t="Lb/hr · eficiencia" antes={num(antes.ritmo)} hoy={num(hoy.ritmo)} a={antes.ritmo} b={hoy.ritmo} principal />
          <span className="self-center text-2xl font-light text-stone-400">=</span>
          <Factor t="Libras" antes={ent(antes.lb)} hoy={ent(hoy.lb)} a={antes.lb} b={hoy.lb} />
        </div>
        {a.huboMezcla && (
          // Cada producto tiene su ritmo: qué se trabajó (parte de las horas) y a qué ritmo.
          <table className="w-full mt-3 text-[12px] tabular-nums">
            <thead>
              <tr className="text-[10px] uppercase tracking-wider text-stone-500 border-b border-stone-200">
                <th className="text-left font-bold py-1">Por producto</th>
                <th className="text-right font-bold">Lb/hr normal</th><th className="text-right font-bold">Lb/hr {dH}</th>
                <th className="text-right font-bold">Horas normal</th><th className="text-right font-bold">Horas {dH}</th>
                <th className="text-right font-bold">Libras {dH}</th>
              </tr>
            </thead>
            <tbody>
              {a.productos.map(p => {
                const o0 = antes.productos.get(p), o1 = hoy.productos.get(p);
                return (
                  <tr key={p} className="border-b border-stone-100">
                    <td className="py-1 font-semibold">{p}</td>
                    <td className="text-right text-stone-500">{o0 ? num(o0.ritmo) : "—"}</td>
                    <td className="text-right font-bold">{o1 ? num(o1.ritmo) : "—"}{o0 && o1 ? flecha(o0.ritmo, o1.ritmo) : null}</td>
                    <td className="text-right text-stone-500">{o0 ? `${num(o0.parte * 100, 0)} %` : "—"}</td>
                    <td className="text-right font-bold">{o1 ? `${num(o1.parte * 100, 0)} %` : "—"}</td>
                    <td className="text-right">{o1 ? ent(o1.lb) : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <ContraLoNormal hist={hist} hoy={hoy} corte={corte} />

      <div className="mt-3 max-w-2xl" style={{ breakBefore: "page" }}>
        <div className="rounded-2xl border border-stone-200 bg-white px-5 py-4" style={{ breakInside: "avoid" }}>
          <p className="text-[10px] uppercase tracking-[0.12em] font-bold text-stone-400">De dónde salen las libras · lo normal → {dH}</p>
          <p className="text-[15px] font-extrabold leading-snug">{h.escalera}</p>
          {(() => {
            // Lo que se ganó o perdió por ritmo = las horas del día × el cambio de Lb/hr (producto + gente).
            const porRitmo = a.ef.mezcla + a.ef.ritmo, gana = porRitmo >= 0;
            const sg = v => `${v >= 0 ? "+" : "−"}${ent(Math.abs(v))} lb`;
            return (
              <div className="mt-2 rounded-xl px-4 py-2.5 flex items-center gap-4 [&>div]:shrink-0" style={{ background: gana ? "#dcfce7" : "#fee2e2" }}>
                <div>
                  <p className="text-[10px] uppercase tracking-[0.12em] font-bold" style={{ color: gana ? "#15803d" : "#b91c1c" }}>Por ritmo {gana ? "se ganaron" : "se perdieron"}</p>
                  <p className="text-[30px] font-black tabular-nums leading-none whitespace-nowrap" style={{ color: gana ? "#15803d" : "#b91c1c" }}>{sg(porRitmo)}</p>
                </div>
                <p className="text-[12px] text-stone-700 leading-snug">
                  {num(hoy.ritmo)} lb/hr contra {num(antes.ritmo)} normal, en las {ent(hoy.horas)} horas del día.
                  {a.sinComun ? " Ningún producto del día tiene historia: todo viene del cambio de producto."
                    : a.huboMezcla ? <> Cambio de producto <b>{sg(a.ef.mezcla)}</b> · ritmo con el mismo producto <b>{sg(a.ef.ritmo)}</b>.</> : null}
                </p>
              </div>
            );
          })()}
          <Escalera antes={sinEntrada ? antes.lb + sinEntrada.antes : antes.lb} hoy={sinEntrada ? hoy.lb + sinEntrada.hoy : hoy.lb}
            ef={a.ef} conMezcla={a.huboMezcla} sinComun={a.sinComun} sinEntrada={sinEntrada?.neto ?? 0} />
          <p className="text-[12px] text-stone-600 leading-snug">
            Con el ritmo normal, las horas del {dH} habrían dado <b>{ent(a.conRitmoNormal)} lb</b>. Se pesaron <b>{ent(hoy.lb)}</b>
            {a.sinComun
              ? <>: todo el cambio de ritmo ({a.ef.mezcla >= 0 ? "+" : "−"}{ent(Math.abs(a.ef.mezcla))} lb) va al cambio de producto, porque ningún producto del día tiene historia para comparar.</>
              : a.huboMezcla
              ? <>: el cambio de producto {a.ef.mezcla >= 0 ? "puso" : "quitó"} <b>{ent(Math.abs(a.ef.mezcla))} lb</b> y el ritmo con el mismo producto {a.ef.ritmo >= 0 ? "puso" : "quitó"} <b>{ent(Math.abs(a.ef.ritmo))} lb</b>.</>
              : <>: el ritmo {a.ef.ritmo >= 0 ? "puso" : "quitó"} <b>{ent(Math.abs(a.ef.ritmo))} lb</b>.</>}
            {sinEntrada && (sinEntrada.antes >= 1 || sinEntrada.hoy >= 1) && (
              <> Aparte, sin entrada al área (sin horas para medir ritmo): <b>{ent(sinEntrada.hoy)} lb</b> el {dH}; lo normal, {ent(sinEntrada.antes)} lb.</>
            )}
          </p>
        </div>
      </div>

    </div>
  );
}

/**
 * Vista previa + impresión. `datos` es la respuesta de /reporte del día (ya cargada en la pantalla, con
 * la curva histórica por hora); lo normal sale del historial guardado (una consulta liviana). Ya no se
 * pide el /reporte del día anterior (7 dic 2026).
 */
export default function AnalisisDiaEmpanizadoModal({ fecha, datos, destino, marca, pedir, productoDe, onCerrar }) {
  const [hist, setHist] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    pedir(`/api/empanizado/historial?fecha=${fecha}&destino=${destino}`).then(d => setHist(d.dias)).catch(e => { setError(e.message); setHist([]); });
  }, [fecha, destino, pedir]);
  const hoy = useMemo(() => estadisticasDia(datos, destino, productoDe), [datos, destino, productoDe]);
  // Día en curso: lo normal se lleva a la misma hora (como "Ver por hora"), si no la jornada sale
  // siempre "más corta" solo porque el día no ha terminado.
  const hoyGT = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Guatemala" });
  const corte = fecha === hoyGT ? hoy?.ultima ?? null : null;

  useEffect(() => {
    const previo = document.title;
    document.title = `Análisis del día ${marca} ${fecha}`;
    return () => { document.title = previo; };
  }, [fecha, marca]);

  const av = useMemo(() => calcularAvance(datos, destino, corte), [datos, destino, corte]);
  const normal = useMemo(() => (hist ? normalDe(hist, av) : null), [hist, av]);
  const listo = hoy && av && normal && hoy.personas > 0 && normal.personas > 0;
  const aviso = error || (hist && !normal ? `Todavía no hay días anteriores de ${marca} (desde el 23 nov) para saber qué es lo normal.`
    : normal && hoy && !listo ? `Sin bandejas con tiempo medible de ${marca} en este día.` : null);
  const contenido = listo && <ContenidoAnalisisDia fecha={fecha} antes={normal} hoy={hoy} marca={marca} corte={corte} hist={hist} av={av} />;

  return (
    <>
      <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4 print:hidden"
        onClick={(e) => { if (e.target === e.currentTarget) onCerrar(); }}>
        <div className="bg-white rounded-2xl shadow-xl w-full max-w-6xl max-h-full min-w-0 flex flex-col">
          <div className="px-6 py-4 border-b flex items-center justify-between shrink-0">
            <h2 className="text-base font-semibold text-gray-800">Análisis del día {marca} — vista previa</h2>
            <div className="flex items-center gap-2">
              <button onClick={() => window.print()} disabled={!listo}
                className="px-4 py-2 rounded-lg text-sm font-semibold bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40 transition">
                Imprimir / PDF
              </button>
              <button onClick={onCerrar} aria-label="Cerrar" className="text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg p-2 text-xl leading-none transition">&times;</button>
            </div>
          </div>
          <div className="px-8 py-6 overflow-auto bg-stone-100">
            {aviso ? <p className="py-10 text-center text-sm text-stone-600">{aviso}</p>
              : !listo ? <div className="flex justify-center py-16"><div className="w-8 h-8 border-4 border-amber-500 border-t-transparent rounded-full animate-spin" /></div>
              : contenido}
          </div>
        </div>
      </div>
      {listo && createPortal(
        <div className="hidden print:block">
          <style>{"@media print { @page { size: letter landscape; margin: 0.8cm; } }"}</style>
          {/* Hojas: 1) para decidir (avance, proyección, horas), 2) factores y contra lo normal, 3) escalera, gente y conclusión. */}
          <div style={{ zoom: 0.9 }}>{contenido}</div>
        </div>,
        document.getElementById("print-root")
      )}
    </>
  );
}
