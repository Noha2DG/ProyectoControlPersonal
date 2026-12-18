// Tratamiento de Camarón (químico) — la hoja "TRATAMIENTO DE CAMARON" en pantalla.
//
// Cada renglón del papel es un TERMO y se captura en dos momentos, como se llena la hoja:
//   - Entrada: se escoge del inventario al piso (lote, clase, talla y fecha del lote vienen de ahí,
//     no se teclean), con número de termo, hora de inicio, químico y kg sin tratar, que se pesan:
//     una línea del piso se reparte en varios termos. Esos kilos salen del piso en ese momento.
//     El conteo inicial ya no se pide (usuario, 10 nov 2026).
//   - Salida: hora, conteo final, kg tratadas y a dónde va. Lo tratado entra al piso del destino ahí
//     mismo, sin esperar a que se cierre la hoja.
// Lo que el papel calcula a mano lo calcula el sistema: TIEMPO (salida − inicio), el % PICK-UP y los
// totales del turno. El CORTE ya lo dice la clase (E41 = "PELADO P&D T-OFF") y por eso no se pide.
//
// Pick-up = (tratadas − sin tratar) ÷ sin tratar. Negativo o arriba del máximo es una ALERTA (poco
// tiempo, otra dosis…): se marca en rojo o ámbar, nunca se escribe como 0 ni bloquea nada.
//
// El cliente de la hoja es el PREVISTO: Empaque lo puede cambiar al escanear el master según tallas y
// prioridades, así que es una referencia y no separa el inventario. Ver backend/src/lib/tratamiento.ts.
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { fmtNum } from "../utils/numero.js";
import { authHeader, usePuede } from "../context/AuthContext.jsx";
import { useAviso } from "../hooks/useAviso.js";
import AvisoModal from "../components/AvisoModal.jsx";
import EmpleadoAutocomplete from "../components/EmpleadoAutocomplete.jsx";
import HojaTratamientoModal from "../components/HojaTratamientoModal.jsx";
import ReporteTratamientoModal from "../components/ReporteTratamientoModal.jsx";
import { cintaDe } from "../utils/cintaHoja.js";

const API = "/api/tratamiento";

const hoyGT = () => new Date().toLocaleDateString("sv-SE", { timeZone: "America/Guatemala" });
const horaGT = () =>
  new Date().toLocaleTimeString("es-GT", { hour12: false, hour: "2-digit", minute: "2-digit", timeZone: "America/Guatemala" });

// Las fechas puras se parten a mano: new Date("2026-10-17") es medianoche UTC y en Guatemala se
// muestra un día antes (ver utils/fecha.js).
const fmtDia = (iso) => {
  if (!iso) return "—";
  const [a, m, d] = String(iso).slice(0, 10).split("-");
  return `${d}/${m}/${a}`;
};
const hora = (dt) => (dt ? String(dt).slice(11, 16) : "");
const fmtTiempo = (min) => {
  if (min == null) return "—";
  const h = Math.floor(min / 60), m = min % 60;
  return h ? (m ? `${h} h ${m} min` : `${h} h`) : `${m} min`;
};

// Un termo de una línea del piso: (transacción de Pelado, número). Sin los dos es lo que quedó sin termo.
const llaveTermoPiso = (l, t) => `${claveLinea(l)}#${t.TransaccionId ?? ""}|${t.NumeroTermo ?? ""}`;

// Lo que entró del piso tal cual no lleva número de termo: se nombra por su lote y talla.
const nombreTermo = (t) => (t.NumeroTermo ? `termo ${t.NumeroTermo}` : `${t.Lote} ${t.DescripcionTalla ?? ""}`.trim());

async function leerJSON(res) { try { return await res.json(); } catch { return {}; } }

const pickupDe = (sin, trat) => {
  const s = Number(sin), t = Number(trat);
  if (!(s > 0) || !(t > 0)) return null;
  return Number((((t - s) / s) * 100).toFixed(1));
};
const alertaDe = (p, max) => (p == null ? null : p < 0 ? "PERDIDA" : p > max ? "EXCEDE" : null);

function Pickup({ valor, alerta, grande = false }) {
  if (valor == null) return <span className="text-gray-400">—</span>;
  const cls = alerta === "PERDIDA" ? "text-red-600" : alerta === "EXCEDE" ? "text-amber-600" : "text-green-700";
  const titulo = alerta === "PERDIDA" ? "Salió pesando menos de lo que entró: revisar tiempo y dosis"
               : alerta === "EXCEDE" ? "Pasa del máximo de pick-up" : undefined;
  return (
    <span title={titulo} className={`font-semibold ${cls} ${grande ? "text-xl" : ""}`}>
      {valor > 0 ? "+" : ""}{fmtNum(valor, 1)} %{alerta ? " ⚠" : ""}
    </span>
  );
}

function Marco({ titulo, ancho = "max-w-lg", onClose, children }) {
  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className={`bg-white rounded-xl shadow-xl w-full ${ancho} max-h-full flex flex-col`} onClick={e => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-gray-200 flex items-center justify-between shrink-0">
          <h3 className="text-lg font-bold text-gray-800">{titulo}</h3>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-xl leading-none">&times;</button>
        </div>
        <div className="px-5 py-4 overflow-y-auto space-y-4">{children}</div>
      </div>
    </div>
  );
}

const campo = "w-full border border-gray-300 rounded px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400";
// El destino lleva borde marcado (usuario, 12 nov 2026): es lo que más se equivoca al dar salida.
const campoDestino = (valor) => `w-full border-2 rounded px-2 py-1.5 text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-blue-400 ${valor ? "border-blue-500 bg-white text-gray-800" : "border-amber-500 bg-amber-50 text-gray-600"}`;
const Etiqueta = ({ children }) => <label className="block text-xs text-gray-500 mb-1">{children}</label>;

function Botones({ onCancelar, onAceptar, texto, ocupado, deshabilitado }) {
  return (
    <div className="flex justify-end gap-3 pt-1">
      <button onClick={onCancelar} className="px-4 py-2 text-sm text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50">Cancelar</button>
      <button onClick={onAceptar} disabled={ocupado || deshabilitado}
        className="px-5 py-2 text-sm bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-lg disabled:opacity-50">
        {ocupado ? "Guardando…" : texto}
      </button>
    </div>
  );
}

/* ── Tratar lo marcado ────────────────────────────────────────────── */
// La hoja NO se abre a mano: se marca lo que se va a trabajar —  termos de Pelado, líneas del piso o
// las dos cosas— , "Tratar" y se escoge el cliente de un pedido activo. Si ese cliente ya tiene hoja
// abierta en la jornada, se suma a esa; si no, se abre una (una hoja por cliente, como el papel).
//
// Todo entra TAL COMO LLEGA de Pelado (usuario, 10 nov 2026): no se anota número de termo ni se
// pesa al entrar.
//   - Termo de Pelado: su número y los kg de sus pesadas (lib/tratamiento.ts, tomarTermoDePelado).
//   - Línea del piso: completa, con los kg que tenga al piso en ese momento (TodaLaLinea).
// Lo único que se pone es la hora de inicio de cada renglón (usuario, 12 nov 2026: se quitaron la
// hora de la hoja y la de "todos", que repetían lo mismo); la hoja nueva toma la más temprana. El pick-up se mide a la salida, cuando se pesa lo tratado.
const claveLinea = (l) => `${l.RemisionId ?? ""}|${l.Lote}|${l.Clase}|${l.Talla}|${l.FechaLote ?? ""}`;
const llavePelado = (t) => `${t.TransaccionId}|${t.NumeroTermo}`;

const Paso = ({ n, children }) => (
  <p className="text-xs font-semibold uppercase tracking-wider text-gray-500"><span className="text-blue-600">{n}</span> · {children}</p>
);

/* ── Temperatura de la solución ──────────────────────────────────── */
// Obligatoria al meter y al sacar cada termo (usuario, 18 dic 2026). El rango es el mismo del servidor:
// solo frena lo mal tecleado. Los estudios piden la solución abajo de 4 °C.
const TEMP_MIN = -10, TEMP_MAX = 40;
const tempValida = (v) => v !== "" && v != null && Number.isFinite(Number(v)) && Number(v) >= TEMP_MIN && Number(v) <= TEMP_MAX;
const fmtTemp = (v) => (v == null ? null : `${Number(v).toFixed(1)} °C`);

function CampoTemp({ value, onChange, autoFocus = false, className = "", ...rest }) {
  const malo = value !== "" && !tempValida(value);
  return (
    <span className={`inline-flex items-center gap-1 ${className}`}>
      <input type="number" inputMode="decimal" step="0.1" min={TEMP_MIN} max={TEMP_MAX} value={value} autoFocus={autoFocus}
        onChange={e => onChange(e.target.value)} placeholder="°C" {...rest}
        className={`w-20 rounded border px-1.5 py-1 text-sm ${malo ? "border-red-400 bg-red-50" : value === "" ? "border-amber-400 bg-amber-50" : "border-gray-300 bg-white"}`} />
      <span className="text-xs text-gray-500">°C</span>
    </span>
  );
}

// Al teclear la temperatura de un renglón se copia a los renglones que aún no la tienen: los termos
// que entran (o salen) juntos suelen llevar la misma solución. Cada uno se puede cambiar después.
const conTemp = (xs, esEste, campo, valor) => xs.map(x => (esEste(x) || x[campo] === "" ? { ...x, [campo]: valor } : x));

