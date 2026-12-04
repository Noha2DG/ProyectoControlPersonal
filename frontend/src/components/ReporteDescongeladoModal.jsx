import { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import { authHeader } from "../context/AuthContext.jsx";
import { fmtNum } from "../utils/numero.js";
import { origenDe } from "./HojaDescongeladoModal.jsx";
import { C, IMPRIMIR_COLOR, Kg, Eslabon, TituloSeccion } from "./HojaLote.jsx";

// Reporte de la JORNADA del área — no de una hoja. La hoja es un turno; esto es el día completo,
// en el orden en que se mueve el producto: lo que se recibió, lo que se descongeló, lo que se
// devolvió y lo que queda al piso.
//
// El cuadre va arriba y a la vista (al piso al iniciar + recibido − bajado = queda al piso), porque
// es la pregunta que el reporte existe para contestar: ¿se sabe dónde está todo lo que entró?
//
// Se imprime con el diálogo del navegador ("Guardar como PDF"), igual que la hoja.

function fmtDia(iso) {
  if (!iso) return "—";
  const [a, m, d] = String(iso).slice(0, 10).split("-");
  return `${d}/${m}/${a}`;
}
const hora = (s) => (s ? String(s).slice(11, 16) : "—");
const kg = (n) => (n == null ? "—" : fmtNum(n));

// Tema de los reportes (Hoja de Lote, Hoja de pallet): encabezado marea, datos en hielo, cuadre en
// eslabones, títulos con barra y tablas con encabezado claro (usuario, 4 dic 2026).
const TH = "py-1.5 px-2 text-[10px] font-semibold uppercase tracking-wide";
const TD = "py-1 px-2";
const SECCION = "break-inside-avoid pt-3 pb-3";
const zebra = i => (i % 2 ? { background: "#FAFCFD" } : undefined);
const Vacio = ({ span, children }) => <tr><td colSpan={span} className="py-2 text-center text-slate-400">{children}</td></tr>;
const Cabeza = ({ children }) => <thead><tr className="text-left align-bottom" style={{ background: C.hielo, color: C.marea }}>{children}</tr></thead>;
const Masters = ({ n }) => <div className="text-[10px] font-normal text-slate-500">{n} masters</div>;

export function ContenidoReporte({ r }) {
  const T = r.Totales;
  const producto = (x) => `${x.Clase} ${x.DescripcionClase}`;
  const abiertas = r.hojas.some(h => h.Estatus !== "Cerrada");

  return (
    <div className="text-slate-800 text-[11px]" style={IMPRIMIR_COLOR}>
      {/* ── Encabezado ── */}
      <div className="rounded-md overflow-hidden border mb-4" style={{ borderColor: C.marea }}>
        <div className="flex items-center justify-between px-4 py-2.5" style={{ background: C.marea }}>
          <h1 className="text-lg font-bold uppercase tracking-wide text-white">
            {r.NombreBodega} <span className="font-normal normal-case text-sky-200">— reporte de la jornada</span>
          </h1>
          <div className="text-right">
            <div className="text-lg font-bold text-white tabular-nums">{fmtDia(r.Fecha)}</div>
            <div className="text-[11px] text-sky-100">
              {r.hojas.length} hoja{r.hojas.length !== 1 ? "s" : ""}
              {abiertas && <span className="ml-1 rounded bg-red-600 px-1.5 py-0.5 font-semibold uppercase text-white">con hojas abiertas</span>}
            </div>
          </div>
        </div>
        {/* Las hojas del día: quién, a qué hora y cuánto. Con dos turnos es lo que los separa. */}
        {r.hojas.length > 0 && (
          <table className="w-full" style={{ background: C.hielo }}>
            <thead><tr className="text-left" style={{ color: C.marea }}>
              <th className={TH}>Hoja</th><th className={TH}>Encargado</th><th className={TH}>Horario</th>
              <th className={`${TH} text-right`}>Auxiliares</th><th className={`${TH} text-right`}>Descongelado</th>
              <th className={`${TH} text-right`}>Rend.</th><th className={TH}>Estatus</th>
            </tr></thead>
            <tbody className="divide-y divide-white">
              {r.hojas.map(h => (
                <tr key={h.HojaId} className="font-semibold text-slate-900">
                  <td className={`${TD} font-mono`}>#{h.HojaId}</td>
                  <td className={TD}>{h.NombreEncargado || h.Encargado || "—"}</td>
                  <td className={`${TD} tabular-nums`}>{hora(h.HoraInicio)}–{h.Estatus === "Cerrada" ? hora(h.HoraFin) : "…"}</td>
                  <td className={`${TD} text-right`}>{h.Personas ?? "—"}</td>
                  <td className={`${TD} text-right tabular-nums`}>{kg(h.KgDescongelado)} kg</td>
                  <td className={`${TD} text-right tabular-nums`}>{h.Rendimiento != null ? `${fmtNum(h.Rendimiento)} %` : "—"}</td>
                  <td className={TD} style={h.Estatus !== "Cerrada" ? { color: C.rojo } : undefined}>{h.Estatus}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="divide-y-2 divide-slate-300">
        {/* ── Cuadre del día, de izquierda a derecha ── */}
        <div className={`${SECCION} !pt-0`}>
          <TituloSeccion>Cuadre de la jornada</TituloSeccion>
          <div className="flex items-stretch gap-1">
            <Eslabon titulo="Al piso al iniciar" color={C.marea} fondo={C.hielo}><Kg v={T.InicioKg} /><Masters n={T.InicioMasters} /></Eslabon>
            <Eslabon op="+" titulo="Recibido" color={C.laguna}><Kg v={T.RecibidoKg} /><Masters n={T.RecibidoMasters} /></Eslabon>
            <Eslabon op="−" titulo="Descongelado" color={C.coral}><Kg v={T.DescongeladoDeclaradoKg} /><Masters n={T.DescongeladoMasters} /></Eslabon>
            <Eslabon op="−" titulo="Devuelto a bodega" color={C.ambar}><Kg v={T.DevueltoKg} /><Masters n={T.DevueltoMasters} /></Eslabon>
            <Eslabon op="=" titulo="Queda al piso" color={C.marea} fondo={C.hielo}><Kg v={T.AlPisoKg} /><Masters n={T.AlPisoMasters} /></Eslabon>
            <div className="w-2" />
            <Eslabon titulo="Rendimiento" color={C.laguna}>
              <span className="tabular-nums">{T.Rendimiento != null ? `${fmtNum(T.Rendimiento)} %` : "—"}</span>
              <div className="text-[10px] font-normal text-slate-500">pesado ÷ declarado</div>
            </Eslabon>
          </div>
          <p className="text-[10px] text-slate-500 mt-1.5">
            Descongelado en kilos declarados, que es lo que salió del piso. Pesado en báscula:{" "}
            <b className="text-slate-700">{kg(T.DescongeladoPesadoKg)} kg</b>. Rendimiento = pesado ÷ declarado, solo de lo descongelado
            (lo devuelto no entra). Merma anotada en las hojas: <b className="text-slate-700">{kg(T.MermaKg)} kg</b>.
            {T.Termos > 0 && <> Termos pesados: <b className="text-slate-700">{T.Termos}</b>{T.TermosFueraDeRango > 0
              ? <>, <b style={{ color: C.rojo }}>{T.TermosFueraDeRango} fuera del rango de −5 % a +2 %</b> (marcados con ⚠, registrados con confirmación).</>
              : ", todos dentro del rango de −5 % a +2 %."}</>}
          </p>
        </div>

        {/* 1 · RECIBIDO */}
        <div className={SECCION}>
          <TituloSeccion extra={`${T.RecibidoMasters} masters · ${kg(T.RecibidoKg)} kg`}>1 · Recibido de bodega u otro origen</TituloSeccion>
          <table className="w-full print-table border-collapse">
            <Cabeza>
              <th className={TH}>Origen</th><th className={TH}>Lote</th><th className={TH}>Producto</th>
              <th className={TH}>Talla</th><th className={`${TH} text-right`}>Masters</th><th className={`${TH} text-right`}>Kg</th>
            </Cabeza>
            <tbody>
              {r.recibido.map((x, i) => (
                <tr key={x.MovimientoId} style={zebra(i)}>
                  <td className={TD}>{x.Origen}</td>
                  <td className={`${TD} font-mono whitespace-nowrap`}>{x.Lote}</td>
                  <td className={TD}>{producto(x)}</td>
                  <td className={`${TD} whitespace-nowrap`}>{x.DescripcionTalla}</td>
                  <td className={`${TD} text-right tabular-nums`}>{x.Masters ?? "—"}</td>
                  <td className={`${TD} text-right tabular-nums`}>{kg(x.PesoKg)}</td>
                </tr>
              ))}
              {r.recibido.length === 0 && <Vacio span={6}>Nada recibido en la jornada</Vacio>}
            </tbody>
          </table>
        </div>

        {/* 2 · DESCONGELADO */}
        <div className={SECCION}>
          <TituloSeccion extra={`${T.DescongeladoMasters} masters · declarado ${kg(T.DescongeladoDeclaradoKg)} kg · pesado ${kg(T.DescongeladoPesadoKg)} kg`}>2 · Descongelado</TituloSeccion>
          <table className="w-full print-table border-collapse">
            <Cabeza>
              <th className={TH}>Hoja</th><th className={TH}>Termo</th><th className={TH}>Lote</th><th className={TH}>Producto</th><th className={TH}>Talla</th>
              <th className={TH}>Remisión</th><th className={`${TH} text-right`}>Masters</th>
              <th className={`${TH} text-right`}>Declarado</th><th className={`${TH} text-right`}>Pesado</th>
              <th className={`${TH} text-right`}>Dif.</th><th className={TH}>Enviado a</th>
            </Cabeza>
            <tbody>
              {r.descongelado.map((x, i) => {
                const dif = x.Declarado != null ? Number((x.Declarado - x.Pesado).toFixed(2)) : null;
                const o = origenDe(x);
                return (
                  <tr key={x.MovimientoId} style={{ ...zebra(i), ...(x.FueraDeRango ? { color: C.rojo } : {}) }}>
                    <td className={`${TD} font-mono`}>#{x.HojaId}</td>
                    <td className={`${TD} font-bold whitespace-nowrap`} style={x.FueraDeRango ? undefined : { color: C.marea }}>{x.Termo ?? ""}{x.FueraDeRango && " ⚠"}</td>
                    <td className={`${TD} font-mono whitespace-nowrap`}>
                      {o.Lote}{o.UnificadoEn && <span className="text-slate-500"> → {o.UnificadoEn}</span>}
                    </td>
                    <td className={TD}>{producto(o)}</td>
                    <td className={`${TD} whitespace-nowrap`}>{o.Talla}</td>
                    <td className={`${TD} font-mono`}>{o.Folio || "—"}</td>
                    <td className={`${TD} text-right tabular-nums`}>{x.Masters ?? "—"}</td>
                    <td className={`${TD} text-right tabular-nums`}>{kg(x.Declarado)}</td>
                    <td className={`${TD} text-right tabular-nums font-semibold`}>{kg(x.Pesado)}</td>
                    <td className={`${TD} text-right tabular-nums`}>{dif ? fmtNum(dif) : "—"}</td>
                    <td className={TD}>{x.Destino}</td>
                  </tr>
                );
              })}
              {r.descongelado.length === 0 && <Vacio span={11}>Nada descongelado en la jornada</Vacio>}
            </tbody>
          </table>
          {r.porDestino.length > 1 && (
            <table className="mt-1.5 ml-auto">
              <tbody>
                {r.porDestino.map(d => (
                  <tr key={d.Destino}>
                    <td className="pr-3 text-slate-500">→ {d.Destino}</td>
                    <td className="pr-3 text-right tabular-nums">{d.Masters} masters</td>
                    <td className="text-right font-semibold tabular-nums" style={{ color: C.coral }}>{kg(d.Pesado)} kg</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {/* 3 · DEVUELTO */}
        <div className={SECCION}>
          <TituloSeccion extra={`${T.DevueltoMasters} masters · ${kg(T.DevueltoKg)} kg`}>3 · Devuelto a bodega sin descongelar</TituloSeccion>
          <table className="w-full print-table border-collapse">
            <Cabeza>
              <th className={TH}>Hoja</th><th className={TH}>Lote</th><th className={TH}>Producto</th><th className={TH}>Talla</th>
              <th className={TH}>Remisión</th><th className={`${TH} text-right`}>Masters</th>
              <th className={`${TH} text-right`}>Kg</th><th className={TH}>Motivo</th>
            </Cabeza>
            <tbody>
              {r.devuelto.map((x, i) => (
                <tr key={x.MovimientoId} style={zebra(i)}>
                  <td className={`${TD} font-mono`}>#{x.HojaId}</td>
                  <td className={`${TD} font-mono whitespace-nowrap`}>{x.Lote}</td>
                  <td className={TD}>{producto(x)}</td>
                  <td className={`${TD} whitespace-nowrap`}>{x.DescripcionTalla}</td>
                  <td className={`${TD} font-mono`}>{x.FolioRemision || "—"}</td>
                  <td className={`${TD} text-right tabular-nums`}>{x.Masters ?? "—"}</td>
                  <td className={`${TD} text-right tabular-nums`}>{kg(x.Pesado)}</td>
                  <td className={TD}>{x.Motivo || "—"}</td>
                </tr>
              ))}
              {r.devuelto.length === 0 && <Vacio span={8}>Nada devuelto en la jornada</Vacio>}
            </tbody>
          </table>
        </div>

        {/* 4 · AL PISO */}
        <div className={SECCION}>
          <TituloSeccion extra={`${T.AlPisoMasters} masters · ${kg(T.AlPisoKg)} kg al cierre de la jornada`}>4 · Queda al piso</TituloSeccion>
          <table className="w-full print-table border-collapse">
            <Cabeza>
              <th className={TH}>Remisión</th><th className={TH}>Lote</th><th className={TH}>Producto</th><th className={TH}>Talla</th>
              <th className={TH}>Entró</th><th className={`${TH} text-right`}>Días</th>
              <th className={`${TH} text-right`}>Masters</th><th className={`${TH} text-right`}>Kg</th>
            </Cabeza>
            <tbody>
              {r.alPiso.map((x, i) => (
                <tr key={`${x.RemisionId}|${x.Lote}|${x.Clase}|${x.Talla}|${i}`} style={zebra(i)}>
                  <td className={`${TD} font-mono`}>{x.FolioRemision || "Ajuste"}</td>
                  <td className={`${TD} font-mono whitespace-nowrap`}>{x.Lote}</td>
                  <td className={TD}>{producto(x)}</td>
                  <td className={`${TD} whitespace-nowrap`}>{x.DescripcionTalla}</td>
                  <td className={`${TD} tabular-nums`}>{fmtDia(x.FechaIngreso)}</td>
                  <td className={`${TD} text-right tabular-nums ${x.DiasAlPiso > 2 ? "font-bold" : ""}`} style={x.DiasAlPiso > 2 ? { color: C.ambar } : undefined}>{x.DiasAlPiso ?? "—"}</td>
                  <td className={`${TD} text-right tabular-nums`}>{x.Masters ?? "—"}</td>
                  <td className={`${TD} text-right tabular-nums`}>{kg(x.Kg)}</td>
                </tr>
              ))}
              {r.alPiso.length === 0 && <Vacio span={8}>Nada al piso</Vacio>}
            </tbody>
          </table>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-16 mt-12 break-inside-avoid">
        {["Elaborado por", "Revisado por"].map(t => (
          <div key={t} className="text-center"><div className="pt-1 text-xs font-semibold uppercase tracking-wide" style={{ borderTop: `1.5px solid ${C.marea}`, color: C.marea }}>{t}</div></div>
        ))}
      </div>
      <p className="text-[10px] text-slate-400 mt-4">
        Impreso {new Date().toLocaleString("es-GT", { dateStyle: "short", timeStyle: "short" })}
      </p>
    </div>
  );
}

export default function ReporteDescongeladoModal({ fecha, bodega = "DESCONGELADO", onCerrar }) {
  const [r, setR] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    fetch(`/api/descongelado/reporte?bodega=${bodega}&fecha=${fecha}`, { headers: authHeader() })
      .then(async res => { const d = await res.json(); if (!res.ok) throw new Error(d.error || `Error ${res.status}`); return d; })
      .then(setR).catch(e => setError(e.message));
  }, [fecha, bodega]);

  // El navegador toma el nombre del PDF del título de la página.
  useEffect(() => {
    const antes = document.title;
    document.title = `Reporte descongelado ${fmtDia(fecha).replaceAll("/", "-")}`;
    return () => { document.title = antes; };
  }, [fecha]);

  return (
    <>
      <div className="fixed inset-0 z-[55] flex items-center justify-center bg-black/40 p-4 print:hidden"
        onClick={(e) => { if (e.target === e.currentTarget) onCerrar(); }}>
        <div className="bg-white rounded-2xl shadow-xl w-full max-w-5xl max-h-full min-w-0 flex flex-col">
          <div className="px-6 py-4 border-b flex items-center justify-between shrink-0">
            <h2 className="text-base font-semibold text-gray-800">Reporte de la jornada {fmtDia(fecha)} — vista previa</h2>
            <div className="flex items-center gap-2">
              <button onClick={() => window.print()} disabled={!r}
                className="px-4 py-2 rounded-lg text-sm font-semibold bg-blue-600 text-white hover:bg-blue-700 transition disabled:opacity-50">
                Imprimir / PDF
              </button>
              <button onClick={onCerrar} className="text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg p-2 text-xl leading-none transition">&times;</button>
            </div>
          </div>
          <div className="px-8 py-6 overflow-auto">
            {error ? <p className="text-sm text-red-600">{error}</p>
              : !r ? <p className="text-sm text-gray-400">Armando el reporte…</p>
              : <ContenidoReporte r={r} />}
          </div>
        </div>
      </div>

      {r && createPortal(
        <div className="hidden print:block">
          <style>{"@media print { @page { size: letter; margin: 1.2cm; } }"}</style>
          <ContenidoReporte r={r} />
        </div>,
        document.getElementById("print-root")
      )}
    </>
  );
}
