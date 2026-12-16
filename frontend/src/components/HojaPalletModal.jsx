import { useState, useEffect, Fragment } from "react";
import { createPortal } from "react-dom";
import { QRCodeSVG } from "qrcode.react";
import { authHeader } from "../context/AuthContext.jsx";
import { fmtFechaHora, fechaDelBackend } from "../utils/fecha.js";
import { fmtNum } from "../utils/numero.js";
import { C, IMPRIMIR_COLOR, Kg, Dato, Eslabon, TituloSeccion } from "./HojaLote.jsx";

// Delega en el helper compartido: los DATETIME del backend traen hora de Guatemala con una "Z"
// mentirosa, y `new Date(iso)` les restaba 6 horas más (ver utils/fecha.js).
const fmtFecha = fmtFechaHora;

// Días de producción de lo que va encima del polín, en el mismo formato corto de la línea
// "Cerrado" ("18/09/26"). Un polín puede juntar masters de varios días: se listan todos en vez de
// dar un rango, porque "11/09/26 al 17/09/26" haría creer que hay producción de cada día intermedio.
function fechasProduccion(masters) {
  const enPolin = masters.filter(m => m.Estatus === "EnBodega");
  const dias = [...new Set((enPolin.length ? enPolin : masters).map(m => m.FechaProduccion).filter(Boolean))].sort();
  return dias.map(d => fechaDelBackend(d).toLocaleDateString("es-GT", { dateStyle: "short" })).join(", ");
}

// Un polín trae decenas de masters idénticos (mismo producto, mismo lote, mismo pedido): listarlos
// uno por uno daba hojas de 35+ líneas imposibles de cotejar parado frente al polín. Se agrupan por
// cliente y, dentro, por producto+lote+pedido, contando masters — el correlativo era lo que obligaba
// a una línea por master, y para cotejar sirve el conteo de lo que se escanea, no el número de cada
// etiqueta. Los despachados se agrupan aparte (el Estatus entra en la clave) para no sumar en una
// misma línea lo que sigue arriba del polín con lo que ya salió.
function agruparPorCliente(masters) {
  const clientes = new Map();
  for (const m of masters) {
    const cliente = `${m.NombreCliente}${m.NombreSubcliente ? `-${m.NombreSubcliente}` : ""}`;
    const producto = `${m.DescripcionProceso} ${m.DescripcionTalla} ${m.DescripcionPresentacion}`;
    const lote = m.Lote ?? "";
    const pedido = m.CodigoPedido ?? "";
    const salido = m.Estatus === "Salido";
    if (!clientes.has(cliente)) clientes.set(cliente, new Map());
    const lineas = clientes.get(cliente);
    const clave = `${producto}|${lote}|${pedido}|${salido}`;
    const linea = lineas.get(clave) ?? { clave, producto, lote, pedido, salido, masters: 0, kg: 0, lb: 0 };
    linea.masters += 1;
    linea.kg += m.PesoMasterKG;
    linea.lb += m.PesoMasterLb;
    lineas.set(clave, linea);
  }
  return [...clientes.entries()]
    .map(([cliente, lineas]) => {
      const filas = [...lineas.values()].sort((a, b) =>
        a.producto.localeCompare(b.producto) || a.lote.localeCompare(b.lote) || a.pedido.localeCompare(b.pedido));
      const enPolin = filas.filter(f => !f.salido);
      return {
        cliente,
        filas,
        masters: enPolin.reduce((acc, f) => acc + f.masters, 0),
        kg: enPolin.reduce((acc, f) => acc + f.kg, 0),
        lb: enPolin.reduce((acc, f) => acc + f.lb, 0),
      };
    })
    .sort((a, b) => a.cliente.localeCompare(b.cliente));
}

