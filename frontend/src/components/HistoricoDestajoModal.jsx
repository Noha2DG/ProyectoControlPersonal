import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { authHeader } from "../context/AuthContext.jsx";
import { LB_POR_KG, AREAS_DESTAJO } from "../utils/destajo.js";

// Análisis histórico de Destajo (usuario, 24 dic 2026): el mismo de Empanizado (HistoricoEmpanizadoModal),
// con estas diferencias:
//   - ÁREA (Descabezado, Pelado y Devenado…) en vez de destino: cada área es un trabajo aparte y nunca se
//     suman entre sí, igual que exportación y venta local en Empanizado.
//   - MESA de pelado en vez de banda (sin posición). Solo con el permiso mesas.reporte; sin mesa = "Sin mesa".
//   - PESADAS en vez de bandejas. SIN META (usuario: "sin meta"): sin línea de meta ni rojo/verde.
//   - Sin pasada del mouse (pantallas táctiles): nada de title.
//
// DATOS: GET /api/reportes/destajo-historico (backend/src/lib/historicoDestajo.ts): por día × área ×
// persona × producto, las pesadas, los gramos, las libras válidas y las horas de calcularLbHora agrupando
// por área+día+talla+producto: el MISMO cálculo de Lb/Hora y de Producción por persona. Días cerrados
// (hasta ayer).
//
//   Libras          todas las pesadas (gramos → libras)
//   Lb/hora         libras válidas ÷ horas (ponderada: no es el promedio de las personas)
//   Personas/día    personas que pesaron, promedio de los días trabajados
//   Horas/persona   horas medidas ÷ personas con tiempo medible
//
// SEMANAS: los días trabajados del rango se parten en dos mitades; cada número dice cómo cambió de una a
// otra. Menos de ±3 % es "se mantuvo".

const MIN_DIAS = 3;          // con menos días la Lb/hora de la persona es poco confiable (gris, sin puesto)
const UMBRAL = 3;            // % de cambio desde el que se dice "subió" o "bajó"
// El TOTAL (toda el área, todos los productos, o la persona en su detalle) va en tinta pizarra, gruesa:
// es "el conjunto", no una categoría más. Antes era el ámbar de Empanizado y se confundía con los
// colores (usuario, 18 dic 2026: "entre los colores confunde, todo se ve anaranjado"). Los colores quedan
// solo para lo que se compara: bandas y productos. La tendencia va en ámbar #d97706, gruesa y punteada (en gris no se veía, 18 dic).
// Tema propio de Destajo (usuario, 24 dic 2026: "otro tema para que sea diferente al del empanizado"):
// el azul de Destajo en la misma proporción 60-30-10 que Empanizado (blanco / menta / verde). 60 % blanco
// (fondo, gráficas y tablas), 30 % celeste #bfdbfe (encabezado #dbeafe, tarjetas secundarias, bordes,
// fila marcada), 10 % azul marino #1e3a8a (filtro activo, rango elegido, tarjeta principal). Chispa ámbar
// #fbbf24 (cifra de la tarjeta principal, raya bajo el encabezado, chip del día) en vez del amarillo.
// Nada morado (el usuario no lo quiere). El total de las gráficas sigue en tinta casi negra.
const VERDE = "#1e3a8a", MENTA = "#bfdbfe", FONDO = "#ffffff", TINTA = "#1c1917", AMARILLO = "#fbbf24";
const TOTAL = TINTA;
// Mesas: paleta de Empanizado (validada (dataviz validate_palette, 17 dic 2026: CVD y visión normal PASS; dos
// colores con poco contraste sobre blanco, por eso van con su nombre al lado y la tabla por día). El color
// sigue al código de la banda en el catálogo, no al puesto.
// Los cuatro tonos profundos (validados 18 dic 2026: todo PASS, contraste ≥ 3:1; sobre blanco, más aún).
// Destajo tiene hasta 15 mesas: después de los cuatro tonos validados siguen otros profundos; cada mesa
// va con su nombre al lado, así que el color no es lo único que la distingue.
// Sin morados (el usuario no los quiere).
const COLOR_BANDAS = ["#1f6fd1", "#00876c", "#ea580c", "#c2457a", "#b45309", "#0e7490", "#4d7c0f", "#475569", "#be123c", "#1e3a8a", "#047857", "#7c2d12", "#65a30d", "#0369a1", "#a16207"];
const SIN = "—";             // persona sin mesa ese día (Pinchado, reprocesos, o sin asignar)

const num = (n, d = 2) => (n == null || !Number.isFinite(n) ? "—" : Number(n).toLocaleString("es-GT", { minimumFractionDigits: d, maximumFractionDigits: d }));
const ent = n => num(n, 0);
const cambio = (a, b) => (a != null && b != null && a > 0 ? (b / a - 1) * 100 : null);
const pct = n => (n == null ? "—" : `${n > 0 ? "+" : ""}${num(n, 1)} %`);
const DIAS = ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"];
const partes = iso => iso.split("-").map(Number);
const diaSemana = iso => { const [a, m, d] = partes(iso); return DIAS[new Date(a, m - 1, d).getDay()]; };
const corta = iso => { const [, m, d] = partes(iso); return `${String(d).padStart(2, "0")}/${String(m).padStart(2, "0")}`; };
const etiqueta = iso => `${diaSemana(iso)} ${corta(iso)}`;
const sumarDias = (iso, n) => { const [a, m, d] = partes(iso); return new Date(Date.UTC(a, m - 1, d + n)).toISOString().slice(0, 10); };
const hoyGT = () => new Date().toLocaleDateString("sv-SE", { timeZone: "America/Guatemala" });
const titulo = s => String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase().replace(/(^|\s)\p{L}/gu, c => c.toUpperCase());
const sinTildes = s => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const rangoTxt = dias => (dias.length ? (dias.length === 1 ? etiqueta(dias[0]) : `${corta(dias[0])} – ${corta(dias[dias.length - 1])}`) : "—");
// Sin meta: el ritmo va en tinta, sin rojo ni verde.
const colorLbh = v => (v == null ? "text-stone-500" : "text-stone-900");
// "CULTIVO PELADO P&D T-OFF" → "Pelado P&D T-OFF": todo es cultivo.
// Las palabras de 4 letras o más van en minúscula; las siglas (BF, P&D, T-OFF, PPV) se quedan.
const nombreProducto = p => String(p ?? "").replace(/^CULTIVO\s+/i, "").replace(/\b(\p{L})(\p{L}{3,})\b/gu, (_, a, b) => a + b.toLowerCase());
const COLOR_PRODUCTOS = ["#0f766e", "#ea580c", "#2563eb", "#b45309", "#be185d", "#15803d", "#0369a1", "#9f1239"];
async function pedir(url) {
  const res = await fetch(url, { headers: authHeader() });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(d.error || "No se pudo cargar el análisis");
  return d;
}

function agrupar(filas, llave) {
  const m = new Map();
  for (const r of filas) { const k = llave(r); (m.get(k) ?? m.set(k, []).get(k)).push(r); }
  return m;
}

/** Suma un conjunto de renglones del resumen (una persona por día y producto). */
function sumar(filas) {
  let b = 0, g = 0, lb = 0, h = 0, pd = 0, conTiempo = 0;
  const dias = new Set(), personas = new Set();
  for (const r of filas) {
    b += r.b; g += r.g; lb += r.lb; h += r.h; pd++;
    if (r.h > 0) conTiempo++;
    dias.add(r.f); personas.add(r.c);
  }
  const n = dias.size, libras = (g / 1000) * LB_POR_KG;
  return {
    Bandejas: b, Libras: libras, LbValida: lb, Horas: h, Dias: n, Personas: personas.size,
    LbHora: h > 0 ? lb / h : null,
    PersonasDia: n ? pd / n : null,
    HorasPersona: conTiempo ? h / conTiempo : null,
    LibrasDia: n ? libras / n : null,
  };
}

