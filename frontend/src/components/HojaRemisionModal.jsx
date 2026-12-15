import { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import { authHeader } from "../context/AuthContext.jsx";
import { fmtFechaHora } from "../utils/fecha.js";
import { C, IMPRIMIR_COLOR } from "./HojaLote.jsx";

// Delega en el helper compartido: los DATETIME del backend traen hora de Guatemala con una "Z"
// mentirosa, y `new Date(iso)` les restaba 6 horas más (ver utils/fecha.js).
const fmtFecha = fmtFechaHora;

function fmtDia(iso) {
  if (!iso) return "-";
  const [a, m, d] = String(iso).slice(0, 10).split("-");
  return `${d}/${m}/${a}`;
}

// El detalle impreso se agrupa por producto, no una fila por master: al cliente y a la aduana les
// importa "cuántos masters de tal talla van", no el correlativo de cada caja. La trazabilidad
// master a master ya vive en el sistema y en el kardex.
// Un renglón por pedido + lote + producto (talla y presentación incluidas). La LÍNEA DEL CONTENEDOR
// ya no separa renglones (usuario, 7 dic 2026: en EX-0007 el G749Q016 salía en tres renglones, uno
// por línea); se anotan todas las líneas donde va ("1, 2, 3") y el listado se ordena por la primera.
// Exportada: el certificado de calidad (CertificadoCalidadModal) usa ESTA misma agrupación, para que
// sus renglones y cantidades sean idénticos a los de la remisión impresa (pedido del usuario, 18 nov).
export function agruparLineasRemision(remision) {
  const grupos = Object.values(remision.Lineas.reduce((acc, l) => {
    const clave = `${l.CodigoPedido}|${l.DescripcionProceso}|${l.DescripcionTalla}|${l.DescripcionPresentacion}|${l.Lote}`;
    acc[clave] ??= {
      clave, CodigoPedido: l.CodigoPedido, Lote: l.Lote, lineas: new Set(),
      Producto: `${l.DescripcionProceso} ${l.DescripcionTalla} ${l.DescripcionPresentacion}`,
      DescripcionProceso: l.DescripcionProceso, DescripcionTalla: l.DescripcionTalla,
      PesoLbCaja: l.PesoLbCaja, FechaProduccion: l.FechaProduccion,
      Cliente: l.NombreCliente + (l.NombreSubcliente ? `-${l.NombreSubcliente}` : ""),
      CalzaConDestino: l.CalzaConDestino,
      Masters: 0, Kg: 0, Lb: 0,
    };
    acc[clave].Masters += 1;
    acc[clave].Kg += l.PesoMasterKG;
    acc[clave].Lb += l.PesoMasterLb;
    if (l.LineaContenedor != null) acc[clave].lineas.add(Number(l.LineaContenedor));
    return acc;
  }, {})).map(({ lineas, ...g }) => {
    const ls = [...lineas].sort((a, b) => a - b);
    return { ...g, PrimeraLinea: ls[0] ?? null, Linea: ls.length ? ls.join(", ") : null };
  });
  return grupos.sort((a, b) => ((a.PrimeraLinea ?? 0) - (b.PrimeraLinea ?? 0)) || String(a.Lote).localeCompare(String(b.Lote)));
}

// Por fila del contenedor (exportación): la fila es RemisionDetalle.LineaContenedor, la misma de "Ver
// estiba" (1 = fondo, junto al equipo de frío). Dentro de cada fila, un renglón por lote y producto.
function agruparPorFila(remision) {
  const filas = new Map();
  for (const l of remision.Lineas) {
    const fila = l.LineaContenedor == null ? null : Number(l.LineaContenedor);
    if (!filas.has(fila)) filas.set(fila, new Map());
    const grupos = filas.get(fila);
    const clave = `${l.CodigoPedido}|${l.DescripcionProceso}|${l.DescripcionTalla}|${l.DescripcionPresentacion}|${l.Lote}`;
    let g = grupos.get(clave);
    if (!g) {
      g = { clave, CodigoPedido: l.CodigoPedido, Lote: l.Lote,
        Producto: `${l.DescripcionProceso} ${l.DescripcionTalla} ${l.DescripcionPresentacion}`,
        Cliente: l.NombreCliente + (l.NombreSubcliente ? `-${l.NombreSubcliente}` : ""),
        CalzaConDestino: l.CalzaConDestino, Masters: 0, Kg: 0, Lb: 0 };
      grupos.set(clave, g);
    }
    g.Masters += 1; g.Kg += l.PesoMasterKG; g.Lb += l.PesoMasterLb;
  }
  return [...filas.entries()]
    .sort((a, b) => (a[0] ?? 1e9) - (b[0] ?? 1e9))
    .map(([fila, grupos]) => {
      const renglones = [...grupos.values()].sort((a, b) => String(a.Lote).localeCompare(String(b.Lote)));
      return { fila, renglones,
        Masters: renglones.reduce((t, g) => t + g.Masters, 0),
        Kg: renglones.reduce((t, g) => t + g.Kg, 0),
        Lb: renglones.reduce((t, g) => t + g.Lb, 0) };
    });
}

// Por lote: un renglón por lote, con los productos y pedidos que lleva. Sin la fila del contenedor
// (usuario, 14 dic 2026): para eso está la vista "Por fila".
function agruparPorLote(remision) {
  const lotes = new Map();
  for (const l of remision.Lineas) {
    let g = lotes.get(l.Lote);
    if (!g) {
      g = { Lote: l.Lote, FechaProduccion: l.FechaProduccion, productos: new Set(), pedidos: new Set(),
        Masters: 0, Kg: 0, Lb: 0 };
      lotes.set(l.Lote, g);
    }
    g.productos.add(`${l.DescripcionProceso} ${l.DescripcionTalla} ${l.DescripcionPresentacion}`);
    g.pedidos.add(l.CodigoPedido);
    g.Masters += 1; g.Kg += l.PesoMasterKG; g.Lb += l.PesoMasterLb;
  }
  return [...lotes.values()]
    .map(g => ({ ...g, Productos: [...g.productos].join(" · "), Pedidos: [...g.pedidos].join(", ") }))
    .sort((a, b) => String(a.Lote).localeCompare(String(b.Lote)));
}

// Tema de los reportes (Túnel, Tratamiento, Descongelado): banda azul marea, fondos hielo, cebra suave.
const TH = "py-1.5 px-2 text-[10px] font-semibold uppercase tracking-wide";
const TD = "py-1 px-2";
const R = "text-right tabular-nums";
const zebra = i => (i % 2 ? { background: "#FAFCFD" } : undefined);
const Cabeza = ({ children }) => <thead><tr className="text-left align-bottom" style={{ background: C.hielo, color: C.marea }}>{children}</tr></thead>;
const f2 = n => n.toFixed(2);
const Marca = ({ g }) => (g.CalzaConDestino === false ? <span className="ml-1 text-[10px] font-bold shrink-0">(*)</span> : null);

const Totales = ({ span, remision }) => (
  <tfoot>
    <tr className="font-bold" style={{ borderTop: `1.5px solid ${C.marea}`, color: C.marea }}>
      <td colSpan={span} className={`${TD} text-right uppercase text-[10px]`}>Total</td>
      <td className={`${TD} ${R} text-sm`}>{remision.CantidadMasters}</td>
      <td className={`${TD} ${R} text-sm`}>{f2(remision.PesoKg)}</td>
      <td className={`${TD} ${R} text-sm`}>{f2(remision.PesoLb)}</td>
    </tr>
  </tfoot>
);

const VISTAS_REMISION = { resumen: "Resumen", fila: "Por fila", lote: "Por lote" };

// El documento en sí — vive DUPLICADO a propósito (vista previa en pantalla dentro del modal y una
// copia portada a #print-root solo para imprimir), mismo patrón que HojaPalletModal.
// `vista`: resumen (por pedido, lote y producto), fila (por fila del contenedor) o lote.
function ContenidoHoja({ remision, vista = "resumen" }) {
  // Igual que el formulario: lo que decide la forma del documento es el Destino de la serie, no el
  // nombre del tipo — un destino interno nuevo sale bien impreso sin tocar este componente.
  const interno = remision.Destino === "Area";
  // Muestra para análisis: ni cliente ni bodega, el documento dice para qué salió.
  const muestra = remision.Destino === "Muestra";
  const exportacion = remision.PideEmbarque === true;

  const destino = muestra ? "Muestra para análisis" : interno
    ? (remision.NombreBodegaDestino || remision.NombreAreaDestino || remision.BodegaDestino || remision.AreaDestino)
    : (remision.NombreCliente || "-") + (remision.NombreSubcliente ? ` — ${remision.NombreSubcliente}` : "");
  const titulo = muestra ? "Salida de muestra para análisis" : interno ? "Vale de traslado interno" : "Remisión de despacho";

  let tabla;
  if (vista === "fila") {
    const filas = agruparPorFila(remision);
    tabla = (
      <table className="w-full print-table border-collapse">
        <Cabeza>
          <th className={TH}>Pedido</th><th className={TH}>Cliente de la etiqueta</th><th className={TH}>Lote</th>
          <th className={TH}>Producto</th><th className={`${TH} text-right`}>Masters</th>
          <th className={`${TH} text-right`}>Kg</th><th className={`${TH} text-right`}>Lb</th>
        </Cabeza>
        {filas.map(f => (
          <tbody key={f.fila ?? "sin"} className="break-inside-avoid">
            <tr style={{ background: C.hielo, color: C.marea, borderTop: `1.5px solid ${C.marea}` }}>
              <td colSpan={4} className={`${TD} font-bold`}>
                {f.fila == null ? "Sin fila anotada" : `Fila ${f.fila}`}
                {f.fila === 1 && <span className="font-normal text-slate-500"> · fondo, junto al equipo de frío</span>}
              </td>
              <td className={`${TD} ${R} font-bold`}>{f.Masters}</td>
              <td className={`${TD} ${R}`}>{f2(f.Kg)}</td>
              <td className={`${TD} ${R}`}>{f2(f.Lb)}</td>
            </tr>
            {f.renglones.map((g, i) => (
              <tr key={g.clave} style={zebra(i)}>
                <td className={`${TD} font-mono`}>{g.CodigoPedido}</td>
                <td className={`${TD} max-w-[10rem] print:max-w-[14rem]`}><div className="flex items-baseline"><span className="truncate" title={g.Cliente}>{g.Cliente}</span><Marca g={g} /></div></td>
                <td className={`${TD} font-mono whitespace-nowrap`}>{g.Lote}</td>
                <td className={`${TD} whitespace-nowrap`}>{g.Producto}</td>
                <td className={`${TD} ${R} font-mono`}>{g.Masters}</td>
                <td className={`${TD} ${R}`}>{f2(g.Kg)}</td>
                <td className={`${TD} ${R}`}>{f2(g.Lb)}</td>
              </tr>
            ))}
          </tbody>
        ))}
        {filas.length === 0 && <tbody><tr><td colSpan={7} className="py-6 text-center text-slate-400">Sin producto</td></tr></tbody>}
        <Totales span={4} remision={remision} />
      </table>
    );
  } else if (vista === "lote") {
    const lotes = agruparPorLote(remision);
    tabla = (
      <table className="w-full print-table border-collapse">
        <Cabeza>
          <th className={TH}>Lote</th><th className={TH}>Producción</th><th className={TH}>Producto</th>
          <th className={TH}>Pedido</th>
          <th className={`${TH} text-right`}>Masters</th><th className={`${TH} text-right`}>Kg</th><th className={`${TH} text-right`}>Lb</th>
        </Cabeza>
        <tbody>
          {lotes.map((g, i) => (
            <tr key={g.Lote} style={zebra(i)} className="align-top">
              <td className={`${TD} font-mono font-semibold whitespace-nowrap`}>{g.Lote}</td>
              <td className={`${TD} whitespace-nowrap`}>{fmtDia(g.FechaProduccion)}</td>
              <td className={TD}>{g.Productos}</td>
              <td className={`${TD} font-mono whitespace-nowrap`}>{g.Pedidos}</td>
              <td className={`${TD} ${R} font-mono`}>{g.Masters}</td>
              <td className={`${TD} ${R}`}>{f2(g.Kg)}</td>
              <td className={`${TD} ${R}`}>{f2(g.Lb)}</td>
            </tr>
          ))}
          {lotes.length === 0 && <tr><td colSpan={8} className="py-6 text-center text-slate-400">Sin producto</td></tr>}
        </tbody>
        <Totales span={4} remision={remision} />
      </table>
    );
  } else {
    // Sin columna Línea (usuario, 7 dic 2026): el resumen va por lote y producto; la fila del
    // contenedor está en la vista "Por fila" y en "Ver estiba".
    const agrupado = agruparLineasRemision(remision);
    tabla = (
      <table className="w-full print-table border-collapse">
        <Cabeza>
          <th className={TH}>Pedido</th><th className={TH}>Cliente de la etiqueta</th><th className={TH}>Lote</th>
          <th className={TH}>Producto</th><th className={`${TH} text-right`}>Masters</th>
          <th className={`${TH} text-right`}>Kg</th><th className={`${TH} text-right`}>Lb</th>
        </Cabeza>
        <tbody>
          {agrupado.map((g, i) => (
            <tr key={g.clave} style={zebra(i)}>
              <td className={`${TD} font-mono`}>{g.CodigoPedido}</td>
              <td className={`${TD} max-w-[10rem] print:max-w-[14rem]`}>
                <div className="flex items-baseline">
                  <span className="truncate" title={g.Cliente}>{g.Cliente}</span>
                  {/* El producto se despacha con la etiqueta que traía: si es de otro cliente, quien
                      recibe tiene que poder verlo en el papel, no solo en pantalla. */}
                  <Marca g={g} />
                </div>
              </td>
              <td className={`${TD} font-mono whitespace-nowrap`}>{g.Lote}</td>
              <td className={`${TD} whitespace-nowrap`}>{g.Producto}</td>
              <td className={`${TD} ${R} font-mono`}>{g.Masters}</td>
              <td className={`${TD} ${R}`}>{f2(g.Kg)}</td>
              <td className={`${TD} ${R}`}>{f2(g.Lb)}</td>
            </tr>
          ))}
          {agrupado.length === 0 && <tr><td colSpan={7} className="py-6 text-center text-slate-400">Sin producto</td></tr>}
        </tbody>
        {/* Totales al pie, debajo de su columna (18 nov 2026, pedido del usuario). */}
        <Totales span={4} remision={remision} />
      </table>
    );
  }

  return (
    <div className="text-slate-800 text-[12px]" style={IMPRIMIR_COLOR}>
      {/* ── Encabezado con el tema de los reportes ── */}
      <div className="rounded-md overflow-hidden border mb-4" style={{ borderColor: C.marea }}>
        <div className="flex items-center justify-between gap-4 px-4 py-2.5" style={{ background: C.marea }}>
          <div>
            <h1 className="text-lg font-bold uppercase tracking-wide text-white">{titulo}</h1>
            <p className="text-sky-200 text-xs">
              {remision.NombreTipo}{vista !== "resumen" ? ` · ${VISTAS_REMISION[vista].toLowerCase()}` : ""}
            </p>
          </div>
          <div className="text-right">
            <div className="text-2xl font-mono font-bold text-white">{remision.Folio}</div>
            <div className="text-sm text-sky-100 tabular-nums">{fmtDia(remision.Fecha)}</div>
            {remision.Estatus !== "Confirmada" && (
              <span className="rounded bg-red-600 px-1.5 py-0.5 text-[11px] font-semibold uppercase text-white">{remision.Estatus}</span>
            )}
          </div>
        </div>
        <div className="grid grid-cols-2 gap-x-8 gap-y-1 px-4 py-2 text-[13px]" style={{ background: C.hielo, color: C.marea }}>
          <div>
            <span className="opacity-70">{muestra ? "Destino:" : interno ? "Bodega de destino:" : "Cliente:"}</span>{" "}
            <b>{destino}</b>
          </div>
          {remision.CodigoPedido && (
            <div>
              <span className="opacity-70">Pedido:</span>{" "}
              <b className="font-mono">{remision.CodigoPedido}</b>
              {remision.DescripcionPedido ? <span> — {remision.DescripcionPedido}</span> : null}
              {/* Va en el papel a propósito: si el embarque mezcla proformas, quien lo recibe o audita
                  tiene que poder verlo sin abrir el sistema. */}
              {remision.EsMixta ? <b> (mixta)</b> : null}
            </div>
          )}
          {/* En exportación el renglón va SIEMPRE, aunque el dato falte: son obligatorios desde ago
              2026, así que un hueco visible en el papel avisa del problema — ocultarlo lo escondería. */}
          {exportacion && (
            <div><span className="opacity-70">Contenedor:</span> <b className="font-mono">{remision.Contenedor || "—"}</b></div>
          )}
          {exportacion && (
            <div><span className="opacity-70">Sello / marchamo:</span> <b className="font-mono">{remision.Sello || "—"}</b></div>
          )}
          <div><span className="opacity-70">Total:</span> <b>{remision.CantidadMasters}</b> masters · <b>{f2(remision.PesoKg)}</b> kg · <b>{f2(remision.PesoLb)}</b> lb</div>
        </div>
      </div>

      {tabla}

      {remision.Lineas.some(l => l.CalzaConDestino === false) && vista !== "lote" && (
        <p className="text-[11px] text-slate-600 mt-2">
          (*) Producto etiquetado a nombre de otro cliente, despachado sin reetiquetar.
        </p>
      )}

      {remision.Observaciones && (
        <p className="text-[13px] mt-4"><span className="text-slate-400">Observaciones:</span> {remision.Observaciones}</p>
      )}

      {/* El nombre va ARRIBA de la línea y no como valor de "Entregado por": es la firma física la
          que confirma, el nombre solo dice quién debe firmar ahí — mismo criterio que un vale de
          salida en papel. "Entregado por" siempre es el operador de este sistema (quien confirmó,
          o quien armó el documento si sigue en borrador). "Recibido por" solo se conoce de
          antemano en un traslado interno (Destino=Area, ver project_remisiones_design en
          memoria) — a un cliente lo recibe alguien externo, así que esa línea sigue en blanco
          para que firme a mano. */}
      <div className="grid grid-cols-2 gap-16 mt-14 break-inside-avoid">
        <div className="text-center">
          <p className="text-sm font-medium text-slate-800 h-5">{remision.ConfirmadaPor || remision.CreadoPor || ""}</p>
          <div className="border-t pt-2 text-sm" style={{ borderColor: C.marea, color: C.marea }}>Entregado por</div>
        </div>
        <div className="text-center">
          <p className="text-sm font-medium text-slate-800 h-5">{interno ? (remision.NombreRecibidoPor || "") : ""}</p>
          <div className="border-t pt-2 text-sm" style={{ borderColor: C.marea, color: C.marea }}>Recibido por</div>
        </div>
      </div>

      <p className="text-[11px] text-slate-400 mt-5">
        {/* "Ahora mismo" en el navegador es un caso aparte de fmtFecha: ese helper espera un
            string del BACKEND (hora de Guatemala ya escrita tal cual, ver utils/fecha.js) y aquí
            se le estaba pasando un toISOString() en UTC — el parser lo leía como si esos dígitos
            ya fueran hora local y el resultado salía 6 horas adelantado. new Date() sin vueltas
            ya es la hora real del navegador, así que se formatea directo. */}
        Impreso {new Date().toLocaleString("es-GT", { dateStyle: "short", timeStyle: "short" })}
        {remision.ConfirmadaEn ? ` · Confirmada por ${remision.ConfirmadaPor} el ${fmtFecha(remision.ConfirmadaEn)}` : ""}
      </p>
    </div>
  );
}

// Documento de oficina, no etiqueta: a diferencia de la etiqueta de master (que va por ZPL directo a
// la Zebra), esto se imprime con el diálogo del navegador en papel carta.
export default function HojaRemisionModal({ remisionId, onCerrar }) {
  const [remision, setRemision] = useState(null);
  const [loading, setLoading] = useState(true);
  const [vista, setVista] = useState("resumen");

  useEffect(() => {
    fetch(`/api/remisiones/${remisionId}`, { headers: authHeader() })
      .then(res => res.json())
      .then(data => { setRemision(data); setLoading(false); });
  }, [remisionId]);

  return (
    <>
      {/* Modal interactivo — SOLO pantalla. index.css oculta todo #root al imprimir, por eso lo que
          realmente se imprime va en el portal de abajo. */}
      <div className="fixed inset-0 z-[55] flex items-center justify-center bg-black/40 p-4 print:hidden"
        onClick={(e) => { if (e.target === e.currentTarget) onCerrar(); }}>
        <div className="bg-white rounded-2xl shadow-xl w-full max-w-4xl max-h-full flex flex-col">
          <div className="px-6 py-4 border-b flex items-center justify-between shrink-0">
            <h2 className="text-base font-semibold text-gray-800">Vista previa del documento</h2>
            <div className="flex items-center gap-2">
              {/* Cómo se ve el detalle; se imprime la vista elegida. "Por fila" solo si hay filas del
                  contenedor anotadas (exportación). */}
              {remision?.Folio && (
                <div role="tablist" aria-label="Vista del documento" className="flex rounded-lg border border-gray-200 p-0.5 mr-1">
                  {Object.entries(VISTAS_REMISION)
                    .filter(([k]) => k !== "fila" || remision.Lineas.some(l => l.LineaContenedor != null))
                    .map(([k, nombre]) => (
                      <button key={k} role="tab" aria-selected={vista === k} onClick={() => setVista(k)}
                        className={`px-3 py-1.5 rounded-md text-sm font-semibold transition ${
                          vista === k ? "bg-slate-800 text-white" : "text-gray-600 hover:bg-gray-100"}`}>
                        {nombre}
                      </button>
                    ))}
                </div>
              )}
              <button onClick={() => window.print()} disabled={loading || !remision}
                className="px-4 py-2 rounded-lg text-sm font-semibold bg-blue-600 text-white hover:bg-blue-700 transition disabled:opacity-50">
                Imprimir
              </button>
              <button onClick={onCerrar} className="text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg p-2 text-xl leading-none transition">&times;</button>
            </div>
          </div>
          <div className="px-8 py-6 overflow-y-auto">
            {loading ? <p className="text-gray-400 text-sm">Cargando…</p>
              : !remision?.Folio ? <p className="text-sm text-red-600">No se pudo cargar la remisión.</p>
              : <ContenidoHoja remision={remision} vista={vista} />}
          </div>
        </div>
      </div>

      {remision?.Folio && createPortal(
        <div className="hidden print:block">
          <style>{"@media print { @page { size: letter; margin: 1.5cm; } }"}</style>
          <ContenidoHoja remision={remision} vista={vista} />
        </div>,
        document.getElementById("print-root")
      )}
    </>
  );
}
