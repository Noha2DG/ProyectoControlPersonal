import { useState, useEffect, useCallback } from "react";
import { authHeader, usePuede } from "../context/AuthContext.jsx";
import { componerCodigoLote, piscinaRequiereCiclo } from "../utils/codigoLote.js";
import { useColWidths, useOrden, ordenarFilas, Th, Colgroup } from "../components/ResizableTh.jsx";
import { fmtEntero, fmtNum } from "../utils/numero.js";

// Zona explícita, igual que el resto de la app: el día que se propone para la orden es el de la
// planta, no el del navegador.
const hoy = () => new Date().toLocaleDateString("sv-SE", { timeZone: "America/Guatemala" });

// Desde aquí la línea está por completarse y el resumen lo avisa en verde (mismo 85 % que la pestaña
// Avance de Pedidos).
const AVISO_AVANCE = 0.85;

const COL_DEFAULTS = { fecha: 100, lote: 140, area: 100, origen: 110, congelacion: 120, masters: 90, impresion: 140, acciones: 130 };
const COLS = Object.keys(COL_DEFAULTS);

// El "Área" de la captura es una BODEGA virtual, con la misma lista de la trazabilidad (Descongelado):
// activas, que llevan piso, en orden de flujo. Se pide a /api/bodegas y no a /descongelado/bodegas
// porque quien captura Agrupación no tiene por fuerza permiso de Descongelado. La etiqueta impresa
// sigue mostrando el nombre del área de siempre (ver resolverBodegaArea en routes/ordenEtiquetado.ts).
const FORM_VACIO = { Finca: "", PiscinaId: "", Ciclo: "", BodegaCodigo: "", FechaProduccion: hoy(), Color: "SC", Origen: "", Congelacion: "", CantidadMaster: "" };