/** Recta de mínimos cuadrados sobre los días (índice), para la tendencia. */
function tendencia(vals) {
  const pts = vals.map((v, i) => [i, v]).filter(([, v]) => v != null && Number.isFinite(v));
  if (pts.length < 3) return null;
  const n = pts.length, mx = pts.reduce((s, [x]) => s + x, 0) / n, my = pts.reduce((s, [, y]) => s + y, 0) / n;
  let sxy = 0, sxx = 0;
  for (const [x, y] of pts) { sxy += (x - mx) * (y - my); sxx += (x - mx) ** 2; }
  const m = sxx ? sxy / sxx : 0, b = my - m * mx;
  return { i0: pts[0][0], i1: pts[n - 1][0], desde: b + m * pts[0][0], hasta: b + m * pts[n - 1][0], media: my };
}

// ── Piezas ──────────────────────────────────────────────────────────────────────────────────────
/** Cambio de A a B con flecha: verde si mejora, rojo si empeora, gris si se mantuvo (±3 %). */
function Cambio({ a, b, inverso = false, chico = false, neutro = false }) {
  const c = cambio(a, b);
  if (c == null) return <span className="text-stone-500">—</span>;
  const igual = Math.abs(c) < UMBRAL;
  const bueno = inverso ? c < 0 : c > 0;
  const cls = igual || neutro ? "text-stone-600" : bueno ? "text-emerald-700" : "text-red-700";
  return (
    <span className={`${cls} ${chico ? "text-xs" : "text-sm"} font-semibold tabular-nums whitespace-nowrap`}>
      {igual ? "●" : c > 0 ? "▲" : "▼"} {pct(c)}
    </span>
  );
}

function Tarjeta({ t, v, u, a, b, d = 2, principal = false, inverso = false, neutro = false, pie = null }) {
  const fmt = x => num(x, d);
  return (
    <div className={`rounded-xl px-3 py-2 shadow-sm min-w-[9.5rem] flex-1 ${principal ? "" : "bg-[#bfdbfe]/55 text-stone-900"}`} style={principal ? { background: VERDE, color: MENTA } : undefined}>
      <div className={`text-[10px] uppercase tracking-wider font-semibold ${principal ? "text-white/80" : "text-stone-600"}`}>{t}</div>
      <div className="text-2xl font-extrabold tabular-nums leading-tight" style={principal ? { color: AMARILLO } : undefined}>{fmt(v)}{u && <span className={`ml-1 text-xs font-semibold ${principal ? "text-white/80" : "text-stone-500"}`}>{u}</span>}</div>
      <div className={`mt-0.5 flex items-center gap-2 text-xs tabular-nums ${principal ? "text-white" : "text-stone-600"}`}>
        <span>{pie ?? `${fmt(a)} → ${fmt(b)}`}</span>
        {principal
          ? <span className="font-bold">{(() => { const c = cambio(a, b); return c == null ? "" : `${Math.abs(c) < UMBRAL ? "●" : c > 0 ? "▲" : "▼"} ${pct(c)}`; })()}</span>
          : <Cambio a={a} b={b} inverso={inverso} neutro={neutro} chico />}
      </div>
    </div>
  );
}

function Seccion({ t, sub, derecha, children }) {
  return (
    <section className="bg-white rounded-xl ring-2 ring-[#3b82f6] shadow-[0_0_14px_2px_rgba(59,130,246,0.45)] p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2 mb-2">
        <div>
          <h3 className="text-sm font-bold text-stone-800">{t}</h3>
          {sub && <p className="text-xs text-stone-600">{sub}</p>}
        </div>
        {derecha}
      </div>
      {children}
    </section>
  );
}

function Segmentos({ opciones, valor, onCambio, etiqueta: aria }) {
  return (
    <div className="inline-flex flex-wrap rounded-lg border border-[#1e3a8a]/25 p-0.5 text-sm" role="group" aria-label={aria}>
      {opciones.map(([v, t, color]) => (
        <button key={v} onClick={() => onCambio(v)} aria-pressed={valor === v}
          className={`px-2.5 py-1 rounded-md font-semibold transition inline-flex items-center gap-1.5 ${valor === v ? "bg-[#1e3a8a] text-white" : "text-stone-900/85 hover:bg-[#1e3a8a]/10"}`}>
          {color && <span className="w-2 h-2 rounded-full" style={{ background: color }} />}{t}
        </button>
      ))}
    </div>
  );
}