// Contenido real de la hoja — vive DUPLICADO a propósito en dos lugares (vista previa en pantalla
// dentro del modal, y una copia portada a #print-root solo para imprimir, ver más abajo). Extraído
// a su propio componente para no repetir el JSX dos veces. `c` = compacto: letra de papel.
//
// Mismo diseño que la Hoja de Lote, Descongelado y Tratamiento (usuario, 3 dic 2026: "dale el formato
// que tienen los demás reportes"): las piezas vienen de HojaLote.jsx para no tener otro estilo más.
function ContenidoHoja({ pallet, totalKg, totalLb, c = false }) {
  // Lo que está ENCIMA del polín, que es contra lo que se coteja parado frente a él. Los despachados
  // siguen listados abajo como historia, pero sumarlos daría un total que el polín ya no tiene.
  const enPolin = pallet.Masters.filter(m => m.Estatus === "EnBodega").length;
  const despachados = pallet.Masters.length - enPolin;
  const grupos = agruparPorCliente(pallet.Masters);
  const produccion = fechasProduccion(pallet.Masters);
  // Chequeador = quien escaneó las cajas al polín (Masters.IngresadoPor), que no siempre es quien lo
  // creó o lo cerró. Control de calidad = quien estuvo marcado en el QC de la bodega del polín
  // mientras se armaba (QC TUNEL, QC EMPAQUE…; lo calcula el backend desde Transferencias).
  const chequeadores = [...new Set(pallet.Masters.map(m => m.IngresadoPor).filter(Boolean))].join(", ");
  const calidad = pallet.ControlCalidad?.length ? pallet.ControlCalidad.join(", ") : "";
  const areaQc = String(pallet.AreaControlCalidad || "QC TUNEL").replace(/^QC\s+/i, "QC ")
    .replace(/(?<=QC )(.+)$/, t => t.charAt(0) + t.slice(1).toLowerCase()).replace("Tunel", "Túnel");
  const cerrado = pallet.Estatus === "Cerrado";

  const texto = c ? "text-[10.5px]" : "text-sm";
  const th = `${c ? "py-1 px-1.5 text-[9px]" : "py-1.5 px-2 text-[10.5px]"} font-semibold uppercase tracking-wide`;
  const td = c ? "py-0.5 px-1.5" : "py-1 px-2";
  const Seccion = `break-inside-avoid ${c ? "pt-2 pb-2" : "pt-3 pb-3"}`;

  return (
    <div className="text-slate-800" style={IMPRIMIR_COLOR}>
      {/* ── Encabezado ── */}
      <div className={`rounded-md overflow-hidden border ${c ? "mb-3" : "mb-5"}`} style={{ borderColor: C.marea }}>
        <div className={`flex items-center justify-between ${c ? "px-3 py-1.5" : "px-4 py-2.5"}`} style={{ background: C.marea }}>
          <h3 className={`${c ? "text-sm" : "text-lg"} font-bold uppercase tracking-wide text-white`}>
            Hoja de Pallet <span className="font-mono tracking-normal">{pallet.Codigo}</span>
            {pallet.NombreBodegaVirtual && <span className="font-normal text-sky-200"> — {pallet.NombreBodegaVirtual}</span>}
          </h3>
          {/* Un polín abierto se puede imprimir para cotejar en piso lo que lleva cargado, pero esa
              hoja NO es el documento del polín: mañana puede tener más cajas. Se dice en la hoja
              misma, que es donde va a estar el que la lea, y no en la pantalla desde donde se mandó. */}
          <span className={`${c ? "text-[11px]" : "text-sm"} font-semibold text-sky-100 tabular-nums`}>
            {cerrado ? `Cerrado ${fmtFecha(pallet.CerradoEn)}` : (
              <span className="rounded bg-red-600 px-1.5 py-0.5 text-white uppercase">
                Preliminar — polín {String(pallet.Estatus).toLowerCase()}
              </span>
            )}
          </span>
        </div>
        <div className="flex" style={{ background: C.hielo }}>
          <div className="flex-1 grid grid-cols-2 divide-x divide-y divide-white">
            <Dato c={c} titulo="Origen">{pallet.DescripcionOrigen || "—"}</Dato>
            <Dato c={c} titulo="Producción">{produccion || "—"}</Dato>
            <Dato c={c} titulo="Chequeador">{chequeadores || "—"}</Dato>
            <Dato c={c} titulo="Control de calidad">
              {calidad || "—"}
              <span className="font-normal text-slate-500"> · {calidad ? areaQc : `nadie marcado en ${areaQc}`}</span>
            </Dato>
            <Dato c={c} ancho titulo={cerrado ? "Cerrado por" : "Creado por"}>
              {(cerrado ? pallet.CerradoPor : pallet.CreadoPor) || "—"}
              <span className="font-normal text-slate-500 tabular-nums"> · {fmtFecha(cerrado ? pallet.CerradoEn : pallet.CreadoEn)}</span>
            </Dato>
          </div>
          {/* El QR codifica el código del polín: es lo que se escanea al ubicarlo en la bodega física. */}
          <div className={`flex flex-col items-center justify-center bg-white border-l ${c ? "px-3 py-2" : "px-4 py-3"}`} style={{ borderColor: C.marea }}>
            <QRCodeSVG value={pallet.Codigo} size={c ? 96 : 120} />
            <span className={`${c ? "text-xs" : "text-sm"} font-mono font-bold mt-1`} style={{ color: C.marea }}>{pallet.Codigo}</span>
          </div>
        </div>
      </div>

      <div className="divide-y-2 divide-slate-300">
        {/* ── Totales ── */}
        <div className={`${Seccion} !pt-0`}>
          <TituloSeccion c={c}>Total en el polín</TituloSeccion>
          <div className="flex items-stretch gap-1">
            <Eslabon c={c} titulo="Masters" color={C.marea} fondo={C.hielo}>
              <span className="tabular-nums">{enPolin}</span>
              {pallet.CantidadMaster != null && (
                <span className={`${c ? "text-[9px]" : "text-xs"} font-normal text-slate-400 ml-1`}>de {pallet.CantidadMaster}</span>
              )}
            </Eslabon>
            <Eslabon c={c} titulo="Peso" color={C.coral}><Kg c={c} v={totalKg} /></Eslabon>
            <Eslabon c={c} titulo="Peso en libras" color={C.laguna}>
              <span className="tabular-nums">{fmtNum(totalLb)}</span>
              <span className={`${c ? "text-[9px]" : "text-xs"} font-normal text-slate-400 ml-1`}>lb</span>
            </Eslabon>
            {despachados > 0 && (
              <Eslabon c={c} titulo="Ya despachados" color={C.ambar}>
                <span className="tabular-nums">{despachados}</span>
                <span className={`${c ? "text-[9px]" : "text-xs"} font-normal text-slate-400 ml-1`}>masters</span>
              </Eslabon>
            )}
          </div>
        </div>

        {/* ── Contenido ── */}
        <div className={Seccion}>
          <TituloSeccion c={c} extra={`${grupos.length} cliente${grupos.length !== 1 ? "s" : ""}`}>Contenido del polín</TituloSeccion>
          <table className={`print-table w-full border-collapse ${texto}`}>
            <thead>
              <tr className="align-bottom" style={{ background: C.hielo, color: C.marea }}>
                <th className={`${th} text-left`}>Producto</th>
                <th className={`${th} text-left`}>Lote</th>
                <th className={`${th} text-left`}>Pedido</th>
                <th className={`${th} text-right`}>Masters</th>
                <th className={`${th} text-right`}>Kg</th>
                <th className={`${th} text-right`}>Lb</th>
              </tr>
            </thead>
            <tbody>
              {grupos.map(g => (
                <Fragment key={g.cliente}>
                  <tr className="font-bold" style={{ borderTop: `1.5px solid ${C.marea}`, color: C.marea }}>
                    <td className={`${td} uppercase`} colSpan={3}>{g.cliente}</td>
                    <td className={`${td} text-right tabular-nums`}>{g.masters}</td>
                    <td className={`${td} text-right tabular-nums`}>{fmtNum(g.kg)}</td>
                    <td className={`${td} text-right tabular-nums`}>{fmtNum(g.lb)}</td>
                  </tr>
                  {g.filas.map((f, i) => (
                    <tr key={f.clave} className={`border-b border-slate-100 ${f.salido ? "text-slate-400 line-through" : ""}`}
                      style={i % 2 ? { background: "#FAFCFD" } : undefined}>
                      <td className={td}>{f.producto}</td>
                      <td className={`${td} font-mono whitespace-nowrap`}>{f.lote}</td>
                      <td className={`${td} font-mono whitespace-nowrap`}>{f.pedido}</td>
                      <td className={`${td} text-right tabular-nums`}>{f.masters}</td>
                      <td className={`${td} text-right tabular-nums`}>{fmtNum(f.kg)}</td>
                      <td className={`${td} text-right tabular-nums`}>{fmtNum(f.lb)}</td>
                    </tr>
                  ))}
                </Fragment>
              ))}
              {pallet.Masters.length === 0 && (
                <tr><td colSpan={6} className="py-3 text-center text-slate-400">Sin masters escaneados</td></tr>
              )}
            </tbody>
            {/* Totales al pie, debajo de su columna — mismo criterio que la remisión impresa. */}
            {grupos.length > 0 && (
              <tfoot>
                <tr className="font-bold" style={{ borderTop: `2px solid ${C.marea}` }}>
                  <td colSpan={3} className={`${td} text-right uppercase ${c ? "text-[9px]" : "text-[10.5px]"} text-slate-500`}>Total en el polín</td>
                  <td className={`${td} text-right tabular-nums`}>{enPolin}</td>
                  <td className={`${td} text-right tabular-nums`} style={{ color: C.coral }}>{fmtNum(totalKg)}</td>
                  <td className={`${td} text-right tabular-nums`}>{fmtNum(totalLb)}</td>
                </tr>
              </tfoot>
            )}
          </table>
          {despachados > 0 && (
            <p className={`${c ? "text-[9.5px]" : "text-xs"} text-slate-500 mt-1`}>
              Las líneas tachadas ya salieron del polín en una remisión: se listan como historia y no suman al total.
            </p>
          )}
        </div>

        {/* ── Firmas ── */}
        <div className={`${Seccion} !pb-0`}>
          <div className={`grid grid-cols-2 gap-16 ${c ? "mt-8" : "mt-10"}`}>
            <div className="text-center">
              <p className="text-sm font-medium h-5">{chequeadores}</p>
              <div className="border-t border-slate-800 pt-1 text-xs text-slate-600">Firma chequeador</div>
            </div>
            <div className="text-center">
              <p className="text-sm font-medium h-5">{calidad}</p>
              <div className="border-t border-slate-800 pt-1 text-xs text-slate-600">Firma control de calidad</div>
            </div>
          </div>

          {/* "Ahora mismo" en el navegador es un caso aparte de fmtFecha (ese helper espera un string
              del BACKEND, hora de Guatemala ya escrita tal cual — ver utils/fecha.js). new Date() sin
              vueltas ya es la hora real del navegador. */}
          <p className="text-[10px] text-slate-400 mt-3">
            Impreso {new Date().toLocaleString("es-GT", { dateStyle: "short", timeStyle: "short" })}
          </p>
        </div>
      </div>
    </div>
  );
}

