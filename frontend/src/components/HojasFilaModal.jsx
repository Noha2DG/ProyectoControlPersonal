import { useState, useEffect, useMemo } from "react";
import { createPortal } from "react-dom";
import { authHeader } from "../context/AuthContext.jsx";

// Hojas de fila del contenedor (exportación) — BORRADOR, 7 dic 2026.
// Reemplaza la hoja que hoy se llena a mano y se pega al terminar cada fila del contenedor:
//   FILA No. 01
//   26/30 P&D T-ON            ← agrupado por talla + tipo de producto (proceso)
//     G149Q008 = 9            ← debajo, cada lote con sus masters
//   78 MASTER                 ← total de la fila, grande
// Una hoja carta por fila. Se arma con lo ya escaneado en la remisión (LineaContenedor de cada
// master), así que lo impreso es exactamente lo que el sistema dice que va en esa fila.

// "26/30" → 26 para ordenar tallas de la más grande (número menor) a la más chica; lo que no sea
// numérico va al final en orden alfabético.
const ordenTalla = (t) => {
  const n = parseInt(String(t ?? ""), 10);
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
};

function agruparFilas(lineas) {
  const filas = new Map();
  for (const l of lineas) {
    if (l.LineaContenedor == null) continue;
    if (!filas.has(l.LineaContenedor)) filas.set(l.LineaContenedor, new Map());
    const grupos = filas.get(l.LineaContenedor);
    const clave = `${l.DescripcionProceso}|${l.DescripcionTalla}`;
    if (!grupos.has(clave)) grupos.set(clave, { clave, proceso: l.DescripcionProceso, talla: l.DescripcionTalla, lotes: new Map(), masters: 0 });
    const g = grupos.get(clave);
    g.lotes.set(l.Lote ?? "—", (g.lotes.get(l.Lote ?? "—") ?? 0) + 1);
    g.masters += 1;
  }
  return [...filas.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([fila, grupos]) => {
      const lista = [...grupos.values()]
        .map(g => ({ ...g, lotes: [...g.lotes.entries()].sort((a, b) => a[0].localeCompare(b[0])) }))
        .sort((a, b) => String(a.proceso).localeCompare(String(b.proceso))
          || ordenTalla(a.talla) - ordenTalla(b.talla) || String(a.talla).localeCompare(String(b.talla)));
      return { fila, grupos: lista, total: lista.reduce((acc, g) => acc + g.masters, 0) };
    });
}

const DOS_COLUMNAS = { columnCount: 2, columnGap: "2.5rem", columnRule: "2px solid #000" };
// Sin esto el navegador quita bordes y fondos "decorativos" al imprimir en algunos ajustes.
const IMPRIMIR_COLOR = { WebkitPrintColorAdjust: "exact", printColorAdjust: "exact" };

// Una hoja. `impresa` = la versión de papel: alto fijo de la hoja carta para que el total quede
// siempre abajo, como en la hoja a mano. En pantalla va a escala, dentro de un marco.
function HojaFila({ f, folio, impresa }) {
  const dosColumnas = f.grupos.length > 6;
  return (
    <div className={`flex flex-col text-black bg-white ${impresa ? "h-[25.4cm] border-[3px] border-black p-[0.8cm] break-after-page last:break-after-auto" : "h-[680px] border-2 border-black shadow-sm p-6"}`}
      style={IMPRIMIR_COLOR}>
      <div className="text-center">
        <p className={`${impresa ? "text-[64pt]" : "text-5xl"} font-serif font-bold leading-none tracking-wide`}>FILA</p>
        <p className={`${impresa ? "text-[64pt]" : "text-5xl"} font-serif font-bold leading-tight`}>
          No. {String(f.fila).padStart(2, "0")}
        </p>
      </div>

      {/* Dos columnas: columnas de texto (se leen de arriba abajo, primero la izquierda) con una
          línea en medio para que se vea dónde termina una y empieza la otra (usuario, 7 dic 2026). */}
      <div className="flex-1 mt-4 min-h-0" style={dosColumnas ? DOS_COLUMNAS : undefined}>
        {f.grupos.map(g => (
          <div key={g.clave} className="mb-3 break-inside-avoid">
            <p className={`${impresa ? (dosColumnas ? "text-[16pt]" : "text-[22pt]") : (dosColumnas ? "text-base" : "text-xl")} font-bold leading-tight`}>
              {g.talla} {g.proceso}
            </p>
            {g.lotes.map(([lote, n]) => (
              <p key={lote} className={`${impresa ? (dosColumnas ? "text-[13pt]" : "text-[17pt]") : (dosColumnas ? "text-sm" : "text-base")} font-mono pl-6 leading-snug`}>
                {lote} = {n}
              </p>
            ))}
          </div>
        ))}
      </div>

      <div className="text-center">
        <p className={`${impresa ? "text-[110pt]" : "text-7xl"} font-bold leading-none tabular-nums border-b-4 border-black inline-block px-10`}>{f.total}</p>
        <p className={`${impresa ? "text-[56pt]" : "text-4xl"} font-serif font-bold leading-tight tracking-wide`}>MASTER</p>
        <p className={`${impresa ? "text-[9pt]" : "text-[10px]"} text-gray-500 mt-1`}>{folio}</p>
      </div>
    </div>
  );
}