// ── Gráfica por día ─────────────────────────────────────────────────────────────────────────────
function useAncho(min = 260) {
  const ref = useRef(null);
  const [ancho, setAncho] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const ro = new ResizeObserver(([e]) => setAncho(Math.max(min, Math.floor(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, [min]);
  return [ref, ancho];
}

function escala(min, max, n = 4) {
  if (!(max > min)) max = min + 1;
  const paso0 = (max - min) / n, mag = 10 ** Math.floor(Math.log10(paso0)), f = paso0 / mag;
  const paso = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag;
  const lo = Math.floor(min / paso) * paso, hi = Math.ceil(max / paso) * paso;
  const ticks = [];
  for (let v = lo; v <= hi + paso / 2; v += paso) ticks.push(Math.round(v * 1e6) / 1e6);
  return { lo, hi, ticks };
}

// El color de una línea oscurecido ~40 % hacia negro: para escribir números con ese tono sobre blanco.
const oscuro = hex => {
  const n = parseInt(String(hex).slice(1), 16), f = 0.6;
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => Math.round(v * f));
  return `rgb(${c.join(",")})`;
};

const barraPath = (x, y0, y1, w, r = 4) => {
  const h = Math.max(0, y0 - y1), rr = Math.min(r, h, w / 2);
  return `M${x - w / 2},${y0} V${y1 + rr} Q${x - w / 2},${y1} ${x - w / 2 + rr},${y1} H${x + w / 2 - rr} Q${x + w / 2},${y1} ${x + w / 2},${y1 + rr} V${y0} Z`;
};

/**
 * Una medida por día. tipo "barra" (cantidades, desde cero) o "linea" (ritmos). Varias series: leyenda
 * arriba y el nombre al final de cada línea. Cada valor va escrito (pantallas táctiles: sin pasada del mouse).
 */
function Grafica({ dias, series, formato = num, meta = null, alto = 190, tipo = "linea", hover, setHover,
                   seleccionado, onDia, corte, periodos, conTendencia = false, detalle, fondo = null }) {
  const [ref, ancho] = useAncho();
  const n = dias.length;
  const multi = series.length > 1;
  const W = ancho || 600, H = alto;
  const padL = 46, padR = multi ? 92 : conTendencia ? 70 : 14, padT = 32, padB = 26;
  const paso = n ? (W - padL - padR) / n : 0;
  const cx = i => padL + paso * (i + 0.5);
  const tend = conTendencia ? tendencia(dias.map(d => series[0]?.valores[d] ?? null)) : null;
  const vals = series.flatMap(s => dias.map(d => s.valores[d])).filter(v => v != null && Number.isFinite(v));
  const extra = [...(meta != null ? [meta] : []), ...(tend ? [tend.desde, tend.hasta] : [])];
  if (!vals.length) {
    return <div ref={ref} className="h-24 flex items-center justify-center text-sm text-stone-500">Sin datos con este filtro</div>;
  }
  const maxV = Math.max(...vals, ...extra), minV = Math.min(...vals, ...extra);
  const base = tipo === "barra" ? 0 : Math.max(0, minV - (maxV - minV) * 0.25);
  const { lo, hi, ticks } = escala(base, maxV + (maxV - base) * 0.06);
  const y = v => padT + (H - padT - padB) * (1 - (v - lo) / (hi - lo || 1));
  const cadaX = paso < 24 ? 2 : 1;
  const xCorte = corte > 0 && corte < n ? padL + paso * corte : null;
  // El nombre "tendencia" se aparta del de la meta si quedan encimados.
  let yTend = tend ? y(tend.hasta) : 0;
  if (tend && meta != null && Math.abs(yTend - y(meta)) < 12) yTend = y(meta) + (yTend <= y(meta) ? -12 : 12);

  // Nombres al final de las líneas, separados para que no se encimen.
  const finales = multi ? series.map(s => {
    let i = n - 1;
    while (i >= 0 && s.valores[dias[i]] == null) i--;
    return i < 0 ? null : { s, i, y: y(s.valores[dias[i]]) };
  }).filter(Boolean).sort((a, b) => a.y - b.y) : [];
  for (let k = 1; k < finales.length; k++) if (finales[k].y - finales[k - 1].y < 13) finales[k].y = finales[k - 1].y + 13;

  const tramos = s => {
    let d = "", abierto = false;
    dias.forEach((dia, i) => {
      const v = s.valores[dia];
      if (v == null) { abierto = false; return; }
      d += `${abierto ? "L" : "M"}${cx(i).toFixed(1)},${y(v).toFixed(1)} `;
      abierto = true;
    });
    return d;
  };
  // Pantallas táctiles (usuario, 18 dic 2026): sin recuadro al pasar el mouse; cada punto y barra lleva su
  // número siempre visible. Con varias líneas, los números de un mismo día se apartan para no encimarse y
  // van en un tono oscuro del color de su línea (los claros no se leen sobre blanco).
  const h = null;
  const etiquetas = [];
  dias.forEach((d, i) => {
    const pts = series.filter(x => x.valores[d] != null && Number.isFinite(x.valores[d]))
      .map(x => ({ s: x, py: y(x.valores[d]), v: x.valores[d] })).sort((a, b) => a.py - b.py);
    pts.forEach((pt, k) => {
      pt.ly = pt.py - (tipo === "barra" ? 5 : 8);
      if (k > 0 && pt.ly - pts[k - 1].ly < 11) pt.ly = pts[k - 1].ly + 11;
      etiquetas.push({ ...pt, i, d });
    });
  });
  const letra = paso < 34 ? 8.5 : multi ? 9.5 : 10;

  return (
    <div ref={ref} className="relative select-none">
      {fondo?.leyenda?.length > 1 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mb-1 text-[11px] text-stone-500">
          <span>Fondo:</span>
          {fondo.leyenda.map(p => (
            <span key={p.nombre} className="inline-flex items-center gap-1">
              <span className="inline-block w-3 h-3 rounded-sm ring-1 ring-black/5" style={{ background: p.color, opacity: 0.35 }} />{nombreProducto(p.nombre)}
            </span>
          ))}
        </div>
      )}
      {multi && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 mb-1 text-xs text-stone-600">
          {series.map(s => (
            <span key={s.key} className="inline-flex items-center gap-1.5">
              <span className="inline-block w-4 rounded-full" style={{ height: s.grueso ? 3 : 2, background: s.color }} />{s.nombre}
            </span>
          ))}
        </div>
      )}
      {ancho > 0 && (
        <svg width={W} height={H} className="block" role="img" aria-label={series.map(s => s.nombre).join(", ")}>
          {/* Fondo por producto (usuario, 19 dic 2026): tinte muy suave del producto que se trabajó ese día;
              un día con dos productos se parte a lo ancho según sus libras. */}
          {fondo?.dias && dias.map((d, i) => {
            let x0 = padL + paso * i;
            return (fondo.dias[d] ?? []).map(({ nombre, color, parte }) => {
              const w = paso * parte, x = x0; x0 += w;
              return <rect key={`${d}${nombre}`} x={x} y={padT} width={w} height={H - padT - padB} fill={color} opacity="0.09" />;
            });
          })}
          {seleccionado && dias.includes(seleccionado) && (
            <rect x={padL + paso * dias.indexOf(seleccionado)} y={padT} width={paso} height={H - padT - padB} fill="#fef3c7" />
          )}
          {ticks.map(t => (
            <g key={t}>
              <line x1={padL} x2={W - padR} y1={y(t)} y2={y(t)} stroke="#e5e7eb" />
              <text x={padL - 6} y={y(t) + 3} textAnchor="end" fontSize="10" fill="#57534e">{formato(t, t >= 100 ? 0 : 1)}</text>
            </g>
          ))}
          {xCorte != null && (
            <g>
              <line x1={xCorte} x2={xCorte} y1={padT - 12} y2={H - padB} stroke="#9ca3af" strokeDasharray="3 3" />
              {periodos && <>
                <text x={xCorte - 6} y={padT - 6} textAnchor="end" fontSize="10" fill="#57534e">{periodos[0]}</text>
                <text x={xCorte + 6} y={padT - 6} fontSize="10" fill="#57534e">{periodos[1]}</text>
              </>}
            </g>
          )}
          {dias.map((d, i) => (i % cadaX === 0 || i === n - 1) && (
            <text key={d} x={cx(i)} y={H - 8} textAnchor="middle" fontSize="10" fill={d === seleccionado ? TINTA : "#57534e"} fontWeight={d === seleccionado ? 700 : 400}>
              {paso >= 62 ? etiqueta(d) : paso >= 36 ? `${diaSemana(d)} ${corta(d).slice(0, 2)}` : corta(d).slice(0, 2)}
            </text>
          ))}
          {meta != null && meta >= lo && meta <= hi && (
            <g>
              <line x1={padL} x2={W - padR} y1={y(meta)} y2={y(meta)} stroke="#9ca3af" strokeDasharray="5 4" strokeWidth="1.5" />
              <text x={W - padR + 4} y={y(meta) + 3} fontSize="10" fill="#57534e">meta {num(meta, 0)}</text>
            </g>
          )}
          {tipo === "barra" && series.map(s => dias.map((d, i) => {
            const v = s.valores[d];
            if (v == null) return null;
            const w = Math.min(paso * 0.6, 26);
            return <path key={`${s.key}${d}`} d={barraPath(cx(i), y(lo), y(v), w)} fill={s.color} opacity={h == null || h === i ? 1 : 0.55} />;
          }))}
          {tend && (
            <g>
              <line x1={cx(tend.i0)} x2={cx(tend.i1)} y1={y(tend.desde)} y2={y(tend.hasta)} stroke="#d97706" strokeWidth="2.5" strokeDasharray="8 4" strokeLinecap="round" />
              <line x1={cx(tend.i1)} x2={W - padR + 2} y1={y(tend.hasta)} y2={y(tend.hasta)} stroke="#d97706" strokeWidth="1.5" strokeDasharray="2 3" />
              <text x={W - padR + 5} y={yTend + 3} fontSize="10" fontWeight="700" fill="#92400e">tendencia</text>
            </g>
          )}
          {tipo === "linea" && series.map(s => (
            <g key={s.key}>
              <path d={tramos(s)} fill="none" stroke={s.color} strokeWidth={s.grueso ? 2.5 : 2} strokeDasharray={s.punteada ? "5 4" : undefined} strokeLinejoin="round" strokeLinecap="round" />
              {dias.map((d, i) => s.valores[d] != null && (
                <circle key={d} cx={cx(i)} cy={y(s.valores[d])} r={h === i ? 5 : 3.5} fill={s.color} stroke={FONDO} strokeWidth="2" />
              ))}
            </g>
          ))}
          {finales.map(({ s, i, y: yy }) => (
            <g key={s.key}>
              <polyline points={`${cx(i) + 7},${y(s.valores[dias[i]])} ${W - padR + 2},${yy}`} fill="none" stroke="#d1d5db" strokeWidth="1" strokeDasharray="2 2" />
              <line x1={W - padR + 3} x2={W - padR + 11} y1={yy} y2={yy} stroke={s.color} strokeWidth="2.5" strokeLinecap="round" />
              <text x={W - padR + 15} y={yy + 3.5} fontSize="11" fill="#44403c">{s.corto ?? s.nombre}</text>
            </g>
          ))}
          {etiquetas.map(({ s: x, i, ly, v, d }) => (
            <text key={`e${x.key}${d}`} x={cx(i)} y={ly} textAnchor="middle" fontSize={letra} fontWeight="600"
              fill={multi ? oscuro(x.color) : "#44403c"} stroke={FONDO} strokeWidth="3" paintOrder="stroke" className="tabular-nums">
              {formato(v)}
            </text>
          ))}
          {dias.map((d, i) => (
            <rect key={d} x={padL + paso * i} y={padT - 4} width={paso} height={H - padT - padB + 4} fill="transparent"
              className={onDia ? "cursor-pointer" : undefined}
              onClick={() => onDia?.(d)} />
          ))}
        </svg>
      )}
    </div>
  );
}

