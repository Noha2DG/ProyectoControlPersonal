import { useState, useEffect, useMemo } from "react";
import * as XLSX from "xlsx";
import { authHeader, usePuede } from "../context/AuthContext.jsx";
import { AREAS_DESTAJO, LB_POR_KG, calcularLbHora, agruparPorArea, totalLbHora } from "../utils/destajo.js";
import { RitmoDelDia } from "../pages/EmpanizadoPage.jsx";
import RankingDestajoModal from "./RankingDestajoModal.jsx";

// Producción por persona de Destajo (usuario, 24 dic 2026): el mismo reporte de Empanizado, con
// estas diferencias:
//   - Mesa de pelado en vez de banda y posición (las mesas no tienen posición). Solo con el permiso
//     mesas.reporte, igual que en Lb/Hora; quien pesó en Pelado o Descabezado sin mesa es Banda temporal.
//   - Una columna de libras por ÁREA de destajo (Descabezado, Pelado y Devenado…), con su Lb/hora
//     debajo con "Ver por área".
//   - Pesadas en vez de bandejas. Sin meta y sin colores de meta (usuario: "sin meta").
// Las libras son solo las pesadas en áreas de destajo, igual que la pestaña Lb/Persona. El Lb/hora es
// el de la pestaña Lb/Hora: calcularLbHora agrupando por área+día+talla+producto, y por persona el
// promedio ponderado (libras válidas ÷ horas) de sus filas. Así los números cuadran con ese reporte.
// El servidor solo corre las pesadas y las pausas (?solo=personas), no el reporte completo.

const kg = (n, d = 2) => (n == null ? "—" : Number(n).toLocaleString("es-GT", { minimumFractionDigits: d, maximumFractionDigits: d }));
const hoyGT = () => new Date().toLocaleDateString("sv-SE", { timeZone: "America/Guatemala" });
const titulo = s => String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase().replace(/(^|\s)\p{L}/gu, c => c.toUpperCase());
const sinTildes = s => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const AREAS_MESA = ["PELADO Y DEVENADO", "DESCABEZADO"];
const AZUL = "#1d4ed8";
const COLOR_AREA = { DU: "#0f766e", DS: "#1d4ed8", DT: "#ea580c", RD: "#b45309", RC: "#be185d" };
// Menos de estas pesadas en un área: su Lb/hora sale en gris (poco confiable).
const MIN_PESADAS_LBH = 5;

async function traer(desde, hasta) {
  const params = new URLSearchParams({ desde, hasta, solo: "personas" });
  const res = await fetch(`/api/reportes/produccion?${params}`, { headers: authHeader() });
  const d = await res.json();
  if (!res.ok) throw new Error(d.error || "No se pudo cargar el reporte");
  return d;
}

const Dato = ({ t, v, u }) => (
  <div className="rounded-lg bg-white shadow-sm border-l-4 border-blue-200 px-3 py-1.5 min-w-[6.5rem]">
    <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">{t}</div>
    <div className="text-xl font-bold text-slate-800 tabular-nums leading-tight">{v}{u && <span className="ml-1 text-xs font-semibold text-slate-500">{u}</span>}</div>
  </div>
);

