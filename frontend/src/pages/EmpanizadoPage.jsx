import { Fragment, useState, useEffect, useMemo, useCallback, useRef } from "react";
import { authHeader, usePuede } from "../context/AuthContext.jsx";
import { exportarProduccionEmpanizado } from "../utils/exportExcel.js";
import { calcularLbHora, totalLbHora, LB_POR_KG } from "../utils/destajo.js";
import RankingEmpanizadoModal from "../components/RankingEmpanizadoModal.jsx";
import AnalisisDiaEmpanizadoModal from "../components/AnalisisDiaEmpanizadoModal.jsx";
import HistoricoEmpanizadoModal from "../components/HistoricoEmpanizadoModal.jsx";
import { productoDe, ordenarProductos } from "../utils/empanizado.js";

// Empanizado (#/empanizado, 20 nov 2026). Para el encargado o chequeador de Empanizado:
//   Al piso          lo que mandó Tratamiento (ya con el pick-up): se escoge y se TOMA → nace el lote.
//   Lotes abiertos   lo tomado, lo bajado, el descarte y lo pesado en la báscula por producto y
//                    destino (exportación / venta local). La ganancia por la harina se mide, sin meta.
//                    Al cerrar, lo pesado pasa al piso de Túnel.
//   Cerrados         consulta y reabrir (si Túnel no lo ha usado).
//   Producción       bandejas y kilos por persona con su mesa y posición: base del pago de
//                    Empanizado, aparte del de Pelado.
// El personal (mesas, bandas y posiciones) NO se maneja aquí: Catálogos → Mesas de Empanizado.

const API = "/api/empanizado";
const hoyGT = () => new Date().toLocaleDateString("sv-SE", { timeZone: "America/Guatemala" });
const kg = (n, d = 2) => (n == null ? "—" : Number(n).toLocaleString("es-GT", { minimumFractionDigits: d, maximumFractionDigits: d }));
const pct = (n) => (n == null ? "—" : `${n > 0 ? "+" : ""}${Number(n).toLocaleString("es-GT", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} %`);
const titulo = s => String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase().replace(/(^|\s)\p{L}/gu, c => c.toUpperCase());
const DESTINO = { EXPORTACION: { txt: "Exportación", cls: "bg-blue-100 text-blue-800" }, LOCAL: { txt: "Venta local", cls: "bg-orange-100 text-orange-800" } };
const TIPO_MOV = { TOMA_EMPANIZADO: "Tomado del piso", BAJADO: "Bajado al piso", DESCARTE: "Descarte", PROCESADO: "Trasladado al cerrar" };

// Bodegas con piso a las que se puede mandar lo bajado o lo cerrado (usuario, 4 dic 2026: a veces la
// materia prima se va a otra área, p. ej. a Destajo por un reproceso). Sin elegir, la de siempre.
function useBodegasPiso() {
  const [bodegas, setBodegas] = useState([]);
  useEffect(() => {
    fetch("/api/bodegas", { headers: authHeader() }).then(r => r.json())
      .then(d => { if (Array.isArray(d)) setBodegas(d.filter(b => b.Activo && b.LlevaPiso)); }).catch(() => {});
  }, []);
  return bodegas;
}
function SelectBodega({ value, onChange, bodegas, porDefecto }) {
  return (
    <select value={value} onChange={e => onChange(e.target.value)} className={inputCls + " mt-1"}>
      {!bodegas.some(b => b.Codigo === porDefecto) && <option value={porDefecto}>{porDefecto}</option>}
      {bodegas.map(b => <option key={b.Codigo} value={b.Codigo}>{b.Nombre}{b.Codigo === porDefecto ? " (la de siempre)" : ""}</option>)}
    </select>
  );
}
const inputCls = "w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-400";