// ── Detalle de una persona ──────────────────────────────────────────────────────────────────────
function DetallePersona({ p, ctx, onCerrar }) {
  const { filas, dias, setA, setB, periodos, destino, producto, nombreBanda, colorBanda, ritmoBanda, destinos } = ctx;
  const [hover, setHover] = useState(null);
  const mias = useMemo(() => filas.filter(r => r.c === p.Codigo), [filas, p.Codigo]);
  const base = useMemo(() => mias.filter(r => r.d === destino && (producto === "*" ? r.p === "*" : r.p === producto)), [mias, destino, producto]);
  const porDia = useMemo(() => new Map(base.map(r => [r.f, r])), [base]);
  const t = sumar(base), A = sumar(base.filter(r => setA.has(r.f))), B = sumar(base.filter(r => setB.has(r.f)));
  const banda = p.Banda;
  const lbhDia = Object.fromEntries(dias.map(d => { const r = porDia.get(d); return [d, r && r.h > 0 ? r.lb / r.h : null]; }));
  const lbDia = Object.fromEntries(dias.map(d => { const r = porDia.get(d); return [d, r ? (r.g / 1000) * LB_POR_KG : null]; }));
  const deBanda = banda !== SIN ? ritmoBanda(banda) : null;

  const series = [{ key: "p", nombre: p.Corto, corto: p.Corto.split(" ")[0], color: TOTAL, valores: lbhDia, grueso: true }];
  if (deBanda) series.push({ key: "b", nombre: `Promedio ${nombreBanda(banda)}`, corto: nombreBanda(banda), color: colorBanda(banda), valores: deBanda.porDia, punteada: true });

  return (
    <div className="fixed inset-0 z-[70] flex justify-end bg-black/30" onClick={e => { if (e.target === e.currentTarget) onCerrar(); }}>
      <div className="w-full max-w-3xl h-full overflow-y-auto bg-white shadow-2xl" role="dialog" aria-label={`Estadística de ${p.Nombre}`}>
        <div className="sticky top-0 z-20 bg-[#dbeafe] border-b-4 border-[#fbbf24] px-5 py-3 flex items-start justify-between gap-3">
          <div>
            <div className="text-lg font-black text-stone-900 leading-tight">{p.Nombre}</div>
            <div className="text-xs text-stone-900/60">{p.Codigo} · {nombreBanda(banda)} · {destinos[destino]?.titulo}{producto !== "*" ? ` · ${nombreProducto(producto)}` : ""}</div>
          </div>
          <button onClick={onCerrar} aria-label="Cerrar" className="text-stone-900/60 hover:text-stone-900 hover:bg-[#1e3a8a]/10 rounded-lg p-2 text-xl leading-none">&times;</button>
        </div>
        <div className="p-5 space-y-4">
          <div className="flex flex-wrap gap-2">
            <Tarjeta t="Lb/hora" v={t.LbHora} a={A.LbHora} b={B.LbHora} principal />
            <Tarjeta t="Libras por día" v={t.LibrasDia} d={0} a={A.LibrasDia} b={B.LibrasDia} u="lb" />
            <Tarjeta t="Horas por día" v={t.HorasPersona} d={1} a={A.HorasPersona} b={B.HorasPersona} u="h" />
            <Tarjeta t="Días" v={t.Dias} d={0} a={A.Dias} b={B.Dias} neutro />
          </div>
          <div className="grid grid-cols-2 gap-2 text-sm">
            {[
              ["Libras", `${ent(t.Libras)} lb`], ["Pesadas", ent(t.Bandejas)],
            ].map(([k, v]) => (
              <div key={k} className="bg-[#bfdbfe]/40 rounded-lg px-3 py-2">
                <div className="text-[10px] uppercase tracking-wider text-stone-600 font-semibold">{k}</div>
                <div className="font-bold text-stone-800 tabular-nums">{v}</div>
              </div>
            ))}
          </div>
          <Seccion t="Ritmo por día" sub={`Lb/hora de ${p.Corto}${deBanda ? ` contra el promedio de ${nombreBanda(banda)}` : ""}.`}>
            <Grafica dias={dias} series={series} hover={hover} setHover={setHover} corte={setA.size} periodos={periodos} />
          </Seccion>
          <Seccion t="Libras por día">
            <Grafica dias={dias} series={[{ key: "lb", nombre: "Libras", color: TOTAL, valores: lbDia }]} tipo="barra" formato={(v, d = 0) => num(v, d)} hover={hover} setHover={setHover} corte={setA.size} periodos={periodos} />
          </Seccion>
        </div>
      </div>
    </div>
  );
}

// ── Pantalla ────────────────────────────────────────────────────────────────────────────────────
const COLUMNAS = [
  ["Nombre", "Persona", "left"], ["Banda", "Mesa", "left"], ["Dias", "Días", "right"], ["Bandejas", "Pesadas", "right"],
  ["Libras", "Libras", "right"], ["LibrasDia", "Lb/día", "right"], ["LbHora", "Lb/hora", "right"],
  ["LbHoraA", "Sem. 1", "right"], ["LbHoraB", "Sem. 2", "right"],   // "Cambio" y "vs banda" quitadas (usuario, 18 dic 2026)
];