function ModalTratar({ termosPiso = [], termosPelado = [], fecha, hojas, clientes, empleados, onConfirmar, onCerrar }) {
  const [filtro, setFiltro] = useState("");
  const [cliente, setCliente] = useState("");
  const [encargado, setEncargado] = useState("");
  // Un renglón por cosa que entra: primero los termos de Pelado, luego las líneas del piso.
  const [items, setItems] = useState(() => [
    ...termosPelado.map(t => ({ tipo: "PELADO", key: `P|${llavePelado(t)}`, t, Kg: t.Kg, HoraInicio: horaGT(), TempInicio: "" })),
    ...termosPiso.map(({ l, t }) => ({ tipo: "PISO", key: `L|${llaveTermoPiso(l, t)}`, l, b: t, Kg: t.Kg, HoraInicio: horaGT(), TempInicio: "" })),
  ]);
  const [errorEn, setErrorEn] = useState(null);   // { key, error }
  const [ocupado, setOcupado] = useState(false);

  const lista = useMemo(() => {
    const f = filtro.trim().toUpperCase();
    if (!f) return clientes;
    return clientes.filter(c => c.RazonSocial.toUpperCase().includes(f) ||
      c.Pedidos.some(p => String(p.CodigoPedido).toUpperCase().includes(f) || String(p.Descripcion ?? "").toUpperCase().includes(f)));
  }, [clientes, filtro]);
  const hojaDelCliente = cliente ? hojas.find(h => h.Estatus === "Abierta" && h.ClienteCodigo === Number(cliente)) : null;

  const hora = (key, valor) => setItems(xs => xs.map(x => (x.key === key ? { ...x, HoraInicio: valor } : x)));
  const temp = (key, valor) => setItems(xs => conTemp(xs, x => x.key === key, "TempInicio", valor));
  const quitar = (key) => setItems(xs => xs.filter(x => x.key !== key));
  const pelado = items.filter(x => x.tipo === "PELADO");
  const piso = items.filter(x => x.tipo === "PISO");
  const totalKg = items.reduce((s, x) => s + x.Kg, 0);

  const problema = !cliente ? "Escoja el pedido del cliente."
    : !items.length ? "No quedó nada por tratar."
    : items.some(x => !x.HoraInicio) ? "Falta la hora de inicio de algún renglón."
    : items.some(x => x.TempInicio === "") ? "Falta la temperatura de inicio de algún renglón."
    : items.some(x => !tempValida(x.TempInicio)) ? `La temperatura va de ${TEMP_MIN} a ${TEMP_MAX} °C.`
    : null;

  const guardar = async () => {
    setOcupado(true); setErrorEn(null);
    const r = await onConfirmar({
      ClienteCodigo: Number(cliente), Encargado: encargado || null, // La hoja nueva arranca con la hora más temprana de sus renglones: ya no se pide aparte.
      HoraInicio: items.map(x => x.HoraInicio).filter(Boolean).sort()[0] ?? horaGT(), FechaProduccion: fecha,
      // Cada termo del piso entra completo, con lo que le queda (el servidor lo calcula).
      Termos: piso.map(({ l, b, HoraInicio, TempInicio }) => ({
        RemisionId: l.RemisionId, Lote: l.Lote, Clase: l.Clase, Talla: l.Talla, FechaLote: l.FechaLote,
        HoraInicio, TempInicio: Number(TempInicio), TermoPiso: true, NumeroTermo: b.NumeroTermo, TransaccionTermo: b.TransaccionId,
      })),
      // Con los kg que se vieron: si entró otra pesada mientras tanto, el servidor avisa en vez de
      // llevarse un termo distinto del que se escogió.
      TermosPelado: pelado.map(({ t, HoraInicio, TempInicio }) => ({ TransaccionId: t.TransaccionId, NumeroTermo: t.NumeroTermo, HoraInicio, TempInicio: Number(TempInicio), Kg: t.Kg })),
    });
    setOcupado(false);
    if (!r) return;   // guardado: el padre cierra
    const fallo = r.IndicePelado != null ? pelado[r.IndicePelado] : r.Indice != null ? piso[r.Indice] : null;
    setErrorEn({ key: fallo?.key ?? null, error: r.error });
  };

  const titulo = [
    pelado.length ? `${pelado.length} termo${pelado.length !== 1 ? "s" : ""} de Pelado` : null,
    piso.length ? `${piso.length} termo${piso.length !== 1 ? "s" : ""} del piso` : null,
  ].filter(Boolean).join(" y ") || "nada";

  return (
    <Marco titulo={`Tratar ${titulo}`} ancho="max-w-4xl" onClose={onCerrar}>
      {/* 1 · Pedido: solo clientes con pedido activo */}
      <section className="space-y-2">
        <div className="flex flex-wrap items-center gap-3">
          <Paso n="1">Pedido del cliente</Paso>
          <input value={filtro} onChange={e => setFiltro(e.target.value)} placeholder="Buscar cliente o pedido…"
            className="ml-auto w-full sm:w-64 border border-gray-300 rounded px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400" />
        </div>
        {clientes.length === 0 ? (
          <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
            No hay pedidos activos. Ponga un pedido en Proceso (Pedidos) para poder tratar.
          </p>
        ) : (
          // Un cliente por renglón: el nombre y, al lado, sus pedidos activos (el texto completo en el
          // title cuando no cabe).
          <div className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3 max-h-40 overflow-y-auto pr-1">
            {lista.map(c => {
              const activo = cliente === String(c.Codigo);
              const pedidos = c.Pedidos.map(p => `${p.CodigoPedido}${p.Descripcion ? ` ${p.Descripcion}` : ""}`).join(" · ");
              return (
                <button key={c.Codigo} type="button" onClick={() => setCliente(String(c.Codigo))} title={`${c.RazonSocial} — ${pedidos}`}
                  className={`flex min-w-0 items-baseline gap-2 rounded-md border px-2.5 py-1.5 text-left transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 ${
                    activo ? "border-blue-600 bg-blue-50 ring-1 ring-blue-600" : "border-gray-200 hover:border-blue-300 hover:bg-gray-50"}`}>
                  <span className={`shrink-0 text-sm font-semibold ${activo ? "text-blue-800" : "text-gray-800"}`}>{c.RazonSocial}</span>
                  <span className="min-w-0 truncate text-xs text-gray-500">{pedidos}</span>
                </button>
              );
            })}
            {lista.length === 0 && <p className="text-sm text-gray-400 px-1 py-2">Ningún pedido activo coincide con "{filtro}".</p>}
          </div>
        )}
        {cliente && (hojaDelCliente ? (
          <p className="text-sm text-blue-800 bg-blue-50 border border-blue-200 rounded-lg px-3 py-2">
            Se suma a la hoja abierta <b>#{hojaDelCliente.HojaId}</b> de este cliente.
          </p>
        ) : (
          <div className="flex flex-wrap items-end gap-4 bg-green-50 border border-green-200 rounded-lg px-3 py-2">
            <p className="text-sm text-green-800 self-center">Se abre una hoja nueva para este cliente.</p>
            <div className="min-w-0">
              <Etiqueta>Encargado</Etiqueta>
              <EmpleadoAutocomplete empleados={empleados} value={encargado} onSelect={setEncargado} />
            </div>
          </div>
        ))}
      </section>

      {/* 2 · Lo que entra: tal como llega de Pelado */}
      <section className="space-y-2 border-t border-gray-200 pt-4">
        <Paso n="2">Lo que entra a tratamiento</Paso>
        <p className="text-xs text-gray-500">Entra tal como llega de Pelado: cada termo completo, con lo que pesaron en él. Anote la hora y la <b>temperatura de la solución</b> al meterlo.</p>

        <div className="rounded-lg border border-gray-200 divide-y divide-gray-100">
          {items.map(x => {
            const malo = errorEn?.key === x.key;
            const base = x.tipo === "PELADO" ? x.t : x.l;
            return (
              <div key={x.key} className={`flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm ${malo ? "bg-red-50" : ""}`}>
                <span className="w-20 shrink-0">
                  {x.tipo === "PELADO"
                    ? <span className="rounded bg-cyan-100 px-1.5 py-0.5 font-mono font-bold text-cyan-800" title={`Termo de Pelado · transacción #${x.t.TransaccionId}`}>{x.t.NumeroTermo}</span>
                    : x.b.NumeroTermo
                      ? <span className="rounded bg-blue-100 px-1.5 py-0.5 font-mono font-bold text-blue-800" title="Termo del inventario al piso">{x.b.NumeroTermo}</span>
                      : <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[11px] font-semibold uppercase text-gray-500">sin termo</span>}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate">
                    <span className="font-mono font-semibold text-gray-800">{base.Lote}</span>{" "}
                    <span className="text-xs text-gray-500">
                      <span className="font-semibold text-gray-700">{base.Clase}</span> {base.DescripcionClase} · {base.DescripcionTalla}
                      {x.tipo === "PISO" && base.FechaLote ? ` · prod. ${fmtDia(base.FechaLote)}` : ""}
                      {x.tipo === "PELADO" ? ` · ${base.Pesadas} pesadas` : ""}
                    </span>
                  </p>
                </div>
                <span className="w-28 shrink-0 text-right font-semibold text-gray-800">{fmtNum(x.Kg)} <span className="text-xs font-normal text-gray-400">kg</span></span>
                <input type="time" value={x.HoraInicio} onChange={e => hora(x.key, e.target.value)} aria-label="Inicio"
                  className="w-28 shrink-0 rounded border border-gray-300 bg-white px-1.5 py-1" />
                <CampoTemp value={x.TempInicio} onChange={v => temp(x.key, v)} aria-label="Temperatura de inicio" className="shrink-0" />
                {items.length > 1 ? (
                  <button type="button" onClick={() => quitar(x.key)} title="No tratar esto" aria-label="No tratar esto"
                    className="h-7 w-7 shrink-0 rounded text-lg leading-none text-gray-400 hover:bg-red-50 hover:text-red-600">&times;</button>
                ) : <span className="w-7 shrink-0" />}
              </div>
            );
          })}
        </div>
      </section>

      {errorEn && <p className="text-sm text-red-600">{errorEn.error} No se guardó nada: actualice y vuelva a intentar.</p>}
      <div className="flex items-center justify-between gap-3 flex-wrap border-t border-gray-200 pt-3">
        <p className="text-sm text-gray-600">
          {items.length} {items.length === 1 ? "renglón" : "renglones"} · <b>{fmtNum(totalKg)} kg</b> a tratar
          {problema && <span className="block text-xs text-gray-400">{problema}</span>}
        </p>
        <Botones texto="Meter a tratamiento" ocupado={ocupado} deshabilitado={!!problema} onCancelar={onCerrar} onAceptar={guardar} />
      </div>
    </Marco>
  );
}

/* ── Agrupar por lote ─────────────────────────────────────────────── */
// Los termos van saliendo de a poco, no todos a la vez (usuario, 10 nov 2026): las listas de termos
// se agrupan por lote (lote, clase y talla) y debajo de cada uno sus termos, en el orden en que entraron.
const llaveLote = (t) => `${t.Lote}|${t.Clase}|${t.Talla}`;
function agruparPorLote(lista, deFila = (x) => x) {
  const grupos = [];
  const por = new Map();
  for (const x of lista) {
    const t = deFila(x);
    const k = llaveLote(t);
    if (!por.has(k)) {
      const g = { k, Lote: t.Lote, Clase: t.Clase, DescripcionClase: t.DescripcionClase, DescripcionTalla: t.DescripcionTalla, filas: [] };
      por.set(k, g); grupos.push(g);
    }
    por.get(k).filas.push(x);
  }
  return grupos;
}

function EncabezadoLote({ g }) {
  return (
    <span className="whitespace-nowrap">
      <span className="font-mono font-bold text-gray-800">{g.Lote}</span>{" "}
      <span className="text-xs text-gray-600"><span className="font-semibold text-gray-700">{g.Clase}</span> {g.DescripcionClase} · {g.DescripcionTalla}</span>
    </span>
  );
}

/* ── Canastas de la salida ────────────────────────────────────────── */
// Lo tratado sale del termo por CANASTAS (usuario, 10 nov 2026): se pesa una por una y se va sumando
// hasta tener el total del termo. Cada canasta es un renglón; al escribir en el último se genera
// otro vacío abajo, y Enter pasa a él. Se guarda el total (KgTratadas), no el desglose.
const red2 = (n) => Number(Number(n).toFixed(2));
const sumaCanastas = (lineas) => red2(lineas.reduce((s, x) => s + (Number(x) > 0 ? Number(x) : 0), 0));
const cuentaCanastas = (lineas) => lineas.filter(x => Number(x) > 0).length;
// Siempre queda un renglón vacío al final para la siguiente canasta.
const conVacio = (lineas) => (lineas.length && lineas[lineas.length - 1] === "" ? lineas : [...lineas, ""]);

function Canastas({ lineas, onLineas, autoFocus = false }) {
  const caja = useRef(null);
  const cambiar = (i, v) => onLineas(conVacio(lineas.map((x, j) => (j === i ? v : x))));
  const quitar = (i) => onLineas(conVacio(lineas.filter((_, j) => j !== i)));
  const siguiente = (i) => caja.current?.querySelectorAll("input")[i + 1]?.focus();
  const total = sumaCanastas(lineas);
  const n = cuentaCanastas(lineas);
  return (
    <div ref={caja} className="min-w-[10rem] space-y-1">
      {lineas.map((x, i) => {
        const ultima = i === lineas.length - 1;
        return (
          <div key={i} className="flex items-center gap-1.5">
            <span className="w-5 text-right text-[11px] text-gray-400">{i + 1}</span>
            <input type="number" inputMode="decimal" step="0.01" min="0" value={x}
              placeholder={ultima ? (n ? "otra" : "kg") : ""} autoFocus={autoFocus && i === 0}
              onChange={e => cambiar(i, e.target.value)}
              onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); siguiente(i); } }}
              aria-label={`Peso de la canasta ${i + 1}`}
              className={`w-24 rounded border px-2 py-0.5 text-sm ${
                ultima ? (n ? "border-dashed border-gray-300 bg-white" : "border-amber-400 bg-amber-50") : "border-gray-300 bg-white"}`} />
            {!ultima && (
              <button type="button" onClick={() => quitar(i)} aria-label={`Quitar la canasta ${i + 1}`} title="Quitar esta canasta"
                className="px-1 text-base leading-none text-gray-400 hover:text-red-600">&times;</button>
            )}
          </div>
        );
      })}
      {n > 0 && (
        <p className="border-t border-gray-200 pt-1 pl-6 text-xs text-gray-600">
          <b className="text-gray-900">{fmtNum(total)} kg</b> · {n} canasta{n !== 1 ? "s" : ""}
        </p>
      )}
    </div>
  );
}