// Hoja de contenido del pallet — el paso "bodega física real" que había quedado pendiente en el
// diseño original (bodega virtual → posición física + hoja impresa). Solo tiene sentido para un
// pallet Cerrado (su contenido recién es definitivo ahí). El QR codifica el Código del pallet
// (mismo dato ya usado en toda la pantalla, ej. "T0009") para escanearlo más adelante al asignar
// posición — esa asignación todavía no existe, esto solo deja el QR listo para ese momento.
// Reusa GET /api/pallets/:id tal cual (ya trae cabecera + Masters con todo el detalle) — no hizo
// falta ningún endpoint nuevo.
export default function HojaPalletModal({ palletId, onCerrar }) {
  const [pallet, setPallet] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch(`/api/pallets/${palletId}`, { headers: authHeader() })
      .then(res => res.json())
      .then(data => { setPallet(data); setLoading(false); });
  }, [palletId]);

  // Ya no se dispara el diálogo de impresión solo al abrir (pedido del usuario, 3 dic 2026):
  // se imprime con el botón "Imprimir" del encabezado.

  // Solo el peso de lo que sigue arriba del polín — ver la nota en ContenidoHoja.
  const enPolin = pallet?.Masters.filter(m => m.Estatus === "EnBodega") ?? [];
  const totalKg = enPolin.reduce((acc, m) => acc + m.PesoMasterKG, 0);
  const totalLb = enPolin.reduce((acc, m) => acc + m.PesoMasterLb, 0);

  return (
    <>
      {/* Modal interactivo — SOLO en pantalla, vista previa nada más. index.css ya oculta TODO
          #root al imprimir (incluido este modal, sin importar cuántos otros modales fixed haya
          por encima) — por eso la hoja real no puede vivir aquí adentro, ver más abajo. */}
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 print:hidden"
        onClick={(e) => { if (e.target === e.currentTarget) onCerrar(); }}>
        <div className="bg-white rounded-2xl shadow-xl w-full max-w-4xl max-h-full flex flex-col">
          <div className="px-6 py-4 border-b flex items-center justify-between shrink-0">
            <h2 className="text-base font-semibold text-gray-800">Hoja de contenido del pallet</h2>
            <div className="flex items-center gap-2">
              <button onClick={() => window.print()} disabled={loading || !pallet}
                className="px-4 py-2 rounded-lg text-sm font-semibold bg-blue-600 text-white hover:bg-blue-700 transition disabled:opacity-50">
                Imprimir
              </button>
              <button onClick={onCerrar} className="text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg p-2 text-xl leading-none transition">&times;</button>
            </div>
          </div>

          <div className="px-8 py-6 overflow-y-auto">
            {loading ? (
              <p className="text-gray-400 text-sm">Cargando…</p>
            ) : !pallet ? (
              <p className="text-sm text-red-600">No se pudo cargar el pallet.</p>
            ) : (
              <ContenidoHoja pallet={pallet} totalKg={totalKg} totalLb={totalLb} />
            )}
          </div>
        </div>
      </div>

      {/* Lo que realmente se imprime — portado a #print-root (fuera de #root por completo, mismo
          patrón ya usado en PlanificacionPage/ReporteProduccionPage/TransferenciasAdminPage), para
          no depender de ningún ancestro fixed/oculto que ande por el medio. */}
      {pallet && createPortal(
        <div className="hidden print:block">
          <style>{"@media print { @page { size: letter; margin: 1cm; } }"}</style>
          <ContenidoHoja pallet={pallet} totalKg={totalKg} totalLb={totalLb} c />
        </div>,
        document.getElementById("print-root")
      )}
    </>
  );
}