async function pedir(url, opciones = {}) {
  const res = await fetch(url, { ...opciones, headers: { "Content-Type": "application/json", ...authHeader(), ...(opciones.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Error de servidor");
  return data;
}

function Modal({ titulo: t, onClose, children, ancho = "max-w-md" }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className={`bg-white rounded-2xl shadow-xl w-full ${ancho} max-h-[90vh] overflow-y-auto`}>
        <div className="px-6 py-4 border-b flex items-center justify-between sticky top-0 bg-white">
          <h2 className="text-base font-semibold text-gray-800">{t}</h2>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-xl leading-none">&times;</button>
        </div>
        <div className="px-6 py-5">{children}</div>
      </div>
    </div>
  );
}

const Aviso = ({ tipo = "error", children }) => !children ? null : (
  <div className={`mb-3 rounded-lg border px-3 py-2 text-sm ${tipo === "ok" ? "bg-emerald-50 border-emerald-200 text-emerald-800" : "bg-red-50 border-red-200 text-red-700"}`}>{children}</div>
);

export default function EmpanizadoPage() {
  const puedeVer = usePuede("empanizado", "ver");
  const puedeReporte = usePuede("empanizado", "reporte");
  const pestanas = [
    puedeVer && ["piso", "Al piso"], puedeVer && ["abiertos", "Lotes abiertos"], puedeVer && ["cerrados", "Cerrados"],
    puedeReporte && ["produccion", "Producción por persona"],
  ].filter(Boolean);
  const [tab, setTab] = useState(pestanas[0]?.[0]);
  const [cuentaAbiertos, setCuentaAbiertos] = useState(null);
  // Análisis histórico (17 dic 2026): a la par de las pestañas (usuario, 18 dic: "se vería mejor a la
  // izquierda"), no escondido junto al Excel de Producción por persona.
  const [verHistorico, setVerHistorico] = useState(false);

  return (
    <div>
      <div className="flex flex-wrap items-center gap-3 mb-5">
      <div className="flex flex-wrap gap-1 bg-gray-200 rounded-lg p-1 w-fit">
        {pestanas.map(([k, l]) => (
          <button key={k} onClick={() => setTab(k)}
            className={`px-4 py-1.5 rounded-md text-sm font-medium transition ${tab === k ? "bg-white shadow text-amber-700" : "text-gray-600 hover:text-gray-800"}`}>
            {l}{k === "abiertos" && cuentaAbiertos != null ? ` (${cuentaAbiertos})` : ""}
          </button>
        ))}
      </div>
      {puedeReporte && (
        <button onClick={() => setVerHistorico(true)} title="Tendencias de las últimas semanas: ritmo, libras, bandas, productos, destinos y cada persona"
          className="px-4 py-2 rounded-lg bg-stone-800 text-white text-sm font-semibold hover:bg-stone-900">Análisis histórico</button>
      )}
      </div>
      {verHistorico && (
        <HistoricoEmpanizadoModal pedir={pedir} destinos={DESTINOS_REPORTE} colorProducto={colorProducto} onCerrar={() => setVerHistorico(false)} />
      )}
      {tab === "piso" && <AlPiso onTomado={() => setTab("abiertos")} />}
      {tab === "abiertos" && <Lotes estado="Abierto" onCuenta={setCuentaAbiertos} />}
      {tab === "cerrados" && <Lotes estado="Cerrado" />}
      {tab === "produccion" && <Produccion />}
    </div>
  );
}

// ── Al piso ───────────────────────────────────────────────────────────────────────────────────
// Igual que "Tomar del piso" de Destajo (usuario, 23 nov 2026): una fila por lote, con sus TERMOS
// adentro. Marcar el lote toma todos sus termos; abriéndolo (▸) se escoge termo por termo y se
// ajustan los kilos. Lo que llega de Tratamiento trae su termo; lo bajado, el termo en que se dejó.
// "Unir a" suma lo escogido a un lote ABIERTO aunque sea de otro contenedor, otra clase o talla:
// cuando uno termina y el siguiente empieza y no se pueden separar (Q012 → Q013, 27 nov 2026), y
// E53 con E58 de cualquier talla en el lote del día (16 dic 2026).
function AlPiso({ onTomado }) {
  const puedeEditar = usePuede("empanizado", "editar");
  const [lineas, setLineas] = useState(null);
  const [sel, setSel] = useState({});              // Clave → { kg } o { termos: { termo → kg } }
  const [abiertas, setAbiertas] = useState(() => new Set());
  const [error, setError] = useState("");
  const [tomando, setTomando] = useState(false);
  const [abiertos, setAbiertos] = useState([]);    // lotes abiertos, para "Unir a"
  const [unirA, setUnirA] = useState("");          // LoteEmpanizadoId o "" = lote del día

  const cargar = useCallback(() => Promise.all([pedir(`${API}/piso`), pedir(`${API}/lotes?estado=Abierto`).catch(() => [])])
    .then(([l, a]) => { setLineas([...l].sort((x, y) => (y.DiasAlPiso ?? 0) - (x.DiasAlPiso ?? 0))); setAbiertos(a); setSel({}); setUnirA(""); })
    .catch(e => setError(e.message)), []);
  useEffect(() => { cargar(); }, [cargar]);

  const conTermos = l => (l.TermosDetalle?.length ?? 0) > 0;
  const llaveTermo = t => t.Termo ?? "";
  const kgDe = l => conTermos(l)
    ? Object.values(sel[l.Clave]?.termos ?? {}).reduce((x, v) => x + Number(v || 0), 0)
    : Number(sel[l.Clave]?.kg ?? 0);
  const nuevaSel = l => conTermos(l)
    ? { termos: Object.fromEntries(l.TermosDetalle.map(t => [llaveTermo(t), String(t.Kg)])) }
    : { kg: String(l.Kg) };
  const alternar = l => setSel(x => { const n = { ...x }; if (n[l.Clave]) delete n[l.Clave]; else n[l.Clave] = nuevaSel(l); return n; });
  const alternarTermo = (l, t) => setSel(x => {
    const n = { ...x };
    const termos = { ...(n[l.Clave]?.termos ?? {}) };
    const k = llaveTermo(t);
    if (k in termos) delete termos[k]; else termos[k] = String(t.Kg);
    if (Object.keys(termos).length === 0) delete n[l.Clave]; else n[l.Clave] = { termos };
    return n;
  });
  const cambiarTermo = (l, t, v) => setSel(x => ({ ...x, [l.Clave]: { termos: { ...x[l.Clave].termos, [llaveTermo(t)]: v } } }));
  const abrir = l => setAbiertas(p => { const n = new Set(p); if (n.has(l.Clave)) n.delete(l.Clave); else n.add(l.Clave); return n; });

  const total = lineas?.reduce((a, l) => a + l.Kg, 0) ?? 0;
  const elegidas = (lineas ?? []).filter(l => sel[l.Clave]);
  const kgElegido = elegidas.reduce((a, l) => a + kgDe(l), 0);
  const todas = !!lineas?.length && elegidas.length === lineas.length;
  const alternarTodas = () => setSel(todas ? {} : Object.fromEntries(lineas.map(l => [l.Clave, nuevaSel(l)])));

  // Se puede unir a cualquier lote abierto, aunque sea otra clase o talla: la banda trabaja E53 y E58
  // de varias tallas en un solo lote del día (usuario, 16 dic 2026). El servidor solo frena otra finca.
  const candidatos = elegidas.length ? abiertos : [];
  const destino = candidatos.find(a => String(a.LoteEmpanizadoId) === unirA) ?? null;
  useEffect(() => { if (unirA && !destino) setUnirA(""); }, [unirA, destino]);

  const problema = (() => {
    for (const l of elegidas) {
      if (conTermos(l)) {
        for (const t of l.TermosDetalle) {
          const v = sel[l.Clave].termos[llaveTermo(t)];
          if (v === undefined) continue;
          const nombre = t.Termo ? `termo ${t.Termo}` : "sin termo";
          if (!(Number(v) > 0)) return `${l.Lote} ${nombre}: los kilos deben ser mayores que cero`;
          if (Number(v) > t.Kg + 0.001) return `${l.Lote} ${nombre}: al piso solo hay ${kg(t.Kg)} kg`;
        }
      }
      if (!(kgDe(l) > 0)) return `${l.Lote}: los kilos deben ser mayores que cero`;
      if (kgDe(l) > l.Kg + 0.001) return `${l.Lote}: al piso solo hay ${kg(l.Kg)} kg`;
    }
    return "";
  })();

  const tomar = async () => {
    if (problema) { setError(problema); return; }
    if (destino) {
      const otros = [...new Set(elegidas.map(l => `${l.Lote} ${l.Clase} ${l.DescripcionTalla}`))].join(", ");
      if (!window.confirm(`Unir ${kg(kgElegido)} kg de ${otros} al lote ${destino.Lote} ${destino.Clase} ${destino.DescripcionTalla}.

Se pesan y pasan a Túnel como ${destino.Lote}; el registro guarda de qué lote, clase y talla vino cada kilo.`)) return;
    }
    setError(""); setTomando(true);
    try {
      const r = await pedir(`${API}/tomar`, { method: "POST", body: JSON.stringify({
        unirA: destino ? destino.LoteEmpanizadoId : null,
        // Una línea por termo escogido: el servidor guarda de qué termo salió cada toma.
        lineas: elegidas.flatMap(l => {
          const base = { RemisionId: l.RemisionId, Lote: l.Lote, Clase: l.Clase, Talla: l.Talla, FechaLote: l.FechaLote };
          if (!conTermos(l)) return [{ ...base, Kg: kgDe(l) }];
          return Object.entries(sel[l.Clave].termos).map(([k, v]) => ({ ...base, Termo: k || null, Kg: Number(v) }));
        }),
      }) });
      alert(r.lotes.map(x => `${x.Lote} ${x.Clase} · ${kg(x.Kg)} kg ${x.Unido ? "(unido al lote)" : x.Nuevo ? "(lote nuevo)" : "(sumado al lote abierto)"}`).join("\n"));
      onTomado();
    } catch (e) { setError(e.message); cargar(); } finally { setTomando(false); }
  };

  if (!lineas) return <div className="py-16 text-center text-gray-400">{error || "Cargando…"}</div>;
  return (
    <div>
      <div className="flex flex-wrap items-center gap-3 mb-3">
        <span className="px-4 py-2 rounded-lg bg-white shadow text-sm">Al piso <b>{kg(total)} kg</b> · {lineas.length} lote{lineas.length !== 1 ? "s" : ""}</span>
        <span className="text-xs text-gray-500">Lo que mandó Tratamiento, por termo: el peso es el de su báscula, ya con el pick-up.</span>
        {puedeEditar && candidatos.length > 0 && (
          <label className="ml-auto flex items-center gap-2 text-sm text-gray-600">
            Lote
            <select value={unirA} onChange={e => setUnirA(e.target.value)}
              className={`border rounded-lg px-2 py-2 text-sm ${destino ? "border-amber-400 bg-amber-50 font-semibold text-amber-800" : "border-gray-300"}`}>
              <option value="">Lote del día</option>
              {candidatos.map(a => (
                <option key={a.LoteEmpanizadoId} value={a.LoteEmpanizadoId}>
                  Unir a {a.Lote} {a.Clase} {a.DescripcionTalla} · {a.Bandejas} bandeja{a.Bandejas !== 1 ? "s" : ""}
                </option>
              ))}
            </select>
          </label>
        )}
        {puedeEditar && (
          <button disabled={!elegidas.length || tomando} onClick={tomar}
            className={`${candidatos.length ? "" : "ml-auto "}${destino ? "bg-amber-600 hover:bg-amber-700" : "bg-emerald-600 hover:bg-emerald-700"} text-white text-sm font-semibold px-5 py-2.5 rounded-lg disabled:opacity-40`}>
            {tomando ? "Tomando…" : destino ? `Unir a ${destino.Lote} · ${kg(kgElegido)} kg` : `Tomar del piso${elegidas.length ? ` · ${kg(kgElegido)} kg` : ""}`}
          </button>
        )}
      </div>
      <Aviso>{error}</Aviso>
      <div className="bg-white rounded-xl shadow overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="bg-gray-100 text-gray-600 uppercase text-xs tracking-wider">
              {puedeEditar && <th className="px-3 py-3 w-8"><input type="checkbox" checked={todas} onChange={alternarTodas} className="w-4 h-4 accent-amber-500" /></th>}
              <th className="px-3 py-3 text-left">Lote</th><th className="px-3 py-3 text-left">Producto</th><th className="px-3 py-3 text-left">Talla</th>
              <th className="px-3 py-3 text-right">Al piso (kg)</th>
              {puedeEditar && <th className="px-3 py-3 text-right w-28">Tomar (kg)</th>}
              <th className="px-3 py-3 text-left w-28">Termos</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {lineas.map(l => {
              const s = sel[l.Clave];
              const termos = conTermos(l);
              const abierta = termos && abiertas.has(l.Clave);
              const nTermos = termos ? Object.keys(s?.termos ?? {}).length : 0;
              return (
                <Fragment key={l.Clave}>
                  <tr className={s ? "bg-amber-50" : l.DiasAlPiso >= 2 ? "bg-red-50 hover:bg-red-100" : "hover:bg-gray-50"}>
                    {puedeEditar && <td className="px-3 py-2"><input type="checkbox" checked={!!s} onChange={() => alternar(l)} className="w-4 h-4 accent-amber-500" /></td>}
                    <td className={`px-3 py-2 font-mono font-semibold whitespace-nowrap ${termos ? "cursor-pointer select-none" : ""}`} onClick={termos ? () => abrir(l) : undefined}
                      title={termos ? (abierta ? "Ocultar los termos" : "Ver los termos y tomar de ahí") : undefined}>
                      {termos && <span className="inline-block w-4 text-amber-600 font-sans">{abierta ? "▾" : "▸"}</span>}
                      {l.Lote}
                      {s && destino
                        ? <span className="block text-[11px] font-sans font-semibold text-amber-700" title="Se une al lote abierto">→ unido a {destino.Lote}</span>
                        : l.LoteDia && l.LoteDia !== l.Lote && <span className="block text-[11px] font-sans font-normal text-emerald-700" title="Se pesa con el lote del día, como en Pelado">→ {l.LoteDia} hoy</span>}
                      {l.EsBajado && <span className="block text-[11px] font-sans font-normal text-amber-700">Bajado de la mesa</span>}
                      {l.FolioRemision && <span className="block text-[11px] font-sans font-normal text-gray-400">{l.FolioRemision}</span>}
                    </td>
                    <td className="px-3 py-2">{l.Clase} <span className="text-gray-500">{l.DescripcionClase}</span></td>
                    <td className="px-3 py-2">{l.DescripcionTalla}</td>
                    <td className="px-3 py-2 text-right whitespace-nowrap">
                      <span className="font-semibold">{kg(l.Kg)}</span>
                      <span className={`block text-[11px] ${l.DiasAlPiso >= 2 ? "text-red-600 font-semibold" : l.DiasAlPiso >= 1 ? "text-amber-700" : "text-gray-400"}`}>
                        {l.DiasAlPiso === 0 ? "entró hoy" : `${l.DiasAlPiso} día${l.DiasAlPiso !== 1 ? "s" : ""} al piso`}
                      </span>
                    </td>
                    {puedeEditar && (
                      <td className="px-3 py-2 text-right">
                        {s && termos && <span className="font-semibold text-amber-700">{kg(kgDe(l))}</span>}
                        {s && !termos && <input type="number" step="0.01" min="0.01" max={l.Kg} value={s.kg}
                          onChange={e => setSel(x => ({ ...x, [l.Clave]: { kg: e.target.value } }))}
                          className="w-24 border border-amber-300 rounded px-2 py-1 text-right" />}
                      </td>
                    )}
                    <td className="px-3 py-2 whitespace-nowrap">
                      {termos ? (
                        <button type="button" onClick={() => abrir(l)} className="text-xs font-medium text-amber-700 hover:underline">
                          {s ? `${nTermos} de ${l.TermosDetalle.length}` : l.TermosDetalle.length} termo{l.TermosDetalle.length !== 1 ? "s" : ""}
                        </button>
                      ) : <span className="text-gray-300">—</span>}
                    </td>
                  </tr>
                  {abierta && l.TermosDetalle.map(t => {
                    const k = llaveTermo(t);
                    const v = s?.termos?.[k];
                    const marcado = v !== undefined;
                    return (
                      <tr key={`${l.Clave}#${k}`} className={marcado ? "bg-amber-50/60" : "bg-slate-50"}>
                        {puedeEditar && <td />}
                        <td className="pl-8 pr-3 py-1.5" colSpan={3}>
                          <label className="flex items-center gap-2 cursor-pointer">
                            {puedeEditar && <input type="checkbox" checked={marcado} onChange={() => alternarTermo(l, t)} className="w-4 h-4 accent-amber-500" />}
                            {t.Termo ? <span>Termo <b className="font-mono">{t.Termo}</b></span> : <span className="text-gray-500 italic">Sin termo identificado</span>}
                          </label>
                        </td>
                        <td className="px-3 py-1.5 text-right">{kg(t.Kg)}</td>
                        {puedeEditar && (
                          <td className="px-3 py-1.5 text-right">
                            {marcado && <input type="number" step="0.01" min="0.01" max={t.Kg} value={v} onChange={e => cambiarTermo(l, t, e.target.value)}
                              className="w-24 border border-amber-300 rounded px-2 py-1 text-right" />}
                          </td>
                        )}
                        <td />
                      </tr>
                    );
                  })}
                </Fragment>
              );
            })}
            {lineas.length === 0 && <tr><td colSpan={7} className="px-4 py-10 text-center text-gray-400">No hay nada al piso de Empanizado</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ── Lotes ─────────────────────────────────────────────────────────────────────────────────────
function Lotes({ estado, onCuenta }) {
  const puedeEditar = usePuede("empanizado", "editar");
  const abiertos = estado === "Abierto";
  const [desde, setDesde] = useState(hoyGT());
  const [hasta, setHasta] = useState(hoyGT());
  const [lotes, setLotes] = useState(null);
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [ajuste, setAjuste] = useState(null);   // { lote, tipo: "bajar" | "descarte" }
  const [porCerrar, setPorCerrar] = useState(null); // lote a cerrar (elige bodega destino)
  const [detalle, setDetalle] = useState(null); // LoteEmpanizadoId

  const cargar = useCallback(() => {
    const url = abiertos ? `${API}/lotes?estado=Abierto` : `${API}/lotes?estado=Cerrado&desde=${desde}&hasta=${hasta}`;
    return pedir(url).then(l => { setLotes(l); onCuenta?.(abiertos ? l.length : null); }).catch(e => setError(e.message));
  }, [abiertos, desde, hasta, onCuenta]);
  useEffect(() => { cargar(); }, [cargar]);
  // Abiertos: las bandejas llegan de la báscula; se refresca cada minuto si la pestaña está a la vista.
  useEffect(() => {
    if (!abiertos) return undefined;
    const id = setInterval(() => { if (!document.hidden) cargar(); }, 60_000);
    return () => clearInterval(id);
  }, [abiertos, cargar]);

  const cerrado = (l, r) => {
    setPorCerrar(null); setError("");
    setOk(r?.SinBandejas ? `${l.Lote} cerrado sin bandejas: no se trasladó nada.` : `${l.Lote} cerrado: ${kg(l.Pesado)} kg pasaron a ${r?.Destino ?? "Túnel"}.`);
    cargar();
  };
  const reabrir = async (l) => {
    if (!confirm(`Reabrir ${l.Lote}? Lo trasladado al cerrarlo se saca de ese piso.`)) return;
    setError(""); setOk("");
    try { await pedir(`${API}/lotes/${l.LoteEmpanizadoId}/reabrir`, { method: "POST" }); setOk(`${l.Lote} reabierto.`); cargar(); }
    catch (e) { setError(e.message); }
  };

  return (
    <div>
      {!abiertos && (
        <div className="flex flex-wrap items-center gap-2 mb-4 text-sm">
          <span className="text-gray-600">Cerrados del</span>
          <input type="date" value={desde} onChange={e => setDesde(e.target.value)} className="border border-gray-300 rounded-lg px-2 py-1.5" />
          <span className="text-gray-600">al</span>
          <input type="date" value={hasta} onChange={e => setHasta(e.target.value)} className="border border-gray-300 rounded-lg px-2 py-1.5" />
        </div>
      )}
      <Aviso>{error}</Aviso>
      <Aviso tipo="ok">{ok}</Aviso>
      {!lotes ? <div className="py-16 text-center text-gray-400">Cargando…</div>
        : lotes.length === 0 ? (
          <div className="bg-white rounded-xl shadow p-10 text-center text-gray-500">
            {abiertos ? <>No hay lotes abiertos. Tome del piso en la pestaña <b>Al piso</b>.</> : "No se cerró ningún lote en esas fechas."}
          </div>
        ) : (
          <div className="space-y-4">
            {lotes.map(l => (
              <TarjetaLote key={l.LoteEmpanizadoId} l={l} puedeEditar={puedeEditar}
                onDetalle={() => setDetalle(l.LoteEmpanizadoId)} onAjuste={tipo => setAjuste({ lote: l, tipo })}
                onCerrar={() => setPorCerrar(l)} onReabrir={() => reabrir(l)} />
            ))}
          </div>
        )}
      {ajuste && <AjusteModal {...ajuste} onClose={() => setAjuste(null)} onListo={() => { setAjuste(null); cargar(); }} />}
      {porCerrar && <CerrarModal lote={porCerrar} onClose={() => setPorCerrar(null)} onListo={r => cerrado(porCerrar, r)} />}
      {detalle && <DetalleModal id={detalle} puedeEditar={puedeEditar} onClose={() => { setDetalle(null); cargar(); }} />}
    </div>
  );
}

function TarjetaLote({ l, puedeEditar, onDetalle, onAjuste, onCerrar, onReabrir }) {
  const abierto = l.Estado === "Abierto";
  const queda = l.Tomado - l.Bajado - l.Descarte;
  return (
    <div className={`bg-white rounded-xl shadow p-4 border-2 ${abierto ? "border-amber-300" : "border-transparent"}`}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="text-xl font-bold font-mono">{l.Lote}</span>
        <span className="text-gray-500">{l.Clase} {l.DescripcionClase} · {l.DescripcionTalla} · tomado {l.Fecha}{l.FechaLote && l.FechaLote !== l.Fecha ? ` · lote del ${l.FechaLote}` : ""}</span>
        <span className={`ml-auto text-xs px-2 py-1 rounded font-semibold ${abierto ? "bg-amber-100 text-amber-800" : "bg-slate-100 text-slate-600"}`}>
          {abierto ? "ABIERTO" : `CERRADO ${l.CerradoEn ?? ""}`}
        </span>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3 mt-3 text-center">
        <Cifra t="Tomado del piso" v={`${kg(l.Tomado)} kg`} />
        <Cifra t="Bajado al piso" v={l.Bajado ? `−${kg(l.Bajado)} kg` : "—"} />
        <Cifra t="Descarte" v={l.Descarte ? `−${kg(l.Descarte)} kg` : "—"} />
        <Cifra t={`Pesado · ${l.Bandejas} bandejas · ${l.Personas} personas`} v={`${kg(l.Pesado)} kg`} fuerte />
        <Cifra t="Ganancia (harina)" v={pct(l.GananciaPct)} verde={l.GananciaPct != null && l.GananciaPct >= 0} rojo={l.GananciaPct != null && l.GananciaPct < 0} />
      </div>
      <table className="w-full text-sm mt-4">
        <thead><tr className="text-left text-gray-500 border-b text-xs uppercase tracking-wide">
          <th className="py-1.5">Producto que sale</th><th>Destino</th><th>Pedido</th><th className="text-right">Bandejas</th><th className="text-right">Personas</th><th className="text-right">Kg</th>
        </tr></thead>
        <tbody>
          {l.Salidas.map((s, i) => (
            <tr key={i} className="border-b border-gray-50">
              <td className="py-1.5">{s.ClaseSalida} <span className="text-gray-500">{s.DescripcionClaseSalida}</span> · <b>{s.DescripcionTalla ?? s.Talla}</b></td>
              <td><span className={`px-2 py-0.5 rounded text-xs font-semibold ${DESTINO[s.Destino]?.cls ?? "bg-gray-100"}`}>{DESTINO[s.Destino]?.txt ?? s.Destino ?? "—"}</span></td>
              <td className="text-gray-600">{s.CodigoPedido ? `${s.CodigoPedido}${s.Cliente ? ` · ${s.Cliente}` : ""}` : "—"}</td>
              <td className="text-right">{s.Bandejas}</td><td className="text-right">{s.Personas}</td>
              <td className="text-right font-semibold">{kg(s.Kg)}</td>
            </tr>
          ))}
          {l.Salidas.length === 0 && <tr><td colSpan={6} className="py-3 text-center text-gray-400">Todavía no hay bandejas pesadas en la báscula</td></tr>}
        </tbody>
      </table>
      <div className="flex flex-wrap gap-2 mt-4">
        <button onClick={onDetalle} className="px-4 py-2 rounded-lg bg-slate-100 text-sm hover:bg-slate-200">Ver detalle</button>
        {puedeEditar && abierto && <>
          <button disabled={queda <= 0} onClick={() => onAjuste("bajar")} className="px-4 py-2 rounded-lg bg-slate-100 text-sm hover:bg-slate-200 disabled:opacity-40">↩ Bajar al piso</button>
          <button disabled={queda <= 0} onClick={() => onAjuste("descarte")} className="px-4 py-2 rounded-lg bg-slate-100 text-sm hover:bg-slate-200 disabled:opacity-40">Descarte</button>
          <button onClick={onCerrar} disabled={!(l.Pesado > 0) && queda > 0.001}
            title={l.Pesado > 0 ? "" : queda > 0.001 ? "Sin bandejas pesadas: baje al piso o descarte lo tomado" : "Ya no le queda nada tomado: se cierra sin trasladar"}
            className="ml-auto px-5 py-2 rounded-lg bg-slate-800 text-white text-sm font-semibold hover:bg-slate-900 disabled:opacity-40">Cerrar lote →</button>
        </>}
        {puedeEditar && !abierto && <button onClick={onReabrir} className="ml-auto px-4 py-2 rounded-lg border border-gray-300 text-sm hover:bg-gray-50">Reabrir</button>}
      </div>
    </div>
  );
}

const Cifra = ({ t, v, fuerte, verde, rojo }) => (
  <div className={`rounded-lg p-2 ${verde ? "bg-emerald-50" : rojo ? "bg-red-50" : "bg-slate-50"}`}>
    <div className={`text-[11px] ${verde ? "text-emerald-700" : rojo ? "text-red-700" : "text-gray-500"}`}>{t}</div>
    <div className={`text-lg font-bold ${fuerte ? "text-slate-900" : ""} ${verde ? "text-emerald-700" : rojo ? "text-red-700" : ""}`}>{v}</div>
  </div>
);

// Bajar al piso: kilos, talla y el termo en que queda; regresa al piso de Empanizado (usuario, 23 nov
// 2026, igual que en Pelado). Descarte: kilos y motivo, no regresa al piso.
// Cerrar el lote: lo pesado pasa al piso de la bodega elegida; Túnel es la de siempre (usuario, 4 dic 2026).
function CerrarModal({ lote: l, onClose, onListo }) {
  const bodegas = useBodegasPiso();
  const [bodega, setBodega] = useState("TUNEL");
  const [error, setError] = useState("");
  const [guardando, setGuardando] = useState(false);
  const nombre = bodegas.find(b => b.Codigo === bodega)?.Nombre ?? bodega;
  const enviar = async e => {
    e.preventDefault(); setError(""); setGuardando(true);
    try { onListo(await pedir(`${API}/lotes/${l.LoteEmpanizadoId}/cerrar`, { method: "POST", body: JSON.stringify({ Bodega: bodega }) })); }
    catch (err) { setError(err.message); } finally { setGuardando(false); }
  };
  return (
    <Modal titulo={`Cerrar ${l.Lote}`} onClose={onClose}>
      <form onSubmit={enviar} className="space-y-4">
        {!(l.Pesado > 0) ? (
          <div className="rounded-lg bg-slate-50 p-3 text-sm text-gray-700">
            Este lote no tiene bandejas pesadas y ya no le queda nada tomado
            (bajado {kg(l.Bajado)} kg{l.Descarte ? ` · descarte ${kg(l.Descarte)} kg` : ""}). Se cierra sin trasladar nada.
          </div>
        ) : <>
        <label className="block text-xs text-gray-500">Trasladar a
          <SelectBodega value={bodega} onChange={setBodega} bodegas={bodegas} porDefecto="TUNEL" />
        </label>
        <div className="rounded-lg bg-slate-50 p-3 text-sm">
          <div className="font-semibold mb-1">{kg(l.Pesado)} kg pasan al piso de {nombre}:</div>
          <ul className="text-gray-600 space-y-0.5">
            {l.Salidas.map((s, i) => <li key={i}>{s.ClaseSalida} {s.DescripcionTalla ?? s.Talla} · {DESTINO[s.Destino]?.txt ?? s.Destino}: <b>{kg(s.Kg)} kg</b></li>)}
          </ul>
        </div>
        </>}
        <p className="text-xs text-gray-500">Después la báscula ya no acepta bandejas de este lote.</p>
        {error && <p className="text-sm text-red-600">{error}</p>}
        <div className="flex justify-end gap-3">
          <button type="button" onClick={onClose} className="px-4 py-2 text-sm border border-gray-300 rounded-lg">Cancelar</button>
          <button type="submit" disabled={guardando} className="px-5 py-2 text-sm bg-slate-800 text-white font-semibold rounded-lg hover:bg-slate-900 disabled:opacity-50">
            {guardando ? "Cerrando…" : l.Pesado > 0 ? `Cerrar → ${nombre}` : "Cerrar lote"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function AjusteModal({ lote, tipo, onClose, onListo }) {
  const bajar = tipo === "bajar";
  const queda = lote.Tomado - lote.Bajado - lote.Descarte;
  const [form, setForm] = useState({ Kg: "", Termo: "", Talla: String(lote.Talla ?? ""), Motivo: bajar ? "Sobrante" : "", Bodega: "EMPANIZADO" });
  const bodegas = useBodegasPiso();
  const otraArea = form.Bodega !== "EMPANIZADO";
  const [tallas, setTallas] = useState([]);
  const [error, setError] = useState("");
  const [guardando, setGuardando] = useState(false);
  useEffect(() => {
    if (bajar) fetch("/api/tallas", { headers: authHeader() }).then(r => r.json()).then(d => { if (Array.isArray(d)) setTallas(d.filter(t => t.Activo !== false && t.Activo !== 0)); }).catch(() => {});
  }, [bajar]);
  const set = k => e => setForm(f => ({ ...f, [k]: e.target.value }));
  const enviar = async e => {
    e.preventDefault(); setError(""); setGuardando(true);
    try {
      await pedir(`${API}/lotes/${lote.LoteEmpanizadoId}/${bajar ? "bajar" : "descarte"}`, { method: "POST", body: JSON.stringify(
        bajar ? { Kg: Number(form.Kg), Termo: form.Termo.trim(), Talla: Number(form.Talla), Motivo: form.Motivo, Bodega: form.Bodega } : { Kg: Number(form.Kg), Motivo: form.Motivo }) });
      onListo();
    } catch (err) { setError(err.message); } finally { setGuardando(false); }
  };
  return (
    <Modal titulo={`${bajar ? "Bajar al piso" : "Descarte"} · ${lote.Lote}`} onClose={onClose}>
      <form onSubmit={enviar} className="space-y-4">
        <p className="text-sm text-gray-600">
          {bajar ? (otraArea ? "Lo que no se trabajó pasa al piso de la bodega elegida (otra área), en el termo que indique; allá lo toman de su piso." : "Lo que no se trabajó regresa al piso de Empanizado, en el termo que indique, y se vuelve a tomar otro día desde Al piso.") : "Merma: no regresa al piso."}
          {" "}Quedan <b>{kg(queda)} kg</b> de lo tomado.
        </p>
        {bajar && (
          <label className="block text-xs text-gray-500">Bodega destino
            <SelectBodega value={form.Bodega} onChange={v => setForm(f => ({ ...f, Bodega: v, Motivo: v !== "EMPANIZADO" && f.Motivo === "Sobrante" ? "Reproceso" : v === "EMPANIZADO" && f.Motivo === "Reproceso" ? "Sobrante" : f.Motivo }))} bodegas={bodegas} porDefecto="EMPANIZADO" />
          </label>
        )}
        {bajar ? (
          <div className="grid grid-cols-3 gap-3">
            <label className="text-xs text-gray-500"># Termo *<input required autoFocus maxLength={20} value={form.Termo} onChange={set("Termo")} className={inputCls + " mt-1 font-mono"} /></label>
            <label className="text-xs text-gray-500">Kilos *<input required type="number" step="0.01" min="0.01" max={queda} value={form.Kg} onChange={set("Kg")} className={inputCls + " mt-1"} /></label>
            <label className="text-xs text-gray-500">Talla *
              <select required value={form.Talla} onChange={set("Talla")} className={inputCls + " mt-1"}>
                <option value="">— elija —</option>
                {tallas.map(t => <option key={t.Codigo} value={t.Codigo}>{t.Descripcion} ({t.Codigo})</option>)}
                {form.Talla && !tallas.some(t => String(t.Codigo) === form.Talla) && <option value={form.Talla}>{lote.DescripcionTalla ?? form.Talla}</option>}
              </select>
            </label>
          </div>
        ) : (
          <label className="block text-xs text-gray-500">Kilos *<input required autoFocus type="number" step="0.01" min="0.01" max={queda} value={form.Kg} onChange={set("Kg")} className={inputCls + " mt-1"} /></label>
        )}
        <label className="block text-xs text-gray-500">{bajar ? "Nota" : "Motivo *"}<input required={!bajar} value={form.Motivo} onChange={set("Motivo")} maxLength={200} className={inputCls + " mt-1"} /></label>
        {error && <p className="text-sm text-red-600">{error}</p>}
        <div className="flex justify-end gap-3">
          <button type="button" onClick={onClose} className="px-4 py-2 text-sm border border-gray-300 rounded-lg">Cancelar</button>
          <button type="submit" disabled={guardando} className="px-5 py-2 text-sm bg-amber-500 text-white font-semibold rounded-lg hover:bg-amber-600 disabled:opacity-50">
            {guardando ? "Guardando…" : bajar ? (otraArea ? `Mandar a ${bodegas.find(b => b.Codigo === form.Bodega)?.Nombre ?? form.Bodega}` : "Bajar al piso") : "Registrar descarte"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function DetalleModal({ id, puedeEditar, onClose }) {
  const [d, setD] = useState(null);
  const [error, setError] = useState("");
  const cargar = useCallback(() => pedir(`${API}/lotes/${id}`).then(setD).catch(e => setError(e.message)), [id]);
  useEffect(() => { cargar(); }, [cargar]);
  const deshacer = async (m) => {
    if (!confirm(`¿Deshacer "${TIPO_MOV[m.Tipo]}" de ${kg(m.PesoKg)} kg?`)) return;
    setError("");
    try { const r = await pedir(`${API}/movimientos/${m.MovimientoId}`, { method: "DELETE" }); if (r.LoteBorrado) { onClose(); return; } cargar(); }
    catch (e) { setError(e.message); }
  };
  return (
    <Modal titulo={d ? `${d.Lote} · ${d.Clase} · ${d.DescripcionTalla}` : "Lote"} onClose={onClose} ancho="max-w-3xl">
      <Aviso>{error}</Aviso>
      {!d ? <p className="text-gray-400">Cargando…</p> : (
        <div className="space-y-6">
          <div>
            <h3 className="text-sm font-semibold text-gray-700 mb-2">Movimientos del lote</h3>
            <table className="w-full text-sm">
              <thead><tr className="text-left text-xs text-gray-500 border-b"><th className="py-1">Cuándo</th><th>Qué</th><th>Talla</th><th>Detalle</th><th className="text-right">Kg</th><th /></tr></thead>
              <tbody>
                {d.Movimientos.map(m => (
                  <tr key={m.MovimientoId} className="border-b border-gray-50">
                    <td className="py-1.5 text-gray-600">{m.FechaHora}</td>
                    <td>{TIPO_MOV[m.Tipo] ?? m.Tipo}</td>
                    {/* Talla del movimiento (usuario, 7 dic 2026); resaltada si no es la del lote (p. ej. un termo
                        de otra talla unido al lote) y con el lote de origen si es otro. */}
                    <td className={`whitespace-nowrap pr-2 ${m.Tipo !== "PROCESADO" && m.Talla !== d.Talla ? "font-semibold text-amber-700" : "text-gray-700"}`}
                      title={m.Tipo !== "PROCESADO" && m.Talla !== d.Talla ? "Talla distinta a la del lote" : ""}>
                      {m.DescripcionTalla ?? m.Talla}
                      {m.Lote && m.Lote !== d.Lote && <span className="block text-[11px] font-normal text-gray-400 font-mono">{m.Lote}</span>}
                    </td>
                    <td className="text-gray-600">{m.NumeroTermo && <span className="font-mono">Termo {m.NumeroTermo} · </span>}{m.Tipo === "PROCESADO" ? `${m.Clase} · ${m.Motivo ?? ""}` : m.Tipo === "BAJADO" ? (m.Motivo ?? "") : m.Motivo ?? (m.FolioRemision ? m.FolioRemision : "")} <span className="text-xs text-gray-400">{m.RegistradoPor}</span></td>
                    <td className="text-right font-semibold">{kg(m.PesoKg)}</td>
                    <td className="text-right">
                      {puedeEditar && d.Estado === "Abierto" && m.Tipo !== "PROCESADO" && (
                        <button onClick={() => deshacer(m)} className="text-xs text-red-600 hover:underline">{m.Tipo === "TOMA_EMPANIZADO" ? "Devolver al piso" : "Deshacer"}</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {/* "Pesado por persona" se quitó del detalle del lote (usuario, 2 dic 2026): eso está en
              Producción por persona. */}
        </div>
      )}
    </Modal>
  );
}

// ── Producción por persona ────────────────────────────────────────────────────────────────────
function Produccion() {
  const [desde, setDesde] = useState(hoyGT());
  const [hasta, setHasta] = useState(hoyGT());
  const [datos, setDatos] = useState(null);
  const [error, setError] = useState("");
  const [abierta, setAbierta] = useState(null);
  const [buscar, setBuscar] = useState("");
  const [orden, setOrden] = useState("banda"); // "banda" | "ranking"
  const [verRanking, setVerRanking] = useState(false);
  // Análisis del día (2 dic 2026): libras = personas × horas × ritmo contra el día anterior trabajado.
  const [verAnalisis, setVerAnalisis] = useState(false);
  // "Ver por producto": despliega el ritmo (Lb/hora) de cada producto en tarjetas, gráfica y tabla.
  const [porProducto, setPorProducto] = useState(false);
  // Exportación y venta local por separado (usuario, 27 nov 2026): son trabajos y pagos distintos. Todo
  // el reporte (tarjetas, gráfica, tabla, Excel y Ranking PDF) es del destino elegido.
  const [destino, setDestino] = useState("EXPORTACION");
  const titulo = DESTINOS_REPORTE[destino].titulo;

  const cargar = useCallback(() => { setError(""); return pedir(`${API}/reporte?desde=${desde}&hasta=${hasta}`).then(setDatos).catch(e => setError(e.message)); }, [desde, hasta]);
  useEffect(() => { cargar(); }, [cargar]);

  // Sin destino (no debería haber) cuenta como exportación.
  const deDestino = (d) => (d === "LOCAL" ? "LOCAL" : "EXPORTACION") === destino;
  const filas = useMemo(() => (datos?.filas ?? []).filter(f => deDestino(f.Destino)), [datos, destino]); // eslint-disable-line react-hooks/exhaustive-deps
  const bandejasDestino = useMemo(() => (datos?.tiempos?.bandejas ?? []).filter(b => deDestino(b[3])), [datos, destino]); // eslint-disable-line react-hooks/exhaustive-deps
  // Productos pesados en este destino y periodo, en orden fijo (Coco, Plano, P&D…).
  const productos = useMemo(() => ordenarProductos(new Set(filas.map(f => productoDe(f.ClaseSalida)))), [filas]);
  const variosProductos = productos.length > 1;
  const cuenta = useMemo(() => {
    const c = { EXPORTACION: 0, LOCAL: 0 };
    for (const f of datos?.filas ?? []) c[f.Destino === "LOCAL" ? "LOCAL" : "EXPORTACION"] += f.Bandejas;
    return c;
  }, [datos]);

  const porPersona = useMemo(() => {
    const m = new Map();
    for (const f of filas) {
      const x = m.get(f.Codigo) ?? { Codigo: f.Codigo, Nombre: f.Nombre, MesaCodigo: f.MesaCodigo, MesaNombre: f.MesaNombre, Posicion: f.Posicion, Bandejas: 0, Kg: 0, BajoPeso: 0, SobrePeso: 0, Dias: new Set(), filas: [], LbPor: {}, BandejasPor: {} };
      x.Bandejas += f.Bandejas; x.Kg += f.Kg; x.BajoPeso += f.BajoPeso ?? 0; x.SobrePeso += f.SobrePeso ?? 0; x.Dias.add(f.Fecha); x.filas.push(f);
      const prod = productoDe(f.ClaseSalida);
      x.LbPor[prod] = (x.LbPor[prod] ?? 0) + f.Kg * LB_POR_KG;
      x.BandejasPor[prod] = (x.BandejasPor[prod] ?? 0) + f.Bandejas;
      if (f.MesaCodigo) { x.MesaCodigo = f.MesaCodigo; x.MesaNombre = f.MesaNombre; x.Posicion = f.Posicion; } // la más reciente
      m.set(f.Codigo, x);
    }
    // Lb/hora con el MISMO cálculo de destajo (calcularLbHora): bloques desde la entrada al área del día
    // hasta cada bandeja, sin pausas en áreas sin paga; libra válida ÷ horas (usuario, 26 nov 2026).
    const t = datos?.tiempos;
    const tasa = new Map();
    const tasaPor = new Map(); // código → { producto: Lb/hora }
    const ponderadaPor = {};
    let ponderada = null;
    if (t) {
      const entradasDe = new Map();
      for (const [c, i, s] of t.entradas) (entradasDe.get(c) ?? entradasDe.set(c, []).get(c)).push([i, s]);
      const entrada = (c, h) => {
        let mejor = null;
        for (const [i, s] of entradasDe.get(c) ?? []) if (i <= h && (s == null || s >= h) && (mejor == null || i > mejor)) mejor = i;
        return mejor;
      };
      const pesadas = bandejasDestino.map(([c, h, g]) => ({ IdEmpleado: c, Nombre: c, FechaHora: h, Kilos: g / 1000, EntradaArea: entrada(c, h) }));
      const pausas = t.pausas.map(([c, i, s]) => ({ IdEmpleado: c, FechaHora: i, FechaSalida: s }));
      const filasLb = calcularLbHora(pesadas, () => ({ key: "EMPANIZADO", campos: {} }), pausas);
      for (const f of filasLb) tasa.set(f.IdEmpleado, f.LbPorHora);
      ponderada = totalLbHora(filasLb).PromedioLbHora;
      // Por producto: la MISMA secuencia de bandejas de cada persona, con el producto como grupo. Cada
      // bandeja se lleva el tiempo desde la anterior (de cualquier producto), así que un producto no le
      // roba horas al otro; el total de arriba no cambia. Al cambiar de producto, el primer bloque solo
      // cuenta si dura el mínimo de destajo (como al cambiar de producto en Pelado).
      const pesadasProd = bandejasDestino.map(([c, h, g, , k]) => ({ IdEmpleado: c, Nombre: c, FechaHora: h, Kilos: g / 1000, EntradaArea: entrada(c, h), Prod: productoDe(k) }));
      const filasLbP = calcularLbHora(pesadasProd, p => ({ key: p.Prod, campos: { Prod: p.Prod } }), pausas);
      for (const f of filasLbP) (tasaPor.get(f.IdEmpleado) ?? tasaPor.set(f.IdEmpleado, {}).get(f.IdEmpleado))[f.Prod] = f.LbPorHora;
      for (const prod of new Set(filasLbP.map(f => f.Prod))) ponderadaPor[prod] = totalLbHora(filasLbP.filter(f => f.Prod === prod)).PromedioLbHora;
    }
    const lista = [...m.values()].map(x => ({ ...x, Dias: x.Dias.size, Lb: x.Kg * LB_POR_KG, LbHora: tasa.get(x.Codigo) ?? null, LbHoraPor: tasaPor.get(x.Codigo) ?? {} }))
      .sort((a, b) => (a.MesaCodigo == null) - (b.MesaCodigo == null) || String(a.MesaNombre ?? "").localeCompare(String(b.MesaNombre ?? ""), "es", { numeric: true }) || (a.Posicion ?? 0) - (b.Posicion ?? 0));
    lista.ponderada = ponderada;
    lista.ponderadaPor = ponderadaPor;
    return lista;
  }, [datos, filas, bandejasDestino]);
  const tot = porPersona.reduce((s, p) => ({ b: s.b + p.Bandejas, lb: s.lb + p.Lb }), { b: 0, lb: 0 });
  const lbPorProducto = Object.fromEntries(productos.map(pr => [pr, porPersona.reduce((s, p) => s + (p.LbPor[pr] ?? 0), 0)]));
  const verProductos = porProducto && variosProductos;
  // Buscador (usuario, 26 nov 2026): filtra SOLO la tabla; tarjetas, ponderada, gráfica y Excel siguen
  // siendo del día completo. Un número solo = esa posición exacta; el nombre de una banda = esa banda;
  // lo demás, cada palabra en nombre o código (sin importar mayúsculas ni tildes).
  // Ranking por bandejas acumuladas (usuario, 26 nov 2026); con las mismas bandejas, por libras. El
  // puesto es del día completo: buscar a alguien no le cambia el número.
  const ranking = useMemo(() => porPersona.filter(p => p.Codigo)
    .sort((a, b) => b.Bandejas - a.Bandejas || b.Lb - a.Lb || String(a.Nombre ?? "").localeCompare(String(b.Nombre ?? ""), "es"))
    .map((p, i) => ({ ...p, Puesto: i + 1 })), [porPersona]);
  const esRanking = orden === "ranking";
  const visibles = useMemo(() => {
    const base = esRanking ? ranking : porPersona;
    const q = sinTildes(buscar).trim().replace(/\s+/g, " ");
    if (!q) return base;
    if (/^\d+$/.test(q)) return base.filter(p => p.Posicion === Number(q));
    const banda = base.filter(p => sinTildes(p.MesaNombre) === q);
    if (banda.length) return banda;
    const palabras = q.split(" ");
    return base.filter(p => {
      const texto = sinTildes(`${p.Nombre} ${p.Codigo} ${p.MesaNombre ?? "sin posicion"}`);
      return palabras.every(w => texto.includes(w));
    });
  }, [porPersona, ranking, esRanking, buscar]);
  const cols = (esRanking ? 8 : 7) + productos.length;

  return (
    <div>
      <div className="flex flex-wrap items-end justify-between gap-3 mb-3">
        <div>
          <h2 className="text-2xl font-black text-stone-900 leading-tight">{titulo}</h2>
        </div>
        <div className="inline-flex rounded-xl border border-stone-300 bg-white p-1 text-sm" role="group" aria-label="Destino del reporte">
          {Object.entries(DESTINOS_REPORTE).map(([v, d]) => (
            <button key={v} onClick={() => { setDestino(v); setAbierta(null); }} aria-pressed={destino === v}
              className={`px-3 py-1.5 rounded-lg font-semibold transition flex items-center gap-2 ${destino === v ? "bg-amber-600 text-white" : "text-stone-600 hover:bg-stone-100"}`}>
              {d.titulo}
              <span className={`text-xs tabular-nums rounded-md px-1.5 ${destino === v ? "bg-white/20" : "bg-stone-100 text-stone-500"}`}>{cuenta[v].toLocaleString("es-GT")}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 mb-4 text-sm">
        <span className="text-gray-600">Del</span>
        <input type="date" value={desde} onChange={e => setDesde(e.target.value)} className="border border-gray-300 rounded-lg px-2 py-1.5" />
        <span className="text-gray-600">al</span>
        <input type="date" value={hasta} onChange={e => setHasta(e.target.value)} className="border border-gray-300 rounded-lg px-2 py-1.5" />
        <button onClick={cargar} className="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200">Actualizar</button>
        <button disabled={!filas.length} onClick={() => exportarProduccionEmpanizado(porPersona, filas, desde, hasta, titulo, productos)}
          className="ml-auto px-4 py-1.5 rounded-lg bg-emerald-600 text-white font-semibold hover:bg-emerald-700 disabled:opacity-40">Excel</button>
      </div>
      <Aviso>{error}</Aviso>
      {/* El ritmo del día (Lb/hora ponderada) es el hilo de todo el reporte: tarjeta principal, línea
          punteada en la gráfica (usuario, 26 nov 2026: "dale color"). */}
      {/* Compactas: miden lo que su número, no se estiran al ancho (usuario, 26 nov 2026: "muy grandes"). */}
      <div className="flex flex-wrap gap-2 mb-3">
        <Dato t="Personas" v={porPersona.length.toLocaleString("es-GT")} />
        <Dato t="Bandejas" v={tot.b.toLocaleString("es-GT")} />
        {destino !== "LOCAL" && <DatoCarritos carritos={(datos?.carritos ?? []).filter(c => deDestino(c[1]) && c[2] !== "")} />}
        <Dato t="Libras" v={kg(tot.lb)} u="lb" />
        {variosProductos && productos.map(pr => <Dato key={pr} t={`Libras ${pr}`} v={kg(lbPorProducto[pr])} u="lb" />)}
        <div className="rounded-lg px-3 py-1.5 shadow-sm text-white min-w-[8.5rem]" style={{ background: AMBAR }}
          title="Ritmo del día: total de libras válidas ÷ total de horas">
          <div className="text-[10px] uppercase tracking-wider text-amber-100 font-semibold">Lb/hora ponderada</div>
          <div className="text-xl font-extrabold tabular-nums leading-tight">{porPersona.ponderada == null ? "—" : kg(porPersona.ponderada)}</div>
        </div>
        {verProductos && productos.map((pr, i) => (
          <div key={pr} className="rounded-lg px-3 py-1.5 shadow-sm min-w-[8.5rem] bg-white border-l-4" style={{ borderColor: colorProducto(pr, i) }}
            title={`Ritmo de ${pr}: libras válidas de ${pr} ÷ sus horas`}>
            <div className="text-[10px] uppercase tracking-wider font-semibold" style={{ color: colorProducto(pr, i) }}>Lb/hora {pr}</div>
            <div className="text-xl font-extrabold tabular-nums leading-tight text-stone-800">{porPersona.ponderadaPor?.[pr] == null ? "—" : kg(porPersona.ponderadaPor[pr])}</div>
          </div>
        ))}
      </div>
      {destino !== "LOCAL" && <PesoCarritos carritos={(datos?.carritos ?? []).filter(c => deDestino(c[1]))} />}
      {datos?.tiempos && <RitmoDelDia bandejas={bandejasDestino} productos={verProductos ? productos : null}
        enCurso={desde === hoyGT()}
        anterior={datos.anterior ? { fecha: datos.anterior.fecha, horas: datos.anterior.horas.filter(r => deDestino(r[0])),
          minutos: (datos.anterior.minutos ?? []).filter(r => deDestino(r[0])) } : null}
        historico={datos.historico?.dias ? { ...datos.historico, horas: datos.historico.horas.filter(r => deDestino(r[0])) } : null} />}
      {porPersona.length > 0 && (
        <div className="flex flex-wrap items-center gap-3 mb-2">
          <div className="relative w-full sm:w-96">
            <svg className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-stone-400" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <circle cx="9" cy="9" r="6" /><path d="M14 14l4 4" strokeLinecap="round" />
            </svg>
            <input value={buscar} onChange={e => setBuscar(e.target.value)} onKeyDown={e => e.key === "Escape" && setBuscar("")}
              placeholder="Buscar por nombre, código, posición o banda" aria-label="Buscar persona"
              className="w-full rounded-lg border border-stone-300 bg-white pl-8 pr-8 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-amber-300 focus:border-amber-400" />
            {buscar && (
              <button onClick={() => setBuscar("")} title="Limpiar búsqueda" aria-label="Limpiar búsqueda"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 w-6 h-6 rounded-md text-stone-400 hover:text-stone-700 hover:bg-stone-100">✕</button>
            )}
          </div>
          {buscar.trim() && <span className="text-xs text-stone-500">Mostrando {visibles.length} de {porPersona.length}</span>}
          <div className="ml-auto flex items-center gap-2">
            {variosProductos && (
              <button onClick={() => setPorProducto(v => !v)} aria-pressed={porProducto}
                title="Despliega el ritmo (Lb/hora) de cada producto en las tarjetas, la gráfica y la tabla"
                className={`px-3 py-1.5 rounded-lg border text-sm font-semibold transition ${porProducto ? "bg-stone-800 border-stone-800 text-white" : "border-stone-300 bg-white text-stone-700 hover:bg-stone-100"}`}>
                {porProducto ? "▾" : "▸"} Ver por producto
              </button>
            )}
            <div className="inline-flex rounded-lg border border-stone-300 bg-white p-0.5 text-sm" role="group" aria-label="Ordenar la tabla">
              {[["banda", "Por banda"], ["ranking", "Ranking"]].map(([v, t]) => (
                <button key={v} onClick={() => setOrden(v)} aria-pressed={orden === v}
                  className={`px-3 py-1 rounded-md font-semibold transition ${orden === v ? "bg-amber-600 text-white" : "text-stone-600 hover:bg-stone-100"}`}>{t}</button>
              ))}
            </div>
            <button onClick={() => setVerRanking(true)} title="Ranking por bandejas acumuladas, para imprimir o guardar como PDF"
              className="px-3 py-1.5 rounded-lg border border-amber-600 text-amber-700 text-sm font-semibold hover:bg-amber-50">Ranking PDF</button>
            <button onClick={() => setVerAnalisis(true)} disabled={desde !== hasta}
              title={desde !== hasta ? "Elija un solo día (Del y al iguales)" : "Por qué subieron o bajaron las libras contra el día anterior trabajado: personas × horas × ritmo. Para imprimir o guardar como PDF"}
              className="px-3 py-1.5 rounded-lg bg-amber-600 text-white text-sm font-semibold hover:bg-amber-700 disabled:opacity-40 disabled:cursor-not-allowed">Análisis del día</button>
          </div>
        </div>
      )}
      <div className="bg-white rounded-xl shadow overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="bg-amber-50 text-amber-900/70 uppercase text-xs tracking-wider">
              {esRanking && <th className="px-3 py-3 text-right w-12">#</th>}
              <th className="px-3 py-3 text-left">Mesa / banda</th><th className="px-3 py-3 text-left">Pos.</th><th className="px-3 py-3 text-left">Persona</th>
              <th className="px-3 py-3 text-right">Bandejas</th>
              {productos.map((pr, i) => (
                <th key={pr} className="px-3 py-3 text-right bg-amber-100/60" title={verProductos ? `Libras de ${pr} y, debajo, su Lb/hora` : `Libras de ${pr}`}>
                  <span className="inline-flex items-center gap-1.5">{verProductos && <span className="w-2 h-2 rounded-full" style={{ background: colorProducto(pr, i) }} />}{pr}</span>
                </th>
              ))}
              <th className="px-3 py-3 text-right">{productos.length ? "Libras total" : "Libras"}</th>
              <th className="px-3 py-3 text-right" title="Libra válida ÷ horas: desde su entrada al área del día hasta cada bandeja, sin cafetería ni permisos (mismo cálculo que destajo). Rojo: menos de 4; verde: 4 o más.">Lb/hora</th>
              <th className="px-3 py-3 text-center" title="Meta de Lb/hora por persona: Coco 8, Plano 7 (si hizo de los dos, cada uno pesa por sus libras). Verde: llegó a la meta.">Meta</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {visibles.map((p, i) => (
              <FilaPersona key={p.Codigo} p={p} abierta={abierta === p.Codigo} onClick={() => setAbierta(a => (a === p.Codigo ? null : p.Codigo))}
                puesto={esRanking ? p.Puesto : null} cols={cols} productos={productos} verProductos={verProductos}
                nuevaMesa={!esRanking && i > 0 && (p.MesaNombre ?? "") !== (visibles[i - 1].MesaNombre ?? "")} />
            ))}
            {datos && porPersona.length === 0 && <tr><td colSpan={cols} className="px-4 py-10 text-center text-gray-400">Sin bandejas pesadas en esas fechas</td></tr>}
            {porPersona.length > 0 && visibles.length === 0 && (
              <tr><td colSpan={cols} className="px-4 py-8 text-center text-stone-500">
                Nadie coincide con «{buscar.trim()}». <button onClick={() => setBuscar("")} className="underline text-amber-700">Ver a todos</button>
              </td></tr>
            )}
          </tbody>
        </table>
      </div>
      {verAnalisis && desde === hasta && datos && (
        <AnalisisDiaEmpanizadoModal fecha={desde} datos={datos} destino={destino} marca={titulo} pedir={pedir} productoDe={productoDe} onCerrar={() => setVerAnalisis(false)} />
      )}
      {verRanking && (
        <RankingEmpanizadoModal lista={ranking} desde={desde} hasta={hasta} marca={titulo} onCerrar={() => setVerRanking(false)}
          totales={{ personas: porPersona.length, bandejas: tot.b, lb: tot.lb, ponderada: porPersona.ponderada }} />
      )}
    </div>
  );
}

// blue-600 (usuario, 7 dic 2026): en gris se confundía con la cuadrícula y con el día anterior. Azul =
// el histórico (recta del promedio y columna "Prom." de "Ver por hora"); ámbar = el día.
const AZUL_HIST = "#2563eb";
const AMBAR = "#D97706"; // amber-600: el color de Empanizado; validado (contraste ≥ 3:1 sobre blanco)
// Libras y ritmo por producto (usuario, 1 dic 2026): coco y plano por separado, y en venta local una
// columna por cada producto pesado. El mapa clase → producto vive en utils/empanizado.js (lo comparte
// el resumen diario del servidor).
// Colores de las líneas por producto en la gráfica (el total sigue en ámbar).
const COLOR_PRODUCTO = { Coco: "#0f766e", Plano: "#7c3aed", "P&D": "#2563eb", "Jalapeño": "#15803d", Queso: "#b45309" };
const colorProducto = (nombre, i) => COLOR_PRODUCTO[nombre] ?? ["#be185d", "#0369a1", "#4d7c0f"][i % 3];
// Menos de estas bandejas de un producto: su Lb/hora sale en gris (poco confiable, ver FilaPersona).
const MIN_BANDEJAS_LBH = 5;
// Títulos del reporte por destino (usuario, 27 nov 2026): la exportación es para Pescanova y se rotula
// con su marca, "Red Lobster"; si mañana hay otro cliente de exportación, este es el lugar.
const DESTINOS_REPORTE = {
  EXPORTACION: { titulo: "Red Lobster", sub: "exportación" },
  LOCAL: { titulo: "Empanizado venta local", sub: "venta local" },
};

// Bajo / sobre peso por carrito (usuario, 5 dic 2026): cada bandeja contra el rango de su empaque
// (lo calcula el servidor; venta local es peso libre y no se mide). c = [fecha, destino, carrito,
// bandejas, bajo, sobre, rango, hora de la primera bandeja, gramos total, gramos bajo, gramos sobre].
// Sin "en N carritos" ni la tabla por carrito (usuario, 5 dic 2026); van las libras.
function PesoCarritos({ carritos }) {
  if (!carritos.length) return null;
  const b = carritos.reduce((t, c) => t + c[3], 0), bajo = carritos.reduce((t, c) => t + c[4], 0), sobre = carritos.reduce((t, c) => t + c[5], 0);
  const lbDe = i => (carritos.reduce((t, c) => t + (c[i] ?? 0), 0) / 1000) * LB_POR_KG;
  const lbTotal = lbDe(8), lbBajo = lbDe(9), lbSobre = lbDe(10);
  return (
    <div className="bg-white rounded-xl shadow px-4 py-3 mb-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-bold text-stone-800 mr-2">Peso de las bandejas</h3>
        <div className="rounded-lg border-l-4 border-amber-500 bg-amber-50 px-3 py-1">
          <div className="text-[10px] uppercase tracking-wider text-amber-700 font-semibold">▼ Bajo peso</div>
          <div className="text-lg font-bold text-amber-700 tabular-nums leading-tight">{bajo.toLocaleString("es-GT")} <span className="text-xs font-semibold">bandejas · <span className="text-[15px] font-bold">{kg(lbBajo)} lb</span></span></div>
        </div>
        <div className="rounded-lg border-l-4 border-red-500 bg-red-50 px-3 py-1">
          <div className="text-[10px] uppercase tracking-wider text-red-700 font-semibold">▲ Sobre peso</div>
          <div className="text-lg font-bold text-red-700 tabular-nums leading-tight">{sobre.toLocaleString("es-GT")} <span className="text-xs font-semibold">bandejas · <span className="text-[15px] font-bold">{kg(lbSobre)} lb</span></span></div>
        </div>
        <div className="rounded-lg border-l-4 border-emerald-500 bg-emerald-50 px-3 py-1">
          <div className="text-[10px] uppercase tracking-wider text-emerald-700 font-semibold">En rango</div>
          <div className="text-lg font-bold text-emerald-700 tabular-nums leading-tight">{(b - bajo - sobre).toLocaleString("es-GT")} <span className="text-xs font-semibold">bandejas · <span className="text-[15px] font-bold">{kg(lbTotal - lbBajo - lbSobre)} lb</span></span></div>
        </div>
      </div>
    </div>
  );
}

const Dato = ({ t, v, u }) => (
  <div className="rounded-lg bg-white shadow-sm border-l-4 border-amber-200 px-3 py-1.5 min-w-[6.5rem]">
    <div className="text-[10px] uppercase tracking-wider text-stone-500 font-semibold">{t}</div>
    <div className="text-xl font-bold text-stone-800 tabular-nums leading-tight">{v}{u && <span className="ml-1 text-xs font-semibold text-stone-500">{u}</span>}</div>
  </div>
);

// Carritos trabajados (usuario, 23 dic 2026): números de carrito distintos con bandejas pesadas, por día
// (filas de carritosPeso: [fecha, destino, carrito, bandejas, ...]). Venta local no pide carrito.
// Un carrito lleno lleva BANDEJAS_POR_CARRITO. Con más, casi siempre son dos carritos anotados con el
// mismo número (una báscula no cambió el número: 9 dic carrito 4 = 156 bandejas en 28 min); se avisa en
// ámbar, sin cambiar el conteo, que es lo que se anotó en la báscula.
const BANDEJAS_POR_CARRITO = 88;
function DatoCarritos({ carritos }) {
  const pasados = carritos.filter(c => c[3] > BANDEJAS_POR_CARRITO);
  // Sin title: la app se usa en pantallas táctiles, donde no hay "pasar el mouse" (usuario, 23 dic 2026).
  return (
    <div className={`rounded-lg shadow-sm border-l-4 px-3 py-1.5 min-w-[6.5rem] ${pasados.length ? "bg-amber-50 border-amber-500" : "bg-white border-amber-200"}`}>
      <div className="text-[10px] uppercase tracking-wider text-stone-500 font-semibold">Carritos</div>
      <div className="text-xl font-bold text-stone-800 tabular-nums leading-tight">{carritos.length.toLocaleString("es-GT")}</div>
      {pasados.length > 0 && (
        <div className="text-[10px] font-semibold text-amber-700 leading-tight">
          ▲ {pasados.length} con más de {BANDEJAS_POR_CARRITO}
        </div>
      )}
    </div>
  );
}

// Diferencia de libras contra el día anterior: ▲ verde si este día va arriba, ▼ rojo si va abajo, con el %.
function DifLibras({ hoy, antes }) {
  if (hoy == null || !antes) return <span className="text-stone-400">—</span>;
  const dif = hoy - antes, pct = (dif / antes) * 100;
  return (
    <span className={dif >= 0 ? "text-emerald-700" : "text-red-700"}>
      {dif >= 0 ? "▲ +" : "▼ "}{kg(dif)} <span className="text-[10px] opacity-80">({dif >= 0 ? "+" : ""}{pct.toFixed(1)} %)</span>
    </span>
  );
}

// Ritmo del día: libras por persona en cada hora del reloj = libras pesadas en esa hora ÷ personas que
// pesaron en esa hora (en un rango de varios días, persona-día). Línea punteada = ritmo del día
// (Lb/hora ponderada). Línea gris = el día anterior trabajado a la misma hora, para comparar el ritmo
// (usuario, 27 nov 2026); llega ya sumada del servidor: [destino, hora, gramos, personas, bandejas].
// Histórico por hora (promedio de los últimos 20 días trabajados) solo en "Ver por hora", sin mínimo
// ni máximo (usuario, 5 dic 2026);
// la banda y la línea punteada en la gráfica se quitaron (usuario, 5 dic 2026).
function RitmoDelDia({ bandejas, anterior = null, historico = null, productos = null, enCurso = false }) {
  // Día en curso: la hora en curso y el total se comparan contra el día anterior cortado al MISMO MINUTO
  // de la última bandeja (usuario, 7 dic 2026: comparar la hora a medias contra la hora completa de ayer
  // inflaba la diferencia). Día cerrado: días completos.
  const corte = useMemo(() => (enCurso && bandejas.length ? bandejas.reduce((m, b) => (b[1].slice(11, 16) > m ? b[1].slice(11, 16) : m), "00:00") : null), [bandejas, enCurso]);
  const antesHasta = (h = null) => (anterior?.minutos ?? []).reduce((t, [, m, g]) =>
    t + ((h == null || Number(m.slice(0, 2)) === h) && (!corte || m <= corte) ? (g / 1000) * LB_POR_KG : 0), 0);
  const [hover, setHover] = useState(null);
  // El ancho del dibujo = el de la pantalla, en píxeles: así la letra no se encoge en pantallas chicas
  // (usuario, 26 nov 2026); solo se acorta la gráfica.
  const caja = useRef(null);
  const [anchoPx, setAnchoPx] = useState(960);
  const horas = useMemo(() => {
    const m = new Map();
    for (const [c, t, g, , k] of bandejas) {
      const h = Number(t.slice(11, 13));
      const x = m.get(h) ?? { g: 0, b: 0, p: new Set(), pr: {} };
      x.g += g; x.b += 1; x.p.add(`${t.slice(0, 10)}|${c}`);
      // Por producto: libras de ese producto en la hora ÷ personas que pesaron ese producto en la hora.
      const prod = productoDe(k);
      const y = x.pr[prod] ?? (x.pr[prod] = { g: 0, p: new Set() });
      y.g += g; y.p.add(`${t.slice(0, 10)}|${c}`);
      m.set(h, x);
    }
    if (!m.size) return [];
    const hi = new Map((historico?.horas ?? []).map(([, h, prom, n, g, p]) => [h, { prom, n, g: Number(g) || 0, p: Number(p) || 0 }]));
    const ant = new Map((anterior?.horas ?? []).map(([, h, g, p, b]) => [h, { lb: (g / 1000) * LB_POR_KG, p, b }]));
    // El eje cubre las horas de los dos días: así se ve hasta dónde llegó ayer a esta misma hora.
    const hs = [...m.keys(), ...ant.keys()], out = [];
    for (let h = Math.min(...hs); h <= Math.max(...hs); h++) {
      const x = m.get(h), a = ant.get(h);
      const lb = x ? (x.g / 1000) * LB_POR_KG : 0;
      const prod = {};
      for (const [nombre, y] of Object.entries(x?.pr ?? {})) prod[nombre] = { lbp: ((y.g / 1000) * LB_POR_KG) / y.p.size, personas: y.p.size, lb: (y.g / 1000) * LB_POR_KG };
      out.push({ h, lb, b: x?.b ?? 0, personas: x?.p.size ?? 0, lbp: x ? lb / x.p.size : null, prod,
        ant: a ? { lb: a.lb, b: a.b, personas: a.p, lbp: a.lb / a.p } : null, hist: hi.get(h) ?? null });
    }
    return out;
  }, [bandejas, anterior, historico]);
  const hayAnterior = horas.some(x => x.ant);
  const diaAnterior = anterior?.fecha ? `${anterior.fecha.slice(8, 10)}/${anterior.fecha.slice(5, 7)}` : "";
  // Promedio general (usuario, 7 dic 2026): UNA recta, no la curva por hora = todas las libras ÷ todas las
  // personas-hora de los últimos días trabajados (ponderado, todas las horas del día).
  const promGeneral = useMemo(() => {
    const hs = historico?.horas ?? [];
    const g = hs.reduce((t, r) => t + (Number(r[4]) || 0), 0), p = hs.reduce((t, r) => t + (Number(r[5]) || 0), 0);
    return p > 0 ? ((g / 1000) * LB_POR_KG) / p : null;
  }, [historico]);
  useEffect(() => {
    const el = caja.current;
    if (!el || typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver(([e]) => setAnchoPx(Math.max(320, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, [horas.length > 0]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!horas.length) return <div ref={caja} />;

  // 230 px de alto (usuario, 3 dic 2026: con las barras de libras necesita un poco más que los 180 de antes).
  const W = anchoPx, H = 230, L = 34, R = 14, T = 20, B = 24;
  const vals = [promGeneral, ...horas.flatMap(x => [x.lbp, x.ant?.lbp, ...(productos ?? []).map(pr => x.prod[pr]?.lbp)])].filter(v => v != null);
  const bruto = Math.max(...vals) * 1.15;
  const paso = [1, 2, 2.5, 5, 10, 20, 25, 50].find(s => bruto / s <= 3) ?? 100;
  const tope = Math.ceil(bruto / paso) * paso;
  const n = horas.length;
  // Cada hora es una franja (las barras necesitan su ancho); el punto va al centro de la franja.
  const ancho = (W - L - R) / n;
  const X = i => L + ancho * (i + 0.5);
  const Y = v => T + (1 - v / tope) * (H - T - B);
  // Barras de libras pesadas en la hora (usuario, 3 dic 2026), en su propia escala: la más alta llega a
  // la mitad de la gráfica, para que no tape las líneas de ritmo. El valor va escrito en la barra.
  const maxLb = Math.max(...horas.flatMap(x => [x.lb, x.ant?.lb ?? 0]), 1);
  const altoBarra = v => (v / maxLb) * (H - T - B) * 0.5;
  const barW = Math.max(6, Math.min(30, ancho * (hayAnterior ? 0.3 : 0.45)));
  // La línea se corta donde una hora no tuvo bandejas (no se inventa el tramo).
  let d = "", abierto = false;
  horas.forEach((x, i) => {
    if (x.lbp == null) { abierto = false; return; }
    d += `${abierto ? "L" : "M"}${X(i)},${Y(x.lbp)} `; abierto = true;
  });
  // Etiqueta en CADA punto (usuario, 26 nov 2026): arriba del punto; debajo si es un valle (más bajo que
  // sus vecinos) o si arriba se saldría de la gráfica. En los extremos se alinea hacia adentro.
  const posEtiqueta = i => {
    const v = horas[i].lbp, a = horas[i - 1]?.lbp, s = horas[i + 1]?.lbp;
    const valle = (a == null || v < a) && (s == null || v < s) && (a != null || s != null);
    const y = Y(v);
    const abajo = (valle && y + 16 < H - B) || y - 10 < 10;
    return { y: abajo ? y + 16 : y - 9, ancla: "middle" };
  };
  let dAnt = "", abiertoAnt = false;
  horas.forEach((x, i) => {
    if (x.ant == null) { abiertoAnt = false; return; }
    dAnt += `${abiertoAnt ? "L" : "M"}${X(i)},${Y(x.ant.lbp)} `; abiertoAnt = true;
  });
  const GRIS_ANT = "#a8a29e"; // stone-400: el día anterior es referencia, no compite con el de hoy
  // Una línea por producto (solo con "Ver por producto"); se corta donde el producto no tuvo bandejas.
  const lineasProducto = (productos ?? []).map((pr, i) => {
    let dp = "", ab = false;
    horas.forEach((x, k) => {
      const v = x.prod[pr]?.lbp;
      if (v == null) { ab = false; return; }
      dp += `${ab ? "L" : "M"}${X(k)},${Y(v)} `; ab = true;
    });
    return { pr, d: dp, color: colorProducto(pr, i) };
  });
  const etiqueta = h => `${h}:00`;
  const hv = hover != null ? horas[hover] : null;

  return (
    <div className="bg-white rounded-xl shadow p-4 mb-4">
      <div className="flex flex-wrap items-baseline gap-x-3 mb-1">
        <h3 className="font-bold text-stone-800">Ritmo del día</h3>
        <span className="ml-auto flex flex-wrap items-center gap-x-4 gap-y-1 text-xs font-semibold text-stone-600">
          <span className="flex items-center gap-1.5">
            <svg width="12" height="10" aria-hidden="true"><rect width="12" height="10" rx="2" fill="#fcd9a8" /></svg>
            libras{hayAnterior && <svg width="12" height="10" className="ml-1" aria-hidden="true"><rect width="12" height="10" rx="2" fill="#e7e5e4" /></svg>}{hayAnterior && " libras día anterior"}
          </span>
          {(hayAnterior || lineasProducto.length > 0) && (
            <span className="flex items-center gap-1.5">
              <svg width="22" height="8" aria-hidden="true"><line x1="0" x2="22" y1="4" y2="4" stroke={AMBAR} strokeWidth="2" /><circle cx="11" cy="4" r="3" fill={AMBAR} /></svg>
              {lineasProducto.length ? "total" : "este día"}
            </span>
          )}
          {lineasProducto.map(l => (
            <span key={l.pr} className="flex items-center gap-1.5">
              <svg width="22" height="8" aria-hidden="true"><line x1="0" x2="22" y1="4" y2="4" stroke={l.color} strokeWidth="2" /><circle cx="11" cy="4" r="3" fill={l.color} /></svg>
              {l.pr}
            </span>
          ))}
          {hayAnterior && (<>
            <span className="flex items-center gap-1.5">
              <svg width="22" height="8" aria-hidden="true"><line x1="0" x2="22" y1="4" y2="4" stroke={GRIS_ANT} strokeWidth="2" /><circle cx="11" cy="4" r="3" fill={GRIS_ANT} /></svg>
              día anterior ({diaAnterior})
            </span>
          </>)}
          {promGeneral != null && (
            <span className="flex items-center gap-1.5">
              <svg width="22" height="8" aria-hidden="true"><line x1="0" x2="22" y1="4" y2="4" stroke={AZUL_HIST} strokeWidth="1.5" strokeDasharray="5 4" strokeOpacity="0.7" /></svg>
              promedio {historico.dias} días
            </span>
          )}
        </span>
      </div>
      <div ref={caja} className="relative" onMouseLeave={() => setHover(null)}>
        <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} className="block" role="img"
          aria-label={`Libras por persona en cada hora, de ${etiqueta(horas[0].h)} a ${etiqueta(horas[n - 1].h)}`}>
          {Array.from({ length: Math.round(tope / paso) + 1 }, (_, k) => k * paso).map(v => (
            <g key={v}>
              <line x1={L} x2={W - R} y1={Y(v)} y2={Y(v)} stroke="#e7e5e4" strokeWidth="1" />
              <text x={L - 6} y={Y(v) + 3} textAnchor="end" fontSize="10" fill="#78716c">{v.toLocaleString("es-GT")}</text>
            </g>
          ))}
          {horas.map((x, i) => (
            <text key={x.h} x={X(i)} y={H - 6} textAnchor="middle" fontSize="10" fill={hover === i ? "#292524" : "#78716c"} fontWeight={hover === i ? 700 : 400}>{etiqueta(x.h)}</text>
          ))}
          {hv && <rect x={X(hover) - ancho / 2} y={T - 6} width={ancho} height={H - B - T + 6} fill="#f5f5f4" />}
          {/* Barras de libras: día anterior (gris, izquierda) y este día (ámbar claro, derecha). */}
          {horas.map((x, i) => {
            const base = H - B, hoyX = hayAnterior ? X(i) + 1 : X(i) - barW / 2;
            const hb = altoBarra(x.lb), ha = x.ant ? altoBarra(x.ant.lb) : 0;
            return (
              <g key={`b${x.h}`}>
                {x.ant && <>
                  <rect x={X(i) - barW - 1} y={base - ha} width={barW} height={ha} rx="2" fill="#e7e5e4" />
                  <text x={X(i) - barW / 2 - 1} y={ha > 16 ? base - ha + 11 : base - ha - 3} textAnchor="middle" fontSize="9.5" fontWeight="600" fill="#78716c">{Math.round(x.ant.lb).toLocaleString("es-GT")}</text>
                </>}
                {x.lb > 0 && <>
                  <rect x={hoyX} y={base - hb} width={barW} height={hb} rx="2" fill="#fcd9a8" />
                  <text x={hoyX + barW / 2} y={hb > 16 ? base - hb + 11 : base - hb - 3} textAnchor="middle" fontSize="9.5" fontWeight="700" fill="#92400e">{Math.round(x.lb).toLocaleString("es-GT")}</text>
                  {/* ▲/▼ contra el día anterior a la misma hora (usuario, 3 dic 2026), como en "Ver por hora":
                      debajo del número si cabe en la barra; si la barra es bajita, encima del número. */}
                  {x.ant && Math.round(x.lb) !== Math.round(x.ant.lb) && (
                    <text x={hoyX + barW / 2} y={hb > 28 ? base - hb + 23 : hb > 16 ? base - hb - 3 : base - hb - 14} textAnchor="middle" fontSize="10"
                      fill={x.lb > x.ant.lb ? "#047857" : "#b91c1c"}>{x.lb > x.ant.lb ? "▲" : "▼"}</text>
                  )}
                </>}
              </g>
            );
          })}
          {promGeneral != null && (
            <g>
              <line x1={L} x2={W - R} y1={Y(promGeneral)} y2={Y(promGeneral)} stroke={AZUL_HIST} strokeWidth="1.5" strokeDasharray="5 4" strokeOpacity="0.7" />
              <text x={W - R - 2} y={Y(promGeneral) - 5} textAnchor="end" fontSize="10.5" fontWeight="700" fill={AZUL_HIST} fillOpacity="0.7"
                stroke="#fff" strokeWidth="3" paintOrder="stroke">Promedio {historico.dias} días · {kg(promGeneral)}</text>
            </g>
          )}
          {/* Día anterior debajo de la de hoy: gris, sin etiquetas fijas (los valores, en "Ver por hora"). */}
          <path d={dAnt} fill="none" stroke={GRIS_ANT} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
          {horas.map((x, i) => x.ant != null && (
            <circle key={`a${x.h}`} cx={X(i)} cy={Y(x.ant.lbp)} r={hover === i ? 5 : 3} fill={GRIS_ANT} stroke="#fff" strokeWidth="1.5" />
          ))}
          {lineasProducto.map(l => (
            <g key={l.pr}>
              <path d={l.d} fill="none" stroke={l.color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
              {horas.map((x, i) => x.prod[l.pr]?.lbp != null && (
                <circle key={x.h} cx={X(i)} cy={Y(x.prod[l.pr].lbp)} r={hover === i ? 5 : 3} fill={l.color} stroke="#fff" strokeWidth="1.5" />
              ))}
            </g>
          ))}
          <path d={d} fill="none" stroke={AMBAR} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
          {horas.map((x, i) => x.lbp != null && (
            <circle key={x.h} cx={X(i)} cy={Y(x.lbp)} r={hover === i ? 6 : 4} fill={AMBAR} stroke="#fff" strokeWidth="2" />
          ))}
          {horas.map((x, i) => {
            if (x.lbp == null) return null;
            const { y, ancla } = posEtiqueta(i);
            return (
              <text key={`l${x.h}`} x={X(i) + (ancla === "start" ? -4 : ancla === "end" ? 4 : 0)} y={y} textAnchor={ancla}
                fontSize="11" fontWeight="700" fill="#292524" stroke="#fff" strokeWidth="3" paintOrder="stroke">{kg(x.lbp, 1)}</text>
            );
          })}
          {horas.map((x, i) => (
            <rect key={`h${x.h}`} x={X(i) - ancho / 2} y={0} width={ancho} height={H} fill="transparent"
              onMouseEnter={() => setHover(i)} onClick={() => setHover(i)} />
          ))}
        </svg>
      </div>
      <details className="mt-1 text-xs">
        <summary className="cursor-pointer text-stone-500 hover:text-stone-700">Ver por hora</summary>
        <table className="mt-2 w-full max-w-3xl text-xs tabular-nums">
          <thead><tr className="text-stone-500 text-left"><th className="py-1">Hora</th><th className="text-right">Personas</th><th className="text-right pl-4">Libras</th><th className="text-right">Lb por persona</th>
            {historico && <th className="text-right pl-4" title={`Promedio ponderado de los últimos ${historico.dias} días trabajados (${historico.desde?.slice(8, 10)}/${historico.desde?.slice(5, 7)} – ${historico.hasta?.slice(8, 10)}/${historico.hasta?.slice(5, 7)})`}>Prom. últimos {historico.dias} días</th>}
            {hayAnterior && <><th className="text-right pl-4">Libras {diaAnterior}</th><th className="text-right">Lb por persona {diaAnterior}</th><th className="text-right pl-4">Dif. libras</th></>}</tr></thead>
          <tbody className="divide-y divide-stone-100">
            {horas.map(x => (
              <tr key={x.h}><td className="py-0.5">{etiqueta(x.h)} – {etiqueta(x.h + 1)}</td><td className="text-right">{x.b ? x.personas : "—"}</td>
                <td className="text-right pl-4">{x.b ? kg(x.lb) : "—"}</td><td className="text-right font-semibold">{x.lbp == null ? "—" : kg(x.lbp)}</td>
                {historico && (x.hist ? <td className="text-right pl-4" style={{ color: AZUL_HIST }}>{kg(x.hist.prom)}</td>
                  : <td className="text-right pl-4 text-stone-300">—</td>)}
                {hayAnterior && <><td className="text-right text-stone-500 pl-4">{x.ant ? kg(x.ant.lb) : "—"}</td><td className="text-right text-stone-500">{x.ant ? kg(x.ant.lbp) : "—"}</td>
                  <td className="text-right pl-4"><DifLibras hoy={x.b ? x.lb : null} antes={corte && x.h === Number(corte.slice(0, 2)) && anterior?.minutos?.length ? antesHasta(x.h) : x.ant?.lb ?? null} /></td></>}</tr>
            ))}
          </tbody>
          {/* Comparación de libras a la MISMA hora: solo las horas que este día ya tiene (usuario, 27 nov 2026). */}
          {hayAnterior && (() => {
            const con = horas.filter(x => x.b);
            if (!con.length) return null;
            const hoy = con.reduce((t, x) => t + x.lb, 0);
            // Ayer: al mismo minuto si el día va en curso; completo si ya cerró.
            const antes = anterior?.minutos?.length ? antesHasta() : con.reduce((t, x) => t + (x.ant?.lb ?? 0), 0);
            // Promedios del total, PONDERADOS (usuario, 5 dic 2026): libras ÷ personas sumando las horas
            // que este día ya tiene; el histórico y el día anterior, sobre esas mismas horas.
            const pHoy = con.reduce((t, x) => t + x.personas, 0);
            const pAnt = con.reduce((t, x) => t + (x.ant?.personas ?? 0), 0);
            const gH = con.reduce((t, x) => t + (x.hist?.g ?? 0), 0), pH = con.reduce((t, x) => t + (x.hist?.p ?? 0), 0);
            return (
              <tfoot><tr className="border-t-2 border-stone-300 font-semibold">
                <td className="py-1" colSpan={2}>{corte ? `Total hasta las ${corte}` : "Total del día"}</td>
                <td className="text-right pl-4">{kg(hoy)}</td><td className="text-right">{pHoy ? kg(hoy / pHoy) : "—"}</td>
                {historico && <td className="text-right pl-4" style={{ color: AZUL_HIST }}>{pH ? kg((gH / 1000) * LB_POR_KG / pH) : "—"}</td>}
                <td className="text-right pl-4 text-stone-500">{kg(antes)}</td><td className="text-right text-stone-500">{pAnt ? kg(antes / pAnt) : "—"}</td>
                <td className="text-right pl-4"><DifLibras hoy={hoy} antes={antes} /></td>
              </tr></tfoot>
            );
          })()}
        </table>
      </details>
    </div>
  );
}

const sinTildes = s => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

// Lb/hora: menos de 4 en rojo, de 4 para arriba en verde (usuario, 26 nov 2026). Se compara el número
// YA REDONDEADO a 2 decimales: 3.998 se ve "4.00" y debe salir verde.
const META_LBH = 4;

// Meta en Lb/hora por persona (usuario, 18 dic 2026; antes era en bandejas del día): Plano 7, Coco 8.
// Es un ritmo, así que no se multiplica por los días. Si hizo de los dos, cada producto pesa por sus
// libras: avance = Σ libras × (Lb/hora del producto ÷ su meta) ÷ Σ libras, y la meta de la persona es
// la que le toca por esa mezcla (Σ libras ÷ Σ libras/meta). Otros productos no tienen meta.
const META_LBH_PRODUCTO = { Coco: 8, Plano: 7 };
function avanceMeta(p) {
  let lb = 0, logro = 0, horasMeta = 0;
  for (const [pr, meta] of Object.entries(META_LBH_PRODUCTO)) {
    const l = p.LbPor?.[pr] ?? 0, r = p.LbHoraPor?.[pr];
    if (!l || r == null) continue;
    lb += l; logro += l * (r / meta); horasMeta += l / meta;
  }
  if (!lb) return null;
  const avance = logro / lb, meta = lb / horasMeta;
  // Redondeado a 2 decimales como se ve la Lb/hora: 7.996 se ve "8.00" y cuenta como meta.
  const faltan = Math.round(avance * meta * 100) / 100 >= Math.round(meta * 100) / 100 ? 0 : meta * (1 - avance);
  return { avance, faltan, meta };
}

function CeldaMeta({ p }) {
  const m = avanceMeta(p);
  if (!m) return <td className="px-3 py-2 text-center text-gray-300">—</td>;
  const pct = Math.min(100, Math.round(m.avance * 100));
  if (m.faltan === 0) return (
    <td className="px-3 py-2 text-center" title={`Llegó a la meta de ${m.meta.toFixed(2)} lb/hora (${Math.round(m.avance * 100)} %)`}>
      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-600 text-white px-2 py-0.5 text-xs font-bold whitespace-nowrap">
        <svg viewBox="0 0 24 24" className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M5 12.5l4.5 4.5L19 7.5" />
        </svg>
        Meta
      </span>
    </td>
  );
  return (
    <td className="px-3 py-2" title={`${pct} % de la meta de ${m.meta.toFixed(2)} lb/hora; le faltan ${m.faltan.toFixed(2)} lb/hora`}>
      <div className="text-[11px] text-stone-500 text-right tabular-nums whitespace-nowrap">faltan {m.faltan.toFixed(2)} lb/h</div>
      <div className="h-1.5 rounded-full bg-stone-200 overflow-hidden"><div className="h-full bg-amber-500" style={{ width: `${pct}%` }} /></div>
    </td>
  );
}

function FilaPersona({ p, abierta, onClick, nuevaMesa, puesto = null, cols = 6, productos = [], verProductos = false }) {
  const color = p.LbHora == null ? "" : Math.round(p.LbHora * 100) / 100 < META_LBH ? "bg-red-50 text-red-700" : "bg-emerald-50 text-emerald-700";
  return (
    <>
      <tr onClick={onClick} className={`cursor-pointer hover:bg-amber-50 ${nuevaMesa ? "border-t-2 border-amber-200" : ""}`}>
        {puesto != null && (
          <td className="px-3 py-2 text-right">
            <span className={`inline-flex items-center justify-center min-w-[1.75rem] h-7 rounded-full px-1.5 text-xs font-extrabold tabular-nums ${puesto <= 3 ? "bg-amber-600 text-white" : "bg-stone-100 text-stone-700"}`}>{puesto}</span>
          </td>
        )}
        <td className="px-3 py-2">{p.MesaNombre
          ? <span className="inline-block rounded-md bg-amber-100 text-amber-900 px-2 py-0.5 text-xs font-semibold">{p.MesaNombre}</span>
          : <span className="text-gray-400">sin posición</span>}</td>
        <td className="px-3 py-2 font-mono font-bold text-stone-700">{p.Posicion ?? ""}</td>
        <td className="px-3 py-2">{titulo(p.Nombre)} <span className="text-xs text-gray-400 font-mono">{p.Codigo}</span></td>
        <td className="px-3 py-2 text-right tabular-nums">{p.Bandejas.toLocaleString("es-GT")}</td>
        {productos.map(pr => {
          const lb = p.LbPor?.[pr], lbh = p.LbHoraPor?.[pr], pocas = (p.BandejasPor?.[pr] ?? 0) < MIN_BANDEJAS_LBH;
          const c = lbh == null || pocas ? "text-stone-400" : Math.round(lbh * 100) / 100 < META_LBH ? "text-red-700" : "text-emerald-700";
          return (
            <td key={pr} className="px-3 py-2 text-right tabular-nums bg-amber-50/40">
              {lb ? kg(lb) : <span className="text-gray-300">—</span>}
              {verProductos && lb > 0 && (
                <div className={`text-[11px] font-semibold leading-tight ${c}`}
                  title={pocas ? `Solo ${p.BandejasPor?.[pr] ?? 0} bandejas de ${pr}: Lb/hora poco confiable` : `Lb/hora de ${pr}`}>
                  {lbh == null ? "— lb/h" : `${kg(lbh)} lb/h`}
                </div>
              )}
            </td>
          );
        })}
        <td className="px-3 py-2 text-right tabular-nums font-semibold">{kg(p.Lb)}</td>
        <td className="px-3 py-2 text-right tabular-nums">
          {p.LbHora == null ? <span className="text-gray-400">—</span>
            : <span className={`inline-block min-w-[3.5rem] rounded-md px-2 py-0.5 font-bold ${color}`}>{kg(p.LbHora)}</span>}
        </td>
        <CeldaMeta p={p} />
      </tr>
      {abierta && (
        <tr><td colSpan={cols} className="bg-slate-50 px-6 py-2">
          <table className="w-full text-xs">
            <thead><tr className="text-gray-500 text-left"><th className="py-1">Fecha</th><th>Lote</th><th>Producto</th><th>Destino</th><th>Horario</th><th className="text-right">Bandejas</th><th className="text-right">Libras</th></tr></thead>
            <tbody>
              {p.filas.map((f, i) => (
                <tr key={i}><td className="py-0.5">{f.Fecha}</td><td className="font-mono">{f.Lote}</td><td>{f.ClaseSalida} {f.DescripcionClaseSalida} · {f.DescripcionTalla}</td>
                  <td>{DESTINO[f.Destino]?.txt ?? f.Destino}</td><td>{f.Primera}–{f.Ultima}</td><td className="text-right">{f.Bandejas}</td><td className="text-right">{kg(f.Kg * LB_POR_KG)}</td></tr>
              ))}
            </tbody>
          </table>
        </td></tr>
      )}
    </>
  );
}
