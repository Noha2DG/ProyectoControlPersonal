import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { calcularLbHora } from "../utils/destajo.js";

// Análisis del día de Empanizado (usuario, 2 dic 2026): explica por qué las libras del día subieron o
// bajaron contra el día anterior trabajado, para imprimir o guardar como PDF.
//
//   Libras = Personas × Horas por persona × Lb/hr
//
// La Lb/hr ponderada es la eficiencia (no depende de cuánta gente vino ni de cuánto duró el día); las
// personas y las horas son asistencia y jornada. El cambio de libras se reparte entre los tres factores
// en cadena (personas con la jornada y el ritmo del día anterior, luego la jornada con el ritmo
// anterior, luego el ritmo), así las tres partes suman exacto la diferencia. Para saber si mejoró la
// gente o solo cambió quién vino, se compara a las MISMAS personas los dos días.
//
// PRODUCTO (usuario, 2 dic 2026): cada producto tiene su propio ritmo (Plano ~4.7 lb/hr, Coco ~6.4), así
// que un día con más Plano baja la Lb/hr sin que nadie trabaje más lento (1 dic: Coco 6.42 → 6.44, pero 63 %
// de las horas fue Plano y el total bajó de 6.42 a 5.36). El efecto del ritmo se parte en dos:
//   cambio de producto       = Σ parte de horas de hoy × ritmo de AYER de ese producto − ritmo de ayer
//   ritmo con mismo producto = lo que queda (cómo se trabajó cada producto)
// Un producto que el día anterior no se hizo toma su propio ritmo de hoy como referencia (no suma al
// ritmo). Y "la misma gente" se compara con el MISMO producto (persona × producto con 5+ bandejas
// los dos días), si no se confunde el producto con la persona.
//
// Todo con el MISMO cálculo de Lb/hora de "Producción por persona" (calcularLbHora de utils/destajo.js):
// libra válida (con tiempo medible) ÷ horas desde la entrada al área del día, sin pausas sin paga. No pide
// nada nuevo al servidor: usa /empanizado/reporte del día y del día anterior trabajado.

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
const EM = { fontStyle: "normal", color: "#fbbf24" }; // lo resaltado de la conclusión

/**
 * Números de un día y un destino a partir de la respuesta de /empanizado/reporte. Con `corte` ('HH:MM')
 * solo cuentan las bandejas pesadas hasta esa hora del reloj (para comparar un día en curso).
 */
const MIN_BANDEJAS = 5; // como "Ver por producto": con menos bandejas la Lb/hora de un producto no se compara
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
    porPersona: new Map(conTiempo.map(f => [f.IdEmpleado, f])),
    productos,
    // persona|producto → fila de Lb/hora, solo con bandejas suficientes para comparar.
    porPersonaProd: new Map(filasProd.filter(f => f.NumPesadas >= MIN_BANDEJAS).map(f => [`${f.IdEmpleado}|${f.Prod}`, f])),
  };
}

/** Ponderada (Lb ÷ Horas) de un grupo de personas en un día. */
function grupo(dia, codigos) {
  const fs = codigos.map(c => dia.porPersona.get(c));
  const lb = fs.reduce((s, f) => s + f.Lb, 0), h = fs.reduce((s, f) => s + f.Horas, 0);
  return { n: codigos.length, lb, ritmo: h > 0 ? lb / h : null };
}

