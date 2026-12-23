import { useState, useEffect, useCallback, useRef } from "react";
import { fmtNum } from "../utils/numero.js";
import { exportarRemisiones } from "../utils/exportExcel.js";
import { authHeader, usePuede, useAuth } from "../context/AuthContext.jsx";
import { useColWidths, useOrden, ordenarFilas, Th, Colgroup } from "../components/ResizableTh.jsx";
import AvisoModal from "../components/AvisoModal.jsx";
import HojaRemisionModal from "../components/HojaRemisionModal.jsx";
import HojasFilaModal from "../components/HojasFilaModal.jsx";
import CertificadoCalidadModal, { llevaCertificado } from "../components/CertificadoCalidadModal.jsx";
import ModalEscaneo from "../components/ModalEscaneo.jsx";
import PisoDeRemision from "../components/PisoDeRemision.jsx";
import ResumenCarga, { textoDeLinea } from "../components/ResumenCarga.jsx";
import EstibaContenedor from "../components/EstibaContenedor.jsx";
import EmpleadoAutocomplete from "../components/EmpleadoAutocomplete.jsx";
import { useAviso } from "../hooks/useAviso.js";
import { fmtFechaHora } from "../utils/fecha.js";

const API = "/api/remisiones";

// Qué campos pide cada tipo NO se decide aquí: viene de la serie (`Destino` / `PideEmbarque` en
// SerieRemision, la misma fuente que valida el backend). Un destino nuevo se agrega en el catálogo
// y esta pantalla lo soporta sola.
//   Destino 'Cliente' → el producto sale de la planta (venta local, exportación, maquila)
//   Destino 'Area'    → traslado interno (reempaque, reetiquetado, reproceso)

const COL_DEFAULTS = { folio: 110, tipo: 130, estatus: 110, fecha: 110, destino: 220, masters: 90, kg: 100, creado: 160, acciones: 150 };
const COLS = Object.keys(COL_DEFAULTS);
const LINEAS_COL_DEFAULTS = { linea: 70, correlativo: 100, polin: 90, pedido: 100, cliente: 170, lote: 110, producto: 180, kg: 75, lb: 75, acciones: 80 };

const ESTATUS_BADGE = {
  Borrador:   "bg-gray-100 text-gray-600",
  Confirmada: "bg-green-100 text-green-700",
  Anulada:    "bg-red-100 text-red-700",
};

// Los cuatro primeros (producto que SALE de la planta) en tonos fríos; los tres de traslado interno en
// tonos cálidos — así se distinguen de un vistazo en la lista sin tener que leer el nombre.
const TIPO_BADGE = {
  VentaLocal:   "bg-blue-100 text-blue-700",
  Exportacion:  "bg-purple-100 text-purple-700",
  Maquila:      "bg-teal-100 text-teal-700",
  DespachoMaquila: "bg-cyan-100 text-cyan-700",
  Reempaque:    "bg-amber-100 text-amber-700",
  Reetiquetado: "bg-orange-100 text-orange-700",
  Reproceso:    "bg-rose-100 text-rose-700",
};

// Delega en el helper compartido: los DATETIME del backend traen hora de Guatemala con una "Z"
// mentirosa, y `new Date(iso)` les restaba 6 horas más (ver utils/fecha.js).
const fmtFecha = fmtFechaHora;

function fmtDia(iso) {
  // Las fechas puras (YYYY-MM-DD) se parten a mano: new Date("2026-08-05") las interpreta como UTC
  // y en Guatemala (UTC-6) se muestran un día antes.
  if (!iso) return "-";
  const [a, m, d] = String(iso).slice(0, 10).split("-");
  return `${d}/${m}/${a}`;
}

async function leerJSON(res) {
  try { return await res.json(); } catch { return {}; }
}

function destinoDe(r) {
  if (r.Destino === "Muestra") return "Muestra para análisis";
  if (r.Destino === "Personal") return "Donación al personal";
  if (r.BodegaDestino || r.AreaDestino) {
    // La bodega a la que se cargó; las remisiones de antes de oct 2026 sin bodega muestran su área.
    const lugar = r.NombreBodegaDestino || r.NombreAreaDestino || r.BodegaDestino || r.AreaDestino;
    return r.NombreRecibidoPor ? `${lugar} — recibe ${r.NombreRecibidoPor}` : lugar;
  }
  if (!r.NombreCliente) return "-";
  return r.NombreCliente + (r.NombreSubcliente ? ` — ${r.NombreSubcliente}` : "");
}

