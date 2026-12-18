import { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import { authHeader } from "../context/AuthContext.jsx";
import { fmtNum } from "../utils/numero.js";
import { C, IMPRIMIR_COLOR, Kg, Eslabon, TituloSeccion } from "./HojaLote.jsx";

// Reporte de la JORNADA de Tratamiento —  no de una hoja. Cada hoja es un cliente previsto; esto es el
// día completo: las hojas, el cuadre del piso, lo tratado por lote, por cliente y por destino, y el
// consumo de insumos. Las alertas se ven en el pick-up de cada fila; el detalle por termo está en la
// hoja impresa de cada turno.
//
// El cuadre va arriba (al piso al iniciar + recibido − tomado por los termos − diferencias = queda al
// piso) porque es la pregunta que el reporte existe para contestar: ¿se sabe dónde está todo lo que
// entró? Se imprime con el diálogo del navegador ("Guardar como PDF"), igual que la hoja.

function fmtDia(iso) {
  if (!iso) return "—";
  const [a, m, d] = String(iso).slice(0, 10).split("-");
  return `${d}/${m}/${a}`;
}
const hora = (s) => (s ? String(s).slice(11, 16) : "—");
const kg = (n) => (n == null ? "—" : fmtNum(n));
const pct = (p) => (p == null ? "—" : `${p > 0 ? "+" : ""}${fmtNum(p, 1)} %`);

// Tema de los reportes (Hoja de Lote, Hoja de pallet, jornada de Descongelado): encabezado marea, datos
// en hielo, cuadre en eslabones, títulos con barra y tablas con encabezado claro (usuario, 4 dic 2026).
const TH = "py-1.5 px-2 text-[10px] font-semibold uppercase tracking-wide";
const TD = "py-1 px-2";
const R = "text-right";
const SECCION = "break-inside-avoid pt-3 pb-3";
const zebra = i => (i % 2 ? { background: "#FAFCFD" } : undefined);
const Vacio = ({ span, children }) => <tr><td colSpan={span} className="py-2 text-center text-slate-400">{children}</td></tr>;
const Cabeza = ({ children }) => <thead><tr className="text-left align-bottom" style={{ background: C.hielo, color: C.marea }}>{children}</tr></thead>;
const colorAlerta = (a) => (a === "PERDIDA" ? { color: C.rojo, fontWeight: 700 } : a === "EXCEDE" ? { color: C.ambar, fontWeight: 700 } : undefined);

// Las columnas de kilos y pick-up se repiten en las tablas de hojas, por lote y por cliente.
// "En termo" va aparte porque ganados y pick-up son solo de lo que ya salió: sin esa columna,
// "recibidos 1,053 · tratadas 995 · ganados +98" se leía como pérdida (lo que faltaba seguía en el termo).
const enTermo = (v) => (v > 0.001 ? kg(v) : "—");
const THK = `${TH} ${R} whitespace-nowrap`;
const ThKilos = () => (<>
  <th className={THK}>Kg sin tratar</th><th className={THK}>En termo</th>
  <th className={THK}>Kg tratadas</th><th className={THK}>Kg ganados</th><th className={THK}>% Pick-up</th>
</>);
const TdKilos = ({ g }) => (<>
  <td className={`${TD} ${R} tabular-nums`}>{kg(g.KgSinTratar)}</td>
  <td className={`${TD} ${R} tabular-nums`} style={{ color: g.KgEnTermo > 0.001 ? C.laguna : C.gris }}>{enTermo(g.KgEnTermo)}</td>
  <td className={`${TD} ${R} tabular-nums font-semibold`}>{kg(g.KgTratadas)}</td>
  <td className={`${TD} ${R} tabular-nums`}>{kg(g.KgGanados)}</td>
  <td className={`${TD} ${R} tabular-nums whitespace-nowrap`} style={colorAlerta(g.Alerta)}>{pct(g.Pickup)}</td>
</>);

// Temperatura promedio de la solución (inicio → salida); "—" donde no se anotó (antes del 18 dic 2026).
const grados = (v) => (v == null ? "—" : Number(v).toFixed(1));
const TdTemp = ({ g }) => <td className={`${TD} ${R} tabular-nums whitespace-nowrap`}>{grados(g.TempInicio)} → {grados(g.TempSalida)}</td>;

const suma = (xs, f) => xs.reduce((s, x) => s + Number(f(x) || 0), 0);
// Fila de total: raya marea arriba y en negrita, como los totales de la Hoja de pallet.
const FilaTotal = ({ children }) => <tfoot><tr className="font-bold" style={{ borderTop: `1.5px solid ${C.marea}`, color: C.marea }}>{children}</tr></tfoot>;
const Rotulo = ({ span, children = "Total" }) => <td colSpan={span} className={`${TD} ${R} uppercase text-[10px]`}>{children}</td>;

// Los totales de una hoja (o del día) con los mismos nombres que un agrupado por lote o cliente.
const kilosDe = (t) => ({ KgSinTratar: t.KgRecibidos, KgEnTermo: t.KgEnTermo,
                          KgTratadas: t.KgTratados, KgGanados: t.KgGanados, Pickup: t.Pickup, Alerta: t.Alerta });

export function ContenidoReporte({ r }) {
  const T = r.Totales, Q = r.Cuadre;
  const abiertas = r.Hojas.some(h => h.Estatus !== "Cerrada");
  const cuadra = Math.abs(Q.InicioKg + Q.RecibidoKg - Q.TomadoTermosKg - Q.DiferenciasKg - Q.OtrasSalidasKg - Q.AlPisoKg) < 0.02;

  return (
    <div className="text-slate-800 text-[11px]" style={IMPRIMIR_COLOR}>
      {/* ── Encabezado: franja marea y, en hielo, las hojas (una por cliente previsto) ── */}
      <div className="rounded-md overflow-hidden border mb-4" style={{ borderColor: C.marea }}>
        <div className="flex items-center justify-between px-4 py-2.5" style={{ background: C.marea }}>
          <h1 className="text-lg font-bold uppercase tracking-wide text-white">
            Tratamiento <span className="font-normal normal-case text-sky-200">— reporte de la jornada</span>
          </h1>
          <div className="text-right">
            <div className="text-lg font-bold text-white tabular-nums">{fmtDia(r.Fecha)}</div>
            {abiertas && <span className="rounded bg-red-600 px-1.5 py-0.5 text-[11px] font-semibold uppercase text-white">con hojas abiertas</span>}
          </div>
        </div>
        <table className="w-full" style={{ background: C.hielo }}>
          <thead><tr className="text-left" style={{ color: C.marea }}>
            <th className={TH}>Hoja</th><th className={TH}>Cliente previsto</th><th className={TH}>Encargado</th><th className={`${TH} whitespace-nowrap`}>Horario</th>
            <ThKilos /><th className={TH}>Estatus</th>
          </tr></thead>
          <tbody className="divide-y divide-white">
            {r.Hojas.map(h => (
              <tr key={h.HojaId} className="text-slate-900">
                <td className={`${TD} font-mono font-semibold`}>#{h.HojaId}</td>
                <td className={`${TD} font-semibold`}>{h.NombreCliente || "—"}</td>
                <td className={TD}>{h.NombreEncargado || h.Encargado || "—"}</td>
                <td className={`${TD} whitespace-nowrap tabular-nums`}>{hora(h.HoraInicio)}–{h.Estatus === "Cerrada" ? hora(h.HoraFin) : "…"}</td>
                <TdKilos g={kilosDe(h.Totales)} />
                <td className={TD} style={h.Estatus !== "Cerrada" ? { color: C.rojo, fontWeight: 700 } : undefined}>{h.Estatus}</td>
              </tr>
            ))}
            {r.Hojas.length === 0 && <Vacio span={10}>Sin hojas en la jornada</Vacio>}
          </tbody>
          {r.Hojas.length > 0 && (
            <FilaTotal><Rotulo span={4}>Total del día</Rotulo><TdKilos g={kilosDe(T)} /><td></td></FilaTotal>
          )}
        </table>
      </div>
      {T.KgEnTermo > 0.001 && (
        <p className="text-[10px] text-slate-500 -mt-2 mb-3">
          Kg ganados y pick-up son de lo que ya salió del termo: (kg sin tratar − en termo) → kg tratadas.
        </p>
      )}

      <div className="divide-y-2 divide-slate-300">
        {/* ── Cuadre del piso, de izquierda a derecha ── */}
        <div className={`${SECCION} !pt-0`}>
          <TituloSeccion>Cuadre del piso</TituloSeccion>
          <div className="flex items-stretch gap-1">
            <Eslabon titulo="Al piso al iniciar" color={C.marea} fondo={C.hielo}><Kg v={Q.InicioKg} /></Eslabon>
            <Eslabon op="+" titulo="Recibido" color={C.laguna}><Kg v={Q.RecibidoKg} /></Eslabon>
            <Eslabon op="−" titulo="Tomado por los termos" color={C.coral}><Kg v={Q.TomadoTermosKg} /></Eslabon>
            <Eslabon op="−" titulo="Diferencias de báscula" color={C.ambar}><Kg v={Q.DiferenciasKg} /></Eslabon>
            <Eslabon op="=" titulo="Queda al piso" color={C.marea} fondo={C.hielo}><Kg v={Q.AlPisoKg} /></Eslabon>
            <div className="w-2" />
            <Eslabon titulo="Tratado" color={C.laguna}>
              <Kg v={T.KgTratados} />
              <div className="text-[10px] font-normal text-slate-500">pick-up <span style={colorAlerta(T.Alerta)}>{pct(T.Pickup)}</span></div>
            </Eslabon>
          </div>
          <p className="text-[10px] text-slate-500 mt-1.5">
            Kilos del inventario al piso de Tratamiento. Lo tratado ya salió a su destino con {kg(T.KgTratados)} kg ({pct(T.Pickup)} de pick-up).
            {Q.OtrasSalidasKg > 0 && <b style={{ color: C.rojo }}> Otras salidas del piso: {kg(Q.OtrasSalidasKg)} kg.</b>}
            {!cuadra && <b style={{ color: C.rojo }}> El cuadre no cierra: revise los movimientos del día.</b>}
          </p>
        </div>

        {/* 1 · RECIBIDO */}
        <div className={SECCION}>
          <TituloSeccion>1 · Recibido al piso en la jornada</TituloSeccion>
          <table className="w-full print-table border-collapse">
            <Cabeza>
              <th className={TH}>Lote</th><th className={TH}>Producto</th>
              <th className={TH}>Talla</th><th className={TH}>Prod.</th><th className={`${TH} ${R}`}>Kg</th>
            </Cabeza>
            <tbody>
              {r.Recibido.map((x, i) => (
                <tr key={x.MovimientoId} style={zebra(i)}>
                  <td className={`${TD} font-mono whitespace-nowrap`}>{x.Lote}</td>
                  <td className={TD}>{x.Clase} {x.DescripcionClase}</td>
                  <td className={`${TD} whitespace-nowrap`}>{x.DescripcionTalla}</td>
                  <td className={`${TD} tabular-nums`}>{fmtDia(x.FechaLote)}</td>
                  <td className={`${TD} ${R} tabular-nums`}>{kg(x.PesoKg)}</td>
                </tr>
              ))}
              {r.Recibido.length === 0 && <Vacio span={5}>Nada recibido en la jornada</Vacio>}
            </tbody>
            {r.Recibido.length > 0 && (
              <FilaTotal><Rotulo span={4} /><td className={`${TD} ${R} tabular-nums`}>{kg(suma(r.Recibido, x => x.PesoKg))}</td></FilaTotal>
            )}
          </table>
        </div>

        {/* 2 · POR LOTE */}
        <div className={SECCION}>
          <TituloSeccion>2 · Tratado por lote</TituloSeccion>
          <table className="w-full print-table border-collapse">
            <Cabeza><th className={TH}>Lote</th><th className={TH}>Producto / corte</th><th className={TH}>Talla</th>
              <th className={`${THK}`} title="Temperatura promedio de la solución al meter y al sacar los termos">°C ini → sal</th><ThKilos /></Cabeza>
            <tbody>
              {r.PorLote.map((g, i) => (
                <tr key={`${g.Lote}|${g.Clase}|${g.Talla}`} style={zebra(i)}>
                  <td className={`${TD} font-mono whitespace-nowrap`}>{g.Lote}</td>
                  <td className={TD}>{g.Clase} {g.DescripcionClase}</td>
                  <td className={`${TD} whitespace-nowrap`}>{g.DescripcionTalla}</td>
                  <TdTemp g={g} />
                  <TdKilos g={g} />
                </tr>
              ))}
              {r.PorLote.length === 0 && <Vacio span={9}>Nada tratado en la jornada</Vacio>}
            </tbody>
            {r.PorLote.length > 0 && <FilaTotal><Rotulo span={3} /><TdTemp g={T} /><TdKilos g={kilosDe(T)} /></FilaTotal>}
          </table>
        </div>

        {/* 3 · POR CLIENTE — a lo ancho: en media hoja, con más de cinco clientes los nombres y el pick-up
            se partían en dos renglones. */}
        <div className={SECCION}>
          <TituloSeccion>3 · Por cliente previsto</TituloSeccion>
          <table className="w-full print-table border-collapse">
            <Cabeza><th className={TH}>Cliente</th><ThKilos /></Cabeza>
            <tbody>
              {r.PorCliente.map((g, i) => <tr key={g.Cliente} style={zebra(i)}><td className={TD}>{g.Cliente}</td><TdKilos g={g} /></tr>)}
              {r.PorCliente.length === 0 && <Vacio span={6}>Sin termos en la jornada</Vacio>}
            </tbody>
            {r.PorCliente.length > 0 && <FilaTotal><Rotulo span={1} /><TdKilos g={kilosDe(T)} /></FilaTotal>}
          </table>
        </div>

        {/* 4 · POR DESTINO y 5 · INSUMOS, lado a lado: son tablas angostas. */}
        <div className={`${SECCION} grid grid-cols-2 gap-6`}>
          <div>
            <TituloSeccion>4 · Lo tratado salió a</TituloSeccion>
            <table className="w-full print-table border-collapse">
              <Cabeza><th className={TH}>Destino</th><th className={`${TH} ${R}`}>Termos</th><th className={`${TH} ${R}`}>Kg tratadas</th></Cabeza>
              <tbody>
                {r.PorDestino.map((d, i) => (
                  <tr key={d.Destino} style={zebra(i)}>
                    <td className={TD}>{d.Destino}</td><td className={`${TD} ${R} tabular-nums`}>{d.Termos}</td>
                    <td className={`${TD} ${R} tabular-nums font-semibold`} style={{ color: C.coral }}>{kg(d.Kg)}</td>
                  </tr>
                ))}
                {r.PorDestino.length === 0 && <Vacio span={3}>Nada salió todavía</Vacio>}
              </tbody>
              {r.PorDestino.length > 0 && (
                <FilaTotal><Rotulo span={1} />
                  <td className={`${TD} ${R} tabular-nums`}>{suma(r.PorDestino, d => d.Termos)}</td><td className={`${TD} ${R} tabular-nums`}>{kg(suma(r.PorDestino, d => d.Kg))}</td>
                </FilaTotal>
              )}
            </table>
          </div>
          <div>
            <TituloSeccion extra="suma de las hojas">5 · Insumos consumidos</TituloSeccion>
            <table className="w-full print-table border-collapse">
              <Cabeza><th className={TH}>Insumo</th><th className={`${TH} ${R}`}>Consumo</th><th className={`${TH} ${R}`}>Por 100 kg tratados</th></Cabeza>
              <tbody>
                {r.Insumos.map((i, k) => (
                  <tr key={i.Codigo} style={zebra(k)}>
                    <td className={TD}>{i.Nombre}</td>
                    <td className={`${TD} ${R} tabular-nums`}>{kg(i.Cantidad)} {i.UM.toLowerCase()}</td>
                    <td className={`${TD} ${R} tabular-nums`}>{i.Por100Kg != null ? `${fmtNum(i.Por100Kg)} ${i.UM.toLowerCase()}` : "—"}</td>
                  </tr>
                ))}
                {r.Insumos.length === 0 && <Vacio span={3}>Sin consumo registrado</Vacio>}
              </tbody>
              {r.Insumos.length > 0 && (
                <FilaTotal><Rotulo span={1} />
                  <td className={`${TD} ${R} tabular-nums`}>
                    {[...new Set(r.Insumos.map(i => i.UM))].map(um =>
                      `${kg(suma(r.Insumos.filter(i => i.UM === um), i => i.Cantidad))} ${um.toLowerCase()}`).join(" · ")}
                  </td><td></td>
                </FilaTotal>
              )}
            </table>
          </div>
        </div>

        {/* 6 · AL PISO */}
        <div className={SECCION}>
          <TituloSeccion extra={`${kg(Q.AlPisoKg)} kg al cierre de la jornada`}>6 · Queda al piso</TituloSeccion>
          <table className="w-full print-table border-collapse">
            <Cabeza>
              <th className={TH}>Lote</th><th className={TH}>Producto</th><th className={TH}>Talla</th>
              <th className={TH}>Entró</th><th className={`${TH} ${R}`}>Días</th><th className={`${TH} ${R}`}>Kg</th>
            </Cabeza>
            <tbody>
              {r.AlPiso.map((x, i) => (
                <tr key={`${x.Lote}|${x.Clase}|${x.Talla}|${i}`} style={zebra(i)}>
                  <td className={`${TD} font-mono whitespace-nowrap`}>{x.Lote}</td>
                  <td className={TD}>{x.Clase} {x.DescripcionClase}</td>
                  <td className={`${TD} whitespace-nowrap`}>{x.DescripcionTalla}</td>
                  <td className={`${TD} tabular-nums`}>{fmtDia(x.FechaIngreso)}</td>
                  <td className={`${TD} ${R} tabular-nums ${x.DiasAlPiso > 2 ? "font-bold" : ""}`} style={x.DiasAlPiso > 2 ? { color: C.ambar } : undefined}>{x.DiasAlPiso ?? "—"}</td>
                  <td className={`${TD} ${R} tabular-nums`}>{kg(x.Kg)}</td>
                </tr>
              ))}
              {r.AlPiso.length === 0 && <Vacio span={6}>Nada al piso</Vacio>}
            </tbody>
            {r.AlPiso.length > 0 && (
              <FilaTotal><Rotulo span={5} /><td className={`${TD} ${R} tabular-nums`}>{kg(suma(r.AlPiso, x => x.Kg))}</td></FilaTotal>
            )}
          </table>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-16 mt-12 break-inside-avoid">
        {["Elaborado por", "Revisado por"].map(t => (
          <div key={t} className="text-center"><div className="pt-1 text-xs font-semibold uppercase tracking-wide" style={{ borderTop: `1.5px solid ${C.marea}`, color: C.marea }}>{t}</div></div>
        ))}
      </div>
      <p className="text-[10px] text-slate-400 mt-4">
        % Pick-up = (kg tratadas − kg sin tratar) ÷ kg sin tratar × 100, de los termos que ya salieron.
        Impreso {new Date().toLocaleString("es-GT", { dateStyle: "short", timeStyle: "short" })}
      </p>
    </div>
  );
}

export default function ReporteTratamientoModal({ fecha, onCerrar }) {
  const [r, setR] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    fetch(`/api/tratamiento/reporte?fecha=${fecha}`, { headers: authHeader() })
      .then(async res => { const d = await res.json(); if (!res.ok) throw new Error(d.error || `Error ${res.status}`); return d; })
      .then(setR).catch(e => setError(e.message));
  }, [fecha]);

  useEffect(() => {
    const antes = document.title;
    document.title = `Reporte tratamiento ${fmtDia(fecha).replaceAll("/", "-")}`;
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