export default function HistoricoDestajoModal({ onCerrar }) {
  const ayer = sumarDias(hoyGT(), -1);
  const [desde, setDesde] = useState(sumarDias(ayer, -13));
  const [hasta, setHasta] = useState(ayer);
  const [datos, setDatos] = useState(null);
  const [error, setError] = useState("");
  const [cargando, setCargando] = useState(false);
  const [areaElegida, setDestino] = useState("DS"); // el área (Pelado y Devenado casi siempre)
  const [banda, setBanda] = useState("*");
  const [producto, setProducto] = useState("*");
  const [dia, setDia] = useState(null);
  const [hover, setHover] = useState(null);
  // Solo ritmo por mesa, como en Empanizado ("Por banda").
  const vista = "banda";
  const [persona, setPersona] = useState(null);
  const [buscar, setBuscar] = useState("");
  const [orden, setOrden] = useState({ col: "LbHora", dir: -1 });

  const cargar = useCallback(() => {
    if (desde > hasta) { setError("La fecha inicial es posterior a la final"); return; }
    setCargando(true); setError("");
    pedir(`/api/reportes/destajo-historico?desde=${desde}&hasta=${hasta}`)
      .then(d => { setDatos(d); setDia(null); setPersona(null); })
      .catch(e => setError(e.message))
      .finally(() => setCargando(false));
  }, [desde, hasta]);
  useEffect(() => { cargar(); }, [cargar]);

  // Escape cierra primero el detalle de la persona y luego la pantalla; el fondo no se desplaza.
  useEffect(() => {
    const tecla = e => { if (e.key === "Escape") { if (persona) setPersona(null); else onCerrar(); } };
    window.addEventListener("keydown", tecla);
    return () => window.removeEventListener("keydown", tecla);
  }, [persona, onCerrar]);
  useEffect(() => { const prev = document.body.style.overflow; document.body.style.overflow = "hidden"; return () => { document.body.style.overflow = prev; }; }, []);

  // [fecha, área, persona, producto, pesadas, gramos, lb válidas, horas, mesa, primera, última]: el área va
  // en "d" y las pesadas en "b" para usar las mismas sumas que Empanizado (destino y bandejas).
  const filas = useMemo(() => (datos?.filas ?? []).map(([f, d, c, p, b, g, lb, h, m, i, u]) => ({ f, d, c, p, b, g, lb, h, m, pos: null, i, u })), [datos]);
  // Las áreas que tuvieron pesadas en el rango, en el orden de AREAS_DESTAJO.
  const destinos = useMemo(() => {
    const hay = new Set(filas.map(r => r.d));
    return Object.fromEntries(AREAS_DESTAJO.filter(a => hay.has(a.codigo)).map(a => [a.codigo, { titulo: a.etiqueta }]));
  }, [filas]);
  // Si el área elegida no trabajó en el rango, se ve Pelado y Devenado o la primera que sí trabajó.
  const destino = destinos[areaElegida] ? areaElegida : destinos.DS ? "DS" : (Object.keys(destinos)[0] ?? areaElegida);
  // La banda y la posición de la persona ese día salen de su renglón '*' (el total del día).
  const puesto = useMemo(() => {
    const m = new Map();
    for (const r of filas) if (r.p === "*") m.set(`${r.f}|${r.d}|${r.c}`, { m: r.m, pos: r.pos });
    return m;
  }, [filas]);
  const bandaDe = useCallback(r => puesto.get(`${r.f}|${r.d}|${r.c}`)?.m ?? SIN, [puesto]);
  const mesas = datos?.mesas ?? [];
  const nombreBanda = useCallback(c => (c === SIN ? "Sin mesa" : titulo(mesas.find(m => m.Codigo === c)?.Nombre ?? c)), [mesas]);
  const colorBanda = useCallback(c => { const i = mesas.findIndex(m => m.Codigo === c); return COLOR_BANDAS[i] ?? "#9ca3af"; }, [mesas]);

  const deDestino = useMemo(() => filas.filter(r => r.d === destino), [filas, destino]);
  const dias = useMemo(() => [...new Set(deDestino.map(r => r.f))].sort(), [deDestino]);
  const corte = Math.ceil(dias.length / 2);
  const setA = useMemo(() => new Set(dias.slice(0, corte)), [dias, corte]);
  const setB = useMemo(() => new Set(dias.slice(corte)), [dias, corte]);
  const periodos = [rangoTxt(dias.slice(0, corte)), rangoTxt(dias.slice(corte))];
  // Hasta 2 semanas son "semana 1 y 2"; con más días, las dos mitades del rango.
  const nombres = dias.length <= 14 ? ["Semana 1", "Semana 2"] : ["1.ª mitad", "2.ª mitad"];

  const bandasHay = useMemo(() => {
    const hay = new Set(deDestino.filter(r => r.p === "*").map(r => r.m ?? SIN));
    return [...mesas.map(m => m.Codigo).filter(c => hay.has(c)), ...(hay.has(SIN) ? [SIN] : [])];
  }, [deDestino, mesas]);
  // Productos de mayor a menor libras en el área (el color sigue ese orden).
  const productosHay = useMemo(() => {
    const lb = new Map();
    for (const r of deDestino) if (r.p !== "*") lb.set(r.p, (lb.get(r.p) ?? 0) + r.g);
    return [...lb].sort((a, b) => b[1] - a[1]).map(([p]) => p);
  }, [deDestino]);
  const ordenarProductos = useCallback(lista => [...lista].sort((a, b) => {
    const ia = productosHay.indexOf(a), ib = productosHay.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || String(a).localeCompare(String(b));
  }), [productosHay]);
  const colorProducto = useCallback((p, i) => COLOR_PRODUCTOS[(productosHay.indexOf(p) >= 0 ? productosHay.indexOf(p) : i) % COLOR_PRODUCTOS.length], [productosHay]);
  useEffect(() => { if (banda !== "*" && datos && !bandasHay.includes(banda)) setBanda("*"); }, [bandasHay, banda, datos]);
  useEffect(() => { if (producto !== "*" && datos && !productosHay.includes(producto)) setProducto("*"); }, [productosHay, producto, datos]);

  const elegir = useCallback(({ bd = banda, pr = producto, di = null, base = deDestino } = {}) =>
    base.filter(r => (pr === "*" ? r.p === "*" : r.p === pr) && (bd === "*" || bandaDe(r) === bd) && (!di || r.f === di)),
  [banda, producto, deDestino, bandaDe]);

  const sel = useMemo(() => elegir(), [elegir]);
  const tot = useMemo(() => sumar(sel), [sel]);
  const A = useMemo(() => sumar(sel.filter(r => setA.has(r.f))), [sel, setA]);
  const B = useMemo(() => sumar(sel.filter(r => setB.has(r.f))), [sel, setB]);
  const porDia = useMemo(() => new Map([...agrupar(sel, r => r.f)].map(([d, rs]) => [d, sumar(rs)])), [sel]);
  const diaT = dia ? porDia.get(dia) ?? null : null;
  const serieDia = campo => Object.fromEntries(dias.map(d => [d, porDia.get(d)?.[campo] ?? null]));

  // Por banda (sin el filtro de banda) y por producto (sin el filtro de producto).
  const bandas = useMemo(() => [...agrupar(elegir({ bd: "*" }), bandaDe)].map(([codigo, rs]) => ({
    codigo, nombre: nombreBanda(codigo), color: colorBanda(codigo), t: sumar(rs), tDia: dia ? sumar(rs.filter(r => r.f === dia)) : null,
    A: sumar(rs.filter(r => setA.has(r.f))), B: sumar(rs.filter(r => setB.has(r.f))),
    porDia: Object.fromEntries([...agrupar(rs, r => r.f)].map(([d, x]) => [d, sumar(x).LbHora])),
  })).sort((x, y) => bandasHay.indexOf(x.codigo) - bandasHay.indexOf(y.codigo)), [elegir, bandaDe, nombreBanda, colorBanda, setA, setB, bandasHay, dia]);
  const productos = useMemo(() => {
    const rs = deDestino.filter(r => r.p !== "*" && (banda === "*" || bandaDe(r) === banda));
    const totA = sumar(rs.filter(r => setA.has(r.f))).Libras, totB = sumar(rs.filter(r => setB.has(r.f))).Libras, totT = sumar(rs).Libras;
    const totD = dia ? sumar(rs.filter(r => r.f === dia)).Libras : 0;
    return ordenarProductos([...new Set(rs.map(r => r.p))]).map((pr, i) => {
      const x = rs.filter(r => r.p === pr), a = sumar(x.filter(r => setA.has(r.f))), b = sumar(x.filter(r => setB.has(r.f))), t = sumar(x);
      const tDia = dia ? sumar(x.filter(r => r.f === dia)) : null;
      return { nombre: pr, color: colorProducto(pr, i), t, tDia, parteDia: tDia && totD ? (tDia.Libras / totD) * 100 : null, A: a, B: b, parte: totT ? (t.Libras / totT) * 100 : null,
        parteA: totA ? (a.Libras / totA) * 100 : 0, parteB: totB ? (b.Libras / totB) * 100 : 0,
        porDia: Object.fromEntries([...agrupar(x, r => r.f)].map(([d, y]) => [d, sumar(y).LbHora])) };
    });
  }, [deDestino, banda, bandaDe, setA, setB, colorProducto, dia, ordenarProductos]);
  // Qué producto se trabajó cada día (libras del destino y banda elegidos), para el fondo de las gráficas.
  // Un producto con menos del 10 % del día no se pinta: el día queda del producto principal.
  const fondo = useMemo(() => {
    const rs = deDestino.filter(r => r.p !== "*" && (banda === "*" || bandaDe(r) === banda));
    const orden = ordenarProductos([...new Set(rs.map(r => r.p))]);
    const color = Object.fromEntries(orden.map((p, i) => [p, colorProducto(p, i)]));
    const diasF = {};
    for (const [d, x] of agrupar(rs, r => r.f)) {
      const lb = [...agrupar(x, r => r.p)].map(([p, y]) => ({ nombre: p, lb: sumar(y).Libras || 0 }));
      const tot = lb.reduce((a, b) => a + b.lb, 0);
      const vale = lb.filter(z => tot && z.lb / tot >= 0.1);
      const tv = vale.reduce((a, b) => a + b.lb, 0);
      diasF[d] = vale.sort((a, b) => orden.indexOf(a.nombre) - orden.indexOf(b.nombre))
        .map(z => ({ nombre: z.nombre, color: color[z.nombre], parte: z.lb / tv }));
    }
    const usados = new Set(Object.values(diasF).flat().map(z => z.nombre));
    return { dias: diasF, leyenda: orden.filter(p => usados.has(p)).map(p => ({ nombre: p, color: color[p] })) };
  }, [deDestino, banda, bandaDe, colorProducto, ordenarProductos]);
  const porDestino = useMemo(() => Object.keys(destinos).map(D => {
    const rs = filas.filter(r => r.d === D && (producto === "*" ? r.p === "*" : r.p === producto) && (banda === "*" || bandaDe(r) === banda));
    const ds = [...new Set(rs.map(r => r.f))].sort(), c = Math.ceil(ds.length / 2), sa = new Set(ds.slice(0, c));
    return { D, t: sumar(rs), tDia: dia ? sumar(rs.filter(r => r.f === dia)) : null, A: sumar(rs.filter(r => sa.has(r.f))), B: sumar(rs.filter(r => !sa.has(r.f))) };
  }), [filas, destinos, producto, banda, bandaDe, dia]);

  // Ritmo de una banda por día (para el detalle de la persona): mismo destino y producto.
  const ritmoBanda = useCallback(bd => {
    const rs = elegir({ bd });
    return { total: sumar(rs).LbHora, porDia: Object.fromEntries(dias.map(d => [d, sumar(rs.filter(r => r.f === d)).LbHora])) };
  }, [elegir, dias]);

  const personas = useMemo(() => {
    const base = dia ? sel.filter(r => r.f === dia) : sel;
    const lbhBanda = new Map([...agrupar(elegir({ bd: "*", di: dia }), bandaDe)].map(([k, rs]) => [k, sumar(rs).LbHora]));
    const lista = [...agrupar(base, r => r.c)].map(([c, rs]) => {
      const t = sumar(rs);
      const ult = rs.reduce((a, r) => (r.f > a.f ? r : a));
      const bd = bandaDe(ult), a = sumar(rs.filter(r => setA.has(r.f))), b = sumar(rs.filter(r => setB.has(r.f)));
      const LbHoraA = !dia && a.Dias >= 2 ? a.LbHora : null, LbHoraB = !dia && b.Dias >= 2 ? b.LbHora : null;
      const nombre = titulo(datos?.personas?.[c] ?? c);
      return {
        Codigo: c, Nombre: nombre, Corto: nombre.split(" ").slice(0, 2).join(" "), Banda: bd, Posicion: puesto.get(`${ult.f}|${ult.d}|${c}`)?.pos ?? null,
        ...t, LbHoraA, LbHoraB, CambioLbh: cambio(LbHoraA, LbHoraB),
        VsBanda: t.LbHora != null && lbhBanda.get(bd) != null && bd !== SIN ? t.LbHora - lbhBanda.get(bd) : null,
        Confiable: dia ? true : t.Dias >= MIN_DIAS,
      };
    });
    // Puesto dentro de su banda, por Lb/hora, entre quienes tienen días suficientes.
    for (const [, gente] of agrupar(lista.filter(p => p.Confiable && p.LbHora != null && p.Banda !== SIN), p => p.Banda)) {
      gente.sort((x, y) => y.LbHora - x.LbHora).forEach((p, i) => { p.Puesto = i + 1; p.DeBanda = gente.length; });
    }
    return lista;
  }, [sel, dia, elegir, bandaDe, setA, setB, datos, puesto]);
  const visibles = useMemo(() => {
    const q = sinTildes(buscar).trim();
    const l = q ? personas.filter(p => q.split(/\s+/).every(w => sinTildes(`${p.Nombre} ${p.Codigo} ${nombreBanda(p.Banda)}`).includes(w))) : personas;
    const { col, dir } = orden;
    return [...l].sort((x, y) => {
      const a = col === "Banda" ? nombreBanda(x.Banda) : x[col], b = col === "Banda" ? nombreBanda(y.Banda) : y[col];
      if (a == null && b == null) return 0;
      if (a == null) return 1;
      if (b == null) return -1;
      // Quien tiene pocos días va al final cuando se ordena por ritmo.
      if (col.startsWith("LbHora") && x.Confiable !== y.Confiable) return x.Confiable ? -1 : 1;
      return (typeof a === "string" ? a.localeCompare(b, "es") : a - b) * dir;
    });
  }, [personas, buscar, orden, nombreBanda]);

  const ctx = { filas, dias, setA, setB, periodos, nombres, destino, producto, bandaDe, puesto, nombreBanda, colorBanda, ritmoBanda, destinos, colorProducto };
  const verDia = d => setDia(x => (x === d ? null : d));
  const filtroTxt = [banda !== "*" && nombreBanda(banda), producto !== "*" && nombreProducto(producto)].filter(Boolean).join(" · ");
  // Sin el permiso mesas.reporte el servidor no manda mesas: no se muestra nada de mesas.
  const conMesas = (datos?.mesas?.length ?? 0) > 0;
  const ordenar = col => setOrden(o => (o.col === col ? { col, dir: -o.dir } : { col, dir: col === "Nombre" || col === "Banda" ? 1 : -1 }));
  const seriesRitmo = vista === "banda"
    ? [{ key: "*", nombre: "Toda el área", corto: "Total", color: TOTAL, valores: Object.fromEntries(dias.map(d => [d, sumar(elegir({ bd: "*", di: d })).LbHora])), grueso: true },
       // Destajo tiene hasta 15 mesas: todas juntas no se leen. Con "Todas" va solo el área; con una mesa
       // elegida, esa mesa contra el área.
       ...bandas.filter(b => b.codigo !== SIN && b.t.Dias >= 3 && b.codigo === banda).map(b => ({ key: b.codigo, nombre: b.nombre, color: b.color, valores: b.porDia }))]
    : [{ key: "*", nombre: "Todos los productos", corto: "Total", color: TOTAL, valores: Object.fromEntries(dias.map(d => [d, sumar(elegir({ pr: "*", di: d })).LbHora])), grueso: true },
       ...productos.map(p => ({ key: p.nombre, nombre: p.nombre, color: p.color, valores: p.porDia }))];

  return (
    <div className="fixed inset-0 z-[60] bg-white overflow-y-auto" role="dialog" aria-label="Análisis histórico de Destajo">
      {/* Fijo arriba solo en pantalla ancha: en el teléfono el encabezado se come media pantalla (usuario, 19 dic). */}
      <div className="md:sticky top-0 z-30 bg-[#dbeafe] border-b-4 border-[#fbbf24] shadow-sm">
        <div className="relative max-w-7xl mx-auto px-4 py-3 flex flex-wrap items-center gap-3">
          <div className="mr-auto pr-10 md:pr-0">
            <h2 className="text-lg sm:text-xl font-black text-stone-900 leading-tight">Análisis histórico · <span className="text-[#1e3a8a]">Destajo</span></h2>
            <p className="hidden sm:block text-xs text-stone-900/60">Días cerrados (hasta ayer). El día en curso está en Producción por persona.</p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-stone-900/80">Del</span>
            <input type="date" value={desde} max={hasta} onChange={e => e.target.value && setDesde(e.target.value)} className="border border-[#1e3a8a]/25 rounded-lg px-2 py-1.5 bg-white text-stone-900" />
            <span className="text-stone-900/80">al</span>
            <input type="date" value={hasta} max={ayer} onChange={e => e.target.value && setHasta(e.target.value)} className="border border-[#1e3a8a]/25 rounded-lg px-2 py-1.5 bg-white text-stone-900" />
            {[[13, "2 semanas"], [27, "4 semanas"]].map(([n, t]) => (
              <button key={n} onClick={() => { setHasta(ayer); setDesde(sumarDias(ayer, -n)); }}
                className={`px-2.5 py-1.5 rounded-lg border text-sm font-semibold ${hasta === ayer && desde === sumarDias(ayer, -n) ? "bg-[#1e3a8a] border-[#1e3a8a] text-white" : "border-[#1e3a8a]/30 text-stone-900 hover:bg-[#1e3a8a]/10"}`}>{t}</button>
            ))}
          </div>
          <button onClick={onCerrar} aria-label="Cerrar" className="absolute right-2 top-2 md:static text-stone-900/60 hover:text-stone-900 hover:bg-[#1e3a8a]/10 rounded-lg p-2 text-2xl leading-none">&times;</button>
        </div>
        <div className="max-w-7xl mx-auto px-4 pb-3 flex flex-wrap items-center gap-2">
          <Segmentos etiqueta="Área" valor={destino} onCambio={v => { setDestino(v); setDia(null); }}
            opciones={Object.entries(destinos).map(([v, d]) => [v, d.titulo])} />
          {conMesas && bandasHay.length > 1 && <Segmentos etiqueta="Mesa" valor={banda} onCambio={setBanda}
            opciones={[["*", "Todas"], ...bandasHay.map(c => [c, nombreBanda(c), c === SIN ? null : colorBanda(c)])]} />}
          {productosHay.length > 1 && <Segmentos etiqueta="Producto" valor={producto} onCambio={setProducto}
            opciones={[["*", "Todos"], ...productosHay.map((p, i) => [p, nombreProducto(p), colorProducto(p, i)])]} />}
          {dia && (
            <button onClick={() => setDia(null)} className="px-2.5 py-1 rounded-lg bg-[#fbbf24] text-stone-900 ring-1 ring-[#1e3a8a]/30 text-sm font-semibold hover:bg-[#f59e0b]">
              Día {etiqueta(dia)} ✕
            </button>
          )}
          {cargando && <span className="text-xs text-stone-900/60">Cargando…</span>}
        </div>
      </div>

      <div className="max-w-7xl mx-auto px-4 py-4 space-y-4">
        {error && <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error} <button onClick={cargar} className="underline ml-2">Reintentar</button></div>}
        {datos?.pendientes > 0 && <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">Faltan {datos.pendientes} días por calcular; vuelva a cargar en un momento para verlos.</div>}
        {!datos && !error && <div className="py-24 text-center text-stone-900/60">Cargando…</div>}
        {datos && !sel.length && <div className="py-24 text-center text-stone-900/60">Sin pesadas de destajo en esas fechas{filtroTxt ? ` para ${filtroTxt}` : ""}.</div>}

        {datos && sel.length > 0 && <>
          <div className="flex flex-wrap gap-2">
            {/* Al tocar un día en una gráfica (usuario, 19 dic 2026) las tarjetas y las tablas pasan a ese día,
                comparado contra el promedio del periodo; tocarlo otra vez (o el chip amarillo) regresa. */}
            {diaT ? <>
              <Tarjeta t={`Lb/hora · ${etiqueta(dia)}`} v={diaT.LbHora} a={tot.LbHora} b={diaT.LbHora} principal pie={`promedio ${num(tot.LbHora)}`} />
              <Tarjeta t={`Libras · ${etiqueta(dia)}`} v={diaT.Libras} d={0} u="lb" a={tot.LibrasDia} b={diaT.Libras} pie={`promedio ${num(tot.LibrasDia, 0)}`} />
            </> : <>
              <Tarjeta t="Lb/hora ponderada" v={tot.LbHora} a={A.LbHora} b={B.LbHora} principal />
              <Tarjeta t="Libras por día" v={tot.LibrasDia} d={0} u="lb" a={A.LibrasDia} b={B.LibrasDia} />
            </>}
          </div>
          <div className="text-xs text-stone-900/70 -mt-2">
            {diaT
              ? `${etiqueta(dia)}: ${ent(diaT.Libras)} lb y ${ent(diaT.Bandejas)} pesadas · ${ent(diaT.PersonasDia)} personas · ${num(diaT.HorasPersona, 1)} h c/u${filtroTxt ? ` · ${filtroTxt}` : ""} · toque el día otra vez para ver todo el periodo`
              : <>{ent(tot.Libras)} lb y {ent(tot.Bandejas)} pesadas en {tot.Dias} días trabajados · {nombres[0].toLowerCase()}: {periodos[0]} · {nombres[1].toLowerCase()}: {periodos[1]}{filtroTxt ? ` · ${filtroTxt}` : ""}</>}
          </div>

          <div className="grid lg:grid-cols-2 gap-4">
            <Seccion t="Ritmo por día (Lb/hora)" sub="Con su línea de tendencia">
              <Grafica dias={dias} series={[{ key: "r", nombre: "Lb/hora", color: TOTAL, valores: serieDia("LbHora") }]} conTendencia
                hover={hover} setHover={setHover} seleccionado={dia} onDia={verDia} corte={corte} periodos={periodos} fondo={fondo}
                detalle={d => { const x = porDia.get(d); return x ? `${ent(x.PersonasDia)} personas · ${num(x.HorasPersona, 1)} h c/u` : ""; }} />
            </Seccion>
            <Seccion t="Libras por día" sub="Todas las pesadas">
              <Grafica dias={dias} series={[{ key: "l", nombre: "Libras", color: TOTAL, valores: serieDia("Libras") }]} tipo="barra" conTendencia formato={(v, d = 0) => num(v, d)}
                hover={hover} setHover={setHover} seleccionado={dia} onDia={verDia} corte={corte} periodos={periodos} fondo={fondo}
                detalle={d => { const x = porDia.get(d); return x ? `${ent(x.Bandejas)} pesadas` : ""; }} />
            </Seccion>
          </div>


          {conMesas && <Seccion t="Ritmo por mesa"
            sub={`${banda === "*" ? "Lb/hora de toda el área. Elija una mesa arriba o en «Por mesa» para compararla" : `${nombreBanda(banda)} contra toda el área`}${producto !== "*" ? ` · ${nombreProducto(producto)}` : ""}`}>
            <Grafica dias={dias} series={seriesRitmo} alto={300} hover={hover} setHover={setHover} seleccionado={dia} onDia={verDia} corte={corte} periodos={periodos} fondo={fondo} />
          </Seccion>}

          <div className={`grid gap-4 ${conMesas ? "lg:grid-cols-3" : "lg:grid-cols-2"}`}>
            {conMesas && <Seccion t="Por mesa" sub="Pers. = personas por día. Toque una mesa para filtrar">
              <TablaGrupos filas={bandas.filter(b => !dia || b.tDia?.Libras).map(b => ({ ...b, t: b.tDia ?? b.t, k: b.codigo, color: b.codigo === SIN ? null : b.color, activo: banda === b.codigo }))}
                onElegir={k => setBanda(b => (b === k ? "*" : k))} extra={["Pers.", x => num(x.t.PersonasDia, 1)]} />
            </Seccion>}
            <Seccion t="Por producto" sub="Toque un producto para filtrar">
              <TablaGrupos filas={productos.filter(p => !dia || p.tDia?.Libras).map(p => ({ k: p.nombre, ...p, nombre: nombreProducto(p.nombre), t: p.tDia ?? p.t, parte: dia ? p.parteDia : p.parte, activo: producto === p.nombre }))}
                onElegir={k => setProducto(p => (p === k ? "*" : k))} extra={["% lb", x => `${num(x.parte, 0)} %`]} />
            </Seccion>
            <Seccion t="Por área" sub="Cada área por separado. Toque una para verla">
              <TablaGrupos filas={porDestino.filter(x => dia ? x.tDia?.Libras : x.t.Dias).map(x => ({ k: x.D, nombre: destinos[x.D].titulo, ...x, t: x.tDia ?? x.t, activo: destino === x.D }))}
                onElegir={k => { setDestino(k); setDia(null); }} extra={["Pers.", x => num(x.t.PersonasDia, 1)]} />
            </Seccion>
          </div>

          <Seccion t={dia ? `Personas del ${etiqueta(dia)}` : "Personas"}
            sub={`Toque un nombre para ver su ritmo y su estadística. ${dia ? "" : `${nombres[0]} y ${nombres[1].toLowerCase()} con al menos 2 días en cada una; con menos de ${MIN_DIAS} días el ritmo sale en gris.`}`}
            derecha={
              <div className="relative w-72">
                <input value={buscar} onChange={e => setBuscar(e.target.value)} placeholder={conMesas ? "Buscar nombre, código o mesa" : "Buscar nombre o código"} aria-label="Buscar persona"
                  className="w-full rounded-lg border border-[#bfdbfe] pl-3 pr-8 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-[#1e3a8a]/30 bg-white" />
                {buscar && <button onClick={() => setBuscar("")} aria-label="Limpiar" className="absolute right-1.5 top-1/2 -translate-y-1/2 w-6 h-6 rounded text-stone-500 hover:bg-stone-100">✕</button>}
              </div>
            }>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="text-xs text-stone-600 uppercase tracking-wider border-b">
                  <th className="text-right py-2 pr-2 w-10">#</th>
                  {COLUMNAS.filter(([c]) => (!dia || !["LbHoraA", "LbHoraB"].includes(c)) && (conMesas || c !== "Banda")).map(([c, t, al]) => (
                    <th key={c} className={`py-2 px-2 ${al === "right" ? "text-right" : "text-left"}`}>
                      <button onClick={() => ordenar(c)} className={`uppercase tracking-wider hover:text-stone-800 ${orden.col === c ? "text-[#1e3a8a] font-black" : ""}`}>
                        {c === "LbHoraA" ? nombres[0] : c === "LbHoraB" ? nombres[1] : t}{orden.col === c ? (orden.dir > 0 ? " ↑" : " ↓") : ""}
                      </button>
                    </th>
                  ))}
                </tr></thead>
                <tbody className="divide-y divide-[#dbeafe]">
                  {visibles.map((p, i) => (
                    <tr key={p.Codigo} onClick={() => setPersona(p)} className="cursor-pointer hover:bg-[#bfdbfe]/30">
                      <td className="text-right pr-2 text-stone-500 tabular-nums">{i + 1}</td>
                      <td className="px-2 py-1.5">
                        <span className="font-semibold text-stone-900 underline decoration-[#1e3a8a]/40 underline-offset-2">{p.Nombre}</span>
                        <span className="ml-1.5 text-xs text-stone-500 font-mono">{p.Codigo}</span>
                      </td>
                      {conMesas && <td className="px-2 whitespace-nowrap">
                        {p.Banda !== SIN && <span className="inline-block w-2 h-2 rounded-full mr-1.5" style={{ background: colorBanda(p.Banda) }} />}
                        {nombreBanda(p.Banda)}
                      </td>}
                      <td className="px-2 text-right tabular-nums">{p.Dias}</td>
                      <td className="px-2 text-right tabular-nums">{ent(p.Bandejas)}</td>
                      <td className="px-2 text-right tabular-nums">{ent(p.Libras)}</td>
                      <td className="px-2 text-right tabular-nums">{ent(p.LibrasDia)}</td>
                      <td className={`px-2 text-right tabular-nums font-bold ${p.Confiable ? colorLbh(p.LbHora) : "text-stone-500"}`}>{num(p.LbHora)}</td>
                      {!dia && <>
                        <td className="px-2 text-right tabular-nums text-stone-600">{num(p.LbHoraA)}</td>
                        <td className="px-2 text-right tabular-nums text-stone-600">{num(p.LbHoraB)}</td>
                      </>}
                    </tr>
                  ))}
                  {!visibles.length && <tr><td colSpan={10} className="py-6 text-center text-stone-500">Nadie coincide con «{buscar}».</td></tr>}
                </tbody>
              </table>
            </div>
          </Seccion>
        </>}
      </div>
      {persona && <DetallePersona p={persona} ctx={ctx} onCerrar={() => setPersona(null)} />}
    </div>
  );
}