// ── Formulario de cabecera (crear y editar) ───────────────────────────────────────────────────────
function ModalRemision({ remision, series, clientes, bodegas, empleados, onGuardar, onClose }) {
  const editando = !!remision;
  const [tipo, setTipo] = useState(remision?.Tipo ?? "");
  const [fecha, setFecha] = useState(remision?.Fecha ?? new Date().toISOString().slice(0, 10));
  const [codigoCliente, setCodigoCliente] = useState(remision?.CodigoCliente != null ? String(remision.CodigoCliente) : "");
  const [codigoSubcliente, setCodigoSubcliente] = useState(remision?.CodigoSubcliente ?? "");
  const [bodegaDestino, setBodegaDestino] = useState(remision?.BodegaDestino ?? "");
  const [recibidoPor, setRecibidoPor] = useState(remision?.RecibidoPor ?? "");
  const [codigoPedido, setCodigoPedido] = useState(remision?.CodigoPedido ?? "");
  const [esMixta, setEsMixta] = useState(remision?.EsMixta ?? false);
  const [pedidos, setPedidos] = useState([]);
  const [contenedor, setContenedor] = useState(remision?.Contenedor ?? "");
  const [sello, setSello] = useState(remision?.Sello ?? "");
  const [observaciones, setObservaciones] = useState(remision?.Observaciones ?? "");
  const [subclientes, setSubclientes] = useState([]);
  const [error, setError] = useState("");
  const [guardando, setGuardando] = useState(false);

  const serie = series.find(s => s.Tipo === tipo);
  const aCliente = serie?.Destino === "Cliente";
  // Muestra para análisis: sin cliente ni bodega destino. Es la única salida de un contenedor
  // importado pendiente de liberar (solo la ve quien tiene el permiso "Liberar materia prima").
  const esMuestra = serie?.Destino === "Muestra";
  // Donación al personal: tampoco lleva cliente ni bodega destino.
  const esPersonal = serie?.Destino === "Personal";
  const pideEmbarque = serie?.PideEmbarque === true;
  // Un borrador creado antes de que la serie pidiera pedido (Venta Local, 18 dic 2026) se sigue
  // editando con el cliente a mano; el backend acepta lo mismo mientras no le pongan pedido.
  const pidePedido = serie?.PidePedido === true && !(editando && !remision.CodigoPedido);
  // Mostrador (2026001): a nombre de OROPSA, sin subcliente y siempre mixta: se lleva producto de
  // cualquier pedido. La regla vive en el backend (PEDIDOS_MOSTRADOR); aquí solo se muestra.
  const mostrador = serie?.PedidosMostrador ?? [];
  const esMostrador = pidePedido && mostrador.includes(codigoPedido);
  // Una venta local solo ofrece clientes locales y una exportación solo los de exportación. Maquila
  // no filtra (TipoCliente null) porque el maquilador puede ser cualquiera de los dos.
  const clientesDelTipo = serie?.TipoCliente ? clientes.filter(c => c.Tipo === serie.TipoCliente) : clientes;
  // Cuando la serie pide pedido, el cliente NO se elige: se lee del pedido seleccionado.
  const pedidoSel = pedidos.find(p => p.CodigoPedido === codigoPedido);

  useEffect(() => {
    if (!pidePedido) { setPedidos([]); return; }
    const qs = serie?.TipoCliente ? `?tipoCliente=${serie.TipoCliente}` : "";
    fetch(`/api/pedidos${qs}`, { headers: authHeader() })
      .then(r => r.json())
      // Solo los pedidos activos (usuario, 7 dic 2026): los Terminados no se ofrecen al crear.
      .then(data => { if (Array.isArray(data)) setPedidos(data.filter(p => p.Estatus === "Proceso")); });
  }, [pidePedido, serie?.TipoCliente]);

  useEffect(() => {
    if (!codigoCliente) { setSubclientes([]); return; }
    fetch(`/api/subcliente?cliente=${codigoCliente}`, { headers: authHeader() })
      .then(r => r.json())
      .then(data => { if (Array.isArray(data)) setSubclientes(data.filter(s => s.Activo)); });
  }, [codigoCliente]);

  // Cambiar de tipo puede dejar afuera al cliente ya elegido (pasar de Exportación a Venta local con
  // GOLD LAKE seleccionado). Si ya no califica se limpia: dejarlo puesto mostraría un desplegable en
  // blanco pero con valor cargado, y el backend lo rechazaría recién al guardar.
  const handleTipo = (nuevoTipo) => {
    setTipo(nuevoTipo);
    const serieNueva = series.find(s => s.Tipo === nuevoTipo);
    const sigueValido = !serieNueva?.TipoCliente
      || clientes.some(c => String(c.Codigo) === String(codigoCliente) && c.Tipo === serieNueva.TipoCliente);
    if (!sigueValido) { setCodigoCliente(""); setCodigoSubcliente(""); }
    // El pedido pertenece a la serie que lo pidió: al cambiar de tipo deja de tener sentido.
    setCodigoPedido("");
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError(""); setGuardando(true);
    try {
      await onGuardar({
        Tipo: tipo, Fecha: fecha,
        // Con pedido, el backend ignora estos dos y los hereda del pedido — se mandan igual por
        // claridad del payload, pero la fuente de verdad es CodigoPedido.
        CodigoCliente: aCliente ? Number(codigoCliente) : null,
        CodigoSubcliente: aCliente ? codigoSubcliente : null,
        BodegaDestino: aCliente || esMuestra || esPersonal ? null : bodegaDestino,
        RecibidoPor: aCliente || esMuestra || esPersonal ? null : recibidoPor,
        CodigoPedido: pidePedido ? codigoPedido : null,
        EsMixta: pidePedido ? esMixta || esMostrador : false,
        Contenedor: contenedor, Sello: sello, Observaciones: observaciones,
      });
    } catch (err) { setError(err.message); setGuardando(false); }
  };

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-xl shadow-xl w-full max-w-lg max-h-full flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-gray-200 shrink-0">
          <h3 className="text-lg font-bold text-gray-800">{editando ? `Editar remisión ${remision.Folio}` : "Nueva remisión"}</h3>
        </div>
        <form onSubmit={handleSubmit} className="px-5 py-4 space-y-4 overflow-y-auto">
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">Tipo *</label>
              {/* El tipo se congela al crear: el folio ya salió de esa serie (VL/EX/RE) y cambiarlo
                  dejaría un documento numerado en una serie que no le corresponde. */}
              <select required value={tipo} onChange={e => handleTipo(e.target.value)} disabled={editando} autoFocus={!editando}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400 disabled:bg-gray-100 disabled:text-gray-500">
                <option value="">Selecciona...</option>
                {series.map(s => <option key={s.Tipo} value={s.Tipo}>{s.Nombre}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">Fecha *</label>
              <input required type="date" value={fecha} onChange={e => setFecha(e.target.value)}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400" />
            </div>
          </div>

          {tipo && (pidePedido ? (
            <>
              <div>
                <label className="block text-xs font-medium text-gray-500 mb-1">{pideEmbarque ? "Pedido a exportar *" : "Pedido *"}</label>
                <select required value={codigoPedido} onChange={e => setCodigoPedido(e.target.value)}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400">
                  <option value="">Selecciona...</option>
                  {[...pedidos].sort((a, b) => mostrador.includes(b.CodigoPedido) - mostrador.includes(a.CodigoPedido)).map(p => (
                    <option key={p.CodigoPedido} value={p.CodigoPedido}>
                      {p.CodigoPedido} — {mostrador.includes(p.CodigoPedido) ? "Venta Local" : p.Descripcion}
                    </option>
                  ))}
                </select>
                {serie?.TipoCliente && (
                  <p className="text-xs text-gray-400 mt-1">
                    Solo pedidos de clientes {serie.TipoCliente === "Local" ? "locales" : "de exportación"}. ¿No aparece? Revisa el tipo del cliente en Catálogos → Clientes.
                  </p>
                )}
              </div>
              {/* Cliente y subcliente NO se eligen: son los del pedido. Se muestran para que quien
                  arma el documento confirme a dónde va antes de crearlo. */}
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-gray-500 mb-1">Cliente</label>
                  <div className="w-full border border-gray-200 bg-gray-50 rounded-lg px-3 py-2 text-sm text-gray-700 truncate"
                    title={pedidoSel?.NombreCliente || ""}>
                    {pedidoSel?.NombreCliente || <span className="text-gray-400">— según el pedido —</span>}
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-500 mb-1">Subcliente</label>
                  <div className="w-full border border-gray-200 bg-gray-50 rounded-lg px-3 py-2 text-sm text-gray-700 truncate"
                    title={pedidoSel?.NombreSubcliente || ""}>
                    {(!esMostrador && pedidoSel?.NombreSubcliente) || <span className="text-gray-400">—</span>}
                  </div>
                </div>
              </div>
              {/* La excepción, no la norma: sin marcarla, la remisión solo admite producto de su
                  propia proforma. Con ella se pueden juntar sobrantes de varias para un mismo cliente. */}
              {esMostrador ? (
                <p className="p-3 rounded-lg border border-amber-200 bg-amber-50 text-sm">
                  <span className="font-semibold text-amber-800">Venta Local — mixta</span>
                  <span className="block text-xs text-amber-700 mt-0.5">
                    Admite producto de cualquier pedido: la etiqueta local es genérica. Si quiere, anote el
                    nombre del comprador en Observaciones.
                  </span>
                </p>
              ) : (
              <label className="flex items-start gap-2.5 p-3 rounded-lg border border-amber-200 bg-amber-50 cursor-pointer">
                <input type="checkbox" checked={esMixta} onChange={e => setEsMixta(e.target.checked)}
                  className="mt-0.5 w-4 h-4 accent-amber-600 shrink-0" />
                <span className="text-sm">
                  <span className="font-semibold text-amber-800">Remisión mixta</span>
                  <span className="block text-xs text-amber-700 mt-0.5">
                    Permite agregar producto de otras proformas — así se juntan los sobrantes de varios pedidos
                    para un mismo cliente. Sin marcar, solo entra producto de {codigoPedido || "la proforma elegida"}.
                  </span>
                </span>
              </label>
              )}
            </>
          ) : esMuestra ? (
            <p className="text-sm text-gray-600 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
              Lo que se escanee aquí sale de bodega para el análisis. Es la única salida permitida de un contenedor
              pendiente de liberar. Anote en Observaciones para qué es la muestra.
            </p>
          ) : esPersonal ? (
            <p className="text-sm text-gray-600 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
              Lo que se escanee aquí sale de bodega como donación para el personal. Anote en Observaciones el motivo
              o a quién se entrega.
            </p>
          ) : aCliente ? (
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-gray-500 mb-1">Cliente *</label>
                <select required value={codigoCliente} onChange={e => { setCodigoCliente(e.target.value); setCodigoSubcliente(""); }}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400">
                  <option value="">Selecciona...</option>
                  {clientesDelTipo.map(c => <option key={c.Codigo} value={c.Codigo}>{c.RazonSocial}</option>)}
                </select>
                {/* Si el cliente que busca no está en la lista, lo más probable es que esté mal
                    clasificado en el catálogo — decirlo aquí evita que crea que falta darlo de alta. */}
                {serie?.TipoCliente && (
                  <p className="text-xs text-gray-400 mt-1">
                    Solo clientes de tipo {serie.TipoCliente === "Local" ? "Local" : "Exportación"}. ¿No aparece? Revisa su tipo en Catálogos → Clientes.
                  </p>
                )}
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-500 mb-1">Subcliente</label>
                <select value={codigoSubcliente} onChange={e => setCodigoSubcliente(e.target.value)} disabled={!subclientes.length}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400 disabled:bg-gray-100">
                  <option value="">(ninguno)</option>
                  {subclientes.map(s => <option key={s.CodigoSubcliente} value={s.CodigoSubcliente}>{s.RazonSocial}</option>)}
                </select>
              </div>
            </div>
          ) : (
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">Bodega de destino *</label>
              {/* Se elige la BODEGA a la que se carga el producto, no el área: el área es dónde
                  marca la gente (Encargado, QC, Soporte…), la bodega es dónde queda el producto.
                  Solo las que llevan inventario al piso, en el orden del flujo de planta — así lo
                  que sale de bodega siempre aparece en el piso de alguien. */}
              <select required value={bodegaDestino} onChange={e => setBodegaDestino(e.target.value)}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400">
                <option value="">Selecciona...</option>
                {bodegas.map(b => <option key={b.Codigo} value={b.Codigo}>{b.Nombre}</option>)}
              </select>
              <p className="text-xs text-gray-400 mt-1">Traslado interno: el producto no sale de la planta, se carga al piso de esta bodega.</p>
              <div className="mt-4">
                <label className="block text-xs font-medium text-gray-500 mb-1">Recibido por *</label>
                <EmpleadoAutocomplete empleados={empleados} value={recibidoPor} onSelect={setRecibidoPor} />
                <p className="text-xs text-gray-400 mt-1">Quién recibe el producto en esa bodega.</p>
              </div>
            </div>
          ))}

          {pideEmbarque && (
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-gray-500 mb-1">Contenedor *</label>
                <input required type="text" value={contenedor} onChange={e => setContenedor(e.target.value)}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-blue-400" />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-500 mb-1">Sello / marchamo *</label>
                <input required type="text" value={sello} onChange={e => setSello(e.target.value)}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-blue-400" />
              </div>
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-gray-500 mb-1">Observaciones</label>
            <textarea rows={2} value={observaciones} onChange={e => setObservaciones(e.target.value)}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400" />
          </div>

          {error && <p className="text-sm text-red-600">{error}</p>}
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={onClose} className="px-4 py-2 rounded-lg text-sm font-medium text-gray-600 hover:bg-gray-100 transition">Cancelar</button>
            <button type="submit" disabled={guardando} className="px-4 py-2 rounded-lg text-sm font-semibold bg-blue-600 text-white hover:bg-blue-700 transition disabled:opacity-50">
              {guardando ? "Guardando..." : editando ? "Guardar cambios" : "Crear y agregar producto"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ── Figuras de las dos formas de cargar ───────────────────────────────────────────────────────────
// El polín como capas apiladas y el master como una caja: en el andén se decide de un vistazo, sin
// leer. El rótulo va igual debajo, la figura sola no basta para quien recién entra.
const IconoPallet = (props) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} {...props}>
    <path strokeLinecap="round" strokeLinejoin="round"
      d="M6.429 9.75L2.25 12l4.179 2.25m0-4.5l5.571 3 5.571-3m-11.142 0L2.25 7.5 12 2.25l9.75 5.25-4.179 2.25m0 0L21.75 12l-4.179 2.25m0 0l4.179 2.25L12 21.75 2.25 16.5l4.179-2.25m11.142 0l-5.571 3-5.571-3" />
  </svg>
);
const IconoMaster = (props) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} {...props}>
    <path strokeLinecap="round" strokeLinejoin="round"
      d="M21 7.5l-9-5.25L3 7.5m18 0l-9 5.25m9-5.25v9l-9 5.25M3 7.5l9 5.25M3 7.5v9l9 5.25m0-9v9" />
  </svg>
);

// La caja del master con el signo de menos: el mismo ícono de "Quitar masters" en Pallets.
const IconoQuitarMaster = (props) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} {...props}>
    <path strokeLinecap="round" strokeLinejoin="round"
      d="M21 7.5l-9-5.25L3 7.5m18 0l-9 5.25m9-5.25v5.25M3 7.5l9 5.25M3 7.5v9l9 5.25m0-9v9" />
    <circle cx="17.5" cy="16.5" r="4.5" />
    <path strokeLinecap="round" d="M15.25 16.5h4.5" />
  </svg>
);