export default function ProduccionPersonaDestajo() {
  const verMesas = usePuede("mesas", "reporte");
  const [desde, setDesde] = useState(hoyGT());
  const [hasta, setHasta] = useState(hoyGT());
  // Cada búsqueda lleva su clave (fechas + vuelta de "Actualizar"); está cargando mientras la clave
  // de lo que llegó no es la pedida.
  const [vuelta, setVuelta] = useState(0);
  const clave = `${desde}|${hasta}|${vuelta}`;
  const [resultado, setResultado] = useState({ clave: null, datos: null, error: "" });
  const cargando = resultado.clave !== clave;
  const datos = resultado.datos;
  const error = resultado.error;
  const [buscar, setBuscar] = useState("");
  const [orden, setOrden] = useState("mesa"); // "mesa" | "ranking"
  const [porArea, setPorArea] = useState(false);
  const [verRanking, setVerRanking] = useState(false);

  useEffect(() => {
    let vivo = true;
    traer(desde, hasta)
      .then(d => vivo && setResultado({ clave, datos: d, error: "" }))
      .catch(e => vivo && setResultado(r => ({ clave, datos: r.datos, error: e.message })));
    return () => { vivo = false; };
  }, [desde, hasta, clave]);

  // Solo las pesadas en áreas de destajo, con la Mesa (o Banda temporal) como en la pestaña Lb/Hora.
  const pesadas = useMemo(() => (datos?.porPersona ?? [])
    .filter(p => AREAS_DESTAJO.some(a => a.nombre === p.Area))
    .map(p => ({ ...p, Mesa: verMesas ? (p.Mesa ?? (AREAS_MESA.includes(p.Area) ? "BANDA TEMPORAL" : null)) : null })), [datos, verMesas]);
  const areas = useMemo(() => AREAS_DESTAJO.filter(a => pesadas.some(p => p.Area === a.nombre)), [pesadas]);
  const variasAreas = areas.length > 1;
  const verAreas = porArea && variasAreas;

  const porPersona = useMemo(() => {
    const filasLb = calcularLbHora(pesadas, agruparPorArea, datos?.pausasNoPaga ?? []);
    const m = new Map();
    // Ordenadas por hora: la mesa que queda es la de la última pesada.
    for (const p of [...pesadas].sort((a, b) => String(a.FechaHora).localeCompare(String(b.FechaHora)))) {
      const x = m.get(p.IdEmpleado) ?? { Codigo: p.IdEmpleado, Nombre: p.Nombre, Mesa: null, Pesadas: 0, Lb: 0, LbPor: {}, PesadasPor: {}, LbHoraPor: {}, LbHora: null };
      x.Pesadas += 1;
      const lb = p.Kilos * LB_POR_KG;
      x.Lb += lb;
      x.LbPor[p.Area] = (x.LbPor[p.Area] ?? 0) + lb;
      x.PesadasPor[p.Area] = (x.PesadasPor[p.Area] ?? 0) + 1;
      if (p.Mesa) x.Mesa = p.Mesa;
      m.set(p.IdEmpleado, x);
    }
    const filasDe = new Map();
    for (const f of filasLb) (filasDe.get(f.IdEmpleado) ?? filasDe.set(f.IdEmpleado, []).get(f.IdEmpleado)).push(f);
    for (const [cod, fs] of filasDe) {
      const x = m.get(cod);
      if (!x) continue;
      x.LbHora = totalLbHora(fs).PromedioLbHora;
      for (const a of areas) {
        const deArea = fs.filter(f => f.Area === a.nombre);
        if (deArea.length) x.LbHoraPor[a.nombre] = totalLbHora(deArea).PromedioLbHora;
      }
    }
    // Mesas en orden (Mesa 1, Mesa 2… Aprendizaje), luego Banda temporal y al final quien no tiene mesa.
    const rango = x => (x.Mesa == null ? 2 : x.Mesa === "BANDA TEMPORAL" ? 1 : 0);
    const lista = [...m.values()].sort((a, b) =>
      rango(a) - rango(b) || String(a.Mesa ?? "").localeCompare(String(b.Mesa ?? ""), "es", { numeric: true })
      || String(a.Nombre).localeCompare(String(b.Nombre), "es"));
    lista.ponderada = totalLbHora(filasLb).PromedioLbHora;
    lista.ponderadaPor = Object.fromEntries(areas.map(a => [a.nombre, totalLbHora(filasLb.filter(f => f.Area === a.nombre)).PromedioLbHora]));
    return lista;
  }, [pesadas, areas, datos]);

  const tot = porPersona.reduce((s, p) => ({ n: s.n + p.Pesadas, lb: s.lb + p.Lb }), { n: 0, lb: 0 });
  const lbPorArea = Object.fromEntries(areas.map(a => [a.nombre, porPersona.reduce((s, p) => s + (p.LbPor[a.nombre] ?? 0), 0)]));
  // Para la gráfica del ritmo (la misma de Empanizado): [persona, hora, gramos, —, área].
  const paraRitmo = useMemo(() => pesadas.map(p => [p.IdEmpleado, String(p.FechaHora), p.Kilos * 1000, null, p.Area]), [pesadas]);

  // Ranking por libras acumuladas; el puesto es del periodo completo (buscar no lo cambia).
  const ranking = useMemo(() => [...porPersona]
    .sort((a, b) => b.Lb - a.Lb || String(a.Nombre).localeCompare(String(b.Nombre), "es"))
    .map((p, i) => ({ ...p, Puesto: i + 1 })), [porPersona]);
  const esRanking = orden === "ranking";
  const visibles = useMemo(() => {
    const base = esRanking ? ranking : porPersona;
    const q = sinTildes(buscar).trim().replace(/\s+/g, " ");
    if (!q) return base;
    const mesa = base.filter(p => sinTildes(p.Mesa) === q);
    if (mesa.length) return mesa;
    const palabras = q.split(" ");
    return base.filter(p => {
      const texto = sinTildes(`${p.Nombre} ${p.Codigo} ${p.Mesa ?? ""}`);
      return palabras.every(w => texto.includes(w));
    });
  }, [porPersona, ranking, esRanking, buscar]);
  const cols = (esRanking ? 1 : 0) + (verMesas ? 1 : 0) + 4 + areas.length;

  const exportar = () => {
    const resumen = porPersona.map(p => {
      const fila = {};
      if (verMesas) fila["Mesa"] = p.Mesa ?? "";
      Object.assign(fila, { "Código": p.Codigo, "Nombre": p.Nombre, "Pesadas": p.Pesadas });
      for (const a of areas) {
        fila[`Libras ${a.etiqueta}`] = +Number(p.LbPor[a.nombre] ?? 0).toFixed(2);
        fila[`Lb/hora ${a.etiqueta}`] = p.LbHoraPor[a.nombre] == null ? "" : +Number(p.LbHoraPor[a.nombre]).toFixed(2);
      }
      fila["Libras"] = +p.Lb.toFixed(2);
      fila["Lb/hora"] = p.LbHora == null ? "" : +p.LbHora.toFixed(2);
      return fila;
    });
    const ws = XLSX.utils.json_to_sheet(resumen);
    ws["!cols"] = Object.keys(resumen[0] ?? {}).map(k => ({ wch: Math.max(k.length, ...resumen.map(r => String(r[k] ?? "").length)) + 2 }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Por persona");
    XLSX.writeFile(wb, `Destajo_produccion_por_persona_${desde}_a_${hasta}.xlsx`);
  };

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-4 text-sm">
        <span className="text-gray-600">Del</span>
        <input type="date" value={desde} onChange={e => setDesde(e.target.value)} className="border border-gray-300 rounded-lg px-2 py-1.5" />
        <span className="text-gray-600">al</span>
        <input type="date" value={hasta} onChange={e => setHasta(e.target.value)} className="border border-gray-300 rounded-lg px-2 py-1.5" />
        <button onClick={() => setVuelta(v => v + 1)} disabled={cargando} className="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 disabled:opacity-50">
          {cargando ? "Cargando…" : "Actualizar"}
        </button>
        <button disabled={!porPersona.length} onClick={exportar}
          className="ml-auto px-4 py-1.5 rounded-lg bg-emerald-600 text-white font-semibold hover:bg-emerald-700 disabled:opacity-40">Excel</button>
      </div>
      {error && <div className="mb-3 rounded-lg bg-red-50 border border-red-200 text-red-700 px-3 py-2 text-sm">{error}</div>}

      <div className="flex flex-wrap gap-2 mb-3">
        <Dato t="Personas" v={porPersona.length.toLocaleString("es-GT")} />
        <Dato t="Pesadas" v={tot.n.toLocaleString("es-GT")} />
        <Dato t="Libras" v={kg(tot.lb)} u="lb" />
        {variasAreas && areas.map(a => <Dato key={a.codigo} t={`Libras ${a.etiqueta}`} v={kg(lbPorArea[a.nombre])} u="lb" />)}
        <div className="rounded-lg px-3 py-1.5 shadow-sm text-white min-w-[8.5rem]" style={{ background: AZUL }}>
          <div className="text-[10px] uppercase tracking-wider text-blue-100 font-semibold">Lb/hora ponderada</div>
          <div className="text-xl font-extrabold tabular-nums leading-tight">{porPersona.ponderada == null ? "—" : kg(porPersona.ponderada)}</div>
        </div>
        {verAreas && areas.map(a => (
          <div key={a.codigo} className="rounded-lg px-3 py-1.5 shadow-sm min-w-[8.5rem] bg-white border-l-4" style={{ borderColor: COLOR_AREA[a.codigo] }}>
            <div className="text-[10px] uppercase tracking-wider font-semibold" style={{ color: COLOR_AREA[a.codigo] }}>Lb/hora {a.etiqueta}</div>
            <div className="text-xl font-extrabold tabular-nums leading-tight text-slate-800">{porPersona.ponderadaPor?.[a.nombre] == null ? "—" : kg(porPersona.ponderadaPor[a.nombre])}</div>
          </div>
        ))}
      </div>

      {paraRitmo.length > 0 && <RitmoDelDia bandejas={paraRitmo} enCurso={desde === hoyGT()} />}

      {porPersona.length > 0 && (
        <div className="flex flex-wrap items-center gap-3 mb-2">
          <div className="relative w-full sm:w-96">
            <svg className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <circle cx="9" cy="9" r="6" /><path d="M14 14l4 4" strokeLinecap="round" />
            </svg>
            <input value={buscar} onChange={e => setBuscar(e.target.value)} onKeyDown={e => e.key === "Escape" && setBuscar("")}
              placeholder={verMesas ? "Buscar por nombre, código o mesa" : "Buscar por nombre o código"} aria-label="Buscar persona"
              className="w-full rounded-lg border border-slate-300 bg-white pl-8 pr-8 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-300 focus:border-blue-400" />
            {buscar && (
              <button onClick={() => setBuscar("")} aria-label="Limpiar búsqueda"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 w-6 h-6 rounded-md text-slate-400 hover:text-slate-700 hover:bg-slate-100">✕</button>
            )}
          </div>
          {buscar.trim() && <span className="text-xs text-slate-500">Mostrando {visibles.length} de {porPersona.length}</span>}
          <div className="ml-auto flex items-center gap-2">
            {variasAreas && (
              <button onClick={() => setPorArea(v => !v)} aria-pressed={porArea}
                className={`px-3 py-1.5 rounded-lg border text-sm font-semibold transition ${porArea ? "bg-slate-800 border-slate-800 text-white" : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"}`}>
                {porArea ? "▾" : "▸"} Ver por área
              </button>
            )}
            <div className="inline-flex rounded-lg border border-slate-300 bg-white p-0.5 text-sm" role="group" aria-label="Ordenar la tabla">
              {[["mesa", verMesas ? "Por mesa" : "Por nombre"], ["ranking", "Ranking"]].map(([v, t]) => (
                <button key={v} onClick={() => setOrden(v)} aria-pressed={orden === v}
                  className={`px-3 py-1 rounded-md font-semibold transition ${orden === v ? "bg-blue-700 text-white" : "text-slate-600 hover:bg-slate-100"}`}>{t}</button>
              ))}
            </div>
            <button onClick={() => setVerRanking(true)}
              className="px-3 py-1.5 rounded-lg border border-blue-700 text-blue-700 text-sm font-semibold hover:bg-blue-50">Ranking PDF</button>
          </div>
        </div>
      )}

      <div className="bg-white rounded-xl shadow overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="bg-blue-50 text-blue-900/70 uppercase text-xs tracking-wider">
              {esRanking && <th className="px-3 py-3 text-right w-12">#</th>}
              {verMesas && <th className="px-3 py-3 text-left">Mesa</th>}
              <th className="px-3 py-3 text-left">Persona</th>
              <th className="px-3 py-3 text-right">Pesadas</th>
              {areas.map(a => (
                <th key={a.codigo} className="px-3 py-3 text-right bg-blue-100/50">
                  <span className="inline-flex items-center gap-1.5">
                    {verAreas && <span className="w-2 h-2 rounded-full" style={{ background: COLOR_AREA[a.codigo] }} />}{a.etiqueta}
                  </span>
                  {verAreas && <div className="text-[10px] font-normal normal-case tracking-normal text-slate-500">libras y lb/h</div>}
                </th>
              ))}
              <th className="px-3 py-3 text-right">{areas.length ? "Libras total" : "Libras"}</th>
              <th className="px-3 py-3 text-right">Lb/hora</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {visibles.map((p, i) => (
              <tr key={p.Codigo} className={`hover:bg-blue-50/60 ${!esRanking && verMesas && i > 0 && (p.Mesa ?? "") !== (visibles[i - 1].Mesa ?? "") ? "border-t-2 border-blue-200" : ""}`}>
                {esRanking && (
                  <td className="px-3 py-2 text-right">
                    <span className={`inline-flex items-center justify-center min-w-[1.75rem] h-7 rounded-full px-1.5 text-xs font-extrabold tabular-nums ${p.Puesto <= 3 ? "bg-blue-700 text-white" : "bg-slate-100 text-slate-700"}`}>{p.Puesto}</span>
                  </td>
                )}
                {verMesas && (
                  <td className="px-3 py-2">{p.Mesa
                    ? <span className="inline-block rounded-md bg-blue-100 text-blue-900 px-2 py-0.5 text-xs font-semibold whitespace-nowrap">{titulo(p.Mesa)}</span>
                    : <span className="text-gray-400">—</span>}</td>
                )}
                <td className="px-3 py-2">{titulo(p.Nombre)} <span className="text-xs text-gray-400 font-mono">{p.Codigo}</span></td>
                <td className="px-3 py-2 text-right tabular-nums">{p.Pesadas.toLocaleString("es-GT")}</td>
                {areas.map(a => {
                  const lb = p.LbPor[a.nombre], lbh = p.LbHoraPor[a.nombre], pocas = (p.PesadasPor[a.nombre] ?? 0) < MIN_PESADAS_LBH;
                  return (
                    <td key={a.codigo} className="px-3 py-2 text-right tabular-nums bg-blue-50/30">
                      {lb ? kg(lb) : <span className="text-gray-300">—</span>}
                      {verAreas && lb > 0 && (
                        <div className={`text-[11px] font-semibold leading-tight ${lbh == null || pocas ? "text-slate-400" : "text-slate-700"}`}>
                          {lbh == null ? "— lb/h" : `${kg(lbh)} lb/h`}{pocas && lbh != null ? " (pocas pesadas)" : ""}
                        </div>
                      )}
                    </td>
                  );
                })}
                <td className="px-3 py-2 text-right tabular-nums font-semibold">{kg(p.Lb)}</td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {p.LbHora == null ? <span className="text-gray-400">—</span>
                    : <span className="inline-block min-w-[3.5rem] rounded-md px-2 py-0.5 font-bold bg-slate-100 text-slate-800">{kg(p.LbHora)}</span>}
                </td>
              </tr>
            ))}
            {datos && !cargando && porPersona.length === 0 && (
              <tr><td colSpan={cols} className="px-4 py-10 text-center text-gray-400">Sin pesadas de destajo en esas fechas</td></tr>
            )}
            {porPersona.length > 0 && visibles.length === 0 && (
              <tr><td colSpan={cols} className="px-4 py-8 text-center text-slate-500">
                Nadie coincide con «{buscar.trim()}». <button onClick={() => setBuscar("")} className="underline text-blue-700">Ver a todos</button>
              </td></tr>
            )}
          </tbody>
        </table>
      </div>
      {verRanking && (
        <RankingDestajoModal lista={ranking} desde={desde} hasta={hasta} onCerrar={() => setVerRanking(false)}
          totales={{ personas: porPersona.length, pesadas: tot.n, lb: tot.lb, ponderada: porPersona.ponderada }} />
      )}
    </div>
  );
}