/* ── Salida de varios termos juntos ───────────────────────────────── */
// Los termos que entraron juntos salen juntos (en el papel, de dos o tres a la misma hora): la hora
// y el destino se ponen una vez; los kg tratadas y el conteo final son de cada termo, porque cada uno
// se pesa.
function ModalSalidas({ termos, destinos, destinoSugerido, pickupMaximo, onConfirmar, onCerrar }) {
  const [horaSalida, setHoraSalida] = useState(horaGT());
  const [destino, setDestino] = useState(destinoSugerido || "");
  const [filas, setFilas] = useState(() => termos.map(t => ({ t, ConteoFinal: "", TempSalida: "", lineas: [""] })));
  const [errorEn, setErrorEn] = useState(null);
  const [ocupado, setOcupado] = useState(false);
  const set = (id, campo, v) => setFilas(fs => fs.map(f => (f.t.TermoId === id ? { ...f, [campo]: v } : f)));
  const setTemp = (id, v) => setFilas(fs => conTemp(fs, f => f.t.TermoId === id, "TempSalida", v));
  const kgDe = (f) => sumaCanastas(f.lineas);
  const completo = horaSalida && destino && filas.every(f => kgDe(f) > 0 && tempValida(f.TempSalida));
  // Totales de lo que sale junto. El pick-up del total es solo de los termos ya pesados: contar los
  // kg sin tratar de uno que falta pesar se leería como pérdida.
  const totalSin = filas.reduce((s, f) => s + Number(f.t.KgSinTratar || 0), 0);
  const pesados = filas.filter(f => kgDe(f) > 0);
  const totalTrat = pesados.reduce((s, f) => s + kgDe(f), 0);
  const totalCanastas = filas.reduce((s, f) => s + cuentaCanastas(f.lineas), 0);
  const pTotal = pickupDe(pesados.reduce((s, f) => s + Number(f.t.KgSinTratar || 0), 0), totalTrat);
  const faltan = filas.length - pesados.length;

  return (
    <Marco titulo={`Salida de ${termos.length} termo${termos.length !== 1 ? "s" : ""}`} ancho="max-w-4xl" onClose={onCerrar}>
      <div className="flex flex-wrap gap-4 items-end">
        <div>
          <Etiqueta>Salida trat.</Etiqueta>
          <input type="time" value={horaSalida} onChange={e => setHoraSalida(e.target.value)} className="border border-gray-300 rounded px-2 py-1.5 text-sm" />
        </div>
        <div className="min-w-[12rem]">
          <Etiqueta>Va a</Etiqueta>
          <select value={destino} onChange={e => setDestino(e.target.value)} className={campoDestino(destino)}>
            <option value="">¿A dónde va?…</option>
            {destinos.map(d => <option key={d.Codigo} value={d.Codigo}>{d.Nombre}</option>)}
          </select>
        </div>
      </div>
      <div className="border border-gray-200 rounded-lg overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 text-xs text-gray-500 uppercase">
            <tr>
              <th className="text-left px-2 py-2"># Termo</th><th className="text-left px-2 py-2">Entró</th>
              <th className="text-right px-2 py-2">Kg sin tratar</th><th className="text-left px-2 py-2">Temp. salida</th><th className="text-left px-2 py-2">Conteo fin.</th>
              <th className="text-left px-2 py-2">Kg tratadas (por canasta)</th><th className="text-right px-2 py-2">% Pick-up</th>
            </tr>
          </thead>
          {agruparPorLote(filas.map((f, i) => ({ f, i })), x => x.f.t).map(g => {
            const sinLote = g.filas.reduce((s, x) => s + Number(x.f.t.KgSinTratar || 0), 0);
            const pesadosLote = g.filas.filter(x => kgDe(x.f) > 0);
            const tratLote = pesadosLote.reduce((s, x) => s + kgDe(x.f), 0);
            const pLote = pickupDe(pesadosLote.reduce((s, x) => s + Number(x.f.t.KgSinTratar || 0), 0), tratLote);
            return (
          <tbody key={g.k} className="divide-y divide-gray-100 border-t-2 border-gray-200">
            <tr className="bg-slate-100">
              <td className="px-2 py-1.5" colSpan={2}><EncabezadoLote g={g} /></td>
              <td className="px-2 py-1.5 text-right font-semibold whitespace-nowrap">{fmtNum(sinLote)}</td>
              <td /><td />
              <td className="px-2 py-1.5 font-semibold whitespace-nowrap">{pesadosLote.length ? `${fmtNum(tratLote)} kg` : ""}</td>
              <td className="px-2 py-1.5 text-right whitespace-nowrap"><Pickup valor={pLote} alerta={alertaDe(pLote, pickupMaximo)} /></td>
            </tr>
            {g.filas.map(({ f, i }) => {
              const p = pickupDe(f.t.KgSinTratar, kgDe(f));
              return (
                <tr key={f.t.TermoId} className={`[&>td]:align-top ${errorEn?.Indice === i ? "bg-red-50" : ""}`}>
                  <td className="pl-5 pr-2 py-1.5 font-mono font-semibold">{f.t.NumeroTermo ?? <span className="font-sans text-[11px] uppercase text-gray-400">del piso</span>}</td>
                  <td className="px-2 py-1.5">
                    {hora(f.t.HoraInicio)}
                    {f.t.TempInicio != null && <span className="block text-[11px] text-gray-500">{fmtTemp(f.t.TempInicio)}</span>}
                  </td>
                  <td className="px-2 py-1.5 text-right">{fmtNum(f.t.KgSinTratar)}</td>
                  <td className="px-2 py-1.5"><CampoTemp value={f.TempSalida} onChange={v => setTemp(f.t.TermoId, v)} aria-label="Temperatura de salida" /></td>
                  <td className="px-2 py-1.5">
                    <input type="number" inputMode="numeric" value={f.ConteoFinal} onChange={e => set(f.t.TermoId, "ConteoFinal", e.target.value)}
                      className="w-20 border border-gray-300 rounded px-2 py-1 text-sm" />
                  </td>
                  <td className="px-2 py-1.5">
                    <Canastas lineas={f.lineas} autoFocus={i === 0} onLineas={v => set(f.t.TermoId, "lineas", v)} />
                  </td>
                  <td className="px-2 py-1.5 text-right whitespace-nowrap"><Pickup valor={p} alerta={alertaDe(p, pickupMaximo)} /></td>
                </tr>
              );
            })}
          </tbody>
            );
          })}
          {filas.length > 1 && (
            <tfoot className="border-t-2 border-gray-300 bg-gray-50 font-semibold text-gray-800">
              <tr>
                <td className="px-2 py-2 text-xs uppercase text-gray-500" colSpan={2}>Total · {filas.length} termos</td>
                <td className="px-2 py-2 text-right whitespace-nowrap">{fmtNum(totalSin)}</td>
                <td /><td />
                <td className="px-2 py-2 whitespace-nowrap">
                  {fmtNum(totalTrat)} <span className="text-xs font-normal text-gray-500">kg · {totalCanastas} canasta{totalCanastas !== 1 ? "s" : ""}</span>
                  {faltan > 0 && <span className="block text-[11px] font-normal text-amber-700">falta{faltan > 1 ? "n" : ""} {faltan} por pesar</span>}
                </td>
                <td className="px-2 py-2 text-right whitespace-nowrap"><Pickup valor={pTotal} alerta={alertaDe(pTotal, pickupMaximo)} /></td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      {errorEn && <p className="text-sm text-red-600">{errorEn.error} No se guardó nada: corrija y vuelva a intentar.</p>}
      {!completo && filas.some(f => !tempValida(f.TempSalida)) && (
        <p className="text-xs text-amber-700">Falta la temperatura de salida de {filas.filter(f => !tempValida(f.TempSalida)).length === 1 ? "un termo" : "algunos termos"} ({TEMP_MIN} a {TEMP_MAX} °C).</p>
      )}
      <Botones texto="Registrar salida" ocupado={ocupado} deshabilitado={!completo} onCancelar={onCerrar}
        onAceptar={async () => {
          setOcupado(true); setErrorEn(null);
          const r = await onConfirmar({
            HoraSalida: horaSalida, BodegaDestino: destino,
            Salidas: filas.map(f => ({ TermoId: f.t.TermoId, KgTratadas: kgDe(f), TempSalida: Number(f.TempSalida), ConteoFinal: f.ConteoFinal === "" ? null : Number(f.ConteoFinal) })),
          });
          setOcupado(false);
          if (r) setErrorEn({ Indice: r.Indice ?? null, error: r.error });
        }} />
    </Marco>
  );
}

/* ── Entrada del termo ────────────────────────────────────────────── */
function ModalEntrada({ linea, termo, quimicos, quimicoSugerido, onConfirmar, onCerrar }) {
  const editando = !!termo;
  const [f, setF] = useState(() => editando ? {
    NumeroTermo: termo.NumeroTermo ?? "", HoraInicio: hora(termo.HoraInicio),
    Quimico: termo.QuimicoCodigo ?? "", KgSinTratar: String(termo.KgSinTratar), TempInicio: termo.TempInicio == null ? "" : String(termo.TempInicio),
  } : { NumeroTermo: "", HoraInicio: horaGT(), Quimico: quimicoSugerido ?? "", KgSinTratar: "", TempInicio: "" });
  // Un termo de antes del 18 dic 2026 no tiene temperatura: al corregirlo se puede dejar vacía.
  const tempOpcional = editando && termo.TempInicio == null;
  const tempOk = f.TempInicio === "" ? tempOpcional : tempValida(f.TempInicio);
  const [ocupado, setOcupado] = useState(false);
  const set = (k) => (e) => setF(x => ({ ...x, [k]: e.target.value }));
  const base = editando ? termo : linea;
  // Los kg sin tratar se pesan por termo (10 nov 2026), así que se corrigen aquí mientras el termo
  // no haya salido; el servidor revisa que alcance lo del piso.
  const yaSalio = editando && termo.KgTratadas != null;
  const dePelado = editando && termo.TransaccionPelado != null;

  return (
    <Marco titulo={editando ? `Corregir ${nombreTermo(termo)}` : "Termo nuevo"} onClose={onCerrar}>
      <div className="text-sm bg-gray-50 border border-gray-200 rounded-lg px-3 py-2">
        <p><span className="font-mono font-bold">{base.Lote}</span> · {base.DescripcionTalla}</p>
        <p className="text-gray-500 text-xs">{base.Clase} {base.DescripcionClase}{base.FechaLote ? ` · prod. ${fmtDia(base.FechaLote)}` : ""}</p>
        {!editando && <p className="text-xs mt-1">Al piso: <b>{fmtNum(linea.Kg)} kg</b></p>}
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div><Etiqueta># Termo (opcional)</Etiqueta><input value={f.NumeroTermo} onChange={set("NumeroTermo")} disabled={dePelado}
          className={`${campo} ${dePelado ? "bg-gray-100" : ""}`} autoFocus={!dePelado} /></div>
        <div><Etiqueta>Inicio trat.</Etiqueta><input type="time" value={f.HoraInicio} onChange={set("HoraInicio")} className={campo} /></div>
        <div className="col-span-2">
          <Etiqueta>Temp. inicio{tempOpcional ? " (no se anotó)" : ""}</Etiqueta>
          <CampoTemp value={f.TempInicio} onChange={v => setF(x => ({ ...x, TempInicio: v }))} />
        </div>
        <div className="col-span-2">
          <Etiqueta>Tipo de químico</Etiqueta>
          <select value={f.Quimico} onChange={set("Quimico")} className={campo}>
            <option value="">—</option>
            {quimicos.map(q => <option key={q.Codigo} value={q.Codigo}>{q.Nombre}</option>)}
          </select>
        </div>
        <div className="col-span-2">
          <Etiqueta>Kg sin tratar</Etiqueta>
          <input type="number" inputMode="decimal" step="0.01" value={f.KgSinTratar} onChange={set("KgSinTratar")} disabled={yaSalio || dePelado}
            className={`${campo} ${yaSalio || dePelado ? "bg-gray-100" : ""}`} />
          {dePelado ? <p className="text-xs text-gray-400 mt-1">El número y los kg son los del termo y sus pesadas en Pelado. Para corregirlos, quite el termo ({termo.TomadoDePelado ? "vuelve a Pelado" : "vuelve al piso"}) y vuelva a meterlo.</p>
            : yaSalio && <p className="text-xs text-gray-400 mt-1">El termo ya salió: para cambiar los kg, quite primero la salida.</p>}
        </div>
      </div>
      <Botones texto={editando ? "Guardar" : "Registrar entrada"} ocupado={ocupado}
        deshabilitado={!f.HoraInicio || !(Number(f.KgSinTratar) > 0) || !tempOk} onCancelar={onCerrar}
        onAceptar={async () => {
          setOcupado(true);
          const datos = { ...f, KgSinTratar: Number(f.KgSinTratar), TempInicio: Number(f.TempInicio) };
          if (f.TempInicio === "") delete datos.TempInicio;
          if (yaSalio || dePelado) delete datos.KgSinTratar;
          if (dePelado) delete datos.NumeroTermo;
          await onConfirmar(datos);
          setOcupado(false);
        }} />
    </Marco>
  );
}

/* ── Salida del termo ─────────────────────────────────────────────── */
// Un termo que ya salió se edita aquí completo (usuario, 12 nov 2026: un solo botón "Editar" en vez de
// "Editar" + "Corregir salida"): lo de la entrada (# termo, inicio, químico) y lo de la salida.
function ModalSalida({ termo, destinos, destinoSugerido, pickupMaximo, quimicos = [], onConfirmar, onCerrar }) {
  const editando = termo.KgTratadas != null;
  const dePelado = termo.TransaccionPelado != null;
  const [f, setF] = useState({
    HoraSalida: hora(termo.HoraSalida) || horaGT(), ConteoFinal: termo.ConteoFinal ?? "",
    BodegaDestino: termo.BodegaDestino || destinoSugerido || "",
    TempSalida: termo.TempSalida == null ? "" : String(termo.TempSalida),
  });
  const [ent, setEnt] = useState({ NumeroTermo: termo.NumeroTermo ?? "", HoraInicio: hora(termo.HoraInicio), Quimico: termo.QuimicoCodigo ?? "",
    TempInicio: termo.TempInicio == null ? "" : String(termo.TempInicio) });
  // Los termos de antes del 18 dic 2026 no tienen temperatura: al corregirlos se pueden dejar vacías.
  const salOk = f.TempSalida === "" ? editando && termo.TempSalida == null : tempValida(f.TempSalida);
  const entOk = !editando || (ent.TempInicio === "" ? termo.TempInicio == null : tempValida(ent.TempInicio));
  const setE = (k) => (e) => setEnt(x => ({ ...x, [k]: e.target.value }));
  // Al corregir se parte del total guardado como una sola canasta: el desglose no se guarda.
  const [lineas, setLineas] = useState(() => (termo.KgTratadas != null ? [String(termo.KgTratadas), ""] : [""]));
  const kgTratadas = sumaCanastas(lineas);
  const [ocupado, setOcupado] = useState(false);
  const set = (k) => (e) => setF(x => ({ ...x, [k]: e.target.value }));
  const p = pickupDe(termo.KgSinTratar, kgTratadas);
  const alerta = alertaDe(p, pickupMaximo);

  return (
    <Marco titulo={`${editando ? "Editar" : "Salida de"} ${nombreTermo(termo)}`} onClose={onCerrar}>
      <div className="text-sm bg-gray-50 border border-gray-200 rounded-lg px-3 py-2">
        <p><span className="font-mono font-bold">{termo.Lote}</span> · {termo.DescripcionTalla}</p>
        <p className="text-xs text-gray-500">Entró a las {hora(termo.HoraInicio)}{termo.TempInicio != null ? ` a ${fmtTemp(termo.TempInicio)}` : ""} con <b>{fmtNum(termo.KgSinTratar)} kg</b> sin tratar</p>
      </div>
      {editando && (
        <div className="grid grid-cols-4 gap-3">
          <div><Etiqueta># Termo</Etiqueta><input value={ent.NumeroTermo} onChange={setE("NumeroTermo")} disabled={dePelado}
            className={`${campo} ${dePelado ? "bg-gray-100" : ""}`} /></div>
          <div><Etiqueta>Inicio trat.</Etiqueta><input type="time" value={ent.HoraInicio} onChange={setE("HoraInicio")} className={campo} /></div>
          <div><Etiqueta>Temp. inicio</Etiqueta><CampoTemp value={ent.TempInicio} onChange={v => setEnt(x => ({ ...x, TempInicio: v }))} /></div>
          <div>
            <Etiqueta>Tipo de químico</Etiqueta>
            <select value={ent.Quimico} onChange={setE("Quimico")} className={campo}>
              <option value="">—</option>
              {quimicos.map(q => <option key={q.Codigo} value={q.Codigo}>{q.Nombre}</option>)}
            </select>
          </div>
          <p className="col-span-4 -mt-1 text-xs text-gray-400">Los kg sin tratar no se cambian aquí: para eso, quite la salida.</p>
        </div>
      )}
      <div className="grid grid-cols-2 gap-3">
        <div><Etiqueta>Salida trat.</Etiqueta><input type="time" value={f.HoraSalida} onChange={set("HoraSalida")} className={campo} /></div>
        <div><Etiqueta>Temp. salida</Etiqueta><CampoTemp value={f.TempSalida} onChange={v => setF(x => ({ ...x, TempSalida: v }))} /></div>
        <div><Etiqueta>Conteo final</Etiqueta><input type="number" inputMode="numeric" value={f.ConteoFinal} onChange={set("ConteoFinal")} className={campo} /></div>
        <div />
        <div>
          <Etiqueta>Kg tratadas (por canasta)</Etiqueta>
          <Canastas lineas={lineas} onLineas={setLineas} autoFocus />
        </div>
        <div>
          <Etiqueta>Va a</Etiqueta>
          <select value={f.BodegaDestino} onChange={set("BodegaDestino")} className={campoDestino(f.BodegaDestino)}>
            <option value="">¿A dónde va?…</option>
            {destinos.map(d => <option key={d.Codigo} value={d.Codigo}>{d.Nombre}</option>)}
          </select>
        </div>
      </div>
      <div className="flex items-center justify-between border-t pt-3">
        <span className="text-sm text-gray-600">% Pick-up</span>
        <Pickup valor={p} alerta={alerta} grande />
      </div>
      {alerta === "PERDIDA" && <p className="text-xs text-red-600">Sale pesando menos de lo que entró. Se registra tal cual, como alerta: revise tiempo y dosis.</p>}
      {alerta === "EXCEDE" && <p className="text-xs text-amber-700">Pasa del máximo de {pickupMaximo} %. Se registra, pero conviene revisar el peso o la dosis.</p>}
      <Botones texto={editando ? "Guardar" : "Registrar salida"} ocupado={ocupado}
        deshabilitado={!f.HoraSalida || !(kgTratadas > 0) || !f.BodegaDestino || (editando && !ent.HoraInicio) || !salOk || !entOk} onCancelar={onCerrar}
        onAceptar={async () => {
          setOcupado(true);
          // Solo lo de la entrada que cambió: el número de un termo de Pelado no se toca.
          const entrada = {};
          if (editando) {
            if (!dePelado && ent.NumeroTermo !== (termo.NumeroTermo ?? "")) entrada.NumeroTermo = ent.NumeroTermo;
            if (ent.HoraInicio !== hora(termo.HoraInicio)) entrada.HoraInicio = ent.HoraInicio;
            if (ent.Quimico !== (termo.QuimicoCodigo ?? "")) entrada.Quimico = ent.Quimico;
            if (ent.TempInicio !== "" && Number(ent.TempInicio) !== termo.TempInicio) entrada.TempInicio = Number(ent.TempInicio);
          }
          await onConfirmar({ ...f, TempSalida: f.TempSalida === "" ? null : Number(f.TempSalida),
            ConteoFinal: f.ConteoFinal === "" ? null : Number(f.ConteoFinal), KgTratadas: kgTratadas }, entrada);
          setOcupado(false);
        }} />
    </Marco>
  );
}

/* ── Cerrar la hoja ───────────────────────────────────────────────── */
// La diferencia de báscula la decide el encargado: lo que queda al piso de un lote que ya se
// terminó se da por terminado y queda registrado como diferencia. Viene marcado si es poco (hasta
// 2 kg o el 3 % de lo tomado); lo demás se deja al piso salvo que el encargado lo marque.
function ModalCerrar({ hoja, onConfirmar, onCerrar }) {
  const ultima = hoja.Termos.map(t => hora(t.HoraSalida)).filter(Boolean).sort().pop() || horaGT();
  const [fin, setFin] = useState(ultima);
  const pendientes = hoja.Lineas.filter(l => l.KgAlPiso > 0.001);
  const [marcadas, setMarcadas] = useState(() =>
    new Set(pendientes.filter(l => l.KgAlPiso <= Math.max(2, l.KgTomado * 0.03)).map(l => l.Clave)));
  const [ocupado, setOcupado] = useState(false);
  const enTermo = hoja.Termos.filter(t => t.KgTratadas == null);
  const t = hoja.Totales;

  return (
    <Marco titulo={`Cerrar hoja #${hoja.HojaId}`} ancho="max-w-xl" onClose={onCerrar}>
      {enTermo.length > 0 ? (
        <p className="text-sm text-red-600">Falta la salida de {enTermo.length} termo{enTermo.length > 1 ? "s" : ""}: {enTermo.map(nombreTermo).join(", ")}.</p>
      ) : (
        <>
          <div className="grid grid-cols-4 gap-2 text-center text-sm">
            <div><p className="text-xs text-gray-500">Recibidos</p><p className="font-semibold">{fmtNum(t.KgRecibidos)}</p></div>
            <div><p className="text-xs text-gray-500">Tratados</p><p className="font-semibold">{fmtNum(t.KgTratados)}</p></div>
            <div><p className="text-xs text-gray-500">Ganados</p><p className="font-semibold">{fmtNum(t.KgGanados)}</p></div>
            <div><p className="text-xs text-gray-500">Pick-up</p><Pickup valor={t.Pickup} alerta={t.Alerta} /></div>
          </div>
          <div>
            <Etiqueta>Hora fin</Etiqueta>
            <input type="time" value={fin} onChange={e => setFin(e.target.value)} className="border border-gray-300 rounded px-2 py-1.5 text-sm" />
            <p className="text-xs text-gray-400 mt-1">Las personas se cuentan del marcaje del área dentro del horario de la hoja.</p>
          </div>
          {pendientes.length > 0 && (
            <div>
              <p className="text-sm font-semibold text-gray-700 mb-1">Lotes que todavía tienen kilos al piso</p>
              <p className="text-xs text-gray-500 mb-2">Marque los que ya se terminaron: lo que queda es diferencia de báscula y sale del piso. Los que no marque siguen al piso para otra hoja.</p>
              <div className="border border-gray-200 rounded-lg divide-y divide-gray-100">
                {pendientes.map(l => {
                  const pct = l.KgTomado > 0 ? (l.KgAlPiso / l.KgTomado) * 100 : 0;
                  return (
                    <label key={l.Clave} className="flex items-center gap-3 px-3 py-2 text-sm cursor-pointer">
                      <input type="checkbox" checked={marcadas.has(l.Clave)}
                        onChange={e => setMarcadas(s => { const n = new Set(s); e.target.checked ? n.add(l.Clave) : n.delete(l.Clave); return n; })} />
                      <span className="flex-1 min-w-0 truncate"><span className="font-mono">{l.Lote}</span> · {l.Clase} · {l.DescripcionTalla}</span>
                      <span className={`whitespace-nowrap ${pct > 3 ? "text-amber-700 font-semibold" : "text-gray-600"}`}>
                        {fmtNum(l.KgAlPiso)} kg <span className="text-xs">({fmtNum(pct, 1)} % de lo tomado)</span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}
        </>
      )}
      <Botones texto="Cerrar hoja" ocupado={ocupado} deshabilitado={enTermo.length > 0} onCancelar={onCerrar}
        onAceptar={async () => { setOcupado(true); await onConfirmar({ HoraFin: fin, Terminar: [...marcadas] }); setOcupado(false); }} />
    </Marco>
  );
}

/* ── Termos que Pelado va llenando ────────────────────────────────── */
// Tratamiento no espera a que Pelado cierre: ve los termos de las transacciones abiertas con lo pesado
// hasta ahora y toma el que va a trabajar. "Se sigue llenando" si la última pesada fue hace poco: se
// puede tomar igual, pero lo que pesen después ya no cabe en ese termo.
const MINUTOS_LLENANDO = 10;
const llaveGrupoPelado = (t) => `${t.Lote}|${t.Clase}|${t.Talla}`;

function TermosPelado({ termos, puedeTratar, marcados, setMarcados, onTratar }) {
  const sel = termos.filter(t => marcados.has(llavePelado(t)));
  const kgSel = sel.reduce((s, t) => s + t.Kg, 0);
  const total = termos.reduce((s, t) => s + t.Kg, 0);
  const alternar = (t) => setMarcados(m => { const n = new Set(m); const k = llavePelado(t); n.has(k) ? n.delete(k) : n.add(k); return n; });
  const grupos = [];
  const por = new Map();
  for (const t of termos) {
    const k = llaveGrupoPelado(t);
    if (!por.has(k)) { const g = { k, Lote: t.Lote, Clase: t.Clase, DescripcionClase: t.DescripcionClase, DescripcionTalla: t.DescripcionTalla, termos: [] }; por.set(k, g); grupos.push(g); }
    por.get(k).termos.push(t);
  }
  return (
    <div className="bg-white border border-cyan-300 rounded-lg">
      <div className="px-4 py-2.5 border-b border-cyan-100 bg-cyan-50/60 rounded-t-lg flex flex-wrap items-center gap-2">
        <h2 className="font-semibold text-cyan-900">Termos en Pelado</h2>
        <span className="text-xs text-cyan-800">{termos.length} termo{termos.length !== 1 ? "s" : ""} · {fmtNum(total)} kg pesados en transacciones abiertas</span>
        {puedeTratar && termos.length > 0 && (
          <button onClick={onTratar} disabled={!sel.length}
            className="ml-auto bg-cyan-700 text-white rounded px-3 py-1.5 text-xs font-semibold hover:bg-cyan-800 disabled:opacity-40">
            {sel.length ? `Tomar y tratar (${sel.length} termo${sel.length !== 1 ? "s" : ""} · ${fmtNum(kgSel)} kg)` : "Marque los termos que va a trabajar"}
          </button>
        )}
      </div>
      {termos.length === 0 ? (
        <p className="px-4 py-4 text-center text-sm text-gray-400">Pelado no tiene termos pesados en transacciones abiertas.</p>
      ) : (
        <div className="divide-y divide-gray-100">
          {grupos.map(g => (
            <div key={g.k} className="px-4 py-2 flex flex-wrap items-start gap-x-4 gap-y-2">
              <div className="w-44 shrink-0">
                <p className="font-mono font-semibold text-gray-800">{g.Lote}</p>
                <p className="text-xs text-gray-500"><span className="font-semibold text-gray-700">{g.Clase}</span> {g.DescripcionClase} · {g.DescripcionTalla}</p>
              </div>
              <div className="flex flex-1 flex-wrap gap-2">
                {g.termos.map(t => {
                  const k = llavePelado(t);
                  const on = marcados.has(k);
                  const llenando = t.MinutosSinPesar != null && t.MinutosSinPesar < MINUTOS_LLENANDO;
                  return (
                    <button key={k} type="button" disabled={!puedeTratar} onClick={() => alternar(t)}
                      title={`Transacción #${t.TransaccionId} · ${t.Pesadas} pesadas · ${hora(t.Primera)}–${hora(t.Ultima)}`}
                      className={`min-w-[8.5rem] rounded-lg border px-3 py-1.5 text-left transition focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 ${
                        on ? "border-cyan-700 bg-cyan-700 text-white" : "border-gray-200 bg-white hover:border-cyan-400 hover:bg-cyan-50"}`}>
                      <span className="flex items-baseline justify-between gap-2">
                        {/* El número del termo como etiqueta con fondo, para que no se confunda con los kg. */}
                        <span className={`rounded px-1.5 py-0.5 font-mono font-bold ${on ? "bg-white text-cyan-800" : "bg-cyan-100 text-cyan-800"}`}>{t.NumeroTermo}</span>
                        <span className="font-semibold">{fmtNum(t.Kg)} <span className={`text-xs font-normal ${on ? "text-cyan-100" : "text-gray-400"}`}>kg</span></span>
                      </span>
                      <span className={`block text-[11px] ${on ? "text-cyan-100" : llenando ? "text-amber-700 font-semibold" : "text-gray-500"}`}>
                        {llenando ? `se sigue llenando · ${t.MinutosSinPesar} min` : `última pesada ${hora(t.Ultima)}`}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ── Inventario al piso de Tratamiento ────────────────────────────── */
// Lo del piso se trata POR TERMO (usuario, 10 nov 2026): cada línea muestra sus termos (los de las
// pesadas de Pelado, ver lib/tratamiento.ts termosDelPiso) y se marcan los que se van a trabajar.
// La casilla de la línea marca todos sus termos. "Tratar" abre la captura con el cliente.
function InventarioPiso({ saldo, puedeTratar, marcadas, setMarcadas, onTratar }) {
  const total = saldo.reduce((s, l) => s + l.Kg, 0);
  const todos = saldo.flatMap(l => l.TermosDetalle.map(t => ({ l, t, k: llaveTermoPiso(l, t) })));
  const sel = todos.filter(x => marcadas.has(x.k));
  const kgSel = sel.reduce((s, x) => s + x.t.Kg, 0);
  const alternar = (k) => setMarcadas(m => { const n = new Set(m); n.has(k) ? n.delete(k) : n.add(k); return n; });
  const alternarLinea = (ks, todasMarcadas) => setMarcadas(m => {
    const n = new Set(m);
    for (const k of ks) { if (todasMarcadas) n.delete(k); else n.add(k); }
    return n;
  });
  return (
    <div className="bg-white border border-gray-300 rounded-lg">
      <div className="px-4 py-2.5 border-b flex flex-wrap items-center gap-2">
        <h2 className="font-semibold text-gray-800">Inventario al piso de Tratamiento</h2>
        <span className="text-xs text-gray-500">{saldo.length} línea{saldo.length !== 1 ? "s" : ""} · {todos.length} termo{todos.length !== 1 ? "s" : ""} · {fmtNum(total)} kg</span>
        {puedeTratar && saldo.length > 0 && (
          <button onClick={onTratar} disabled={!sel.length}
            className="ml-auto bg-blue-600 text-white rounded px-3 py-1.5 text-xs font-semibold hover:bg-blue-700 disabled:opacity-40">
            {sel.length ? `Tratar (${sel.length} termo${sel.length !== 1 ? "s" : ""} · ${fmtNum(kgSel)} kg)` : "Marque los termos que va a tratar"}
          </button>
        )}
      </div>
      {saldo.length === 0 ? (
        <p className="px-4 py-6 text-center text-sm text-gray-400">No hay producto al piso. Llega al cerrar las transacciones de Pelado con destino Tratamiento.</p>
      ) : (
        <div className="divide-y divide-gray-100">
          {saldo.map(l => {
            const ks = l.TermosDetalle.map(t => llaveTermoPiso(l, t));
            const todasMarcadas = ks.length > 0 && ks.every(k => marcadas.has(k));
            return (
              <div key={claveLinea(l)} className="px-4 py-2 flex flex-wrap items-start gap-x-4 gap-y-2">
                <div className="flex w-64 shrink-0 items-start gap-2">
                  {puedeTratar && (
                    <input type="checkbox" className="mt-1" checked={todasMarcadas} title="Marcar todos los termos de esta línea"
                      onChange={() => alternarLinea(ks, todasMarcadas)} />
                  )}
                  <div className="min-w-0">
                    <p className="flex items-baseline gap-2">
                      <span className="font-mono font-semibold text-gray-800">{l.Lote}</span>
                      <span className="text-sm font-semibold text-gray-800">{fmtNum(l.Kg)} <span className="text-xs font-normal text-gray-400">kg</span></span>
                    </p>
                    <p className="text-xs text-gray-500"><span className="font-semibold text-gray-700">{l.Clase}</span> {l.DescripcionClase} · {l.DescripcionTalla}</p>
                    <p className="text-[11px] text-gray-400">
                      prod. {fmtDia(l.FechaLote)} · <span className={l.DiasAlPiso > 2 ? "font-semibold text-amber-700" : ""}>{l.DiasAlPiso ?? 0} día{l.DiasAlPiso === 1 ? "" : "s"} al piso</span>
                    </p>
                  </div>
                </div>
                <div className="flex flex-1 flex-wrap gap-2">
                  {l.TermosDetalle.map(t => {
                    const k = llaveTermoPiso(l, t);
                    const on = marcadas.has(k);
                    return (
                      <button key={k} type="button" disabled={!puedeTratar} onClick={() => alternar(k)}
                        title={t.TransaccionId ? `Termo ${t.NumeroTermo} · transacción #${t.TransaccionId} de Pelado` : "Lo que está al piso sin termo identificado"}
                        className={`min-w-[8.5rem] rounded-lg border px-3 py-1.5 text-left transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 ${
                          on ? "border-blue-600 bg-blue-600 text-white" : "border-gray-200 bg-white hover:border-blue-300 hover:bg-blue-50"}`}>
                        <span className="flex items-baseline justify-between gap-2">
                          {t.NumeroTermo
                            ? <span className={`rounded px-1.5 py-0.5 font-mono font-bold ${on ? "bg-white text-blue-800" : "bg-blue-100 text-blue-800"}`}>{t.NumeroTermo}</span>
                            : <span className={`rounded px-1.5 py-0.5 text-[11px] font-semibold uppercase ${on ? "bg-white text-gray-600" : "bg-gray-100 text-gray-500"}`}>sin termo</span>}
                          <span className="font-semibold">{fmtNum(t.Kg)} <span className={`text-xs font-normal ${on ? "text-blue-100" : "text-gray-400"}`}>kg</span></span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ── Los termos de la hoja ────────────────────────────────────────── */
// Agrupados por lote; debajo de cada lote, sus termos. Los que siguen en tratamiento se marcan para
// sacarlos juntos ("Registrar salida"), de uno en uno o el lote completo con su casilla. "Corregir
// salida" sigue siendo de uno en uno.
function TablaTermos({ hoja, abierta, pickupMaximo, puedeCrear, puedeEditar, puedeBorrar, onSalidas, onCorregirSalida, onEditar, onQuitarSalida, onBorrar }) {
  const [marcados, setMarcados] = useState(new Set());
  const pendientes = hoja.Termos.filter(t => t.KgTratadas == null);
  const marcables = abierta && puedeCrear && pendientes.length > 0;
  const sel = pendientes.filter(t => marcados.has(t.TermoId));
  useEffect(() => { setMarcados(new Set()); }, [hoja]);
  const alternar = (id) => setMarcados(m => { const n = new Set(m); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const alternarLote = (ids, todos) => setMarcados(m => {
    const n = new Set(m);
    for (const id of ids) { if (todos) n.delete(id); else n.add(id); }
    return n;
  });
  if (!hoja.Termos.length) {
    return <div className="bg-white border border-gray-300 rounded-lg px-4 py-6 text-center text-sm text-gray-400">
      Sin termos todavía. Marque lo que va a trabajar y use "Tratar".
    </div>;
  }
  const grupos = agruparPorLote(hoja.Termos);
  return (
    <div className="bg-white border border-gray-300 rounded-lg overflow-x-auto">
      {marcables && (
        <div className="px-3 py-2 border-b flex flex-wrap items-center gap-2">
          <span className="text-xs text-gray-500">{pendientes.length} termo{pendientes.length !== 1 ? "s" : ""} sin salida</span>
          <button onClick={() => onSalidas(sel)} disabled={!sel.length}
            className="ml-auto bg-blue-600 text-white rounded px-3 py-1.5 text-xs font-semibold hover:bg-blue-700 disabled:opacity-40">
            {sel.length ? `Registrar salida (${sel.length})` : "Marque los termos que salen"}
          </button>
        </div>
      )}
      <table className="w-full text-sm">
        <thead className="bg-gray-50 text-xs text-gray-500 uppercase">
          <tr>
            {marcables && (
              <th className="px-2 py-2 w-8">
                <input type="checkbox" title="Marcar todos los que no han salido" checked={sel.length === pendientes.length}
                  onChange={e => setMarcados(e.target.checked ? new Set(pendientes.map(t => t.TermoId)) : new Set())} />
              </th>
            )}
            <th className="text-left px-2 py-2"># Termo</th>
            <th className="text-left px-2 py-2">Inicio</th><th className="text-left px-2 py-2">Salida</th>
            <th className="text-right px-2 py-2">Conteo fin.</th>
            <th className="text-left px-2 py-2">Tiempo</th><th className="text-left px-2 py-2">Químico</th>
            <th className="text-right px-2 py-2">Kg sin tratar</th><th className="text-right px-2 py-2">Kg tratadas</th>
            <th className="text-right px-2 py-2">% Pick-up</th><th className="text-left px-2 py-2">Va a</th><th className="px-2 py-2" />
          </tr>
        </thead>
        {grupos.map(g => {
          const enTrat = g.filas.filter(t => t.KgTratadas == null);
          const idsPend = enTrat.map(t => t.TermoId);
          const todosLote = idsPend.length > 0 && idsPend.every(id => marcados.has(id));
          const salidos = g.filas.filter(t => t.KgTratadas != null);
          const sinTot = g.filas.reduce((s, t) => s + t.KgSinTratar, 0);
          const tratTot = salidos.reduce((s, t) => s + t.KgTratadas, 0);
          const pLote = pickupDe(salidos.reduce((s, t) => s + t.KgSinTratar, 0), tratTot);
          return (
            <tbody key={g.k} className="divide-y divide-gray-100 border-t-2 border-gray-200">
              {/* Encabezado del lote, con lo que suma hasta ahora (el pick-up, de lo que ya salió). */}
              <tr className="bg-slate-100">
                {marcables && (
                  <td className="px-2 py-1.5">
                    {idsPend.length > 0 && (
                      <input type="checkbox" checked={todosLote} title="Marcar los termos de este lote que no han salido"
                        onChange={() => alternarLote(idsPend, todosLote)} />
                    )}
                  </td>
                )}
                <td className="px-2 py-1.5" colSpan={6}>
                  <EncabezadoLote g={g} />
                  <span className="ml-2 text-xs text-gray-500">
                    {g.filas.length} termo{g.filas.length !== 1 ? "s" : ""}
                    {enTrat.length > 0 && <span className="text-blue-700"> · {enTrat.length} en termo</span>}
                  </span>
                </td>
                <td className="px-2 py-1.5 text-right font-semibold whitespace-nowrap">{fmtNum(sinTot)}</td>
                <td className="px-2 py-1.5 text-right font-semibold whitespace-nowrap">{salidos.length ? fmtNum(tratTot) : "—"}</td>
                <td className="px-2 py-1.5 text-right whitespace-nowrap"><Pickup valor={pLote} alerta={alertaDe(pLote, pickupMaximo)} /></td>
                <td colSpan={2} />
              </tr>
              {g.filas.map(t => (
                <tr key={t.TermoId} className={t.Alerta === "PERDIDA" ? "bg-red-50" : t.Alerta === "EXCEDE" ? "bg-amber-50" : t.KgTratadas == null ? "bg-blue-50/40" : ""}>
                  {marcables && (
                    <td className="px-2 py-1.5">
                      {t.KgTratadas == null && <input type="checkbox" checked={marcados.has(t.TermoId)} onChange={() => alternar(t.TermoId)} />}
                    </td>
                  )}
                  <td className="pl-5 pr-2 py-1.5 font-mono font-semibold">
                    {t.NumeroTermo ?? <span className="font-sans text-[11px] font-semibold uppercase text-gray-400">del piso</span>}
                    {t.TomadoDePelado && <span className="block font-sans text-[10px] font-semibold text-cyan-700" title={`Transacción #${t.TransaccionPelado} de Pelado`}>de Pelado</span>}
                  </td>
                  <td className="px-2 py-1.5">
                    {hora(t.HoraInicio)}
                    {t.TempInicio != null && <span className="block text-[11px] text-gray-500">{fmtTemp(t.TempInicio)}</span>}
                  </td>
                  <td className="px-2 py-1.5">
                    {hora(t.HoraSalida) || <span className="text-blue-600 text-xs">en termo</span>}
                    {t.TempSalida != null && <span className="block text-[11px] text-gray-500">{fmtTemp(t.TempSalida)}</span>}
                  </td>
                  <td className="px-2 py-1.5 text-right">{t.ConteoFinal ?? "—"}</td>
                  <td className="px-2 py-1.5 whitespace-nowrap">{fmtTiempo(t.Minutos)}</td>
                  <td className="px-2 py-1.5">{t.NombreQuimico || "—"}</td>
                  <td className="px-2 py-1.5 text-right whitespace-nowrap">
                    {fmtNum(t.KgSinTratar)}
                    {t.KgDiferencia ? <span className="block text-[10px] text-gray-400" title="Diferencia de báscula aceptada al registrar">+{fmtNum(t.KgDiferencia)} dif.</span> : null}
                  </td>
                  <td className="px-2 py-1.5 text-right whitespace-nowrap">{t.KgTratadas != null ? fmtNum(t.KgTratadas) : "—"}</td>
                  <td className="px-2 py-1.5 text-right whitespace-nowrap"><Pickup valor={t.Pickup} alerta={t.Alerta} /></td>
                  <td className="px-2 py-1.5 whitespace-nowrap">{t.NombreDestino || "—"}</td>
                  <td className="px-2 py-1.5 whitespace-nowrap text-right space-x-1">
                    {abierta && puedeCrear && t.KgTratadas == null && (
                      <button onClick={() => onSalidas([t])}
                        className="text-xs font-semibold rounded px-2 py-1 border bg-blue-600 text-white border-blue-600 hover:bg-blue-700">Salida</button>
                    )}
                    {/* Un solo "Editar": si ya salió, edita entrada y salida juntas (la salida pide permiso de crear). */}
                    {abierta && puedeEditar && (t.KgTratadas == null || puedeCrear) && (
                      <button onClick={() => (t.KgTratadas == null ? onEditar(t) : onCorregirSalida(t))}
                        className="text-xs text-gray-600 border border-gray-300 rounded px-2 py-1 hover:bg-gray-50">Editar</button>
                    )}
                    {abierta && puedeEditar && t.KgTratadas != null && (
                      <button onClick={() => onQuitarSalida(t)} className="text-xs text-amber-700 border border-amber-300 rounded px-2 py-1 hover:bg-amber-50">Quitar salida</button>
                    )}
                    {abierta && puedeBorrar && <button onClick={() => onBorrar(t)} className="text-xs text-red-600 border border-red-200 rounded px-2 py-1 hover:bg-red-50">Quitar</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          );
        })}
      </table>
    </div>
  );
}

function Totales({ t, pickupMaximo }) {
  return (
    <div className="bg-white border border-gray-300 rounded-lg px-4 py-3">
      <p className="text-xs font-semibold text-gray-500 uppercase mb-2">Totales del turno</p>
      <div className={`grid grid-cols-2 gap-3 ${t.KgEnTermo > 0.001 ? "sm:grid-cols-5" : "sm:grid-cols-4"}`}>
        <div><p className="text-xs text-gray-500">Kg recibidos</p><p className="text-xl font-semibold">{fmtNum(t.KgRecibidos)}</p></div>
        {/* Ganados y pick-up son de lo que ya salió: lo que sigue en el termo va aparte o "recibidos"
            contra "tratados" se lee como pérdida. */}
        {t.KgEnTermo > 0.001 && <div><p className="text-xs text-gray-500">En termo</p><p className="text-xl font-semibold text-blue-700">{fmtNum(t.KgEnTermo)}</p></div>}
        <div><p className="text-xs text-gray-500">Kg tratados</p><p className="text-xl font-semibold">{fmtNum(t.KgTratados)}</p></div>
        <div><p className="text-xs text-gray-500">Kg ganados</p><p className={`text-xl font-semibold ${t.KgGanados < 0 ? "text-red-600" : ""}`}>{fmtNum(t.KgGanados)}</p></div>
        <div><p className="text-xs text-gray-500">% Pick-up</p><Pickup valor={t.Pickup} alerta={t.Alerta} grande /></div>
      </div>
      <p className="text-xs text-gray-400 mt-2">
        Pick-up = (tratadas − sin tratar) ÷ sin tratar, de los termos que ya salieron. Alerta si es negativo o pasa de {pickupMaximo} %.
        {t.EnTermo > 0 ? ` ${t.EnTermo} termo${t.EnTermo > 1 ? "s" : ""} todavía en termo.` : ""}
        {t.Alertas > 0 ? ` ${t.Alertas} termo${t.Alertas > 1 ? "s" : ""} con alerta.` : ""}
      </p>
    </div>
  );
}

/* ── Insumos (solo el consumo) ────────────────────────────────────── */
function Insumos({ hoja, editable, onGuardar }) {
  const inicial = useMemo(() => Object.fromEntries(hoja.Insumos.map(i => [i.Codigo, i.Cantidad ?? ""])), [hoja]);
  const [valores, setValores] = useState(inicial);
  useEffect(() => setValores(inicial), [inicial]);
  const cambiado = hoja.Insumos.some(i => String(valores[i.Codigo] ?? "") !== String(inicial[i.Codigo] ?? ""));
  return (
    <div className="bg-white border border-gray-300 rounded-lg px-4 py-3">
      <div className="flex items-center mb-2">
        <p className="text-xs font-semibold text-gray-500 uppercase">Insumos — consumo de la hoja</p>
        {editable && cambiado && (
          <button onClick={() => onGuardar(hoja.Insumos.map(i => ({ Codigo: i.Codigo, Cantidad: valores[i.Codigo] })))}
            className="ml-auto text-xs font-semibold bg-blue-600 text-white rounded px-3 py-1 hover:bg-blue-700">Guardar insumos</button>
        )}
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {hoja.Insumos.map(i => (
          <div key={i.Codigo}>
            <Etiqueta>{i.Nombre} ({i.UM.toLowerCase()})</Etiqueta>
            {editable ? (
              <input type="number" inputMode="decimal" step="0.01" min="0" value={valores[i.Codigo] ?? ""}
                onChange={e => setValores(v => ({ ...v, [i.Codigo]: e.target.value }))} className={campo} />
            ) : <p className="text-sm font-semibold">{i.Cantidad != null ? fmtNum(i.Cantidad) : "—"}</p>}
          </div>
        ))}
      </div>
    </div>
  );
}

export default function TratamientoPage() {
  const puedeCrear  = usePuede("tratamiento", "crear");
  const puedeEditar = usePuede("tratamiento", "editar");
  const puedeCerrar = usePuede("tratamiento", "cerrar");
  const puedeBorrar = usePuede("tratamiento", "eliminar");
  const { aviso, mostrarAlerta, pedirConfirmacion, cerrar } = useAviso();

  const [fecha, setFecha] = useState(hoyGT());
  const [hojas, setHojas] = useState([]);
  const [selId, setSelId] = useState(null);
  const [sel, setSel] = useState(null);
  const [saldo, setSaldo] = useState([]);
  const [cat, setCat] = useState({ Destinos: [], Insumos: [], Clientes: [], PickupMaximo: 20 });
  const [empleados, setEmpleados] = useState([]);
  const [error, setError] = useState("");
  const [modal, setModal] = useState(null);   // { tipo: "nueva" | "entrada" | "editar" | "salida" | "cerrar", ... }
  const [imprimir, setImprimir] = useState(false);   // la hoja seleccionada, para imprimir / PDF
  const [reporte, setReporte] = useState(false);     // el reporte de la jornada completa
  const [marcadas, setMarcadas] = useState(new Set());   // termos del piso marcados para tratar
  const [pelado, setPelado] = useState([]);               // termos que Pelado va llenando
  const [marcadosPelado, setMarcadosPelado] = useState(new Set());

  const quimicos = cat.Insumos.filter(i => i.EsQuimico);

  const fetchHojas = useCallback(async () => {
    try {
      const res = await fetch(`${API}/hojas?fecha=${fecha}`, { headers: authHeader() });
      const data = await leerJSON(res);
      if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
      setHojas(Array.isArray(data) ? data : []);
      setError("");
    } catch (e) { setHojas([]); setError(e.message || "No se pudo conectar con el servidor"); }
  }, [fecha]);

  const fetchSaldo = useCallback(async () => {
    const res = await fetch(`${API}/saldo`, { headers: authHeader() });
    const data = await leerJSON(res);
    setSaldo(Array.isArray(data) ? data : []);
  }, []);

  // Los termos de Pelado cambian solos (cada pesada): se refrescan cada 30 s. Lo marcado que ya no
  // está (lo tomó otra pantalla o se cerró la transacción) se suelta.
  const fetchPelado = useCallback(async () => {
    const res = await fetch(`${API}/termos-pelado`, { headers: authHeader() });
    const data = await leerJSON(res);
    const lista = Array.isArray(data) ? data : [];
    setPelado(lista);
    setMarcadosPelado(m => new Set([...m].filter(k => lista.some(t => llavePelado(t) === k))));
  }, []);

  const abrirDetalle = useCallback(async (id) => {
    setSelId(id);
    const res = await fetch(`${API}/hojas/${id}`, { headers: authHeader() });
    const data = await leerJSON(res);
    if (!res.ok) { setSel(null); setError(data.error || "No se pudo abrir la hoja"); return; }
    setSel(data);
  }, []);

  useEffect(() => { fetchHojas(); fetchSaldo(); fetchPelado(); }, [fetchHojas, fetchSaldo, fetchPelado]);
  useEffect(() => {
    const id = setInterval(fetchPelado, 30000);
    return () => clearInterval(id);
  }, [fetchPelado]);
  useEffect(() => {
    fetch(`${API}/catalogos`, { headers: authHeader() }).then(leerJSON).then(d => d?.Destinos && setCat(d));
    fetch("/api/empleados", { headers: authHeader() }).then(leerJSON).then(d => Array.isArray(d) && setEmpleados(d.filter(e => e.Estado === "Activo")));
  }, []);
  // Con una sola hoja se abre sola; si la seleccionada ya no es de la jornada, se suelta.
  useEffect(() => {
    if (hojas.length === 1 && selId !== hojas[0].HojaId) abrirDetalle(hojas[0].HojaId);
    if (selId != null && !hojas.some(h => h.HojaId === selId)) { setSel(null); setSelId(null); }
  }, [hojas, selId, abrirDetalle]);

  const enviar = async (url, body, metodo = "POST") => {
    const res = await fetch(url, { method: metodo, headers: { "Content-Type": "application/json", ...authHeader() },
                                   body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await leerJSON(res);
    return { ok: res.ok, status: res.status, data };
  };
  const recargar = async (id = sel?.HojaId) => {
    await Promise.all([fetchHojas(), fetchSaldo(), fetchPelado()]);
    if (id) await abrirDetalle(id);
  };
  const conAviso = async (r) => {
    if (!r.ok) { await mostrarAlerta(r.data.error || `Error ${r.status}`); return false; }
    return true;
  };

  const abierta = sel?.Estatus === "Abierta";
  // El destino de la salida se sugiere del termo anterior de la hoja: casi siempre es el mismo en
  // todo el turno ("〃" en el papel).
  const destinoSugerido = [...(sel?.Termos ?? [])].reverse().find(t => t.BodegaDestino)?.BodegaDestino
    ?? cat.Destinos.find(d => d.Codigo === "TUNEL")?.Codigo ?? "";

  // Devuelve null si se guardó; si no, el error (con el renglón que falló) para que el modal lo marque.
  const tratar = async (datos) => {
    const r = await enviar(`${API}/tratar`, datos);
    if (!r.ok) return { error: r.data.error || `Error ${r.status}`, ...r.data };
    setModal(null);
    setMarcadas(new Set());
    setMarcadosPelado(new Set());
    await recargar(r.data.HojaId);
    return null;
  };

  const registrarSalidas = async (datos) => {
    const r = await enviar(`${API}/salidas`, datos);
    if (!r.ok) return { error: r.data.error || `Error ${r.status}`, ...r.data };
    setModal(null);
    await recargar();
    return null;
  };

  const editarEntrada = async (termo, datos) => {
    if (!(await conAviso(await enviar(`${API}/termos/${termo.TermoId}`, datos, "PUT")))) return;
    setModal(null);
    await recargar();
  };

  const registrarSalida = async (termo, datos, entrada = {}) => {
    if (Object.keys(entrada).length && !(await conAviso(await enviar(`${API}/termos/${termo.TermoId}`, entrada, "PUT")))) return;
    const r = await enviar(`${API}/termos/${termo.TermoId}/salida`, datos, "PUT");
    if (!(await conAviso(r))) return;
    setModal(null);
    await recargar();
  };

  const quitarSalida = async (termo) => {
    if (!(await pedirConfirmacion(`¿Quitar la salida de ${nombreTermo(termo)}? Lo tratado sale del piso de ${termo.NombreDestino} y vuelve a quedar en tratamiento.`))) return;
    if (await conAviso(await enviar(`${API}/termos/${termo.TermoId}/salida`, undefined, "DELETE"))) await recargar();
  };

  const abrirTratar = () => setModal({
    tipo: "tratar",
    termosPiso: saldo.flatMap(l => l.TermosDetalle.filter(t => marcadas.has(llaveTermoPiso(l, t))).map(t => ({ l, t }))),
    termosPelado: pelado.filter(t => marcadosPelado.has(llavePelado(t))),
  });

  const borrarTermo = async (termo) => {
    const texto = termo.TomadoDePelado
      ? `¿Quitar el termo ${termo.NumeroTermo}? Vuelve a Pelado (transacción #${termo.TransaccionPelado}) y allá se puede seguir pesando en él.`
      : `¿Quitar ${nombreTermo(termo)}? Sus ${fmtNum(termo.KgSinTratar)} kg vuelven al inventario al piso de Tratamiento.`;
    if (!(await pedirConfirmacion(texto))) return;
    if (await conAviso(await enviar(`${API}/termos/${termo.TermoId}`, undefined, "DELETE"))) await recargar();
  };

  const guardarInsumos = async (lista) => {
    if (await conAviso(await enviar(`${API}/hojas/${sel.HojaId}/insumos`, { Insumos: lista }, "PUT"))) await recargar();
  };

  const cambiarCliente = async (codigo) => {
    if (await conAviso(await enviar(`${API}/hojas/${sel.HojaId}`, { ClienteCodigo: Number(codigo) }, "PUT"))) await recargar();
  };

  const cerrarHoja = async (datos) => {
    if (!(await conAviso(await enviar(`${API}/hojas/${sel.HojaId}/cerrar`, datos)))) return;
    setModal(null);
    await recargar();
    // Cerrar es el momento de sacar el papel: la vista previa se abre sola, ya con los totales finales.
    setImprimir(true);
  };

  const reabrirHoja = async () => {
    if (!(await pedirConfirmacion("Se va a reabrir la hoja. Las diferencias de báscula que dejó el cierre se borran y esos kilos vuelven al piso."))) return;
    if (await conAviso(await enviar(`${API}/hojas/${sel.HojaId}/reabrir`, {}))) await recargar();
  };

  const eliminarHoja = async () => {
    if (!(await pedirConfirmacion(`¿Eliminar la hoja #${sel.HojaId}? Está vacía.`))) return;
    if (!(await conAviso(await enviar(`${API}/hojas/${sel.HojaId}`, undefined, "DELETE")))) return;
    setSel(null); setSelId(null);
    await recargar(null);
  };

  return (
    <div className="space-y-4">
      {aviso && <AvisoModal {...aviso} onCerrar={() => cerrar(true)} onCancelar={() => cerrar(false)} />}
      {modal?.tipo === "tratar" && (
        <ModalTratar termosPiso={modal.termosPiso} termosPelado={modal.termosPelado} fecha={fecha} hojas={hojas} clientes={cat.Clientes} empleados={empleados}
          onConfirmar={tratar} onCerrar={() => setModal(null)} />
      )}
      {modal?.tipo === "salidas" && (
        <ModalSalidas termos={modal.termos} destinos={cat.Destinos} destinoSugerido={destinoSugerido} pickupMaximo={cat.PickupMaximo}
          onConfirmar={registrarSalidas} onCerrar={() => setModal(null)} />
      )}
      {modal?.tipo === "editar" && (
        <ModalEntrada termo={modal.termo} quimicos={quimicos} onConfirmar={d => editarEntrada(modal.termo, d)} onCerrar={() => setModal(null)} />
      )}
      {modal?.tipo === "salida" && (
        <ModalSalida termo={modal.termo} destinos={cat.Destinos} destinoSugerido={destinoSugerido} pickupMaximo={cat.PickupMaximo} quimicos={quimicos}
          onConfirmar={(d, e) => registrarSalida(modal.termo, d, e)} onCerrar={() => setModal(null)} />
      )}
      {modal?.tipo === "cerrar" && sel && <ModalCerrar hoja={sel} onConfirmar={cerrarHoja} onCerrar={() => setModal(null)} />}
      {imprimir && sel && <HojaTratamientoModal hoja={sel} pickupMaximo={cat.PickupMaximo} onCerrar={() => setImprimir(false)} />}
      {reporte && <ReporteTratamientoModal fecha={fecha} onCerrar={() => setReporte(false)} />}

      <div className="bg-white border border-gray-300 rounded-lg px-4 py-3 flex flex-wrap items-center gap-3">
        <h1 className="font-bold text-gray-800">Tratamiento de Camarón</h1>
        <div className="flex items-center gap-2">
          <label className="text-sm font-semibold text-gray-600">Jornada</label>
          <input type="date" value={fecha} onChange={e => { setFecha(e.target.value); setSel(null); setSelId(null); }}
            className="border border-gray-300 rounded px-2 py-1 text-sm" />
        </div>
        <button onClick={() => recargar()} className="border border-gray-300 rounded px-3 py-1.5 text-xs font-semibold text-gray-600 hover:bg-gray-50">Actualizar</button>
        {/* El reporte es del DÍA (todas las hojas), no de una: por eso vive en la barra de la jornada. */}
        <button onClick={() => setReporte(true)} className="border border-blue-300 text-blue-700 rounded px-3 py-1.5 text-xs font-semibold hover:bg-blue-50">
          Reporte del día
        </button>

      </div>

      {error && <div className="bg-red-50 border border-red-300 text-red-700 text-sm px-4 py-2 rounded">⚠ {error}</div>}

      {/* Lo marcado en los dos lados entra junto en el mismo "Tratar". */}
      <TermosPelado termos={pelado} puedeTratar={puedeCrear} marcados={marcadosPelado} setMarcados={setMarcadosPelado}
        onTratar={abrirTratar} />
      <InventarioPiso saldo={saldo} puedeTratar={puedeCrear} marcadas={marcadas} setMarcadas={setMarcadas}
        onTratar={abrirTratar} />

      {hojas.length > 0 ? (
        <div className="bg-white border border-gray-300 rounded-lg px-4 py-2 flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold text-gray-500 uppercase mr-1">Hojas de la jornada</span>
          {hojas.map(h => (
            <button key={h.HojaId} onClick={() => abrirDetalle(h.HojaId)}
              className={`rounded px-3 py-1 text-xs font-semibold border ${selId === h.HojaId ? `${cintaDe(hojas, h.HojaId).cinta} text-white border-transparent` : "border-gray-300 text-gray-600 hover:bg-gray-50"}`}>
              <span className={`inline-block w-2.5 h-2.5 rounded-full mr-1.5 align-middle ${selId === h.HojaId ? "bg-white/80" : cintaDe(hojas, h.HojaId).punto}`} />
              #{h.HojaId} · {h.NombreCliente || "sin cliente"} · {h.Termos} termo{h.Termos !== 1 ? "s" : ""}
              <span className={`ml-1.5 font-normal ${h.Estatus !== "Abierta" ? "opacity-60" : selId === h.HojaId ? "text-green-300" : "text-green-600"}`}>{h.Estatus}</span>
            </button>
          ))}
        </div>
      ) : (
        <div className="bg-white border border-gray-300 rounded-lg px-4 py-8 text-center text-gray-400 text-sm">
          Sin hojas de tratamiento el {fmtDia(fecha)}. Marque lo del inventario al piso y use "Tratar": la hoja del cliente se abre sola.
        </div>
      )}

      {sel && (
        <div className="space-y-3">
          <div className={`${cintaDe(hojas, sel.HojaId).cinta} text-white rounded-lg px-4 py-3 flex flex-wrap items-center gap-4`}>
            <div className="min-w-0">
              <h2 className="font-bold">Hoja #{sel.HojaId} · {sel.NombreCliente || "sin cliente"}</h2>
              <p className="text-white/75 text-xs mt-0.5">
                {[fmtDia(sel.FechaProduccion), sel.NombreEncargado || sel.Encargado,
                  sel.HoraInicio ? `inicio ${hora(sel.HoraInicio)}` : null, sel.HoraFin ? `fin ${hora(sel.HoraFin)}` : null,
                  sel.Personas != null ? `${sel.Personas} persona${sel.Personas !== 1 ? "s" : ""}` : null,
                  sel.Estatus].filter(Boolean).join(" · ")}
              </p>
            </div>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <button onClick={() => setImprimir(true)}
                title={abierta ? "Se imprime como borrador: la hoja sigue abierta" : "Imprimir o guardar como PDF"}
                className="border border-white/40 rounded px-4 py-1.5 text-sm font-semibold hover:bg-white/10">
                Imprimir
              </button>
              {abierta && puedeEditar && (
                <select value={sel.ClienteCodigo ?? ""} onChange={e => cambiarCliente(e.target.value)} title="Cliente previsto"
                  className="bg-black/25 border border-white/40 rounded px-2 py-1 text-xs max-w-[14rem] [&>option]:text-gray-800">
                  {!cat.Clientes.some(c => c.Codigo === sel.ClienteCodigo) && sel.ClienteCodigo != null && (
                    <option value={sel.ClienteCodigo}>{sel.NombreCliente} (sin pedido activo)</option>
                  )}
                  {cat.Clientes.map(c => <option key={c.Codigo} value={c.Codigo}>{c.RazonSocial}</option>)}
                </select>
              )}
              {abierta && puedeBorrar && sel.Termos.length === 0 && (
                <button onClick={eliminarHoja} className="border border-white/40 rounded px-3 py-1.5 text-sm hover:bg-white/10">Eliminar</button>
              )}
              {abierta && puedeCerrar && (
                <button onClick={() => setModal({ tipo: "cerrar" })} className="bg-green-600 rounded px-4 py-1.5 text-sm font-semibold hover:bg-green-700">Cerrar hoja</button>
              )}
              {!abierta && puedeCerrar && (
                <button onClick={reabrirHoja} className="bg-amber-600 rounded px-4 py-1.5 text-sm font-semibold hover:bg-amber-700">Reabrir</button>
              )}
            </div>
          </div>

          <Totales t={sel.Totales} pickupMaximo={cat.PickupMaximo} />
          <TablaTermos hoja={sel} abierta={abierta} pickupMaximo={cat.PickupMaximo} puedeCrear={puedeCrear} puedeEditar={puedeEditar} puedeBorrar={puedeBorrar}
            onSalidas={ts => setModal({ tipo: "salidas", termos: ts })} onCorregirSalida={t => setModal({ tipo: "salida", termo: t })}
            onEditar={t => setModal({ tipo: "editar", termo: t })}
            onQuitarSalida={quitarSalida} onBorrar={borrarTermo} />
          <Insumos hoja={sel} editable={abierta && puedeEditar} onGuardar={guardarInsumos} />

          {!abierta && sel.Lineas.some(l => l.KgDiferencia > 0) && (
            <div className="bg-white border border-gray-300 rounded-lg px-4 py-3 text-sm">
              <p className="text-xs font-semibold text-gray-500 uppercase mb-1">Diferencias de báscula al cerrar</p>
              {sel.Lineas.filter(l => l.KgDiferencia > 0).map(l => (
                <p key={l.Clave}><span className="font-mono">{l.Lote}</span> · {l.Clase} · {l.DescripcionTalla ?? l.Talla}: <b>{fmtNum(l.KgDiferencia)} kg</b></p>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