/** Tabla corta por grupo (mesa, producto o área): libras y ritmo. Sin "Cambio" (usuario, 18 dic 2026). */
function TablaGrupos({ filas, onElegir, extra }) {
  return (
    <table className="w-full text-sm">
      <thead><tr className="text-xs text-stone-600 uppercase tracking-wider border-b">
        <th className="text-left py-1.5"></th><th className="text-right pl-2">{extra[0]}</th><th className="text-right pl-2">Libras</th><th className="text-right pl-2">Lb/h</th>
      </tr></thead>
      <tbody className="divide-y divide-[#dbeafe]">
        {filas.map(x => (
          <tr key={x.k} onClick={() => onElegir(x.k)} className={`cursor-pointer ${x.activo ? "bg-[#bfdbfe]/70 font-semibold" : "hover:bg-[#bfdbfe]/30"}`}>
            <td className="py-1.5 font-medium leading-tight">
              {x.color && <span className="inline-block w-2 h-2 rounded-full mr-1.5" style={{ background: x.color }} />}{x.nombre}
            </td>
            <td className="text-right tabular-nums pl-2">{extra[1](x)}</td>
            <td className="text-right tabular-nums pl-2">{ent(x.t.Libras)}</td>
            <td className={`text-right tabular-nums font-semibold pl-2 ${colorLbh(x.t.LbHora)}`}>{num(x.t.LbHora)}</td>
          </tr>
        ))}
        {!filas.length && <tr><td colSpan={4} className="py-3 text-stone-500">Sin datos</td></tr>}
      </tbody>
    </table>
  );
}