function analizar(antes, hoy) {
  const P0 = antes.personas, H0 = antes.horasPorPersona ?? 0, R0 = antes.ritmo ?? 0;
  const P1 = hoy.personas, H1 = hoy.horasPorPersona ?? 0, R1 = hoy.ritmo ?? 0;
  // Ritmo que habría tenido hoy con la mezcla de productos de hoy pero el ritmo de ayer de cada producto.
  const ritmoProd = d => { const lb = [...d.productos.values()].reduce((s, o) => s + o.lb, 0), h = [...d.productos.values()].reduce((s, o) => s + o.horas, 0); return h > 0 ? lb / h : 0; };
  const conMezclaHoy = [...hoy.productos].reduce((s, [p, o]) => s + o.parte * (antes.productos.get(p)?.ritmo ?? o.ritmo ?? 0), 0);
  const mezclaR = hoy.productos.size ? conMezclaHoy - ritmoProd(antes) : 0;
  const ef = {
    personas: (P1 - P0) * H0 * R0,
    jornada: P1 * (H1 - H0) * R0,
    mezcla: hoy.horas * mezclaR,
    ritmo: hoy.horas * (R1 - R0 - mezclaR),
  };
  const soloAntes = [...antes.porPersona.keys()].filter(c => !hoy.porPersona.has(c));
  const soloHoy = [...hoy.porPersona.keys()].filter(c => !antes.porPersona.has(c));
  // La misma gente con el MISMO producto: por persona, solo los productos que hizo los dos días.
  const pares = new Map();
  for (const [k, f1] of hoy.porPersonaProd) {
    const f0 = antes.porPersonaProd.get(k);
    if (!f0) continue;
    const c = k.slice(0, k.lastIndexOf("|"));
    const x = pares.get(c) ?? { lb0: 0, h0: 0, lb1: 0, h1: 0 };
    x.lb0 += f0.Lb; x.h0 += f0.Horas; x.lb1 += f1.Lb; x.h1 += f1.Horas;
    pares.set(c, x);
  }
  const ps = [...pares.values()];
  const sum = (k) => ps.reduce((s, x) => s + x[k], 0);
  const mismas = {
    n: ps.length,
    antes: sum("h0") > 0 ? sum("lb0") / sum("h0") : null,
    hoy: sum("h1") > 0 ? sum("lb1") / sum("h1") : null,
    mejoraron: ps.filter(x => x.lb1 / x.h1 > x.lb0 / x.h0).length,
    // Qué parte de las horas del día cubre la comparación: con poca cobertura no representa al grupo.
    cobertura: hoy.horas > 0 ? sum("h1") / hoy.horas : 0,
  };
  // Productos de los dos días, ordenados por horas de hoy.
  const nombres = [...new Set([...hoy.productos.keys(), ...antes.productos.keys()])]
    .sort((x, y) => (hoy.productos.get(y)?.horas ?? 0) - (hoy.productos.get(x)?.horas ?? 0) || (antes.productos.get(y)?.horas ?? 0) - (antes.productos.get(x)?.horas ?? 0));
  const huboMezcla = nombres.length > 1 || Math.abs(ef.mezcla) >= 1;
  // Sin ningún producto hecho los dos días, todo el cambio de ritmo cae en "producto" y el ritmo de la
  // gente no se puede comparar (no es "igual": no se sabe).
  const sinComun = ![...hoy.productos.keys()].some(p => antes.productos.has(p));
  return {
    ef, huboMezcla, sinComun, productos: nombres, conRitmoAnterior: hoy.horas * R0, mismas,
    soloAntes: grupo(antes, soloAntes), soloHoy: grupo(hoy, soloHoy),
  };
}

