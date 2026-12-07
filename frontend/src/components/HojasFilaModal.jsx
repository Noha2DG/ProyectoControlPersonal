import { useState, useEffect, useLayoutEffect, useMemo, useRef } from "react";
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

// ── Tamaño de letra: se MIDE, no se estima ──
// Objetivo (usuario, 7 dic 2026): letra lo más grande posible y centrada, que se achique sola cuando
// la fila trae muchos lotes, y que TODO quepa en una sola hoja. Una estimación por fórmula se quedó
// corta (la fila 22 dejaba media hoja vacía), así que cada hoja se arma fuera de la vista con las
// medidas reales del papel y se busca (búsqueda binaria) la letra más grande que no se desborda ni a
// lo alto ni a lo ancho, en una y en dos columnas; gana la que deje la letra más grande.
const ESCALA_LOTE = 0.75;    // el renglón de lote va a 3/4 del título
const MARGEN_GRUPO = 0.35;   // espacio debajo de cada grupo, en em del título
const MAX_UNA_COLUMNA = 60;  // pt del título con poco contenido
const MAX_DOS_COLUMNAS = 40;
const MIN_PT = 6;
const PREFERIR_UNA = 20;     // con una columna a ≥ 20 pt no se parte en dos aunque dos dé algo más
const HOLGURA = 0.97;        // un 3 % menos que el límite medido, por diferencias de la impresora
const ANCHO_HOJA = "19cm";   // carta (21.59 cm) − márgenes de 1.2 cm por lado, con un poco de aire
const ALTO_HOJA = "25.4cm";
const ZOOM_VISTA = 0.42;     // la vista previa es la misma hoja de papel, achicada

const DOS_COLUMNAS = { columnCount: 2, columnGap: "2.5rem", columnRule: "2px solid #000" };
// Sin esto el navegador quita bordes y fondos "decorativos" al imprimir en algunos ajustes.
const IMPRIMIR_COLOR = { WebkitPrintColorAdjust: "exact", printColorAdjust: "exact" };

function cabe(medio) {
  if (medio.scrollHeight > medio.clientHeight + 1) return false;
  // En dos columnas lo que no cabe a lo alto se va a una tercera columna, hacia el lado.
  if (medio.scrollWidth > medio.clientWidth + 1) return false;
  // Cada renglón va sin partir: si no cabe a lo ancho de su columna, se desborda y se nota aquí.
  for (const p of medio.querySelectorAll("p")) if (p.scrollWidth > p.clientWidth + 1) return false;
  return true;
}

function mayorQueCabe(medio, dosColumnas, max) {
  Object.assign(medio.style, dosColumnas ? DOS_COLUMNAS : { columnCount: "", columnGap: "", columnRule: "" });
  let lo = MIN_PT, hi = max;
  for (let i = 0; i < 14; i++) {
    const mid = (lo + hi) / 2;
    medio.style.fontSize = `${mid}pt`;
    if (cabe(medio)) lo = mid; else hi = mid;
  }
  return lo;
}

function medirHoja(hoja, nGrupos) {
  const medio = hoja.querySelector("[data-medio]");
  const una = mayorQueCabe(medio, false, MAX_UNA_COLUMNA);
  const dos = nGrupos > 1 && una < PREFERIR_UNA ? mayorQueCabe(medio, true, MAX_DOS_COLUMNAS) : 0;
  return dos > una ? { dosColumnas: true, pt: dos * HOLGURA } : { dosColumnas: false, pt: una * HOLGURA };
}

