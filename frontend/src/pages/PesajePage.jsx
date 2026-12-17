import { useState, useEffect, useCallback, useRef } from "react";
import { fmtNum } from "../utils/numero.js";
import { authHeader, usePuede } from "../context/AuthContext.jsx";
import { useColWidths, Th, Colgroup } from "../components/ResizableTh.jsx";
import { CerrarTransaccionModal } from "../components/MateriaPrimaPiso.jsx";
import { coloresDeLotes } from "../utils/coloresLote.js";

const COL_DEFAULTS = { empleado: 110, nombre: 190, termo: 90, peso: 100, hora: 90, acciones: 110 };
const COLS = Object.keys(COL_DEFAULTS);

// Las transacciones van agrupadas por lote (Lote + Clase): una tarjeta por lote con "+", y al
// abrirla se despliegan a su derecha las transacciones de ese lote. Con una búsqueda escrita se
// abren todas las que coinciden, para no esconder lo que se buscó.
function SelectorTransacciones({ transacciones, seleccionada, onSelect, onCerrar, puedeEditar }) {
  const [busqueda, setBusqueda] = useState("");
  const [abiertos, setAbiertos] = useState(() => new Set());
  const q = busqueda.toLowerCase();
  const filtradas = transacciones.filter(t =>
    t.Lote.toLowerCase().includes(q) || t.DescripcionProceso.toLowerCase().includes(q) || t.ClasePT.toLowerCase().includes(q)
  );
  const grupos = [];
  const porLlave = new Map();
  for (const t of filtradas) {
    const llave = `${t.Lote}|${t.ClaseOrigen}`;
    if (!porLlave.has(llave)) {
      const g = { llave, Lote: t.Lote, Clase: t.ClaseOrigen, trans: [] };
      porLlave.set(llave, g); grupos.push(g);
    }
    porLlave.get(llave).trans.push(t);
  }
  // Cada lote con su color (usuario, 17 dic 2026, igual que Clasificado Cola): raya en la tarjeta y recuadro al abrirlo.
  const colorDe = coloresDeLotes(grupos);
  const alternar = (llave) => setAbiertos(prev => {
    const s = new Set(prev);
    if (s.has(llave)) s.delete(llave); else s.add(llave);
    return s;
  });
  return (
    <div className="bg-white border border-gray-300 rounded-xl shadow-sm p-3 mb-4">
      <div className="flex items-center gap-3 mb-2">
        <span className="text-xs font-semibold text-gray-500 uppercase shrink-0">Transacciones Abiertas</span>
        <input value={busqueda} onChange={e => setBusqueda(e.target.value)} placeholder="Buscar por lote, proceso o producto..."
          className="flex-1 border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400" />
      </div>
      <div className="flex gap-2 overflow-x-auto pb-1 items-stretch">
        {grupos.map(g => {
          const abierto = abiertos.has(g.llave) || q !== "";
          const contieneSel = g.trans.some(t => t.TransaccionId === seleccionada?.TransaccionId);
          const kg = g.trans.reduce((s, t) => s + Number(t.Procesado || 0), 0);
          return (
            <div key={g.llave} className={`shrink-0 flex gap-2 ${abierto ? `border-2 rounded-xl p-1.5 ${colorDe(g.Lote).grupo}` : ""}`}>
              {/* El lote va en oscuro para que no se confunda con sus transacciones (blancas, y azul la escogida). */}
              <button onClick={() => alternar(g.llave)} title={abierto ? "Ocultar las transacciones de este lote" : "Ver las transacciones de este lote"}
                className={`relative overflow-hidden shrink-0 text-left border rounded-lg pl-4 pr-3 py-2 transition min-w-[170px] flex items-start gap-3 bg-slate-800 hover:bg-slate-700 ${
                  contieneSel ? "border-amber-400 ring-2 ring-amber-300" : "border-slate-800"
                }`}>
                <span className={`absolute left-0 top-0 bottom-0 w-2 ${colorDe(g.Lote).raya}`} />
                <span className="flex-1">
                  <span className="block font-mono font-bold text-white">{g.Lote}</span>
                  <span className="block text-xs text-slate-300">{g.Clase} · {g.trans.length} transacci{g.trans.length === 1 ? "ón" : "ones"}</span>
                  <span className="block text-xs font-semibold text-amber-300">{fmtNum(kg, 1)} kg</span>
                </span>
                <span className={`w-7 h-7 shrink-0 rounded-full flex items-center justify-center text-lg font-bold leading-none ${
                  abierto ? "bg-white text-slate-800" : "bg-slate-600 text-white"}`}>
                  {abierto ? "−" : "+"}
                </span>
              </button>
              {abierto && g.trans.map(t => {
                const activa = seleccionada?.TransaccionId === t.TransaccionId;
                return (
                  <div key={t.TransaccionId}
                    className={`shrink-0 text-left border rounded-lg px-3 py-2 transition min-w-[180px] ${
                      activa ? "bg-blue-600 border-blue-600 text-white" : "bg-white border-gray-200 hover:bg-blue-50 hover:border-blue-300"
                    }`}>
                    <button onClick={() => onSelect(t)} className="w-full text-left">
                      <p className={`text-sm font-semibold ${activa ? "text-white" : "text-gray-800"}`}>{t.DescripcionProceso}</p>
                      <p className={`text-xs whitespace-nowrap ${activa ? "text-blue-100" : "text-gray-500"}`}>
                        → {t.ClasePT} ({t.DescripcionTalla}) · <span className={`font-semibold ${activa ? "text-white" : "text-blue-700"}`}>{fmtNum(t.Procesado, 1)} kg</span>
                      </p>
                      {t.TermosEnTratamiento && (
                        <p className={`text-[11px] font-semibold whitespace-nowrap ${activa ? "text-cyan-100" : "text-cyan-700"}`}>
                          En Tratamiento: termo {t.TermosEnTratamiento}
                        </p>
                      )}
                    </button>
                    {puedeEditar && (
                      <button onClick={() => onCerrar(t)}
                        className={`mt-1 text-xs font-medium underline ${activa ? "text-blue-100 hover:text-white" : "text-amber-600 hover:text-amber-700"}`}>
                        Cerrar
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          );
        })}
        {filtradas.length === 0 && <p className="text-sm text-gray-400 py-2">Sin transacciones abiertas</p>}
      </div>
    </div>
  );
}

function EditarPesajeModal({ item, onSave, onClose }) {
  const [numeroTermo, setNumeroTermo] = useState(item.NumeroTermo);
  const [peso, setPeso] = useState(item.Peso);
  const handleSubmit = e => { e.preventDefault(); onSave({ NumeroTermo: numeroTermo, Peso: peso }); };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-sm mx-4">
        <div className="px-6 py-4 border-b flex items-center justify-between">
          <h2 className="text-base font-semibold text-gray-800">Editar Pesaje — {item.Codigo}</h2>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-xl leading-none">&times;</button>
        </div>
        <form onSubmit={handleSubmit} className="px-6 py-5 space-y-4">
          <div>
            <label className="block text-xs font-medium text-gray-500 mb-1">Número de Termo *</label>
            <input required type="text" inputMode="numeric" pattern="[0-9]*" autoFocus value={numeroTermo} onChange={e => setNumeroTermo(e.target.value)}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400" />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-500 mb-1">Peso *</label>
            <input required type="number" step="0.01" value={peso} onChange={e => setPeso(e.target.value)}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400" />
          </div>
          <div className="flex justify-end gap-3 pt-1">
            <button type="button" onClick={onClose} className="px-4 py-2 text-sm text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50 transition">Cancelar</button>
            <button type="submit" className="px-5 py-2 text-sm bg-blue-600 text-white font-semibold rounded-lg hover:bg-blue-700 transition">Guardar</button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default function PesajePage() {
  const puedeCrear = usePuede("destajo", "crear");
  const puedeEditar = usePuede("destajo", "editar");
  const puedeEliminar = usePuede("destajo", "eliminar");
  const [transacciones, setTransacciones] = useState([]);
  const [transSel, setTransSel] = useState(null);
  const [lote, setLote] = useState(null);

  const [termos, setTermos] = useState([]);
  const [numeroTermo, setNumeroTermo] = useState("");

  const [pesajes, setPesajes] = useState([]);
  const [loadingPesajes, setLoadingPesajes] = useState(false);

  const [peso, setPeso] = useState("");
  const [codigoInput, setCodigoInput] = useState("");
  const [empleados, setEmpleados] = useState([]);
  const [ultimoEmpleado, setUltimoEmpleado] = useState(null);
  const [errorMsg, setErrorMsg] = useState("");
  const [areaActualError, setAreaActualError] = useState(undefined);
  const [guardando, setGuardando] = useState(false);
  const [modalEditar, setModalEditar] = useState(null);
  const [widths, startResize] = useColWidths("pesajes", COL_DEFAULTS);

  // Termos que Tratamiento tomó mientras esta pantalla los tenía abiertos (lib/tratamiento.ts,
  // tomarTermoDePelado): se avisa en grande porque desde ese momento ya no se pesa en ellos.
  const tomadosRef = useRef({ id: null, set: new Set() });
  const [avisoTrat, setAvisoTrat] = useState([]);

  const termoRef = useRef(null);
  const codigoRef = useRef(null);
  const pesoRef = useRef(null);

  const fetchTransaccionesAbiertas = useCallback(async () => {
    const res = await fetch("/api/transacciones-produccion?estado=Abierta", { headers: authHeader() });
    const data = await res.json();
    if (Array.isArray(data)) setTransacciones(data);
  }, []);

  useEffect(() => { fetchTransaccionesAbiertas(); }, [fetchTransaccionesAbiertas]);

  useEffect(() => {
    fetch("/api/empleados", { headers: authHeader() })
      .then(res => res.json())
      .then(data => { if (Array.isArray(data)) setEmpleados(data); });
  }, []);

  // Hasta 10 pantallas distintas pueden estar abriendo/cerrando transacciones al mismo tiempo —
  // refrescar la lista sola para que todas vean los cambios de las demás sin recargar.
  useEffect(() => {
    const id = setInterval(fetchTransaccionesAbiertas, 20000);
    return () => clearInterval(id);
  }, [fetchTransaccionesAbiertas]);

  // codigoLote puede repetirse entre Clases del mismo Piscina+Ciclo+Fecha (ver
  // project_destajo_lote_clase_en_codigo) — claseOrigen (t.ClaseOrigen) es obligatoria para
  // encontrar la fila real de Materia Prima.
  const fetchLote = useCallback(async (codigoLote, claseOrigen) => {
    const res = await fetch("/api/lotes", { headers: authHeader() });
    const data = await res.json();
    if (Array.isArray(data)) setLote(data.find(l => l.Lote === codigoLote && l.Clase === claseOrigen) || null);
  }, []);

  const fetchTermos = useCallback(async (transaccionId) => {
    const res = await fetch(`/api/termos?transaccion=${transaccionId}`, { headers: authHeader() });
    const data = await res.json();
    if (!Array.isArray(data)) return;
    setTermos(data);
    const ahora = new Set(data.filter(t => t.EnTratamiento).map(t => t.NumeroTermo));
    const antes = tomadosRef.current;
    if (antes.id === transaccionId) {
      const nuevos = [...ahora].filter(n => !antes.set.has(n));
      if (nuevos.length) setAvisoTrat(a => [...new Set([...a, ...nuevos])]);
    } else {
      setAvisoTrat([]);
    }
    tomadosRef.current = { id: transaccionId, set: ahora };
  }, []);

  // Los termos de la transacción escogida también se refrescan solos: Tratamiento puede llevarse uno
  // en cualquier momento, y desde ahí ya no se pesa en él.
  useEffect(() => {
    if (!transSel) return;
    const id = setInterval(() => fetchTermos(transSel.TransaccionId), 20000);
    return () => clearInterval(id);
  }, [transSel, fetchTermos]);

  const fetchPesajes = useCallback(async (transaccionId) => {
    setLoadingPesajes(true);
    try {
      const res = await fetch(`/api/pesaje?transaccion=${transaccionId}`, { headers: authHeader() });
      const data = await res.json();
      if (Array.isArray(data)) setPesajes(data);
    } finally { setLoadingPesajes(false); }
  }, []);

  const seleccionarTransaccion = (t) => {
    setTransSel(t);
    setNumeroTermo("");
    setUltimoEmpleado(null);
    setErrorMsg("");
    setAreaActualError(undefined);
    fetchLote(t.Lote, t.ClaseOrigen);
    fetchTermos(t.TransaccionId);
    fetchPesajes(t.TransaccionId);
    setTimeout(() => termoRef.current?.focus(), 0);
  };

  const refrescarTodo = async () => {
    await Promise.all([
      fetchTermos(transSel.TransaccionId),
      fetchPesajes(transSel.TransaccionId),
      fetchLote(transSel.Lote, transSel.ClaseOrigen),
      fetchTransaccionesAbiertas(),
    ]);
  };

  const handleCodigoKey = (e) => {
    if (e.key !== "Enter" && e.key !== "Tab") return;
    e.preventDefault();
    if (!codigoInput.trim()) return;
    pesoRef.current?.focus();
  };

  const handlePesoKey = async (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const codigo = codigoInput.trim().toUpperCase();
    setAreaActualError(undefined);
    if (!transSel) { setErrorMsg("Primero seleccione una transacción"); return; }
    if (!numeroTermo) { setErrorMsg("Ingrese el número de termo"); termoRef.current?.focus(); return; }
    if (!codigo) { setErrorMsg("Escanee o escriba el código de empleado"); codigoRef.current?.focus(); return; }
    if (!peso || isNaN(parseFloat(peso))) { setErrorMsg("Ingrese el peso"); return; }

    setGuardando(true);
    setErrorMsg("");
    try {
      const res = await fetch("/api/pesaje", {
        method: "POST", headers: { "Content-Type": "application/json", ...authHeader() },
        body: JSON.stringify({ TransaccionId: transSel.TransaccionId, NumeroTermo: numeroTermo, Codigo: codigo, Peso: peso }),
      });
      const data = await res.json();
      if (!res.ok) {
        setErrorMsg(data.error || "Error al registrar");
        setAreaActualError(data.areaActual); // undefined si el error no es de área, null si no tiene transferencia abierta, objeto si está en otra área
      }
      else {
        setUltimoEmpleado(data.empleado);
        setCodigoInput("");
        setPeso("");
        await refrescarTodo();
      }
    } catch {
      setErrorMsg("No se pudo conectar con el servidor");
    } finally {
      setGuardando(false);
      // El input sigue disabled en este tick (guardando aún no se repintó) — se difiere
      // el focus al próximo tick para que ya no esté deshabilitado cuando se ejecute.
      setTimeout(() => codigoRef.current?.focus(), 0);
    }
  };

  const handleEliminarPesaje = async (p) => {
    if (!confirm("¿Eliminar esta pesada?")) return;
    const res = await fetch(`/api/pesaje/${p.PesajeId}`, { method: "DELETE", headers: authHeader() });
    if (!res.ok) { const d = await res.json().catch(() => ({})); alert(d.error || "No se pudo eliminar la pesada"); }
    refrescarTodo();
  };

  const handleGuardarEdicionPesaje = async (form) => {
    try {
      const res = await fetch(`/api/pesaje/${modalEditar.PesajeId}`, {
        method: "PUT", headers: { "Content-Type": "application/json", ...authHeader() },
        body: JSON.stringify(form),
      });
      if (res.ok) { setModalEditar(null); await refrescarTodo(); }
      else { const data = await res.json(); alert("Error: " + data.error); }
    } catch (err) {
      console.error("Error al editar el pesaje:", err);
      alert("No se pudo conectar con el servidor.");
    }
  };

  // Cerrar traslada lo producido al piso del siguiente proceso: el cuadro pregunta a dónde (ver
  // CerrarTransaccionModal). Aquí solo se limpia la pantalla cuando quedó cerrada.
  const [cerrando, setCerrando] = useState(null);
  const handleCerrarTransaccion = (t) => setCerrando(t);
  const trasCerrar = async () => {
    const t = cerrando;
    setCerrando(null);
    if (transSel?.TransaccionId === t?.TransaccionId) {
      setTransSel(null);
      setLote(null);
      setNumeroTermo("");
    }
    await fetchTransaccionesAbiertas();
  };

  const codigoEscaneado = codigoInput.trim().toUpperCase();
  const empleadoEscaneado = codigoEscaneado ? empleados.find(e => e.Codigo === codigoEscaneado) : null;

  const termoActual = termos.find(t => t.NumeroTermo === numeroTermo);
  const termoEnTrat = termoActual?.EnTratamiento ?? null;
  const termosEnTrat = termos.filter(t => t.EnTratamiento);
  // Sobre lo trabajado: lo bajado al piso no se trabajó en este lote (ver backend/src/lib/destajoPiso.ts).
  // En un lote entero lo pesado es cabeza: el rendimiento es el de la cola, que se registra por termo.
  const trabajado = lote ? lote.PesoIngreso - (lote.Bajado || 0) : 0;
  const rendimiento = trabajado > 0 ? ((lote.EsEntero ? (lote.Cola || 0) : lote.Procesado) / trabajado * 100) : 0;

  return (
    <div>
      <SelectorTransacciones transacciones={transacciones} seleccionada={transSel} onSelect={seleccionarTransaccion} onCerrar={handleCerrarTransaccion} puedeEditar={puedeEditar} />
      <div className="flex flex-col lg:flex-row gap-4">
      {/* Columna captura */}
      <div className="lg:w-[420px] lg:shrink-0 space-y-4">

        {avisoTrat.length > 0 && (
          <div role="alert" className="bg-cyan-700 text-white rounded-xl shadow px-4 py-3 flex items-start gap-3">
            <p className="flex-1 text-sm">
              <b>Tratamiento tomó {avisoTrat.length === 1 ? "el termo" : "los termos"} {avisoTrat.join(", ")}.</b>{" "}
              Ya no se puede pesar en {avisoTrat.length === 1 ? "él" : "ellos"}: use otro termo.
            </p>
            <button onClick={() => setAvisoTrat([])} aria-label="Entendido" title="Entendido"
              className="shrink-0 rounded px-2 text-lg leading-none text-cyan-100 hover:bg-cyan-600 hover:text-white">&times;</button>
          </div>
        )}

        {lote && (
          <div className="bg-white border border-gray-300 rounded-xl shadow-sm p-3 space-y-3">
            <div className="grid grid-cols-4 gap-2">
              <div className="text-center">
                <p className="text-xs text-gray-400">Ingreso MP</p>
                <p className="text-xs font-mono font-semibold text-blue-600 truncate">{lote.Clase}</p>
                <p className="text-sm font-bold text-gray-800">{fmtNum(lote.PesoIngreso, 1)}</p>
              </div>
              <div className="text-center">
                <p className="text-xs text-gray-400">Procesado</p>
                <p className="text-xs font-mono font-semibold text-blue-600 truncate">&nbsp;</p>
                <p className="text-sm font-bold text-blue-700">{fmtNum(lote.Procesado, 1)}</p>
              </div>
              <div className="text-center">
                <p className="text-xs text-gray-400">Pendiente MP</p>
                <p className="text-xs font-mono font-semibold text-blue-600 truncate">{lote.Clase}</p>
                <p className={`text-sm font-bold ${lote.Pendiente < 0 ? "text-red-600" : "text-amber-600"}`}>{fmtNum(lote.Pendiente, 1)}</p>
              </div>
              <div className="text-center">
                <p className="text-xs text-gray-400">{lote.EsEntero ? "Rend. cola" : "Rendimiento"}</p>
                <p className="text-xs font-mono font-semibold text-blue-600 truncate">&nbsp;</p>
                <p className="text-sm font-bold text-gray-700">{lote.EsEntero && !(lote.Cola > 0) ? "sin cola" : `${rendimiento.toFixed(1)}%`}</p>
              </div>
            </div>
            <div className="w-full bg-gray-200 rounded-full h-3 overflow-hidden">
              <div className={`h-full transition-all ${rendimiento >= 100 ? "bg-red-600" : rendimiento >= 85 ? "bg-amber-500" : "bg-green-500"}`}
                style={{ width: `${Math.min(rendimiento, 100)}%` }} />
            </div>
          </div>
        )}

        <div className="bg-white border border-gray-300 rounded-xl shadow-sm p-4">
          <span className="text-xs font-semibold text-gray-500 uppercase">Termo</span>
          <input ref={termoRef} type="text" inputMode="numeric" pattern="[0-9]*" value={numeroTermo}
            onChange={e => setNumeroTermo(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); codigoRef.current?.focus(); } }}
            disabled={!transSel} placeholder="Número de termo"
            className="w-full mt-2 border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400 disabled:bg-gray-100" />
          {numeroTermo && !termoActual && (
            <p className="text-xs text-gray-500 mt-2">Termo nuevo — se crea con la primera pesada</p>
          )}
          {termoEnTrat && (
            <div className="mt-2 bg-red-50 border border-red-300 text-red-800 text-sm rounded-lg px-3 py-2">
              <p className="font-semibold">Tratamiento tomó este termo a las {termoEnTrat.Hora}{termoEnTrat.HojaId ? ` (hoja #${termoEnTrat.HojaId})` : ""}.</p>
              <p className="text-xs mt-0.5">Ya no se puede pesar en él: use otro termo.</p>
            </div>
          )}
          {termoActual && !termoEnTrat && (
            <div className="mt-2">
              {(() => {
                const cap = termoActual.Capacidad ?? 175;
                const pct = (termoActual.PesoAcumulado / cap) * 100;
                const falta = cap - termoActual.PesoAcumulado;
                return (
                  <>
                    <p className="text-xs text-gray-500">
                      Acumulado: <span className="font-semibold text-gray-700">{fmtNum(termoActual.PesoAcumulado)} kg</span>
                      <span className="text-gray-400"> / {cap} kg</span>
                    </p>
                    <div className="w-full bg-gray-200 rounded-full h-4 overflow-hidden mt-1.5">
                      <div className={`h-full transition-all ${pct >= 100 ? "bg-red-600" : pct >= 80 ? "bg-amber-500" : "bg-green-500"}`}
                        style={{ width: `${Math.min(pct, 100)}%` }} />
                    </div>
                    <p className={`text-xs font-semibold mt-1 ${pct >= 100 ? "text-red-600" : pct >= 80 ? "text-amber-600" : "text-gray-500"}`}>
                      {falta > 0 ? `Faltan ${fmtNum(falta)} kg` : `Termo lleno — excedido ${Math.abs(falta).toFixed(2)} kg`}
                    </p>
                  </>
                );
              })()}
            </div>
          )}
          {termosEnTrat.length > 0 && (
            <p className="mt-2 text-xs text-cyan-800 bg-cyan-50 border border-cyan-200 rounded-lg px-2.5 py-1.5">
              En Tratamiento (ya no se pesa en ellos):{" "}
              {termosEnTrat.map(t => `termo ${t.NumeroTermo} (${fmtNum(t.KgTermo)} kg, ${t.EnTratamiento.Hora})`).join(" · ")}
            </p>
          )}
        </div>

        <div className="bg-white border border-gray-300 rounded-xl shadow-sm p-4 space-y-3">
          <span className="text-xs font-semibold text-gray-500 uppercase">Pesaje por Persona</span>
          {!puedeCrear && (
            <p className="text-xs text-amber-600">No tienes permiso para registrar pesajes.</p>
          )}
          <div>
            <label className="block text-xs font-medium text-gray-500 mb-1">Código Empleado *</label>
            <input ref={codigoRef} value={codigoInput} onChange={e => setCodigoInput(e.target.value.toUpperCase())}
              onKeyDown={handleCodigoKey} disabled={guardando || !numeroTermo || !puedeCrear || !!termoEnTrat} placeholder="Escanear o escribir..." autoComplete="off"
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm font-mono uppercase text-center focus:outline-none focus:ring-2 focus:ring-blue-400 disabled:opacity-50" />
            {codigoEscaneado && (
              <p className={`text-[15px] mt-1 text-center rounded-lg px-2 py-1 ${empleadoEscaneado ? "bg-green-200 text-green-900 font-semibold" : "bg-red-200 text-red-900"}`}>
                {empleadoEscaneado ? empleadoEscaneado.NombreCompleto : "Código no encontrado"}
              </p>
            )}
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-500 mb-1">Peso *</label>
            <input ref={pesoRef} type="number" step="0.01" value={peso} onChange={e => setPeso(e.target.value)}
              onKeyDown={handlePesoKey} disabled={guardando || !numeroTermo || !puedeCrear || !!termoEnTrat}
              placeholder="kg" className="w-full border border-gray-300 rounded-lg px-3 py-2 text-3xl font-bold text-center text-red-600 focus:outline-none focus:ring-2 focus:ring-blue-400 disabled:opacity-50" />
          </div>
          {ultimoEmpleado && !errorMsg && (
            <div className="bg-green-50 border border-green-200 text-green-800 text-sm rounded-lg px-3 py-2">
              ✓ Registrado: <span className="font-semibold">{ultimoEmpleado.NombreCompleto}</span>
            </div>
          )}
          {errorMsg && (
            <div className="bg-red-50 border border-red-300 text-red-700 text-sm rounded-lg px-3 py-2">
              <p>{errorMsg}</p>
              {areaActualError !== undefined && (
                <p className="mt-1.5">
                  Área actual:{" "}
                  <span className="inline-block bg-red-600 text-white font-bold px-2 py-0.5 rounded">
                    {areaActualError ? `${areaActualError.Codigo} — ${areaActualError.Nombre}` : "Sin transferencia registrada"}
                  </span>
                </p>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Columna detalle de pesadas */}
      <div className="flex-1 min-w-0">
        <h3 className="text-sm font-medium text-gray-600 mb-2">Pesajes registrados {transSel ? <span className="font-mono font-bold text-gray-800">— {transSel.Lote}</span> : ""}</h3>



        {!transSel ? (
          <div className="bg-white rounded-xl shadow px-4 py-8 text-center text-gray-400 text-sm">Seleccione una transacción para ver sus pesajes</div>
        ) : loadingPesajes ? (
          <div className="flex justify-center py-10"><div className="w-6 h-6 border-4 border-blue-600 border-t-transparent rounded-full animate-spin" /></div>
        ) : (
          <div className="bg-white rounded-xl shadow overflow-x-auto max-h-[640px] overflow-y-auto">
            <table className="w-full text-sm table-fixed">
              <Colgroup columns={COLS} widths={widths} />
              <thead>
                <tr className="bg-gray-100 text-gray-600 uppercase text-xs tracking-wider">
                  <Th width={widths.empleado} onResizeStart={startResize("empleado")} className="px-3 py-3 text-left whitespace-nowrap">Empleado</Th>
                  <Th width={widths.nombre} onResizeStart={startResize("nombre")} className="px-3 py-3 text-left whitespace-nowrap">Nombre</Th>
                  <Th width={widths.termo} onResizeStart={startResize("termo")} className="px-3 py-3 text-center whitespace-nowrap">Termo</Th>
                  <Th width={widths.peso} onResizeStart={startResize("peso")} className="px-3 py-3 text-right whitespace-nowrap">Peso</Th>
                  <Th width={widths.hora} onResizeStart={startResize("hora")} className="px-3 py-3 text-center whitespace-nowrap">Hora</Th>
                  <Th width={widths.acciones} onResizeStart={startResize("acciones")} className="px-3 py-3 text-center whitespace-nowrap">Acciones</Th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {pesajes.map(p => (
                  <tr key={p.PesajeId} className="hover:bg-gray-50 transition">
                    <td className="px-3 py-2 font-mono text-gray-700 whitespace-nowrap">{p.Codigo}</td>
                    <td className="px-3 py-2 text-gray-900 whitespace-nowrap">{p.NombreCompleto}</td>
                    <td className="px-3 py-2 text-center whitespace-nowrap">#{p.NumeroTermo}</td>
                    <td className="px-3 py-2 text-right font-semibold whitespace-nowrap">{fmtNum(p.Peso)}</td>
                    <td className="px-3 py-2 text-center text-gray-500 whitespace-nowrap">{p.FechaHora?.slice(11, 16)}</td>
                    <td className="px-3 py-2 text-center whitespace-nowrap">
                      {/* Las pesadas de un termo que ya se llevó Tratamiento no se corrigen: sus kilos ya están allá. */}
                      {termosEnTrat.some(t => t.NumeroTermo === p.NumeroTermo) ? (
                        <span className="text-[11px] font-semibold text-cyan-700">En Tratamiento</span>
                      ) : (
                      <div className="flex justify-center gap-2">
                        {puedeEditar && (
                          <button onClick={() => setModalEditar(p)}
                            className="text-blue-600 hover:text-blue-800 text-xs font-medium px-2 py-1 rounded hover:bg-blue-50 transition">Editar</button>
                        )}
                        {puedeEliminar && (
                          <button onClick={() => handleEliminarPesaje(p)}
                            className="text-red-500 hover:text-red-700 text-xs font-medium px-2 py-1 rounded hover:bg-red-50 transition">Eliminar</button>
                        )}
                      </div>
                      )}
                    </td>
                  </tr>
                ))}
                {pesajes.length === 0 && (
                  <tr><td colSpan={6} className="px-4 py-8 text-center text-gray-400">Sin pesajes registrados</td></tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
      </div>

      {modalEditar && (
        <EditarPesajeModal item={modalEditar} onSave={handleGuardarEdicionPesaje} onClose={() => setModalEditar(null)} />
      )}
      {cerrando && (
        <CerrarTransaccionModal transaccionId={cerrando.TransaccionId} onClose={() => setCerrando(null)} onHecho={trasCerrar} />
      )}


    </div>
  );
}