// Título y conclusión en palabras, según hacia dónde se movieron las libras y el ritmo.
function textos(antes, hoy, a) {
  const masLb = hoy.lb >= antes.lb, mejorRitmo = (hoy.ritmo ?? 0) >= (antes.ritmo ?? 0);
  const titulo = masLb ? (mejorRitmo ? "Más libras y mejor ritmo" : "Más libras, pero menor ritmo")
    : (mejorRitmo ? "Menos libras, pero mejor ritmo" : "Menos libras y menor ritmo");
  const nombres = { personas: "asistencia", jornada: "jornada", mezcla: "producto", ritmo: "ritmo" };
  const signo = masLb ? 1 : -1;
  const umbral = Math.max(antes.lb * 0.01, 1); // menos del 1 % de las libras no se cuenta como causa
  const causas = Object.entries(a.ef).filter(([, v]) => v * signo >= umbral).sort((x, y) => Math.abs(y[1]) - Math.abs(x[1])).map(([k]) => nombres[k]);
  const enLista = xs => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} y ${xs.at(-1)}`);
  // Cómo se trabajó por hora, ya sin el efecto del producto.
  const conProducto = a.huboMezcla ? "Con el mismo producto, por hora" : "Por hora";
  const r = a.ef.ritmo;
  const porHora = a.sinComun ? "No hubo producto en común con el día anterior: el ritmo de la gente no se puede comparar."
    : Math.abs(r) < umbral ? `${conProducto} se trabajó igual.` : r > 0 ? `${conProducto} se trabajó mejor.` : `${conProducto} se trabajó más lento.`;
  let conclusion;
  if (!causas.length) conclusion = <>Las libras casi no cambiaron. {porHora}</>;
  else if (causas.length === 1) {
    conclusion = <>{masLb ? "La subida" : "La baja"} de libras fue de <em style={EM}>{causas[0]}</em>. {porHora}</>;
  } else {
    // Se nombra primero la causa que más pesó.
    conclusion = <>{masLb ? "La subida" : "La baja"} de libras fue sobre todo de <em style={EM}>{causas[0]}</em>, y también de <em style={EM}>{enLista(causas.slice(1))}</em>. {porHora}</>;
  }
  return { titulo, conclusion };
}

// Títulos de cada bloque = lo que pasó ese día (usuario, 2 dic 2026: "no todos los días evaluaremos lo
// mismo"). Cada uno nombra el hallazgo con sus números; si no hubo cambio que contar, lo dice.
const fmtPct = p => `${p >= 0 ? "+" : "−"}${num(Math.abs(p), 0)} %`;
function hallazgos(antes, hoy, a) {
  // 1. Los tres factores: el que más cambió (en %).
  const cambios = [
    ["personas", pctCambio(antes.personas, hoy.personas)],
    ["jornada", pctCambio(antes.horasPorPersona, hoy.horasPorPersona)],
    ["ritmo", pctCambio(antes.ritmo, hoy.ritmo)],
  ].filter(([, p]) => p != null).sort((x, y) => Math.abs(y[1]) - Math.abs(x[1]));
  let factores = "Un día parecido al anterior en los tres factores";
  const [k, p] = cambios[0] ?? [];
  if (k && Math.abs(p) >= 3) {
    const dP = hoy.personas - antes.personas;
    factores = {
      personas: `Vinieron ${ent(Math.abs(dP))} persona${Math.abs(dP) === 1 ? "" : "s"} ${dP < 0 ? "menos" : "más"} (${fmtPct(p)}): fue lo que más cambió`,
      jornada: `La jornada por persona fue ${p < 0 ? "más corta" : "más larga"}: ${num(antes.horasPorPersona, 1)} → ${num(hoy.horasPorPersona, 1)} h (${fmtPct(p)})`,
      ritmo: `El ritmo ${p < 0 ? "bajó" : "subió"} de ${num(antes.ritmo)} a ${num(hoy.ritmo)} lb/hr (${fmtPct(p)}): fue lo que más cambió`,
    }[k];
    // Si el ritmo cambió sobre todo por el producto, se dice cuál producto entró o creció.
    const dR = (hoy.ritmo ?? 0) - (antes.ritmo ?? 0), dMezcla = hoy.horas > 0 ? a.ef.mezcla / hoy.horas : 0;
    if (k === "ritmo" && a.huboMezcla && dMezcla * dR > 0 && Math.abs(dMezcla) >= Math.abs(dR) * 0.5) {
      const crece = [...hoy.productos].map(([n, o]) => [n, o, o.parte - (antes.productos.get(n)?.parte ?? 0)]).sort((x, y) => y[2] - x[2])[0];
      factores = `El ritmo ${p < 0 ? "bajó" : "subió"} de ${num(antes.ritmo)} a ${num(hoy.ritmo)} lb/hr por el producto: ${num(crece[1].parte * 100, 0)} % de las horas fue ${crece[0]} (${num(crece[1].ritmo)} lb/hr)`;
    }
  }
  // 2. Escalera: cuánto cambiaron las libras y qué parte explica la mayoría.
  const dif = hoy.lb - antes.lb, signo = dif >= 0 ? 1 : -1;
  const nombre = {
    personas: v => (v < 0 ? "menos personas" : "más personas"),
    jornada: v => (v < 0 ? "jornada más corta" : "jornada más larga"),
    mezcla: () => "el cambio de producto",
    ritmo: v => (v < 0 ? "menor ritmo" : "mejor ritmo") + (a.huboMezcla ? " con el mismo producto" : ""),
  };
  const mayor = Object.entries(a.ef).filter(([, v]) => v * signo > 0).sort((x, y) => Math.abs(y[1]) - Math.abs(x[1]))[0];
  const escalera = Math.abs(dif) < 1 ? "Las libras quedaron casi iguales"
    : `${ent(Math.abs(dif))} lb ${dif < 0 ? "menos" : "más"}` + (mayor
      ? `: ${Math.abs(mayor[1]) >= Math.abs(dif) * 0.5 ? "la mayor parte" : "lo que más pesó"} fue ${nombre[mayor[0]](mayor[1])} (${mayor[1] < 0 ? "−" : "+"}${ent(Math.abs(mayor[1]))} lb)` : "");
  // 3. La gente: ¿cambió el ritmo de las mismas personas (con el mismo producto) o cambió quién vino?
  const m = a.mismas, dM = (m.hoy ?? 0) - (m.antes ?? 0), dTot = (hoy.ritmo ?? 0) - (antes.ritmo ?? 0);
  const conProd = a.huboMezcla ? " con el mismo producto" : "";
  // Con menos de la mitad de las horas del día comparables, el grupo es una muestra chica: se dice así.
  const chica = m.n > 0 && m.cobertura < 0.5;
  const gente = chica
    ? `Solo ${m.n} de ${hoy.personas} personas hicieron el mismo producto los dos días (${num(m.cobertura * 100, 0)} % de las horas): no representa al grupo`
    : !m.n ? (a.huboMezcla ? "Nadie hizo el mismo producto los dos días: no se puede comparar a la misma gente"
      : "Nadie repitió del día anterior: no se puede comparar a la misma gente")
    : dM <= -0.15 ? `La misma gente${conProd} trabajó más lento: ${m.n - m.mejoraron} de ${m.n} bajaron`
    : dM >= 0.15 ? `La misma gente${conProd} trabajó mejor: ${m.mejoraron} de ${m.n} mejoraron`
    : Math.abs(dTot) >= 0.15 ? `La misma gente${conProd} rindió igual: el cambio vino ${a.huboMezcla && Math.abs(a.ef.mezcla) > Math.abs(a.ef.ritmo) ? "del producto" : "de quién vino"}`
    : `La misma gente${conProd} rindió igual que el día anterior`;
  // 4. Qué tan parejo: cuánta gente quedó bajo la meta.
  const b0 = antes.personas ? antes.bajoMeta / antes.personas : 0, b1 = hoy.personas ? hoy.bajoMeta / hoy.personas : 0;
  const parejo = b1 - b0 >= 0.03 ? `Más gente bajo ${META_LBH} lb/hr: ${hoy.bajoMeta} de ${hoy.personas} (antes ${antes.bajoMeta} de ${antes.personas})`
    : b0 - b1 >= 0.03 ? `Menos gente bajo ${META_LBH} lb/hr: ${hoy.bajoMeta} de ${hoy.personas} (antes ${antes.bajoMeta} de ${antes.personas})`
    : `Igual de parejo: ${hoy.bajoMeta} de ${hoy.personas} bajo ${META_LBH} lb/hr`;
  // Con otro producto la meta de 4 lb/hr no pesa igual (Plano va más lento que Coco): se avisa.
  const parejoNota = a.huboMezcla ? " (incluye el cambio de producto)" : "";
  return { factores, escalera, gente, parejo: parejo + parejoNota };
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
function Escalera({ antes, hoy, ef, conMezcla, sinComun }) {
  const pasos = [
    [ef.personas, [ef.personas <= 0 ? "Menos" : "Más", "personas"]],
    [ef.jornada, ["Jornada", ef.jornada <= 0 ? "más corta" : "más larga"]],
    ...(conMezcla ? [[ef.mezcla, ["Cambio de", "producto"]]] : []),
    // Sin producto en común el ritmo con el mismo producto no existe: no se dibuja un "+0".
    ...(sinComun ? [] : [[ef.ritmo, conMezcla ? [ef.ritmo >= 0 ? "Mejor ritmo" : "Menor ritmo", "mismo producto"] : [ef.ritmo >= 0 ? "Mejor" : "Menor", "ritmo"]]]),
  ];
  const W = 520, base = 220, top = 34, x0 = 24, ancho = conMezcla ? 62 : 72;
  const paso = (W - 2 * x0 - ancho) / (pasos.length + 1);
  let corrido = antes;
  const puntos = [antes, hoy];
  let acumulado = antes;
  for (const [v] of pasos) { acumulado += v; puntos.push(acumulado); }
  const max = Math.max(...puntos, 1) * 1.05;
  const Y = v => base - (v / max) * (base - top);
  const n = pasos.length;
  const etiquetas = [["Día", "anterior"], ...pasos.map(([, e]) => e), ["Este", "día"]];
  return (
    <svg viewBox={`0 0 ${W} 262`} width="100%">
      <line x1="16" x2={W - 6} y1={base} y2={base} stroke="#e7e5e4" />
      <rect x={x0} y={Y(antes)} width={ancho} height={base - Y(antes)} rx="4" fill="#a8a29e" />
      <text x={x0 + ancho / 2} y={Y(antes) - 7} textAnchor="middle" fontSize="14" fontWeight="800" fill="#1c1917">{ent(antes)}</text>
      {pasos.map(([v], i) => {
        const x = x0 + paso * (i + 1), desde = corrido, hasta = corrido + v;
        corrido = hasta;
        const y1 = Y(Math.max(desde, hasta)), alto = Math.max(Math.abs(Y(desde) - Y(hasta)), 2);
        const sube = v >= 0;
        return (
          <g key={i}>
            <line x1={x - paso + ancho} x2={x} y1={Y(desde)} y2={Y(desde)} stroke="#d6d3d1" strokeDasharray="3 3" />
            <rect x={x} y={y1} width={ancho} height={alto} rx="3" fill={sube ? "#22c55e" : i === 0 ? "#ef4444" : "#f87171"} />
            <text x={x + ancho / 2} y={sube ? y1 - 7 : y1 + alto + 16} textAnchor="middle" fontSize="14" fontWeight="800" fill={sube ? "#15803d" : "#b91c1c"}>
              {sube ? "+" : "−"}{ent(Math.abs(v))}
            </text>
          </g>
        );
      })}
      <line x1={x0 + paso * n + ancho} x2={x0 + paso * (n + 1)} y1={Y(hoy)} y2={Y(hoy)} stroke="#d6d3d1" strokeDasharray="3 3" />
      <rect x={x0 + paso * (n + 1)} y={Y(hoy)} width={ancho} height={base - Y(hoy)} rx="4" fill={AMBAR} />
      <text x={x0 + paso * (n + 1) + ancho / 2} y={Y(hoy) - 7} textAnchor="middle" fontSize="14" fontWeight="800" fill="#1c1917">{ent(hoy)}</text>
      {etiquetas.map(([l1, l2], i) => (
        <text key={i} x={x0 + paso * i + ancho / 2} y={base + 18} textAnchor="middle" fontSize={conMezcla ? 11 : 12} fill="#57534e">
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

export function ContenidoAnalisisDia({ fecha, fechaAntes, antes, hoy, marca, corte, hist }) {
  const a = useMemo(() => analizar(antes, hoy), [antes, hoy]);
  const { titulo, conclusion } = textos(antes, hoy, a);
  const h = hallazgos(antes, hoy, a);
  const dA = etiquetaDia(fechaAntes), dH = etiquetaDia(fecha);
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
          <p className="text-[12px] text-stone-600">Libras = Personas × Horas por persona × Lb/hr. Así se ve qué movió el resultado del día.</p>
        </div>
        <div className="flex gap-2 shrink-0 text-[12px] font-semibold">
          <span className="rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-stone-600">{dA}</span>
          <span className="rounded-lg px-3 py-1.5 text-white" style={{ background: AMBAR }}>{dH}</span>
        </div>
      </div>

      <div className="rounded-2xl border border-stone-200 bg-white px-5 py-4" style={{ breakInside: "avoid" }}>
        <p className="text-[10px] uppercase tracking-[0.12em] font-bold text-stone-400">Los tres factores del día</p>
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
                <th className="text-right font-bold">Lb/hr {dA}</th><th className="text-right font-bold">Lb/hr {dH}</th>
                <th className="text-right font-bold">Horas {dA}</th><th className="text-right font-bold">Horas {dH}</th>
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

      <div className="mt-3 grid grid-cols-2 gap-3" style={{ breakBefore: "page" }}>
        <div className="rounded-2xl border border-stone-200 bg-white px-5 py-4" style={{ breakInside: "avoid" }}>
          <p className="text-[10px] uppercase tracking-[0.12em] font-bold text-stone-400">De dónde salen las libras · {dA} → {dH}</p>
          <p className="text-[15px] font-extrabold leading-snug">{h.escalera}</p>
          <Escalera antes={antes.lb} hoy={hoy.lb} ef={a.ef} conMezcla={a.huboMezcla} sinComun={a.sinComun} />
          <p className="text-[12px] text-stone-600 leading-snug">
            Con el ritmo del {dA}, las horas del {dH} habrían dado <b>{ent(a.conRitmoAnterior)} lb</b>. Se pesaron <b>{ent(hoy.lb)}</b>
            {a.sinComun
              ? <>: todo el cambio de ritmo ({a.ef.mezcla >= 0 ? "+" : "−"}{ent(Math.abs(a.ef.mezcla))} lb) va al cambio de producto, porque no hubo producto en común para comparar.</>
              : a.huboMezcla
              ? <>: el cambio de producto {a.ef.mezcla >= 0 ? "puso" : "quitó"} <b>{ent(Math.abs(a.ef.mezcla))} lb</b> y el ritmo con el mismo producto {a.ef.ritmo >= 0 ? "puso" : "quitó"} <b>{ent(Math.abs(a.ef.ritmo))} lb</b>.</>
              : <>: el ritmo {a.ef.ritmo >= 0 ? "puso" : "quitó"} <b>{ent(Math.abs(a.ef.ritmo))} lb</b>.</>}
          </p>
        </div>

        <div className="rounded-2xl border border-stone-200 bg-white px-5 py-4" style={{ breakInside: "avoid" }}>
          <p className="text-[10px] uppercase tracking-[0.12em] font-bold text-stone-400">¿Mejoró la gente o cambió quién vino?</p>
          <p className="text-[15px] font-extrabold leading-snug">{h.gente}</p>
          <div className="mt-2.5 grid grid-cols-3 gap-2">
            <div className="rounded-xl border px-3 py-2" style={{ background: "#fff7ed", borderColor: "#fdba74" }}>
              <p className="text-[11px] text-stone-500 font-semibold">{a.mismas.n ? `Las mismas ${a.mismas.n} de ${hoy.personas} personas${a.huboMezcla ? ", mismo producto" : ""}` : "La misma gente"}</p>
              {a.mismas.n ? <p className="text-[19px] font-black tabular-nums leading-tight">{num(a.mismas.antes)} <span className="text-[12px] text-stone-400">→</span> {num(a.mismas.hoy)}</p>
                : <p className="text-[13px] font-bold text-stone-500 mt-1">{a.sinComun ? "Sin producto en común" : "Nadie repitió"}</p>}
              {a.mismas.n > 0 && (
                <p className="text-[11px] font-semibold" style={{ color: a.mismas.mejoraron * 2 >= a.mismas.n ? "#15803d" : "#b91c1c" }}>
                  {a.mismas.mejoraron} de {a.mismas.n} mejoraron
                </p>
              )}
              {a.mismas.n > 0 && (
                <p className="text-[10px] text-stone-500">{num(a.mismas.cobertura * 100, 0)} % de las horas del día{a.mismas.cobertura < 0.5 ? " · muestra chica" : ""}</p>
              )}
            </div>
            <div className="rounded-xl border border-stone-200 bg-stone-50 px-3 py-2">
              <p className="text-[11px] text-stone-500 font-semibold">{a.soloAntes.n} no trabajaron el {dH}</p>
              <p className="text-[19px] font-black tabular-nums leading-tight">{num(a.soloAntes.ritmo)} <span className="text-[12px] text-stone-500 font-semibold">el {dA}</span></p>
              <p className="text-[11px] text-stone-500">{a.soloAntes.ritmo == null ? "—" : a.soloAntes.ritmo < (antes.ritmo ?? 0) - 0.3 ? "más lentos que el promedio" : a.soloAntes.ritmo > (antes.ritmo ?? 0) + 0.3 ? "más rápidos que el promedio" : "cerca del promedio"}</p>
            </div>
            <div className="rounded-xl border border-stone-200 bg-stone-50 px-3 py-2">
              <p className="text-[11px] text-stone-500 font-semibold">{a.soloHoy.n ? `${a.soloHoy.n} nuevas el ${dH}` : `Nuevas el ${dH}`}</p>
              {a.soloHoy.n ? (<>
                <p className="text-[19px] font-black tabular-nums leading-tight">{num(a.soloHoy.ritmo)}</p>
                <p className="text-[11px] text-stone-500">{ent(a.soloHoy.lb)} lb de {ent(hoy.lb)}</p>
              </>) : <p className="text-[13px] font-bold text-stone-500 mt-1">Ninguna</p>}
            </div>
          </div>
          <p className="mt-3 text-[13px] font-bold">{h.parejo}</p>
          <table className="w-full mt-1 text-[13px] tabular-nums">
            <thead>
              <tr className="text-[10px] uppercase tracking-wider text-stone-500 border-b border-stone-200">
                <th className="text-left font-bold py-1">Qué tan parejo</th><th className="text-right font-bold">{dA}</th><th className="text-right font-bold">{dH}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-stone-100"><td className="py-1.5">Mediana (lb/hr)</td><td className="text-right">{num(antes.mediana)}</td><td className="text-right font-bold">{num(hoy.mediana)}{flecha(antes.mediana, hoy.mediana)}</td></tr>
              <tr className="border-b border-stone-100"><td className="py-1.5">Personas bajo {META_LBH} lb/hr</td><td className="text-right">{antes.bajoMeta} de {antes.personas}</td>
                <td className="text-right font-bold">{hoy.bajoMeta} de {hoy.personas}{flecha(antes.personas ? antes.bajoMeta / antes.personas : null, hoy.personas ? hoy.bajoMeta / hoy.personas : null, true)}</td></tr>
              <tr><td className="py-1.5">Variación entre personas</td><td className="text-right">{num(antes.cv, 0)} %</td><td className="text-right font-bold">{num(hoy.cv, 0)} %{flecha(antes.cv, hoy.cv, true)}</td></tr>
            </tbody>
          </table>
        </div>
      </div>

      <div className="mt-3 rounded-2xl px-5 py-4 grid gap-5 text-white" style={{ background: "#1c1917", gridTemplateColumns: "1.2fr 1fr", breakInside: "avoid" }}>
        <p className="text-[17px] font-black leading-snug">{conclusion}</p>
        <ul className="text-[12px] leading-relaxed text-stone-300 space-y-0.5">
          <li><b className="text-white">Eficiencia:</b> Lb/hr ponderada, no depende de cuánta gente vino.</li>
          <li><b className="text-white">Mejora real:</b> Lb/hr de las mismas personas{a.huboMezcla ? " con el mismo producto" : ""} entre días.</li>
          <li><b className="text-white">Explicar las libras:</b> personas × horas × ritmo{a.huboMezcla ? ", y el ritmo separado por producto" : ""}.</li>
          <li><b className="text-white">Qué tan parejo:</b> mediana y cuántos bajo {META_LBH} lb/hr.</li>
        </ul>
      </div>

      <p className="mt-2 text-[10px] text-stone-500 leading-snug">
        Libras con tiempo medible (mismo cálculo que Producción por persona); personas = las que tienen tiempo medible.
        {[[dA, antes], [dH, hoy]].filter(([, d]) => d.sinTiempo > 0).map(([e, d]) => ` El ${e}, ${d.sinTiempo} persona(s) sin entrada al área (${ent(d.lbSinTiempo)} lb fuera).`).join("")}
        {" "}{dA}: de {antes.primera ?? "—"} a {antes.ultima ?? "—"}; {dH}: de {hoy.primera ?? "—"} a {hoy.ultima ?? "—"}. Solo {marca}.
        {corte && <b className="text-stone-700"> Día en curso: el {dA} se cuenta solo hasta las {corte}, la misma hora que la última bandeja del {dH}.</b>}
        {" "}Impreso {new Date().toLocaleString("es-GT", { dateStyle: "short", timeStyle: "short" })}
      </p>
    </div>
  );
}

/**
 * Vista previa + impresión. `datos` es la respuesta de /reporte del día (ya cargada en la pantalla);
 * el día anterior trabajado (datos.anterior.fecha) se pide aquí con `pedir`.
 */
export default function AnalisisDiaEmpanizadoModal({ fecha, datos, destino, marca, pedir, productoDe, onCerrar }) {
  const fechaAntes = datos?.anterior?.fecha ?? null;
  const [datosAntes, setDatosAntes] = useState(null);
  const [error, setError] = useState("");
  const [hist, setHist] = useState(null);
  useEffect(() => {
    pedir(`/api/empanizado/historial?fecha=${fecha}&destino=${destino}`).then(d => setHist(d.dias)).catch(() => setHist([]));
  }, [fecha, destino, pedir]);
  useEffect(() => {
    if (!fechaAntes) return;
    pedir(`/api/empanizado/reporte?desde=${fechaAntes}&hasta=${fechaAntes}`).then(setDatosAntes).catch(e => setError(e.message));
  }, [fechaAntes, pedir]);
  const hoy = useMemo(() => estadisticasDia(datos, destino, productoDe), [datos, destino, productoDe]);
  // Día en curso: comparar contra el día anterior hasta la misma hora (como "Ver por hora"), si no la
  // jornada sale siempre "más corta" solo porque el día no ha terminado.
  const hoyGT = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Guatemala" });
  const corte = fecha === hoyGT ? hoy?.ultima ?? null : null;
  const antes = useMemo(() => (datosAntes ? estadisticasDia(datosAntes, destino, productoDe, corte) : null), [datosAntes, destino, productoDe, corte]);

  useEffect(() => {
    const previo = document.title;
    document.title = `Análisis del día ${marca} ${fecha}`;
    return () => { document.title = previo; };
  }, [fecha, marca]);

  const listo = hoy && antes && hoy.personas > 0 && antes.personas > 0;
  const aviso = !fechaAntes ? "No hay un día anterior trabajado (hasta 14 días atrás) para comparar."
    : error || (antes && !listo ? `Sin bandejas con tiempo medible de ${marca} en uno de los dos días.` : null);
  const contenido = listo && <ContenidoAnalisisDia fecha={fecha} fechaAntes={fechaAntes} antes={antes} hoy={hoy} marca={marca} corte={corte} hist={hist} />;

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
          {/* Dos hojas: 1) factores y contra lo normal, 2) escalera, gente y conclusión (salto antes de la grilla). */}
          <div style={{ zoom: 0.9 }}>{contenido}</div>
        </div>,
        document.getElementById("print-root")
      )}
    </>
  );
}