// Una hoja, siempre con las medidas del papel (en pantalla se achica con zoom). El total va siempre
// abajo, como en la hoja a mano.
function HojaFila({ f, folio, ajuste, imprimir = false }) {
  return (
    <div data-fila={f.fila}
      className={`flex flex-col text-black bg-white border-[3px] border-black p-[0.8cm] mx-auto ${imprimir ? "break-after-page last:break-after-auto" : ""}`}
      style={{ ...IMPRIMIR_COLOR, width: ANCHO_HOJA, height: ALTO_HOJA }}>
      <div className="text-center">
        <p className="text-[64pt] font-serif font-bold leading-none tracking-wide">FILA</p>
        <p className="text-[64pt] font-serif font-bold leading-tight">No. {String(f.fila).padStart(2, "0")}</p>
      </div>

      {/* Dos columnas: columnas de texto (se leen de arriba abajo, primero la izquierda) con una
          línea en medio para que se vea dónde termina una y empieza la otra (usuario, 7 dic 2026). */}
      <div data-medio className="flex-1 mt-4 min-h-0 overflow-hidden"
        style={{ fontSize: `${ajuste.pt.toFixed(2)}pt`, ...(ajuste.dosColumnas ? DOS_COLUMNAS : {}) }}>
        {f.grupos.map(g => (
          <div key={g.clave} className="text-center break-inside-avoid" style={{ marginBottom: `${MARGEN_GRUPO}em` }}>
            <p className="font-bold whitespace-nowrap" style={{ lineHeight: 1.15 }}>{g.talla} {g.proceso}</p>
            {g.lotes.map(([lote, n]) => (
              <p key={lote} className="font-mono whitespace-nowrap" style={{ fontSize: `${ESCALA_LOTE}em`, lineHeight: 1.2 }}>
                {lote} = {n}
              </p>
            ))}
          </div>
        ))}
      </div>

      <div className="text-center">
        <p className="text-[110pt] font-bold leading-none tabular-nums border-b-4 border-black inline-block px-10">{f.total}</p>
        <p className="text-[56pt] font-serif font-bold leading-tight tracking-wide">MASTER</p>
        <p className="text-[9pt] text-gray-500 mt-1">{folio}</p>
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

  // Medición: las hojas se arman una vez fuera de la vista (mismas medidas del papel) y de ahí sale
  // el tamaño de letra de cada fila. Hasta tenerlo no se muestra ni se deja imprimir.
  const medidorRef = useRef(null);
  const [ajustes, setAjustes] = useState(null); // { [fila]: { pt, dosColumnas } }
  useLayoutEffect(() => {
    if (!filas.length || !medidorRef.current) return;
    const nuevos = {};
    for (const f of filas) {
      const hoja = medidorRef.current.querySelector(`[data-fila="${f.fila}"]`);
      if (hoja) nuevos[f.fila] = medirHoja(hoja, f.grupos.length);
    }
    setAjustes(nuevos);
  }, [filas]);
  const ajusteDe = (f) => ajustes?.[f.fila] ?? { pt: 12, dosColumnas: false };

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
            <button onClick={() => window.print()} disabled={loading || !ajustes || !aImprimir.length}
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
                  {/* La vista previa es la hoja de papel misma, achicada: lo que se ve es lo que sale. */}
                  {!ajustes ? <p className="text-gray-400 text-sm">Ajustando el tamaño de letra…</p> : (
                    <div className="flex flex-wrap justify-center gap-6">
                      {aImprimir.map(f => (
                        <div key={f.fila} className="shadow-md" style={{ zoom: ZOOM_VISTA }}>
                          <HojaFila f={f} folio={remision.Folio} ajuste={ajusteDe(f)} />
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
          </div>
        </div>
      </div>

      {/* Medidor: fuera de la vista pero con layout real (visibility, no display:none). */}
      {filas.length > 0 && !ajustes && (
        <div ref={medidorRef} aria-hidden="true" className="print:hidden"
          style={{ position: "fixed", left: -100000, top: 0, visibility: "hidden", pointerEvents: "none" }}>
          {filas.map(f => <HojaFila key={f.fila} f={f} folio={remision.Folio} ajuste={{ pt: 12, dosColumnas: false }} />)}
        </div>
      )}

      {/* Lo que se imprime — portado a #print-root, mismo patrón que la hoja de remisión. */}
      {ajustes && aImprimir.length > 0 && createPortal(
        <div className="hidden print:block">
          <style>{"@media print { @page { size: letter; margin: 1.2cm; } }"}</style>
          {aImprimir.map(f => <HojaFila key={f.fila} f={f} folio={remision.Folio} ajuste={ajusteDe(f)} imprimir />)}
        </div>,
        document.getElementById("print-root")
      )}
    </>
  );
}