export default function HojasFilaModal({ remisionId, onCerrar }) {
  const [remision, setRemision] = useState(null);
  const [loading, setLoading] = useState(true);
  const [elegida, setElegida] = useState("todas"); // "todas" | número de fila

  useEffect(() => {
    fetch(`/api/remisiones/${remisionId}`, { headers: authHeader() })
      .then(res => res.json())
      .then(data => { setRemision(data); setLoading(false); });
  }, [remisionId]);

  const filas = useMemo(() => (remision?.Lineas ? agruparFilas(remision.Lineas) : []), [remision]);
  const sinLinea = remision?.Lineas?.filter(l => l.LineaContenedor == null).length ?? 0;
  const aImprimir = elegida === "todas" ? filas : filas.filter(f => f.fila === elegida);

  // El navegador toma el nombre del PDF del título de la página.
  useEffect(() => {
    if (!remision?.Folio) return;
    const antes = document.title;
    document.title = `Filas ${remision.Folio}${elegida === "todas" ? "" : ` fila ${elegida}`}`;
    return () => { document.title = antes; };
  }, [remision?.Folio, elegida]);

  return (
    <>
      <div className="fixed inset-0 z-[55] flex items-center justify-center bg-black/40 p-4 print:hidden"
        onClick={(e) => { if (e.target === e.currentTarget) onCerrar(); }}>
        <div className="bg-white rounded-2xl shadow-xl w-full max-w-5xl max-h-full flex flex-col">
          <div className="px-6 py-4 border-b flex flex-wrap items-center gap-3 shrink-0">
            <h2 className="text-base font-semibold text-gray-800 mr-auto">
              Hojas de fila {remision?.Folio ? `— ${remision.Folio}` : ""}
              <span className="ml-2 text-xs font-semibold px-2 py-0.5 rounded bg-amber-100 text-amber-800 align-middle">Borrador</span>
            </h2>
            <select value={elegida} onChange={e => setElegida(e.target.value === "todas" ? "todas" : Number(e.target.value))}
              disabled={!filas.length}
              className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400">
              <option value="todas">Todas las filas ({filas.length})</option>
              {filas.map(f => <option key={f.fila} value={f.fila}>Fila {f.fila} · {f.total} masters</option>)}
            </select>
            <button onClick={() => window.print()} disabled={loading || !aImprimir.length}
              className="px-4 py-2 rounded-lg text-sm font-semibold bg-blue-600 text-white hover:bg-blue-700 transition disabled:opacity-50">
              Imprimir {elegida === "todas" ? `${aImprimir.length} hoja${aImprimir.length !== 1 ? "s" : ""}` : "hoja"}
            </button>
            <button onClick={onCerrar} className="text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg p-2 text-xl leading-none transition">&times;</button>
          </div>

          <div className="px-6 py-5 overflow-y-auto bg-gray-50">
            {loading ? <p className="text-gray-400 text-sm">Cargando…</p>
              : !remision?.Folio ? <p className="text-sm text-red-600">No se pudo cargar la remisión.</p>
              : !filas.length ? <p className="text-sm text-gray-500">Esta remisión todavía no tiene masters con línea del contenedor.</p>
              : (
                <>
                  {sinLinea > 0 && (
                    <p className="mb-3 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                      {sinLinea} master(s) sin línea del contenedor no salen en ninguna hoja.
                    </p>
                  )}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                    {aImprimir.map(f => <HojaFila key={f.fila} f={f} folio={remision.Folio} />)}
                  </div>
                </>
              )}
          </div>
        </div>
      </div>

      {/* Lo que se imprime — portado a #print-root, mismo patrón que la hoja de remisión. */}
      {aImprimir.length > 0 && createPortal(
        <div className="hidden print:block">
          <style>{"@media print { @page { size: letter; margin: 1.2cm; } }"}</style>
          {aImprimir.map(f => <HojaFila key={f.fila} f={f} folio={remision.Folio} impresa />)}
        </div>,
        document.getElementById("print-root")
      )}
    </>
  );
}