// ── Panel de armado / consulta de una remisión ────────────────────────────────────────────────────
// Anular no siempre significa lo mismo. Si fue un error de captura, la carga nunca se movió y vuelve
// a su polín. Pero cuando el producto salió de verdad y regresó, las cajas casi nunca vuelven a la
// misma tarima: quedan sueltas y hay que montarlas en otro polín. Preguntarlo aquí evita que el
// inventario diga por un rato que las cajas están en un rack donde ya no están, y evita tener que
// des-ubicar y reabrir un polín sellado solo para mover unas cuantas cajas.
function ModalAnularRemision({ remision, onConfirmar, onCerrar }) {
  const [motivo, setMotivo] = useState("");
  const [destino, setDestino] = useState("mismo");   // "mismo" | "otro"
  const [palletDestinoId, setPalletDestinoId] = useState("");
  const [abiertos, setAbiertos] = useState(null);    // null = todavía no se consultó
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (destino !== "otro" || abiertos !== null) return;
    fetch("/api/pallets?estatus=Abierto", { headers: authHeader() })
      .then(r => (r.ok ? r.json() : []))
      .then(d => setAbiertos(Array.isArray(d) ? d : []))
      .catch(() => setAbiertos([]));
  }, [destino, abiertos]);

  const cuantos = remision?.CantidadMasters ?? 0;
  // Solo se ofrecen los polines donde de verdad cabe la devolución completa: los que declararon
  // capacidad y ya no dan para tanto se muestran deshabilitados en vez de dejar que el backend
  // rechace la anulación después de escribir el motivo.
  const conEspacio = (abiertos ?? []).map(p => {
    const libre = p.CantidadMaster == null ? null : p.CantidadMaster - p.CantidadMasters;
    return { ...p, libre, cabe: libre == null || libre >= cuantos };
  });

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    if (destino === "otro" && !palletDestinoId) { setError("Elige el polín al que vuelve el producto."); return; }
    setEnviando(true);
    try {
      await onConfirmar(motivo.trim(), destino === "otro" ? Number(palletDestinoId) : null);
    } catch (err) {
      setError(err.message);
      setEnviando(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/40 z-[55] flex items-center justify-center p-4" onClick={onCerrar}>
      <div className="bg-white rounded-xl shadow-xl w-full max-w-md max-h-full overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-gray-200">
          <h3 className="text-lg font-bold text-gray-800">Anular remisión {remision?.Folio}</h3>
          <p className="text-sm text-gray-500 mt-1">
            {cuantos} master(s) vuelven a inventario y queda registrado en el kardex. La remisión no se borra.
          </p>
        </div>
        <form onSubmit={handleSubmit} className="px-5 py-4 space-y-4">
          <div>
            <label className="block text-xs font-medium text-gray-500 mb-1">Motivo *</label>
            <textarea required rows={3} value={motivo} onChange={e => setMotivo(e.target.value)} autoFocus
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400" />
          </div>

          <div>
            <label className="block text-xs font-medium text-gray-500 mb-2">¿Dónde queda el producto?</label>
            <div className="space-y-2">
              <label className="flex gap-2 items-start cursor-pointer">
                <input type="radio" name="destino" value="mismo" checked={destino === "mismo"}
                  onChange={() => setDestino("mismo")} className="mt-1" />
                <span className="text-sm">
                  <span className="font-medium text-gray-800">En su mismo polín</span>
                  <span className="block text-xs text-gray-500">La carga nunca se movió — se anuló por error de captura.</span>
                </span>
              </label>
              <label className="flex gap-2 items-start cursor-pointer">
                <input type="radio" name="destino" value="otro" checked={destino === "otro"}
                  onChange={() => setDestino("otro")} className="mt-1" />
                <span className="text-sm">
                  <span className="font-medium text-gray-800">En otro polín</span>
                  <span className="block text-xs text-gray-500">El producto volvió suelto y se monta en otra tarima.</span>
                </span>
              </label>
            </div>
          </div>

          {destino === "otro" && (
            <div>
              {abiertos === null ? (
                <p className="text-xs text-gray-400">Buscando polines abiertos…</p>
              ) : conEspacio.length === 0 ? (
                <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                  No hay ningún polín abierto. Crea uno en Bodega — Pallets y vuelve a intentarlo.
                </p>
              ) : (
                <>
                  <label className="block text-xs font-medium text-gray-500 mb-1">Polín de retorno *</label>
                  <select value={palletDestinoId} onChange={e => setPalletDestinoId(e.target.value)}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400">
                    <option value="">Elegir…</option>
                    {conEspacio.map(p => (
                      <option key={p.PalletId} value={p.PalletId} disabled={!p.cabe}>
                        {p.Codigo} — {p.CantidadMasters}{p.CantidadMaster != null ? `/${p.CantidadMaster}` : ""} master(s)
                        {p.DescripcionOrigen ? ` · ${p.DescripcionOrigen}` : ""}
                        {!p.cabe ? ` · solo caben ${p.libre}` : ""}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-gray-400 mt-1">
                    El polín de origen conserva las cajas que no salieron; solo se mueven estas {cuantos}.
                  </p>
                </>
              )}
            </div>
          )}

          {error && <p className="text-sm text-red-600">{error}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onCerrar} className="px-4 py-2 rounded-lg text-sm font-medium text-gray-600 hover:bg-gray-100 transition">Cancelar</button>
            <button type="submit" disabled={enviando} className="px-4 py-2 rounded-lg text-sm font-semibold bg-red-600 text-white hover:bg-red-700 transition disabled:opacity-50">
              {enviando ? "Anulando..." : "Anular remisión"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// Quitar UNA caja de una remisión ya confirmada (14 dic 2026): vuelve a su polín de origen, la
// remisión sigue confirmada con las demás. El plazo lo resuelve el servidor (QuitarVencido).
function ModalQuitarConfirmada({ remision, linea, onConfirmar, onCerrar }) {
  const [motivo, setMotivo] = useState("");
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState("");
  const aArea = !!(remision?.BodegaDestino || remision?.AreaDestino);
  const lugar = remision?.NombreBodegaDestino || remision?.NombreAreaDestino || "el área";

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    setEnviando(true);
    try {
      await onConfirmar(motivo.trim());
    } catch (err) {
      setError(err.message);
      setEnviando(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/40 z-[55] flex items-center justify-center p-4" onClick={onCerrar}>
      <div className="bg-white rounded-xl shadow-xl w-full max-w-md max-h-full overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-gray-200">
          <h3 className="text-lg font-bold text-gray-800">Quitar {linea.Correlativo} de {remision?.Folio}</h3>
          <p className="text-sm text-gray-500 mt-1">
            La caja vuelve a bodega en su polín <b className="font-mono">{linea.PalletCodigo}</b>.
            {aArea && <> También sale del piso de {lugar}; si ya la trabajaron, no se puede.</>}
            {" "}La remisión sigue confirmada con las demás cajas y queda registrado en el kardex.
          </p>
        </div>
        <form onSubmit={handleSubmit} className="px-5 py-4 space-y-4">
          <div>
            <label className="block text-xs font-medium text-gray-500 mb-1">Motivo *</label>
            <textarea required rows={3} value={motivo} onChange={e => setMotivo(e.target.value)} autoFocus
              placeholder="Ej. se cargó por error, no subió al camión"
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400" />
          </div>
          {error && <p className="text-sm text-red-600">{error}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onCerrar} className="px-4 py-2 rounded-lg text-sm font-medium text-gray-600 hover:bg-gray-100 transition">Cancelar</button>
            <button type="submit" disabled={enviando || !motivo.trim()}
              className="px-4 py-2 rounded-lg text-sm font-semibold bg-red-600 text-white hover:bg-red-700 transition disabled:opacity-50">
              {enviando ? "Quitando…" : "Quitar caja"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function PanelRemision({ remisionId, onClose, onCambio }) {
  const puedeEditar = usePuede("remisiones", "editar");
  const puedeImprimir = usePuede("remisiones", "imprimir");
  const puedeAnular = usePuede("remisiones", "anular");
  // El plazo para anular no aplica al administrador (ver DIAS_PARA_ANULAR en remisiones.ts).
  const esAdmin = useAuth().user?.rol === "admin";
  const { aviso, mostrarAlerta, pedirConfirmacion, cerrar } = useAviso();
  const [remision, setRemision] = useState(null);
  const [loading, setLoading] = useState(true);
  // Las dos formas de cargar producto se escanean, no se eligen de una lista: el operador tiene el
  // polín o la caja enfrente. null = ningún modal abierto.
  // Polín completo solo en envíos internos (usuario, 23 dic 2026); a cliente, caja por caja.
  const [escaneando, setEscaneando] = useState(null); // "pallet" | "master" | "quitar" | null
  const [modalAnular, setModalAnular] = useState(false);
  const [quitarConfirmada, setQuitarConfirmada] = useState(null); // línea a quitar de una confirmada
  const [mostrarHoja, setMostrarHoja] = useState(false);
  const [verEstiba, setVerEstiba] = useState(false);
  const [mostrarFilas, setMostrarFilas] = useState(false);
  const [mostrarCertificado, setMostrarCertificado] = useState(false);
  const [avance, setAvance] = useState({}); // DetalleId -> avance de esa línea de la proforma
  const [widths, startResize] = useColWidths("remision_lineas", LINEAS_COL_DEFAULTS);

  const fetchDetalle = useCallback(async () => {
    const res = await fetch(`${API}/${remisionId}`, { headers: authHeader() });
    if (res.ok) setRemision(await res.json());
    setLoading(false);
  }, [remisionId]);

  useEffect(() => { fetchDetalle(); }, [fetchDetalle]);

  // Mismo orden que GET /:id (línea del contenedor y luego el id; sin línea va primero). Los totales
  // se recalculan igual que allá: cuántas, y kg y lb.
  const agregarLineaLocal = useCallback((linea) => {
    setRemision(prev => {
      if (!prev) return prev;
      const previas = (prev.Lineas ?? []).filter(l => l.RemisionDetalleId !== linea.RemisionDetalleId);
      const lineas = [...previas, linea].sort((a, b) =>
        (a.LineaContenedor ?? -Infinity) - (b.LineaContenedor ?? -Infinity) || a.RemisionDetalleId - b.RemisionDetalleId);
      return {
        ...prev,
        Lineas: lineas,
        CantidadMasters: lineas.length,
        PesoKg: lineas.reduce((acc, l) => acc + l.PesoMasterKG, 0),
        PesoLb: lineas.reduce((acc, l) => acc + l.PesoMasterLb, 0),
      };
    });
  }, []);

  // Contraparte de agregarLineaLocal: al quitar escaneando no se descarga la remisión entera por caja.
  const quitarLineaLocal = useCallback((detalleId) => {
    setRemision(prev => {
      if (!prev) return prev;
      const lineas = (prev.Lineas ?? []).filter(l => l.RemisionDetalleId !== detalleId);
      return {
        ...prev,
        Lineas: lineas,
        CantidadMasters: lineas.length,
        PesoKg: lineas.reduce((acc, l) => acc + l.PesoMasterKG, 0),
        PesoLb: lineas.reduce((acc, l) => acc + l.PesoMasterLb, 0),
      };
    });
  }, []);
  // Las líneas al día para el escaneo: dos lecturas seguidas no deben buscar en una lista vieja.
  const lineasRef = useRef([]);
  useEffect(() => { lineasRef.current = remision?.Lineas ?? []; }, [remision]);

  const borrador = remision?.Estatus === "Borrador";
  const editable = borrador && puedeEditar;
  // Confirmada: se quita caja por caja (nunca un polín entero), dentro del plazo o siendo admin.
  // La última caja no: para eso está Anular.
  const quitaConfirmada = remision?.Estatus === "Confirmada" && puedeAnular
    && (!remision.QuitarVencido || esAdmin) && (remision.CantidadMasters ?? 0) > 1;
  const conQuitar = editable || quitaConfirmada;

  const handleQuitarConfirmada = async (motivo) => {
    const linea = quitarConfirmada;
    const res = await fetch(`${API}/${remisionId}/quitar-master-confirmada`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeader() },
      body: JSON.stringify({ DetalleId: linea.RemisionDetalleId, Motivo: motivo }),
    });
    const data = await leerJSON(res);
    if (!res.ok) throw new Error(data.error || "No se pudo quitar la caja");
    setQuitarConfirmada(null);
    await fetchDetalle();
    onCambio?.();
    await mostrarAlerta(
      `${data.Correlativo ?? linea.Correlativo} regresó a bodega en el polín ${data.PalletCodigo}.` +
      (data.PorUbicar ? ` El polín quedó sin posición: ubícalo en Bodega física.` : "") +
      (data.PisoKg ? ` Salió del piso del área: ${fmtNum(data.PisoKg)} kg.` : ""),
      "exito");
  };

  // Los handlers de escaneo devuelven el texto del acierto y LANZAN en el error: es el contrato que espera
  // ModalEscaneo para armar su historial de la tanda.
  const escanearMaster = async (valor, linea) => {
    const res = await fetch(`${API}/${remisionId}/agregar-master`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeader() },
      body: JSON.stringify({ Correlativo: valor, Linea: linea }),
    });
    const data = await leerJSON(res);
    if (!res.ok) throw new Error(data.error || "No se pudo agregar");
    // El servidor ya devuelve la línea armada: se suma a la lista y a los totales en vez de descargar
    // la remisión entera tras cada caja (con ~1,200 líneas eran ~900 KB y casi un segundo, y el modal
    // no deja escanear la siguiente hasta que termina). La lista de remisiones se refresca al cerrar el
    // panel. Un servidor sin este cambio no manda `Detalle`: ahí sí se recarga todo.
    if (data.Detalle) agregarLineaLocal(data.Detalle);
    else { await fetchDetalle(); onCambio?.(); }
    const m = data.Master;
    const sufijoLinea = data.Linea != null ? ` · línea ${data.Linea}` : "";
    return `${m.Correlativo} — ${m.CodigoPedido} · ${m.NombreCliente} · ${m.DescripcionProceso} ${m.DescripcionTalla}${sufijoLinea}`;
  };

  const escanearPallet = async (codigo, linea) => {
    const res = await fetch(`${API}/${remisionId}/agregar-pallet`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeader() },
      body: JSON.stringify({ Codigo: codigo, Linea: linea }),
    });
    const data = await leerJSON(res);
    if (!res.ok) throw new Error(data.error || "No se pudo agregar el polín");
    await fetchDetalle();
    onCambio?.();
    const sufijoLinea = data.Linea != null ? ` en la línea ${data.Linea}` : "";
    return `Polín ${data.PalletCodigo} — ${data.Agregados} master(s) agregados${sufijoLinea}`;
  };

  // "Quitar masters" escaneando (usuario, 21 dic 2026: como en Pallets). Solo en borrador: el
  // correlativo se busca entre las líneas de ESTA remisión (mismo criterio que normalizarCorrelativo
  // del servidor: espacios y mayúsculas) y se quita con la misma ruta que el botón Quitar de la línea.
  const quitarEscaneando = async (valor) => {
    const codigo = String(valor ?? "").trim().toUpperCase();
    const linea = lineasRef.current.find(l => String(l.Correlativo ?? "").toUpperCase() === codigo);
    if (!linea) throw new Error(`${codigo} no está en esta remisión`);
    const res = await fetch(`${API}/${remisionId}/detalle/${linea.RemisionDetalleId}`, { method: "DELETE", headers: authHeader() });
    const data = await leerJSON(res);
    if (!res.ok) throw new Error(data.error || "No se pudo quitar");
    lineasRef.current = lineasRef.current.filter(l => l.RemisionDetalleId !== linea.RemisionDetalleId);
    quitarLineaLocal(linea.RemisionDetalleId);
    return `${linea.Correlativo} — polín ${linea.PalletCodigo} · regresa a bodega`;
  };

  const handleQuitar = async (detalleId, correlativoTexto) => {
    const confirmado = await pedirConfirmacion(`¿Quitar ${correlativoTexto} de esta remisión? Regresa a bodega.`, { textoConfirmar: "Quitar" });
    if (!confirmado) return;
    const res = await fetch(`${API}/${remisionId}/detalle/${detalleId}`, { method: "DELETE", headers: authHeader() });
    const data = await leerJSON(res);
    if (res.ok) { await fetchDetalle(); onCambio?.(); }
    else await mostrarAlerta("Error: " + (data.error || "No se pudo quitar la línea"));
  };

  const handleQuitarPallet = async (palletId, palletCodigo) => {
    const confirmado = await pedirConfirmacion(`¿Quitar todas las líneas del polín ${palletCodigo}? Regresan a bodega.`, { textoConfirmar: "Quitar polín" });
    if (!confirmado) return;
    const res = await fetch(`${API}/${remisionId}/quitar-pallet`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeader() },
      body: JSON.stringify({ PalletId: palletId }),
    });
    const data = await leerJSON(res);
    if (res.ok) { await fetchDetalle(); onCambio?.(); }
    else await mostrarAlerta("Error: " + (data.error || "No se pudo quitar el polín"));
  };

  // A un área, confirmar es la ENTREGA física (usuario, 28 oct 2026): recién ahí el producto entra a
  // su piso y el área lo puede trabajar; antes lo ve como "aún en bodega".
  const aArea = !!(remision?.BodegaDestino || remision?.AreaDestino);
  const textoConfirmar = aArea ? "Confirmar entrega" : "Confirmar salida";

  const handleConfirmar = async () => {
    const lugar = remision.NombreBodegaDestino || remision.NombreAreaDestino || "el área";
    // Si el área ya recibió parte en su pantalla, lo que falta se le entrega al confirmar: se avisa
    // cuáles son, para que lo que se quedó en bodega se quite antes.
    const recibidos = new Set(), faltan = new Set();
    for (const l of remision.Lineas ?? []) {
      if (l.PorRegresarEnArea) continue;
      (l.RecibidoEnArea ? recibidos : faltan).add(l.PalletCodigo);
    }
    const parcial = aArea && recibidos.size > 0 && faltan.size > 0;
    // Lo que el área no usó se resuelve antes de cerrar (2 nov 2026): el servidor también lo exige.
    if (aArea && remision.PorRegresar > 0) {
      await mostrarAlerta(`${lugar} no usó ${remision.PorRegresar} master(s) de ${remision.Folio}.

Antes de confirmar, quita de la remisión las cajas que regresaron, por el correlativo de su etiqueta (o Quitar polín si no se usó nada), o escanéalas en un polín nuevo de devolución en Pallets.`);
      return;
    }
    const confirmado = await pedirConfirmacion(aArea
      ? (parcial
          ? `¿Confirmar la entrega de ${remision.Folio}?\n\n${lugar} ya recibió ${recibidos.size} polín(es). Estos todavía no los recibe: ${[...faltan].join(", ")}. Al confirmar se le entregan y entran a su piso; si se quedaron en bodega, quítalos antes de confirmar. Después de esto solo se puede anular.`
          : `¿Confirmar la entrega de ${remision.Folio}?\n\nConfirmar es la entrega física: sus ${remision.CantidadMasters} master(s) entran al piso de ${lugar} y desde ese momento el área los puede trabajar. Confírmela cuando ya los tengan. Después de esto solo se puede anular.`)
      : `¿Confirmar la remisión ${remision.Folio}?\n\nSus ${remision.CantidadMasters} master(s) ya salieron de bodega al escanearse; confirmar cierra el documento. Después de esto solo se puede anular.`,
      { textoConfirmar }
    );
    if (!confirmado) return;
    const res = await fetch(`${API}/${remisionId}/confirmar`, { method: "POST", headers: authHeader() });
    const data = await leerJSON(res);
    if (res.ok) { await fetchDetalle(); onCambio?.(); }
    else await mostrarAlerta("Error: " + (data.error || "No se pudo confirmar"));
  };

  const handleAnular = async (motivo, palletDestinoId) => {
    const res = await fetch(`${API}/${remisionId}/anular`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeader() },
      body: JSON.stringify({ Motivo: motivo, PalletDestinoId: palletDestinoId }),
    });
    const data = await leerJSON(res);
    if (!res.ok) throw new Error(data.error || "No se pudo anular");
    setModalAnular(false);
    await fetchDetalle();
    onCambio?.();
    if (data.PalletDestino) {
      await mostrarAlerta(`${data.MastersDevueltos} master(s) quedaron en el polín ${data.PalletDestino}.`, "exito");
    }
  };

  // Las líneas se muestran agrupadas por polín de origen: es como llega el producto al andén, y así
  // "quitar el polín completo" tiene dónde vivir sin una columna de casillas de selección.
  const porPolin = (remision?.Lineas ?? []).reduce((acc, l) => {
    (acc[l.PalletCodigo] ??= { PalletId: l.PalletId, PalletCodigo: l.PalletCodigo, lineas: [] }).lineas.push(l);
    return acc;
  }, {});
  const grupos = Object.values(porPolin);

  // Compara lo que va saliendo contra lo que pide la proforma. Es AVISO, no candado: la proforma se
  // modifica constantemente y se corrige después de la carga, así que bloquear aquí frenaría
  // contenedores legítimos con el camión esperando en el andén.
  const lineasRem = remision?.Lineas ?? [];
  const pedidosEnRemision = [...new Set(lineasRem.map(l => l.CodigoPedido).filter(Boolean))].sort().join(",");

  useEffect(() => {
    if (!pedidosEnRemision) { setAvance({}); return; }
    let vivo = true;
    // Una remisión mixta junta varias proformas, así que se piden todas y se indexan por línea.
    Promise.all(pedidosEnRemision.split(",").map(p =>
      fetch(`/api/detalle-pedido/avance?pedido=${encodeURIComponent(p)}`, { headers: authHeader() })
        .then(r => (r.ok ? r.json() : [])).catch(() => [])
    )).then(res => {
      if (!vivo) return;
      const mapa = {};
      for (const fila of res.flat()) mapa[fila.DetalleId] = fila;
      setAvance(mapa);
    });
    return () => { vivo = false; };
  }, [pedidosEnRemision]);

  const excedidas = (() => {
    // Un traslado interno (reempaque, reetiquetado, reproceso) no le entrega nada al cliente: no
    // cuenta en el Despachado del avance y no tiene contra qué excederse.
    if (remision?.Destino !== "Cliente") return [];
    const enRemision = {};
    for (const l of lineasRem) enRemision[l.DetalleId] = (enRemision[l.DetalleId] ?? 0) + 1;
    return Object.keys(enRemision).map(id => {
      const a = avance[id];
      // Objetivo null = pedido general: perpetuo, sin cantidad planificada contra la cual comparar.
      if (!a || a.Objetivo === null) return null;
      // El Despachado del avance YA incluye estas líneas, también en borrador: el master sale de
      // bodega al escanearse (28 oct 2026), no al confirmar.
      const total = a.Despachado;
      if (total <= a.Objetivo) return null;
      const l = lineasRem.find(x => String(x.DetalleId) === String(id));
      return {
        id,
        producto: `${l.DescripcionProceso} ${l.DescripcionTalla}`,
        pedido: l.CodigoPedido,
        total, objetivo: a.Objetivo, exceso: total - a.Objetivo,
      };
    }).filter(Boolean);
  })();
  // La columna de línea del contenedor solo tiene sentido donde se estiba uno (Exportación).
  const pideLinea = remision?.PideLinea === true;
  const LINEAS_COLS = Object.keys(LINEAS_COL_DEFAULTS)
    .filter(c => (c !== "acciones" || conQuitar) && (c !== "linea" || pideLinea));
  const descalzadas = (remision?.Lineas ?? []).filter(l => l.CalzaConDestino === false).length;

  return (
    <>
      <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={onClose}>
        <div className="bg-white rounded-xl shadow-xl w-full max-w-5xl max-h-full flex flex-col" onClick={e => e.stopPropagation()}>
          <div className="border-b border-gray-200 shrink-0 px-5 py-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-lg font-bold text-gray-800">Remisión {remision?.Folio ?? `#${remisionId}`}</h3>
                {remision && (
                  <>
                    <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${TIPO_BADGE[remision.Tipo] || "bg-gray-100 text-gray-600"}`}>{remision.NombreTipo}</span>
                    <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${ESTATUS_BADGE[remision.Estatus] || "bg-gray-100 text-gray-600"}`}>{remision.Estatus}</span>
                    <span className="text-xs text-gray-500">→ {destinoDe(remision)}</span>
                    {remision.CodigoPedido && <span className="text-xs text-gray-500 font-mono">· Pedido {remision.CodigoPedido}</span>}
                    {remision.EsMixta && (
                      <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-amber-100 text-amber-700"
                        title="Admite producto de otras proformas">Mixta</span>
                    )}
                    <span className="text-xs text-gray-400">· {fmtDia(remision.Fecha)}</span>
                  </>
                )}
              </div>
              <button onClick={onClose} className="text-gray-400 hover:text-gray-700 hover:bg-gray-100 rounded-lg p-2 text-xl leading-none transition shrink-0">&times;</button>
            </div>
            {remision?.Estatus === "Anulada" && (
              <div className="mt-2 text-sm px-3 py-2 rounded-lg bg-red-50 text-red-700 border border-red-200">
                Anulada por {remision.AnuladaPor} el {fmtFecha(remision.AnuladaEn)} — {remision.MotivoAnulacion}
              </div>
            )}
          </div>

          <div className="px-5 py-4 overflow-y-auto flex-1">
            {loading ? <p className="text-gray-400 text-sm">Cargando…</p> : (
              <>
                {editable && (
                  // Dos tarjetas grandes: se usa en tablet en el andén, con guantes — el objetivo
                  // táctil importa más que el ahorro de espacio.
                  <div className={`mb-4 grid gap-3 ${remision?.Destino === "Area" ? "grid-cols-2" : "grid-cols-1"}`}>
                    {[
                      ...(remision?.Destino === "Area"
                        ? [{ id: "pallet", label: "Pallet", sub: "escanear polín completo", Icono: IconoPallet }] : []),
                      { id: "master", label: "Master", sub: "escanear caja por caja", Icono: IconoMaster },
                    ].map(o => (
                      <button key={o.id} onClick={() => setEscaneando(o.id)}
                        className="flex flex-col items-center gap-2 px-4 py-5 rounded-xl border-2 border-gray-200 bg-white text-gray-700 hover:border-blue-400 hover:bg-blue-50 hover:text-blue-700 active:bg-blue-100 transition">
                        <o.Icono className="w-11 h-11" />
                        <span className="text-base font-bold">{o.label}</span>
                        <span className="text-xs text-gray-400">{o.sub}</span>
                      </button>
                    ))}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-4 mb-3 text-sm">
                  <span className="font-semibold text-gray-700">{remision?.CantidadMasters ?? 0} master(s)</span>
                  <span className="text-gray-500">{(remision?.PesoKg ?? 0).toFixed(2)} kg</span>
                  <span className="text-gray-500">{(remision?.PesoLb ?? 0).toFixed(2)} lb</span>
                  {editable && (remision?.CantidadMasters ?? 0) > 0 && (
                    <button onClick={() => setEscaneando("quitar")}
                      className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-semibold text-red-700 bg-red-50 border border-red-200 rounded-lg hover:bg-red-100 active:bg-red-200 transition">
                      <IconoQuitarMaster className="w-4 h-4" />
                      Quitar masters
                    </button>
                  )}
                  {descalzadas > 0 && (
                    <span className="text-xs font-semibold px-2 py-1 rounded-lg bg-amber-50 text-amber-700 border border-amber-200">
                      {descalzadas} línea(s) con etiqueta de otro cliente
                    </span>
                  )}
                  {/* El dibujo del contenedor fila por fila; se actualiza solo mientras está abierto. */}
                  {pideLinea && remision?.Estatus !== "Anulada" && (
                    <button onClick={() => setVerEstiba(true)}
                      className="ml-auto inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-bold text-white bg-teal-600 shadow-sm hover:bg-teal-700 active:bg-teal-800 transition">
                      <svg viewBox="0 0 24 24" className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                        <path d="M3 7l9-4 9 4v10l-9 4-9-4V7z" /><path d="M3 7l9 4 9-4M12 11v10" />
                      </svg>
                      Ver estiba
                    </button>
                  )}
                </div>

                {excedidas.length > 0 && (
                  <div className="mb-3 px-3 py-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-xs">
                    <span className="font-semibold">Pasa lo que pide la proforma.</span>{" "}
                    Se puede despachar igual — es solo un aviso para que la proforma se corrija después.
                    <ul className="mt-1 space-y-0.5">
                      {excedidas.map(e => (
                        <li key={e.id}>
                          · {e.producto} <span className="font-mono text-amber-700">({e.pedido})</span>:{" "}
                          {e.total} de {e.objetivo} master — <b>+{e.exceso}</b>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* Carga de contenedor: cuánto va contra la proforma y qué lleva cada línea. */}
                {pideLinea && <ResumenCarga remision={remision} />}

                <PisoDeRemision piso={remision?.Piso} borrador={borrador} />

                {/* El área se llevó todo pero no lo usó todo (2 nov 2026): lo que dejó por regresar
                    vuelve a bodega escaneado en un polín de devolución, no al polín de origen. */}
                {aArea && (remision?.PorRegresar > 0 || remision?.Regresados > 0) && (
                  <div className="mb-4 text-xs px-3 py-2 rounded-lg bg-orange-50 text-orange-900 border border-orange-200">
                    {remision.PorRegresar > 0 && (
                      <p>
                        <b>El área no usó {remision.PorRegresar} master(s).</b> Antes de confirmar, quita de la remisión las cajas que
                        regresaron, por el correlativo de su etiqueta (o <b>Quitar polín</b> si no se usó nada), o escanéalas en un polín
                        nuevo con origen <b>Devolución</b> en Pallets. Cualquier caja del mismo producto sirve: el sistema ajusta cuáles quedan.
                      </p>
                    )}
                    {remision.Regresados > 0 && (
                      <p className={remision.PorRegresar > 0 ? "mt-1 text-orange-700" : ""}>
                        Ya regresaron {remision.Regresados} master(s) de esta remisión.
                      </p>
                    )}
                  </div>
                )}

                {grupos.length === 0 ? (
                  <p className="text-gray-400 text-sm py-8 text-center border border-gray-200 rounded-lg">
                    Sin producto todavía. Escanea un <span className="font-semibold">Pallet</span> completo
                    o cajas sueltas con <span className="font-semibold">Master</span>.
                  </p>
                ) : grupos.map(g => (
                  <div key={g.PalletCodigo} className="mb-4">
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-xs font-semibold text-gray-500">
                        Polín <span className="font-mono text-gray-700">{g.PalletCodigo}</span> · {g.lineas.length} master(s)
                        {/* En un borrador a un área: si el área ya recibió este polín en su pantalla. */}
                        {/* Lo que el área dejó por regresar: se ve aun con la remisión confirmada, hasta que vuelve. */}
                        {aArea && g.lineas.some(l => l.PorRegresarEnArea) && (
                          <span className="ml-2 font-semibold px-1.5 py-0.5 rounded bg-orange-100 text-orange-800"
                            title="El área no los usó: quítalos de la remisión o escanéalos en un polín nuevo antes de confirmar">
                            {g.lineas.filter(l => l.PorRegresarEnArea).length} sin usar
                          </span>
                        )}
                        {borrador && aArea && (() => {
                          const rec = g.lineas.filter(l => l.RecibidoEnArea);
                          if (!rec.length && g.lineas.every(l => l.PorRegresarEnArea)) return null;
                          if (!rec.length) return <span className="ml-2 font-semibold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800">aún en bodega</span>;
                          const ultimo = rec.map(l => l.RecibidoEnArea).sort().slice(-1)[0];
                          return (
                            <span className="ml-2 font-semibold px-1.5 py-0.5 rounded bg-green-100 text-green-800"
                              title="El área lo recibió en su pantalla antes de que confirmaras">
                              {rec.length < g.lineas.length ? `recibido ${rec.length} de ${g.lineas.length}` : "recibido"}
                              {" "}{ultimo ? ultimo.slice(11) : ""}{rec[0].RecibidoPorArea ? ` · ${rec[0].RecibidoPorArea}` : ""}
                            </span>
                          );
                        })()}
                      </span>
                      {editable && (
                        <button onClick={() => handleQuitarPallet(g.PalletId, g.PalletCodigo)}
                          className="text-xs text-red-600 hover:text-red-800 font-medium px-2 py-1 rounded hover:bg-red-50 transition">
                          Quitar polín
                        </button>
                      )}
                    </div>
                    <div className="overflow-x-auto border border-gray-200 rounded-lg">
                      <table className="w-full text-xs table-fixed">
                        <Colgroup columns={LINEAS_COLS} widths={widths} />
                        <thead className="bg-gray-50 text-gray-500">
                          <tr>
                            {pideLinea && <Th width={widths.linea} onResizeStart={startResize("linea")} className="px-3 py-2 text-center">Línea</Th>}
                            <Th width={widths.correlativo} onResizeStart={startResize("correlativo")} className="px-3 py-2 text-left">Correlativo</Th>
                            <Th width={widths.polin} onResizeStart={startResize("polin")} className="px-3 py-2 text-left">Polín</Th>
                            <Th width={widths.pedido} onResizeStart={startResize("pedido")} className="px-3 py-2 text-left">Pedido</Th>
                            <Th width={widths.cliente} onResizeStart={startResize("cliente")} className="px-3 py-2 text-left">Cliente de la etiqueta</Th>
                            <Th width={widths.lote} onResizeStart={startResize("lote")} className="px-3 py-2 text-left">Lote</Th>
                            <Th width={widths.producto} onResizeStart={startResize("producto")} className="px-3 py-2 text-left">Producto</Th>
                            {/* Sin ordenamiento, igual que el resto de columnas de esta tabla: acá
                                las líneas van agrupadas por polín y en el orden en que se
                                escanearon, que es como se cotejan contra la carga. */}
                            <Th width={widths.kg} onResizeStart={startResize("kg")} className="px-3 py-2 text-right">Kg</Th>
                            <Th width={widths.lb} onResizeStart={startResize("lb")} className="px-3 py-2 text-right">Lb</Th>
                            {conQuitar && <Th width={widths.acciones} onResizeStart={startResize("acciones")} className="px-3 py-2 text-center">Quitar</Th>}
                          </tr>
                        </thead>
                        <tbody>
                          {g.lineas.map(l => (
                            <tr key={l.RemisionDetalleId} className="border-t border-gray-100">
                              {pideLinea && (
                                <td className="px-3 py-2 text-center">
                                  <span className="inline-block min-w-[1.75rem] px-1.5 py-0.5 rounded font-mono font-bold bg-amber-100 text-amber-800">
                                    {l.LineaContenedor ?? "—"}
                                  </span>
                                </td>
                              )}
                              <td className="px-3 py-2 font-mono">{l.Correlativo}</td>
                              {/* Mismo motivo que en la tabla de masters del polín: con ancho fijo,
                                  un texto largo sin `truncate` se pinta encima de la celda vecina. */}
                              <td className="px-3 py-2 font-mono text-gray-500 truncate">{l.PalletCodigo}</td>
                              <td className="px-3 py-2 font-mono truncate" title={l.CodigoPedido}>{l.CodigoPedido}</td>
                              <td className="px-3 py-2 truncate" title={`${l.NombreCliente}${l.NombreSubcliente ? "-" + l.NombreSubcliente : ""}`}>
                                <span className={l.CalzaConDestino === false ? "text-amber-700 font-medium" : ""}>
                                  {l.NombreCliente}{l.NombreSubcliente ? `-${l.NombreSubcliente}` : ""}
                                </span>
                                {l.CalzaConDestino === false && (
                                  <span className="ml-1 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-amber-100 text-amber-700" title="La etiqueta de este master es de otro cliente — se despacha tal cual, sin reetiquetar">
                                    otro cliente
                                  </span>
                                )}
                              </td>
                              <td className="px-3 py-2 font-mono truncate" title={l.Lote}>{l.Lote}</td>
                              <td className="px-3 py-2 truncate" title={`${l.DescripcionProceso} ${l.DescripcionTalla} ${l.DescripcionPresentacion}`}>
                                {l.DescripcionProceso} {l.DescripcionTalla} {l.DescripcionPresentacion}
                              </td>
                              <td className="px-3 py-2 text-right">{fmtNum(l.PesoMasterKG)}</td>
                              <td className="px-3 py-2 text-right">{fmtNum(l.PesoMasterLb)}</td>
                              {editable && (
                                <td className="px-3 py-2 text-center">
                                  <button onClick={() => handleQuitar(l.RemisionDetalleId, l.Correlativo)} className="text-red-600 hover:text-red-800 font-medium">Quitar</button>
                                </td>
                              )}
                              {quitaConfirmada && (
                                <td className="px-3 py-2 text-center">
                                  <button onClick={() => setQuitarConfirmada(l)} className="text-red-600 hover:text-red-800 font-medium"
                                    title="Regresa esta caja a su polín; la remisión sigue confirmada con las demás">Quitar</button>
                                </td>
                              )}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))}

                {remision?.Observaciones && (
                  <p className="text-sm text-gray-500 mt-3"><span className="font-medium">Observaciones:</span> {remision.Observaciones}</p>
                )}
              </>
            )}
          </div>

          <div className="px-5 py-3 border-t border-gray-200 flex flex-wrap justify-end gap-2 shrink-0">
            <button onClick={onClose} className="px-4 py-2 rounded-lg text-sm font-medium text-gray-600 hover:bg-gray-100 transition">Volver a la lista</button>
            {remision && remision.Estatus !== "Anulada" && puedeImprimir && (
              <button onClick={() => setMostrarHoja(true)}
                className="px-4 py-2 rounded-lg text-sm font-semibold text-purple-700 bg-purple-50 border border-purple-200 hover:bg-purple-100 transition">
                Imprimir
              </button>
            )}
            {/* Hojas de fila (borrador, 7 dic 2026): la hoja que se pega al terminar cada fila del
                contenedor, con talla+producto, lotes y el total de masters. Solo si la serie lleva línea. */}
            {remision && remision.Estatus !== "Anulada" && pideLinea && puedeImprimir && (
              <button onClick={() => setMostrarFilas(true)}
                className="px-4 py-2 rounded-lg text-sm font-semibold text-teal-700 bg-teal-50 border border-teal-200 hover:bg-teal-100 transition">
                Hojas de fila
              </button>
            )}
            {/* Certificado de calidad: solo cuando la salida ya se confirmó (lo que va en él es lo que
                salió) y solo para los clientes que lo piden: SUMINISTROS (18 nov 2026) y WALMART (4 dic 2026). */}
            {remision?.Estatus === "Confirmada" && llevaCertificado(remision.CodigoCliente) && puedeImprimir && (
              <button onClick={() => setMostrarCertificado(true)}
                className="px-4 py-2 rounded-lg text-sm font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 transition">
                Certificado de calidad
              </button>
            )}
            {/* Pasado el plazo, anular queda solo para el administrador: el documento ya circuló y
                devolver producto al inventario deja de ser una corrección de captura. El backend lo
                valida igual — esto solo evita ofrecer un botón que va a rebotar. */}
            {remision?.Estatus === "Confirmada" && puedeAnular && remision.AnulacionVencida && !esAdmin && (
              <span className="px-3 py-2 text-xs text-gray-500 self-center">
                Se confirmó hace {remision.DiasDesdeConfirmada} días — pasados {remision.DiasParaAnular},
                solo un administrador puede anularla.
              </span>
            )}
            {remision?.Estatus === "Confirmada" && puedeAnular && (!remision.AnulacionVencida || esAdmin) && (
              <button onClick={() => setModalAnular(true)}
                className="px-4 py-2 rounded-lg text-sm font-semibold bg-red-600 text-white hover:bg-red-700 transition">
                Anular
              </button>
            )}
            {editable && (
              <button onClick={handleConfirmar} disabled={!remision?.CantidadMasters}
                className="px-4 py-2 rounded-lg text-sm font-semibold bg-blue-600 text-white hover:bg-blue-700 transition disabled:opacity-50">
                {textoConfirmar}
              </button>
            )}
          </div>
        </div>
      </div>

      {escaneando === "pallet" && (
        <ModalEscaneo titulo="Escanear polín" Icono={IconoPallet} pideLinea={remision?.PideLinea === true}
          descripcion="Apunta el lector al QR de la hoja del polín. Entra completo, con todos sus masters."
          placeholder="QR del polín (ej. T0012)"
          infoLinea={pideLinea ? (n => textoDeLinea(remision?.Lineas, n)) : undefined}
          infoTotal={pideLinea ? `Cargado hasta ahora: ${remision?.CantidadMasters ?? 0} masters · ${(remision?.PesoKg ?? 0).toFixed(2)} kg` : undefined}
          onEscanear={escanearPallet} onCerrar={() => setEscaneando(null)} />
      )}
      {escaneando === "master" && (
        <ModalEscaneo titulo="Escanear master" Icono={IconoMaster} pideLinea={remision?.PideLinea === true}
          descripcion="Apunta el lector al QR de la caja. El polín conserva su posición y las cajas que no se lleven."
          placeholder="QR del master (ej. E120)"
          infoLinea={pideLinea ? (n => textoDeLinea(remision?.Lineas, n)) : undefined}
          infoTotal={pideLinea ? `Cargado hasta ahora: ${remision?.CantidadMasters ?? 0} masters · ${(remision?.PesoKg ?? 0).toFixed(2)} kg` : undefined}
          onEscanear={escanearMaster} onCerrar={() => setEscaneando(null)} />
      )}
      {escaneando === "quitar" && (
        <ModalEscaneo titulo="Quitar masters de la remisión" Icono={IconoQuitarMaster} tono="rojo" verbo="quitado"
          descripcion={`Apunta el lector al QR de cada caja que no se lleven. Sale de ${remision?.Folio ?? "la remisión"} apenas se lee y regresa a bodega.`}
          placeholder="QR del master (ej. E120)"
          onEscanear={quitarEscaneando}
          // Al cerrar sí se recarga: quitar regresa cajas a bodega y pudo cambiar lo recibido por el área.
          onCerrar={() => { setEscaneando(null); fetchDetalle(); onCambio?.(); }} />
      )}
      {modalAnular && (
        <ModalAnularRemision remision={remision} onConfirmar={handleAnular} onCerrar={() => setModalAnular(false)} />
      )}
      {quitarConfirmada && (
        <ModalQuitarConfirmada remision={remision} linea={quitarConfirmada}
          onConfirmar={handleQuitarConfirmada} onCerrar={() => setQuitarConfirmada(null)} />
      )}
      {mostrarHoja && <HojaRemisionModal remisionId={remisionId} onCerrar={() => setMostrarHoja(false)} />}
      {mostrarFilas && <HojasFilaModal remisionId={remisionId} onCerrar={() => setMostrarFilas(false)} />}
      {verEstiba && <EstibaContenedor remisionId={remisionId} onCerrar={() => setVerEstiba(false)} />}
      {mostrarCertificado && <CertificadoCalidadModal remisionId={remisionId} onCerrar={() => setMostrarCertificado(false)} />}
      {aviso && <AvisoModal {...aviso} onCerrar={() => cerrar(true)} onCancelar={() => cerrar(false)} />}
    </>
  );
}

// ── Pantalla ──────────────────────────────────────────────────────────────────────────────────────
export default function RemisionesPage() {
  const puedeCrear = usePuede("remisiones", "crear");
  const puedeEditar = usePuede("remisiones", "editar");
  const puedeEliminar = usePuede("remisiones", "eliminar");
  const { aviso, mostrarAlerta, pedirConfirmacion, cerrar } = useAviso();
  const [remisiones, setRemisiones] = useState([]);
  const [loading, setLoading] = useState(true);
  const [filtroTipo, setFiltroTipo] = useState("");
  const [filtroEstatus, setFiltroEstatus] = useState("");
  // Rango de fechas: filtra la lista y es el rango del Excel (los dos pueden ir solos en la lista;
  // el Excel pide los dos).
  const [filtroDesde, setFiltroDesde] = useState("");
  const [filtroHasta, setFiltroHasta] = useState("");
  const [descargando, setDescargando] = useState(false);
  const [busqueda, setBusqueda] = useState("");
  // Lo que ya se mandó a buscar: va unos instantes detrás de lo que se escribe, para no pedir la
  // lista completa al servidor con cada letra.
  const [busquedaEnviada, setBusquedaEnviada] = useState("");
  const ultimaPeticion = useRef(0);
  const [series, setSeries] = useState([]);
  const [clientes, setClientes] = useState([]);
  const [bodegas, setBodegas] = useState([]);
  const [empleados, setEmpleados] = useState([]);
  const [modal, setModal] = useState(null); // { remision } — null = cerrado
  const [panelId, setPanelId] = useState(null);
  const [widths, startResize] = useColWidths("remisiones", COL_DEFAULTS);
  const [ordenLista, alternarOrdenLista] = useOrden();
  // Fecha del documento por su ISO; Creado por la marca de tiempo, no por el "usuario · fecha".
  const remisionesOrdenadas = ordenarFilas(remisiones, ordenLista, {
    folio: r => r.Folio, tipo: r => r.NombreTipo, estatus: r => r.Estatus, fecha: r => r.Fecha,
    destino: r => destinoDe(r), masters: r => r.CantidadMasters, kg: r => r.PesoKg,
    creado: r => r.CreadoEn,
  });

  useEffect(() => {
    fetch(`${API}/series`, { headers: authHeader() }).then(r => r.json())
      .then(data => { if (Array.isArray(data)) setSeries(data); });
    fetch("/api/clientes", { headers: authHeader() }).then(r => r.json())
      .then(data => { if (Array.isArray(data)) setClientes(data.filter(c => c.Activo)); });
    // Destinos de un traslado interno: las bodegas que llevan inventario al piso (ya vienen en el
    // orden del flujo de planta).
    fetch("/api/bodegas", { headers: authHeader() }).then(r => r.json())
      .then(data => { if (Array.isArray(data)) setBodegas(data.filter(b => b.Activo && b.LlevaPiso)); });
    fetch("/api/empleados", { headers: authHeader() }).then(r => r.json())
      .then(data => { if (Array.isArray(data)) setEmpleados(data.filter(e => e.Estado === "Activo")); });
  }, []);

  const fetchRemisiones = useCallback(async () => {
    setLoading(true);
    const params = new URLSearchParams();
    if (filtroTipo) params.set("tipo", filtroTipo);
    if (filtroEstatus) params.set("estatus", filtroEstatus);
    if (filtroDesde) params.set("desde", filtroDesde);
    if (filtroHasta) params.set("hasta", filtroHasta);
    if (busquedaEnviada) params.set("q", busquedaEnviada);
    // Si una búsqueda vieja responde después que la nueva, no debe pisarla.
    const peticion = ++ultimaPeticion.current;
    const res = await fetch(`${API}?${params}`, { headers: authHeader() });
    const data = await res.json();
    if (peticion !== ultimaPeticion.current) return;
    if (Array.isArray(data)) setRemisiones(data);
    setLoading(false);
  }, [filtroTipo, filtroEstatus, filtroDesde, filtroHasta, busquedaEnviada]);

  useEffect(() => { fetchRemisiones(); }, [fetchRemisiones]);

  useEffect(() => {
    const id = setTimeout(() => setBusquedaEnviada(busqueda.trim()), 300);
    return () => clearTimeout(id);
  }, [busqueda]);

  // Excel del rango Desde/Hasta con los mismos filtros de tipo, estatus y búsqueda que la lista.
  const descargarExcel = async () => {
    if (!filtroDesde || !filtroHasta) { alert("Elija el rango de fechas Desde y Hasta para descargar."); return; }
    setDescargando(true);
    try {
      const params = new URLSearchParams({ desde: filtroDesde, hasta: filtroHasta });
      if (filtroTipo) params.set("tipo", filtroTipo);
      if (filtroEstatus) params.set("estatus", filtroEstatus);
      if (busquedaEnviada) params.set("q", busquedaEnviada);
      const res = await fetch(`${API}/exportar?${params}`, { headers: authHeader() });
      const data = await res.json();
      if (!res.ok) { alert(data.error || "No se pudo descargar"); return; }
      if (!data.cabeceras.length) { alert("No hay remisiones en ese rango."); return; }
      exportarRemisiones(data, filtroDesde, filtroHasta);
    } catch {
      alert("No se pudo conectar con el servidor.");
    } finally {
      setDescargando(false);
    }
  };

  const handleGuardar = async (datos) => {
    const editando = !!modal?.remision;
    const res = await fetch(editando ? `${API}/${modal.remision.RemisionId}` : API, {
      method: editando ? "PUT" : "POST",
      headers: { "Content-Type": "application/json", ...authHeader() },
      body: JSON.stringify(datos),
    });
    const data = await leerJSON(res);
    if (!res.ok) throw new Error(data.error || "No se pudo guardar la remisión");
    setModal(null);
    // Al crear se salta directo al armado: una remisión sin líneas no sirve de nada.
    if (!editando) setPanelId(data.RemisionId);
    fetchRemisiones();
  };

  const handleEliminar = async (r) => {
    const confirmado = await pedirConfirmacion(`¿Eliminar el borrador ${r.Folio}? Lo que tenía regresa a bodega. No se puede deshacer.`, { textoConfirmar: "Eliminar" });
    if (!confirmado) return;
    const res = await fetch(`${API}/${r.RemisionId}`, { method: "DELETE", headers: authHeader() });
    const data = await leerJSON(res);
    if (res.ok) {
      // Con masters que ya regresaron por devolución el documento existió: queda anulado, no borrado.
      if (data.Anulada) await mostrarAlerta(`${r.Folio} quedó anulada en vez de eliminarse: ya habían regresado ${data.Regresados} master(s) a bodega y eso queda en el kardex.`);
      fetchRemisiones();
    }
    else await mostrarAlerta("Error: " + (data.error || "No se pudo eliminar"));
  };

  return (
    <>
      <div className="flex flex-wrap gap-3 items-center mb-4">
        <div className="relative">
          <input type="search" value={busqueda} onChange={e => setBusqueda(e.target.value)}
            placeholder="Buscar folio o destino..." aria-label="Buscar folio o destino"
            className="border border-gray-300 rounded-lg pl-9 pr-3 py-2 text-sm w-64 focus:outline-none focus:ring-2 focus:ring-blue-400" />
          <svg className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-4.35-4.35M17 10.5a6.5 6.5 0 11-13 0 6.5 6.5 0 0113 0z" />
          </svg>
        </div>
        <select value={filtroTipo} onChange={e => setFiltroTipo(e.target.value)}
          className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400">
          <option value="">Todos los tipos</option>
          {series.map(s => <option key={s.Tipo} value={s.Tipo}>{s.Nombre}</option>)}
        </select>
        <select value={filtroEstatus} onChange={e => setFiltroEstatus(e.target.value)}
          className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400">
          <option value="">Todos los estatus</option>
          <option value="Borrador">Borrador</option>
          <option value="Confirmada">Confirmada</option>
          <option value="Anulada">Anulada</option>
        </select>
        <div className="flex items-center gap-1.5">
          <span className="text-xs font-medium text-gray-500">Desde</span>
          <input type="date" value={filtroDesde} max={filtroHasta || undefined} onChange={e => setFiltroDesde(e.target.value)}
            aria-label="Desde" className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400" />
          <span className="text-xs font-medium text-gray-500">Hasta</span>
          <input type="date" value={filtroHasta} min={filtroDesde || undefined} onChange={e => setFiltroHasta(e.target.value)}
            aria-label="Hasta" className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400" />
        </div>
        <span className="text-sm text-gray-500 ml-auto">{remisiones.length} remisi{remisiones.length !== 1 ? "ones" : "ón"}</span>
        <button onClick={descargarExcel} disabled={descargando}
          title={filtroDesde && filtroHasta ? "Descarga las remisiones del rango con todo su detalle" : "Elija el rango Desde y Hasta"}
          className="bg-green-600 text-white font-semibold px-4 py-2 rounded-lg hover:bg-green-700 transition text-sm disabled:opacity-60">
          {descargando ? "Descargando…" : "Descargar Excel"}
        </button>
        {puedeCrear && (
          <button onClick={() => setModal({ remision: null })} className="bg-blue-600 text-white font-semibold px-4 py-2 rounded-lg hover:bg-blue-700 transition text-sm">
            + Nueva remisión
          </button>
        )}
      </div>

      <div className="bg-white rounded-xl shadow-sm border border-gray-200 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm table-fixed">
            <Colgroup columns={COLS} widths={widths} />
            <thead className="bg-gray-50 text-gray-500 border-b border-gray-200">
              <tr>
                <Th width={widths.folio} onResizeStart={startResize("folio")} sortKey="folio" orden={ordenLista} onOrdenar={alternarOrdenLista} className="px-4 py-3 text-left">Folio</Th>
                <Th width={widths.tipo} onResizeStart={startResize("tipo")} sortKey="tipo" orden={ordenLista} onOrdenar={alternarOrdenLista} className="px-4 py-3 text-left">Tipo</Th>
                <Th width={widths.estatus} onResizeStart={startResize("estatus")} sortKey="estatus" orden={ordenLista} onOrdenar={alternarOrdenLista} className="px-4 py-3 text-center">Estatus</Th>
                <Th width={widths.fecha} onResizeStart={startResize("fecha")} sortKey="fecha" orden={ordenLista} onOrdenar={alternarOrdenLista} className="px-4 py-3 text-left">Fecha</Th>
                <Th width={widths.destino} onResizeStart={startResize("destino")} sortKey="destino" orden={ordenLista} onOrdenar={alternarOrdenLista} className="px-4 py-3 text-left">Destino</Th>
                <Th width={widths.masters} onResizeStart={startResize("masters")} sortKey="masters" orden={ordenLista} onOrdenar={alternarOrdenLista} className="px-4 py-3 text-right">Masters</Th>
                <Th width={widths.kg} onResizeStart={startResize("kg")} className="px-4 py-3 text-right">Kg</Th>
                <Th width={widths.creado} onResizeStart={startResize("creado")} sortKey="creado" orden={ordenLista} onOrdenar={alternarOrdenLista} className="px-4 py-3 text-left">Creado</Th>
                <Th width={widths.acciones} onResizeStart={startResize("acciones")} className="px-4 py-3 text-center">Acciones</Th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={9} className="px-4 py-8 text-center text-gray-400">Cargando…</td></tr>
              ) : remisiones.length === 0 ? (
                <tr><td colSpan={9} className="px-4 py-8 text-center text-gray-400">Sin remisiones para este filtro</td></tr>
              ) : remisionesOrdenadas.map(r => (
                <tr key={r.RemisionId} className="border-t border-gray-100 hover:bg-gray-50">
                  <td className="px-4 py-3 font-mono font-semibold">
                    {r.Folio}
                    {r.EsMixta && <span className="ml-1 text-[10px] font-sans font-semibold px-1.5 py-0.5 rounded bg-amber-100 text-amber-700" title="Remisión mixta: admite producto de otras proformas">mixta</span>}
                  </td>
                  <td className="px-4 py-3">
                    <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${TIPO_BADGE[r.Tipo] || "bg-gray-100 text-gray-600"}`}>{r.NombreTipo}</span>
                  </td>
                  <td className="px-4 py-3 text-center">
                    <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${ESTATUS_BADGE[r.Estatus] || "bg-gray-100 text-gray-600"}`}>{r.Estatus}</span>
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap">{fmtDia(r.Fecha)}</td>
                  <td className="px-4 py-3 truncate" title={destinoDe(r)}>{destinoDe(r)}</td>
                  <td className="px-4 py-3 text-right font-mono">{r.CantidadMasters}</td>
                  <td className="px-4 py-3 text-right font-mono">{fmtNum(r.PesoKg)}</td>
                  <td className="px-4 py-3 whitespace-nowrap text-gray-500 truncate">{r.CreadoPor} · {fmtFecha(r.CreadoEn)}</td>
                  <td className="px-4 py-3 text-center">
                    <div className="flex justify-center gap-2">
                      <button onClick={() => setPanelId(r.RemisionId)} className="text-blue-600 hover:text-blue-800 text-xs font-medium px-2 py-1 rounded hover:bg-blue-50 transition">
                        {r.Estatus === "Borrador" ? "Armar" : "Ver"}
                      </button>
                      {r.Estatus === "Borrador" && puedeEditar && (
                        <button onClick={() => setModal({ remision: r })} className="text-gray-600 hover:text-gray-800 text-xs font-medium px-2 py-1 rounded hover:bg-gray-100 transition">Editar</button>
                      )}
                      {r.Estatus === "Borrador" && puedeEliminar && (
                        <button onClick={() => handleEliminar(r)} className="text-red-600 hover:text-red-800 text-xs font-medium px-2 py-1 rounded hover:bg-red-50 transition">Eliminar</button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {modal && (
        <ModalRemision remision={modal.remision} series={series} clientes={clientes} bodegas={bodegas} empleados={empleados}
          onGuardar={handleGuardar} onClose={() => setModal(null)} />
      )}
      {panelId != null && (
        <PanelRemision remisionId={panelId} onClose={() => { setPanelId(null); fetchRemisiones(); }} onCambio={fetchRemisiones} />
      )}
      {aviso && <AvisoModal {...aviso} onCerrar={() => cerrar(true)} onCancelar={() => cerrar(false)} />}
    </>
  );
}