export default function EtiquetadoPage() {
  const puedeCrear = usePuede("etiquetado", "crear");
  const puedeEditar = usePuede("etiquetado", "editar");
  const puedeEliminar = usePuede("etiquetado", "eliminar");
  const [pedidos, setPedidos] = useState([]);
  const [busquedaPedido, setBusquedaPedido] = useState("");
  const [busquedaLinea, setBusquedaLinea] = useState("");
  const [pedidoSel, setPedidoSel] = useState(null);
  const [detalles, setDetalles] = useState([]);
  // Líneas que ya cumplen el 100 %: mismo criterio que la pestaña Avance de Pedidos (en bodega +
  // cargado al cliente, GET /cuadre). Se pintan de verde en la lista (usuario, 27 nov 2026).
  const [completas, setCompletas] = useState(() => new Set());
  // La fila de ese mismo cuadre por DetalleId: el resumen de la línea muestra lo que Avance de
  // Pedidos (en bodega + cargado al cliente), no solo lo que sigue en bodega (usuario, 4 dic 2026).
  const [cuadre, setCuadre] = useState(() => new Map());
  const [detalleSel, setDetalleSel] = useState(null);

  const [clases, setClases] = useState([]);
  const [procesos, setProcesos] = useState([]);
  const [tallas, setTallas] = useState([]);
  const [presentaciones, setPresentaciones] = useState([]);
  const [empaques, setEmpaques] = useState([]);
  const [fincas, setFincas] = useState([]);
  const [piscinas, setPiscinas] = useState([]);
  const [bodegas, setBodegas] = useState([]);
  const [origenes, setOrigenes] = useState([]);
  const [congelaciones, setCongelaciones] = useState([]);

  const [resumen, setResumen] = useState(null);
  const [capturas, setCapturas] = useState([]);
  const [form, setForm] = useState(FORM_VACIO);
  const [guardando, setGuardando] = useState(false);
  const [loading, setLoading] = useState(true);
  const [widths, startResize] = useColWidths("etiquetado", COL_DEFAULTS);
  const [orden, alternarOrden] = useOrden();
  // "Impresión" ordena por cuántas etiquetas llevan impresas, que es lo que separa una captura
  // pendiente de una lista — no por el texto de la píldora.
  const capturasOrdenadas = ordenarFilas(capturas, orden, {
    fecha: c => c.FechaProduccion, lote: c => c.Lote, area: c => c.NombreBodega || c.NombreArea,
    origen: c => c.DescripcionOrigen, congelacion: c => c.DescripcionCongelacion,
    masters: c => c.CantidadMaster, impresion: c => c.Impresas,
  });

  useEffect(() => {
    setLoading(true);
    Promise.all([
      fetch("/api/pedidos", { headers: authHeader() }).then(r => r.json()),
      fetch("/api/clase", { headers: authHeader() }).then(r => r.json()),
      fetch("/api/procesos", { headers: authHeader() }).then(r => r.json()),
      fetch("/api/tallas", { headers: authHeader() }).then(r => r.json()),
      fetch("/api/presentacion", { headers: authHeader() }).then(r => r.json()),
      fetch("/api/empaques", { headers: authHeader() }).then(r => r.json()),
      fetch("/api/finca", { headers: authHeader() }).then(r => r.json()),
      fetch("/api/bodegas", { headers: authHeader() }).then(r => r.json()),
      fetch("/api/origen", { headers: authHeader() }).then(r => r.json()),
      fetch("/api/unidades-congelacion", { headers: authHeader() }).then(r => r.json()),
    ]).then(([ped, cl, pc, ta, pr, em, fi, bo, or, co]) => {
      if (Array.isArray(ped)) setPedidos(ped);
      if (Array.isArray(cl)) setClases(cl);
      if (Array.isArray(pc)) setProcesos(pc);
      if (Array.isArray(ta)) setTallas(ta);
      if (Array.isArray(pr)) setPresentaciones(pr);
      if (Array.isArray(em)) setEmpaques(em);
      if (Array.isArray(fi)) setFincas(fi.filter(f => f.Activo));
      if (Array.isArray(bo)) setBodegas(bo.filter(b => b.Activo && b.LlevaPiso));
      if (Array.isArray(or)) setOrigenes(or.filter(o => o.Activo));
      if (Array.isArray(co)) setCongelaciones(co.filter(c => c.Activo));
    }).finally(() => setLoading(false));
  }, []);

  // Piscinas filtradas por la Finca elegida en el formulario — se limpia la Piscina seleccionada
  // cada vez que cambia la Finca para no dejar una combinación inconsistente.
  useEffect(() => {
    if (!form.Finca) { setPiscinas([]); return; }
    fetch(`/api/piscina?finca=${encodeURIComponent(form.Finca)}`, { headers: authHeader() })
      .then(r => r.json()).then(d => { if (Array.isArray(d)) setPiscinas(d.filter(p => p.Activo)); });
  }, [form.Finca]);

  const descClase = c => clases.find(x => x.Clase === c)?.Descripcion || c;
  const descProcesoDeClase = c => {
    const proceso = clases.find(x => x.Clase === c)?.Proceso;
    return procesos.find(x => x.Proceso === Number(proceso))?.Descripcion || proceso || c;
  };
  const descTalla = t => tallas.find(x => String(x.Codigo) === String(t))?.Descripcion || t;
  const descPresentacion = p => presentaciones.find(x => x.Codigo === p)?.Descripcion || p;
  const descEmpaque = e => empaques.find(x => x.Codigo === e)?.Descripcion || e;

  const seleccionarPedido = async (p) => {
    setPedidoSel(p);
    // El filtro es de las líneas del pedido abierto: al cambiar de pedido no tiene sentido
    // arrastrarlo, dejaría la lista nueva recortada sin que se note por qué.
    setBusquedaLinea("");
    setDetalleSel(null);
    setResumen(null);
    setCapturas([]);
    setCompletas(new Set());
    setCuadre(new Map());
    const res = await fetch(`/api/detalle-pedido?pedido=${encodeURIComponent(p.CodigoPedido)}`, { headers: authHeader() });
    const data = await res.json();
    if (Array.isArray(data)) setDetalles(data);
    cargarCompletas(p.CodigoPedido);
  };

  // Sin cuadre (falla de red o pedido general) simplemente no se pinta nada.
  const cargarCompletas = async (codigo) => {
    try {
      const r = await fetch(`/api/detalle-pedido/cuadre?pedido=${encodeURIComponent(codigo)}`, { headers: authHeader() });
      const filas = await r.json();
      if (!Array.isArray(filas)) return;
      setCompletas(new Set(filas.filter(f => f.ObjetivoMaster !== null && f.FaltanMaster === 0).map(f => f.DetalleId)));
      setCuadre(new Map(filas.map(f => [f.DetalleId, f])));
    } catch { /* sin color */ }
  };

  const cargarLinea = useCallback(async (detalleId) => {
    const [rResumen, rCapturas] = await Promise.all([
      fetch(`/api/orden-etiquetado/resumen/${detalleId}`, { headers: authHeader() }),
      fetch(`/api/orden-etiquetado?detalle=${detalleId}`, { headers: authHeader() }),
    ]);
    setResumen(await rResumen.json());
    const dataCapturas = await rCapturas.json();
    if (Array.isArray(dataCapturas)) setCapturas(dataCapturas);
  }, []);

  const [editando, setEditando] = useState(null); // OrdenId de la captura en edición, o null = captura nueva

  const seleccionarLinea = (d) => {
    setDetalleSel(d);
    if (pedidoSel) cargarCompletas(pedidoSel.CodigoPedido); // lo escaneado cambia mientras se trabaja
    setForm(FORM_VACIO);
    setEditando(null);
    cargarLinea(d.DetalleId);
  };

  const set = f => e => setForm(p => ({ ...p, [f]: e.target.value }));

  const handleEditar = (captura) => {
    setEditando(captura.OrdenId);
    setForm({
      Finca: captura.CodigoFinca,
      PiscinaId: String(captura.PiscinaId),
      Ciclo: captura.Ciclo,
      BodegaCodigo: captura.BodegaCodigo || "",
      FechaProduccion: captura.FechaProduccion?.slice(0, 10),
      Color: captura.Color || "SC",
      Origen: captura.Origen,
      Congelacion: captura.Congelacion,
      CantidadMaster: captura.CantidadMaster,
    });
  };

  const cancelarEdicion = () => { setEditando(null); setForm(FORM_VACIO); };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!detalleSel) return;
    setGuardando(true);
    try {
      // Finca solo se usa para filtrar Piscina en el formulario, no viaja al backend
      const { PiscinaId, Ciclo, BodegaCodigo, FechaProduccion, Color, Origen, Congelacion, CantidadMaster } = form;
      const datos = { PiscinaId, Ciclo, BodegaCodigo, FechaProduccion, Color, Origen, Congelacion, CantidadMaster };
      const res = editando
        ? await fetch(`/api/orden-etiquetado/${editando}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json", ...authHeader() },
            body: JSON.stringify(datos),
          })
        : await fetch("/api/orden-etiquetado", {
            method: "POST",
            headers: { "Content-Type": "application/json", ...authHeader() },
            body: JSON.stringify({ ...datos, DetalleId: detalleSel.DetalleId }),
          });
      if (res.ok) {
        if (editando) {
          cancelarEdicion();
        } else {
          setForm(FORM_VACIO);
        }
        cargarLinea(detalleSel.DetalleId);
      } else {
        const err = await res.json();
        alert("Error: " + err.error);
      }
    } finally { setGuardando(false); }
  };

  const handleEliminar = async (captura) => {
    if (!confirm("¿Eliminar esta captura? Esta acción no se puede deshacer.")) return;
    await fetch(`/api/orden-etiquetado/${captura.OrdenId}`, { method: "DELETE", headers: authHeader() });
    if (editando === captura.OrdenId) cancelarEdicion();
    cargarLinea(detalleSel.DetalleId);
  };

  const piscinaSel = piscinas.find(p => String(p.PiscinaId) === String(form.PiscinaId));
  // Fincas proveedoras externas y piscinas genéricas (sifones, "00-E00") no manejan ciclo — ver
  // piscinaRequiereCiclo. Antes de elegir Finca se asume requerido (por defecto más restrictivo).
  const requiereCiclo = form.Finca ? piscinaRequiereCiclo(piscinaSel?.Nombre, form.Finca) : true;
  // Con etiquetas activas impresas, el lote (finca/piscina + ciclo) y la fecha de producción quedan
  // fijos: el backend lo rechaza igual (PUT /orden-etiquetado/:id, 27 nov 2026). Aquí se muestran
  // bloqueados para que no parezca un error al guardar. Lo demás sí se edita.
  const capturaEditada = editando ? capturas.find(c => c.OrdenId === editando) : null;
  const impresasEdicion = capturaEditada?.Impresas || 0;
  const loteFijo = impresasEdicion > 0;
  const lotePreview = piscinaSel && (!requiereCiclo || form.Ciclo)
    ? componerCodigoLote(piscinaSel.Nombre, form.FechaProduccion, requiereCiclo ? form.Ciclo : "")
    : null;

  // Por número o por nombre: el operador busca el pedido por cliente, y la lista ya pasa de 20.
  const qPedido = busquedaPedido.trim().toLowerCase();
  const pedidosFiltrados = pedidos.filter(p => p.Estatus === "Proceso" && (!qPedido ||
    String(p.CodigoPedido).toLowerCase().includes(qPedido) || String(p.Descripcion ?? "").toLowerCase().includes(qPedido)));

  // Un pedido general de tienda trae decenas de líneas (1205070 pasó de 2 a 18 en un día), y en esta
  // pantalla se busca UNA para capturar. Se filtra por lo mismo que se ve en la fila —proceso, talla
  // y presentación ya traducidos— y no por los códigos crudos, que aquí nunca se muestran.
  const qLinea = busquedaLinea.trim().toLowerCase();
  const detallesFiltrados = qLinea
    ? detalles.filter(d => `${descProcesoDeClase(d.Clase)} ${descTalla(d.Talla)} ${descPresentacion(d.Presentacion)}`.toLowerCase().includes(qLinea))
    : detalles;

  if (loading) return (
    <div className="flex justify-center py-16"><div className="w-8 h-8 border-4 border-blue-600 border-t-transparent rounded-full animate-spin" /></div>
  );

  return (
    <div className="flex flex-col lg:flex-row gap-4">
      {/* Columna 1: Pedidos */}
      <div className="w-full lg:w-64 shrink-0">
        <h3 className="text-sm font-medium text-gray-600 mb-3">Pedidos</h3>
        {/* El buscador va dentro de la tarjeta y fuera del área que hace scroll, igual que el de líneas. */}
        <div className="bg-white rounded-xl shadow max-h-[70vh] flex flex-col">
          <div className="p-2 border-b border-gray-100 shrink-0">
            <input type="text" placeholder="Buscar pedido o cliente…" value={busquedaPedido} onChange={e => setBusquedaPedido(e.target.value)}
              className="w-full border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400" />
          </div>
          <div className="overflow-y-auto">
          {pedidosFiltrados.map(p => (
            <button key={p.CodigoPedido} onClick={() => seleccionarPedido(p)}
              className={`w-full text-left px-3 py-2.5 border-b border-gray-100 transition ${pedidoSel?.CodigoPedido === p.CodigoPedido ? "bg-blue-50" : "hover:bg-gray-50"}`}>
              {/* El nombre arriba y el número abajo: en esta pantalla el operador busca el pedido
                  por cliente, no por código. La insignia GENERAL baja junto al código para que el
                  nombre pueda usar todo el ancho — es el que se recorta cuando es largo. */}
              <div className="text-sm font-semibold text-gray-800 truncate" title={p.Descripcion}>{p.Descripcion}</div>
              <div className="font-mono text-xs text-gray-500">
                {p.CodigoPedido}
                {p.EsGeneral && (
                  <span className="ml-2 inline-block px-1.5 py-0.5 rounded text-[10px] font-sans font-semibold bg-amber-100 text-amber-700 align-middle">
                    GENERAL
                  </span>
                )}
              </div>
            </button>
          ))}
          {pedidosFiltrados.length === 0 && (
            <div className="px-3 py-8 text-center text-gray-400 text-sm">
              {qPedido ? `Ningún pedido coincide con “${busquedaPedido}”` : "Sin pedidos"}
            </div>
          )}
          </div>
        </div>
      </div>

      {/* Columna 2: Líneas del pedido */}
      <div className="w-full lg:w-72 shrink-0">
        <h3 className="text-sm font-medium text-gray-600 mb-3">
          Líneas {pedidoSel ? <span className="font-mono font-bold text-gray-800">— {pedidoSel.CodigoPedido}</span> : ""}
        </h3>
        {!pedidoSel ? (
          <div className="bg-white rounded-xl shadow px-4 py-8 text-center text-gray-400 text-sm">Seleccione un pedido</div>
        ) : (
          // El buscador va DENTRO de la tarjeta y fuera del área que hace scroll: con 18 líneas la
          // lista se desplaza, y un buscador que se va con ella obliga a subir cada vez que se
          // quiere corregir lo escrito.
          <div className="bg-white rounded-xl shadow max-h-[70vh] flex flex-col">
            <div className="p-2 border-b border-gray-100 shrink-0">
              <input type="text" placeholder="Buscar línea…" value={busquedaLinea} onChange={e => setBusquedaLinea(e.target.value)}
                className="w-full border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400" />
            </div>
            <div className="overflow-y-auto">
              {detallesFiltrados.map(d => (
                <button key={d.DetalleId} onClick={() => seleccionarLinea(d)}
                  title={completas.has(d.DetalleId) ? "Línea al 100 % (en bodega + cargado)" : undefined}
                  className={`w-full text-left px-3 py-2.5 border-b border-gray-100 transition ${
                    completas.has(d.DetalleId)
                      // Verde claro con un borde delgado verde alrededor de toda la celda.
                      ? `ring-1 ring-inset ring-green-500 ${detalleSel?.DetalleId === d.DetalleId ? "bg-green-100 ring-2 ring-blue-400" : "bg-green-50 hover:bg-green-100"}`
                      : (detalleSel?.DetalleId === d.DetalleId ? "bg-blue-50" : "hover:bg-gray-50")}`}>
                  {/* La anulada sigue en la lista para poder ver sus capturas viejas; el backend ya no
                      deja capturar ni imprimir contra ella. */}
                  <div className={`text-sm font-semibold flex items-center gap-1.5 ${d.Anulada ? "text-gray-400" : "text-gray-800"}`}>
                    <span className={d.Anulada ? "line-through" : ""}>{descProcesoDeClase(d.Clase)} · {descTalla(d.Talla)}</span>
                    {d.Anulada && <span className="shrink-0 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-red-100 text-red-700" title={d.MotivoAnulacion || undefined}>Anulada</span>}
                  </div>
                  {/* En un pedido general (y en el granel) CantidadCajas es el centinela 1, no una cantidad
                      pedida. Se muestra en master, como se captura la proforma (27 nov 2026). */}
                  <div className="text-xs text-gray-500">
                    {descPresentacion(d.Presentacion)}{pedidoSel?.EsGeneral || d.EsGranel ? "" : (() => {
                      const cxm = Number(presentaciones.find(x => x.Codigo === d.Presentacion)?.CajasXMaster);
                      if (!cxm) return ` — ${d.CantidadCajas} cajas`;
                      const m = Math.round((Number(d.CantidadCajas) / cxm) * 100) / 100;
                      return ` — ${Number.isInteger(m) ? fmtEntero(m) : fmtNum(m)} master`;
                    })()}
                  </div>
                </button>
              ))}
              {detalles.length === 0 && <div className="px-3 py-8 text-center text-gray-400 text-sm">Sin líneas en este pedido</div>}
              {detalles.length > 0 && detallesFiltrados.length === 0 && (
                <div className="px-3 py-8 text-center text-gray-400 text-sm">Ninguna línea coincide con “{busquedaLinea}”</div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Columna 3: Captura + histórico */}
      <div className="flex-1 min-w-0">
        {!detalleSel ? (
          <div className="bg-white rounded-xl shadow px-4 py-8 text-center text-gray-400 text-sm">Seleccione una línea del pedido para capturar</div>
        ) : (
          <>
            {/* Resumen de la línea */}
            <div className="bg-white rounded-xl shadow px-4 py-4 mb-4">
              <div className="text-sm text-gray-500 mb-1">
                {descClase(detalleSel.Clase)} · {descTalla(detalleSel.Talla)} · {descPresentacion(detalleSel.Presentacion)}
              </div>
              <div className="text-xs text-gray-400 mb-3">
                Master: {descEmpaque(detalleSel.EmpaqueMaster)}{detalleSel.EmpaqueAccesorio ? ` · Caja: ${descEmpaque(detalleSel.EmpaqueAccesorio)}` : ""}
              </div>
              {resumen && resumen.Objetivo == null && (
                // Pedido general: no hay objetivo, así que no hay porcentaje, pendiente ni barra que
                // mostrar — solo lo que se acumula. Ver project_pedido_general_design.
                <div className="flex items-center gap-4 text-sm">
                  <span className="inline-block px-2 py-0.5 rounded-full text-xs font-semibold bg-amber-100 text-amber-700">
                    Almacenaje
                  </span>
                  <span><span className="font-semibold text-gray-800">{resumen.Acumulado}</span> <span className="text-gray-400">declarados</span></span>
                  <span title="Master escaneados que siguen en bodega; lo que ya salió no cuenta"><span className="font-semibold text-blue-700">{resumen.EnBodega}</span> <span className="text-gray-400">en bodega</span></span>
                  <span className="text-xs text-gray-400 italic">sin cantidad planificada</span>
                </div>
              )}
              {resumen && resumen.Objetivo != null && (() => {
                // Mismo cálculo que la pestaña Avance de Pedidos (GET /cuadre, 4 dic 2026): avance =
                // en bodega + cargado al cliente (remisión borrador o confirmada), así lo despachado
                // sigue contando como producido. Los traslados internos no cuentan. Es solo
                // visualización: el candado que bloquea declarar de más compara lo escaneado en las otras
                // capturas, contando lo despachado (ver calcularResumen en ordenEtiquetado.ts). Si el
                // cuadre aún no llega, se ve solo lo de bodega, como antes.
                const fila = cuadre.get(detalleSel.DetalleId);
                const objetivo = fila?.ObjetivoMaster ?? resumen.Objetivo;
                const enBodega = fila ? fila.EnBodegaMaster : resumen.EnBodega;
                const cargado = fila ? fila.CargadoMaster : 0;
                const pendienteEscaneado = objetivo - enBodega - cargado;
                const pct = (enBodega + cargado) / Math.max(1, objetivo);
                // Desde el 85 % la barra va en verde con el aviso de que la línea está por completarse,
                // el mismo umbral que la pestaña Avance de Pedidos (UMBRAL_AVISO_AVANCE).
                const aviso = pct >= AVISO_AVANCE;
                const colorBarra = aviso ? "bg-green-500" : pct >= 0.5 ? "bg-yellow-400" : "bg-red-500";
                const pctTexto = (pct * 100).toLocaleString("es-GT", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
                return (
                  <>
                    <div className="flex items-center gap-4 text-sm">
                      <span><span className="font-semibold text-gray-800">{objetivo}</span> <span className="text-gray-400">pedido</span></span>
                      <span title="Master escaneados que siguen en bodega"><span className="font-semibold text-blue-700">{enBodega}</span> <span className="text-gray-400">en bodega</span></span>
                      <span title="Master ya cargados al cliente (remisión en borrador o confirmada)"><span className="font-semibold text-indigo-600">{cargado}</span> <span className="text-gray-400">cargados</span></span>
                      <span title="Pedido − en bodega − cargados"><span className={`font-semibold ${pendienteEscaneado <= 0 ? "text-green-600" : "text-orange-600"}`}>{Math.max(0, pendienteEscaneado)}</span> <span className="text-gray-400">faltan</span></span>
                      <div className="flex-1 h-2 bg-gray-100 rounded-full overflow-hidden">
                        <div className={`h-full transition-colors ${colorBarra}`} style={{ width: `${Math.min(100, pct * 100)}%` }} />
                      </div>
                      <span className={`font-bold tabular-nums ${aviso ? "text-green-700" : "text-gray-700"}`}>{pctTexto} %</span>
                    </div>
                    {aviso && (
                      <div className="mt-3 rounded-lg bg-green-100 border border-green-300 px-3 py-2 text-sm font-semibold text-green-800">
                        {pendienteEscaneado <= 0
                          ? "Esta línea ya está completa (en bodega + cargado)."
                          : `Esta línea ya lleva el ${pctTexto} %: está por llegar a su totalidad. Faltan ${pendienteEscaneado} master.`}
                      </div>
                    )}
                  </>
                );
              })()}
            </div>

            {/* Formulario de captura */}
            {(editando ? puedeEditar : puedeCrear) && (
            <form onSubmit={handleSubmit} className="bg-white rounded-xl shadow px-4 py-4 mb-4 space-y-3">
              <h4 className="text-sm font-semibold text-gray-700">{editando ? "Editar captura" : "Nueva captura"}</h4>
              {loteFijo && (
                <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                  Esta captura ya tiene <b>{impresasEdicion}</b> etiqueta{impresasEdicion === 1 ? "" : "s"} impresa{impresasEdicion === 1 ? "" : "s"}:
                  el lote y la fecha de producción no se pueden cambiar. Para corregir el lote,
                  anule las etiquetas que aún no entran a bodega y haga una captura nueva.
                </div>
              )}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-gray-500 mb-1">Finca *</label>
                  <select required value={form.Finca} disabled={loteFijo}
                    onChange={e => {
                      const necesitaCiclo = piscinaRequiereCiclo(undefined, e.target.value);
                      setForm(p => ({ ...p, Finca: e.target.value, PiscinaId: "", Ciclo: necesitaCiclo ? p.Ciclo : "" }));
                    }}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400 disabled:bg-gray-100 disabled:text-gray-500 disabled:cursor-not-allowed">
                    <option value="">Seleccione...</option>
                    {fincas.map(f => <option key={f.Codigo} value={f.Codigo}>{f.Descripcion}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-500 mb-1">Piscina *</label>
                  <select required disabled={!form.Finca || loteFijo} value={form.PiscinaId}
                    onChange={e => {
                      const nueva = piscinas.find(p => String(p.PiscinaId) === String(e.target.value));
                      const necesitaCiclo = nueva ? piscinaRequiereCiclo(nueva.Nombre, nueva.CodigoFinca) : true;
                      setForm(p => ({ ...p, PiscinaId: e.target.value, Ciclo: necesitaCiclo ? p.Ciclo : "" }));
                    }}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400 disabled:bg-gray-100">
                    <option value="">{form.Finca ? "Seleccione..." : "Elija una finca primero"}</option>
                    {piscinas.map(p => <option key={p.PiscinaId} value={p.PiscinaId}>{p.Nombre}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-500 mb-1">Ciclo{requiereCiclo ? " *" : ""}</label>
                  <input required={requiereCiclo} disabled={!requiereCiclo || loteFijo} value={form.Ciclo} onChange={set("Ciclo")}
                    placeholder={requiereCiclo ? "ej. 8" : "No aplica"}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400 disabled:bg-gray-100" />
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-500 mb-1">Área *</label>
                  <select required value={form.BodegaCodigo} onChange={set("BodegaCodigo")}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400 disabled:bg-gray-100 disabled:text-gray-500 disabled:cursor-not-allowed">
                    <option value="">Seleccione...</option>
                    {bodegas.map(b => <option key={b.Codigo} value={b.Codigo}>{b.Nombre}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-500 mb-1">Fecha Producción *</label>
                  <input required type="date" value={form.FechaProduccion} onChange={set("FechaProduccion")} disabled={loteFijo}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400 disabled:bg-gray-100 disabled:text-gray-500 disabled:cursor-not-allowed" />
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-500 mb-1">Color</label>
                  <input value={form.Color} onChange={set("Color")} placeholder="ej. sc"
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400 disabled:bg-gray-100 disabled:text-gray-500 disabled:cursor-not-allowed" />
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-500 mb-1">Origen *</label>
                  <select required value={form.Origen} onChange={set("Origen")}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400 disabled:bg-gray-100 disabled:text-gray-500 disabled:cursor-not-allowed">
                    <option value="">Seleccione...</option>
                    {origenes.map(o => <option key={o.Codigo} value={o.Codigo}>{o.Descripcion}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-500 mb-1">Congelación *</label>
                  <select required value={form.Congelacion} onChange={set("Congelacion")}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400 disabled:bg-gray-100 disabled:text-gray-500 disabled:cursor-not-allowed">
                    <option value="">Seleccione...</option>
                    {congelaciones.map(c => <option key={c.Codigo} value={c.Codigo}>{c.Descripcion}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-500 mb-1">Lote</label>
                  <div className={`w-full border rounded-lg px-3 py-2 text-sm font-mono ${lotePreview ? "border-blue-300 bg-blue-50 text-blue-800 font-semibold" : "border-gray-200 bg-gray-50 text-gray-400"}`}>
                    {lotePreview || "Complete piscina, ciclo y fecha"}
                  </div>
                </div>
                <div className="col-span-2">
                  <label className="block text-xs font-medium text-gray-500 mb-1">Cantidad Master a trabajar *</label>
                  <input required type="number" min="1" step="1" value={form.CantidadMaster} onChange={set("CantidadMaster")}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400" />
                </div>
              </div>
              <div className="flex justify-end items-center gap-3 pt-1">
                {editando && (
                  <button type="button" onClick={cancelarEdicion} className="text-sm text-gray-500 hover:text-gray-700 transition">
                    Cancelar edición
                  </button>
                )}
                <button type="submit" disabled={guardando}
                  className="px-5 py-2 text-sm bg-blue-600 text-white font-semibold rounded-lg hover:bg-blue-700 transition disabled:opacity-50">
                  {guardando ? "Guardando..." : editando ? "Guardar cambios" : "Guardar captura"}
                </button>
              </div>
            </form>
            )}

            {/* Histórico de capturas de esta línea */}
            <div className="bg-white rounded-xl shadow overflow-x-auto">
              <table className="w-full text-sm table-fixed">
                <Colgroup columns={COLS} widths={widths} />
                <thead>
                  <tr className="bg-gray-100 text-gray-600 uppercase text-xs tracking-wider">
                    <Th width={widths.fecha} onResizeStart={startResize("fecha")} sortKey="fecha" orden={orden} onOrdenar={alternarOrden} className="px-4 py-3 text-left whitespace-nowrap">Fecha</Th>
                    <Th width={widths.lote} onResizeStart={startResize("lote")} sortKey="lote" orden={orden} onOrdenar={alternarOrden} className="px-4 py-3 text-left whitespace-nowrap">Lote</Th>
                    <Th width={widths.area} onResizeStart={startResize("area")} sortKey="area" orden={orden} onOrdenar={alternarOrden} className="px-4 py-3 text-left whitespace-nowrap">Área</Th>
                    <Th width={widths.origen} onResizeStart={startResize("origen")} sortKey="origen" orden={orden} onOrdenar={alternarOrden} className="px-4 py-3 text-left whitespace-nowrap">Origen</Th>
                    <Th width={widths.congelacion} onResizeStart={startResize("congelacion")} sortKey="congelacion" orden={orden} onOrdenar={alternarOrden} className="px-4 py-3 text-left whitespace-nowrap">Congelación</Th>
                    <Th width={widths.masters} onResizeStart={startResize("masters")} sortKey="masters" orden={orden} onOrdenar={alternarOrden} className="px-4 py-3 text-right whitespace-nowrap">Masters</Th>
                    <Th width={widths.impresion} onResizeStart={startResize("impresion")} sortKey="impresion" orden={orden} onOrdenar={alternarOrden} className="px-4 py-3 text-center whitespace-nowrap">Impresión</Th>
                    <Th width={widths.acciones} onResizeStart={startResize("acciones")} className="px-4 py-3 text-center whitespace-nowrap">Acciones</Th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {capturasOrdenadas.map(c => (
                    <tr key={c.OrdenId} className={`hover:bg-gray-50 transition ${c.Estatus === "Cancelada" ? "opacity-50" : ""}`}>
                      <td className="px-4 py-3 whitespace-nowrap">{c.FechaProduccion?.slice(0, 10)}</td>
                      <td className="px-4 py-3 font-mono text-gray-700 whitespace-nowrap">{c.Lote}</td>
                      <td className="px-4 py-3 whitespace-nowrap">{c.NombreBodega || c.NombreArea || <span className="text-gray-400 italic">Sin área</span>}</td>
                      <td className="px-4 py-3 whitespace-nowrap">{c.DescripcionOrigen}</td>
                      <td className="px-4 py-3 whitespace-nowrap">{c.DescripcionCongelacion}</td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">{c.CantidadMaster}</td>
                      <td className="px-4 py-3 text-center whitespace-nowrap">
                        {c.Impresas >= c.CantidadMaster ? (
                          <span className="inline-block px-2 py-0.5 rounded-full text-xs font-semibold bg-green-100 text-green-700">
                            Impresas ({c.Impresas}/{c.CantidadMaster})
                          </span>
                        ) : c.Impresas > 0 ? (
                          <span className="inline-block px-2 py-0.5 rounded-full text-xs font-semibold bg-orange-100 text-orange-700">
                            Parcial ({c.Impresas}/{c.CantidadMaster})
                          </span>
                        ) : (
                          <span className="inline-block px-2 py-0.5 rounded-full text-xs font-semibold bg-gray-100 text-gray-500">
                            Sin imprimir
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-center whitespace-nowrap">
                        <div className="flex justify-center gap-2">
                          {puedeEditar && (
                            <button onClick={() => handleEditar(c)} className="text-blue-600 hover:text-blue-800 text-xs font-medium px-2 py-1 rounded hover:bg-blue-50 transition">Editar</button>
                          )}
                          {puedeEliminar && (
                            <button onClick={() => handleEliminar(c)} className="text-red-500 hover:text-red-700 text-xs font-medium px-2 py-1 rounded hover:bg-red-50 transition">Eliminar</button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                  {capturas.length === 0 && (
                    <tr><td colSpan={8} className="px-4 py-8 text-center text-gray-400">Sin capturas para esta línea</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
