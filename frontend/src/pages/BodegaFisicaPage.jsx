import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { authHeader, usePuede, useAuth } from "../context/AuthContext.jsx";
import AvisoModal from "../components/AvisoModal.jsx";
import { useAviso } from "../hooks/useAviso.js";
import { fmtFechaHora } from "../utils/fecha.js";
import { fmtEntero } from "../utils/numero.js";
import {
  EstacionConteo, PanelInventario, PadronRack, EnConteoLista, DiferenciasModal, CierreModal, BarraSinInventario,
} from "../components/inventario/InventarioFisico.jsx";
import { useInventario, useEstacionConteo, descargarReporte, iniciarInventario } from "../components/inventario/inventarioApi.js";

const API = "/api/bodega-fisica";

// Cada cuántos ms se refresca el mapa/pendientes/kardex en segundo plano. El candado real contra
// conflictos es el UNIQUE en la BD (el servidor revalida al confirmar) — esto solo mantiene la
// pantalla razonablemente fresca cuando hay varias estaciones trabajando.
const POLL_MS = 20000;

const CUADRE_BADGE = {
  Completo:   "bg-green-100 text-green-700",
  Incompleto: "bg-orange-100 text-orange-700",
  Sobrante:   "bg-red-100 text-red-700",
};

const TIPO_MOV_BADGE = {
  INGRESO:      "bg-green-100 text-green-700",
  DESUBICACION: "bg-orange-100 text-orange-700",
  SALIDA:       "bg-blue-100 text-blue-700",
  RETIRO:       "bg-red-100 text-red-700",
};

// Delega en el helper compartido: los DATETIME del backend traen hora de Guatemala con una "Z"
// mentirosa, y `new Date(iso)` les restaba 6 horas más (ver utils/fecha.js).
const fmtFecha = fmtFechaHora;
const fmtKg = (n) => Number(n || 0).toLocaleString("es-GT", { maximumFractionDigits: 1 });

async function leerJSON(res) {
  try { return await res.json(); } catch { return {}; }
}

// Días sin moverse de un polín sin posición (abierto o cerrado): gris hoy, ámbar 1+, naranja 3+, rojo 7+.
function ChipDias({ dias, ultimo }) {
  return (
    <span title={ultimo ? `Último cambio: ${fmtFecha(ultimo)}` : undefined}
      className={`ml-auto text-[10px] font-bold px-1.5 py-0.5 rounded-full shrink-0 ${
        dias == null ? "bg-gray-100 text-gray-500"
          : dias >= 7 ? "bg-red-100 text-red-700"
          : dias >= 3 ? "bg-orange-100 text-orange-700"
          : dias >= 1 ? "bg-amber-100 text-amber-700"
          : "bg-gray-100 text-gray-500"}`}>
      {dias == null ? "sin fecha" : dias === 0 ? "hoy" : `${dias} día${dias === 1 ? "" : "s"}`}
    </span>
  );
}

function IconCandado({ className = "w-3.5 h-3.5" }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
      <path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z" />
    </svg>
  );
}

// Estado derivado de una posición: la BD solo almacena Bloqueada; Ocupada = hay pallet apuntándola.
function estadoDe(pos) {
  if (!pos) return "libre";
  if (pos.Bloqueada) return "bloqueada";
  if (pos.PalletId != null) return "ocupada";
  return "libre";
}

// "Rack 7" → "R07" para los botones; cualquier otro nombre se deja tal cual.
function nombreCorto(nombre) {
  const m = /^rack\s*(\d+)$/i.exec(nombre ?? "");
  return m ? `R${m[1].padStart(2, "0")}` : nombre;
}

// ── Botón de un rack en la vista general: nombre y ocupación (o libres, al ubicar). Sin mini-plano
// de posiciones: el usuario lo quitó por ocupar espacio (14 dic 2026); el detalle está en el rack. ──
function BotonRack({ rack, posPorClave, activo, ubicando, coincide, progreso, onClick }) {
  // Modo Contar: el botón muestra el avance del inventario en ese rack (morado = contado).
  if (progreso !== undefined) {
    const total = progreso?.Total ?? 0;
    const hechos = progreso?.Contado ?? 0;
    const pctInv = total ? (hechos / total) * 100 : 0;
    return (
      <button onClick={onClick}
        aria-label={`${rack.Nombre}: ${hechos} de ${total} polines contados${progreso?.Vaciado ? ", vaciado" : ""}`}
        title={total ? `${hechos} contados · ${progreso.SinContar} sin contar · ${progreso.EnConteo} en conteo · ${progreso.PorLocalizar} por localizar` : "Sin polines del inventario"}
        className={`relative overflow-hidden min-h-[52px] rounded-xl border-2 px-2 py-1.5 flex flex-col items-center justify-center gap-1 transition bg-white ${
          progreso?.PorLocalizar ? "border-red-400" : "border-violet-200 hover:border-violet-500"} ${total ? "" : "opacity-50"} ${activo ? "outline outline-[3px] outline-offset-2 outline-slate-900" : ""}`}>
        <span className="absolute inset-y-0 left-0 bg-violet-200" style={{ width: `${pctInv}%` }} aria-hidden="true" />
        {progreso?.Vaciado && <span className="absolute top-0.5 right-1 text-[10px] font-black text-slate-800" title="Rack marcado vacío">✓</span>}
        <span className="relative text-sm font-extrabold text-slate-900 leading-none">{nombreCorto(rack.Nombre)}</span>
        <span className="relative text-[11px] font-semibold text-slate-700 tabular-nums leading-none">{total ? `${hechos}/${total}` : "—"}</span>
      </button>
    );
  }
  let ocupadas = 0, libres = 0;
  for (let n = 1; n <= rack.Niveles; n++) {
    for (let p = 1; p <= rack.PosicionesPorNivel; p++) {
      const estado = estadoDe(posPorClave.get(`${rack.RackId}-${n}-${p}`));
      if (estado === "ocupada") ocupadas++;
      if (estado === "libre") libres++;
    }
  }
  const total = rack.Niveles * rack.PosicionesPorNivel;
  const bloqueadas = total - ocupadas - libres;
  // Lo que no está libre ya no recibe polín: ocupado o bloqueado, cuenta como lleno.
  const usadas = ocupadas + bloqueadas;
  const pct = (n) => `${total ? (n / total) * 100 : 0}%`;
  // Ubicando un polín, el rack que no tiene dónde recibirlo se apaga: así se ve de un vistazo a qué
  // racks vale la pena ir.
  const tono = ubicando
    ? (libres > 0 ? "bg-white border-green-600 hover:border-green-700" : "bg-white border-slate-200 opacity-50")
    : "bg-white border-slate-200 hover:border-blue-400";
  // Con el buscador activo (coincide = número de polines, o 0): los racks con el producto se marcan en
  // ámbar con su cuenta; los demás se apagan. Ámbar porque verde = lleno, azul = ocupado, rojo = bloqueo.
  const busca = coincide != null && !ubicando;
  const marcaBusqueda = busca ? (coincide > 0 ? "!border-amber-500 ring-[3px] ring-amber-200" : "opacity-35") : "";
  return (
    <button onClick={onClick}
      aria-label={`${rack.Nombre}: ${ocupadas} ocupadas, ${bloqueadas} bloqueadas, ${libres} libres de ${total}`}
      title={`${ocupadas} ocupadas · ${bloqueadas} bloqueadas · ${libres} libres`}
      className={`relative overflow-hidden min-h-[52px] rounded-xl border-2 px-2 py-1.5 flex flex-col items-center justify-center gap-1 transition ${tono} ${marcaBusqueda} ${activo ? "outline outline-[3px] outline-offset-2 outline-slate-900" : ""}`}>
      {/* Qué tan lleno está: el fondo se llena de verde de izquierda a derecha con lo ocupado MÁS lo
          bloqueado; rack lleno = botón todo verde (usuario, 14 dic 2026). */}
      <span className="absolute inset-y-0 left-0 bg-green-200" style={{ width: pct(usadas) }} aria-hidden="true" />
      {coincide > 0 && (
        <span className="absolute top-0.5 right-1 rounded-full bg-amber-600 text-white text-[10px] font-extrabold leading-4 px-1.5 tabular-nums"
          title={`${coincide} polín${coincide === 1 ? "" : "es"} con lo que buscas`}>{coincide}</span>
      )}
      <span className="relative text-sm font-extrabold text-slate-900 leading-none">{nombreCorto(rack.Nombre)}</span>
      <span className="relative text-[11px] font-semibold text-slate-700 tabular-nums leading-none">
        {ubicando ? `${libres} libre${libres === 1 ? "" : "s"}` : `${usadas}/${total}`}
      </span>
    </button>
  );
}

// ── Casilla de una posición dentro del rack: qué polín tiene, su producto principal, lote y masters. ──
// `busqueda`: null = sin buscador; si no, la línea del polín que coincide (o null si este no coincide).
function CasillaPosicion({ pos, contenido, seleccionada, consultada, ubicando, busqueda, onClick }) {
  const estado = estadoDe(pos);
  const corto = `N${pos.Nivel}-P${pos.Posicion}`;
  const marca = consultada ? " outline outline-[3px] outline-offset-2 outline-slate-900" : "";
  const base = "min-h-[118px] w-full rounded-xl border-2 p-2 flex flex-col items-start gap-0.5 text-left transition";

  if (seleccionada) {
    return (
      <button onClick={onClick} title={pos.Codigo} className={`${base} bg-white border-blue-700 ring-4 ring-blue-200 animate-pulse`}>
        <span className="text-[10px] font-semibold text-slate-600">{corto}</span>
        <span className="text-sm font-extrabold text-blue-800">Aquí</span>
        <span className="mt-auto text-[11px] font-bold px-1.5 py-0.5 rounded-md bg-blue-700 text-white">Elegida</span>
      </button>
    );
  }
  if (estado === "bloqueada") {
    return (
      <button onClick={onClick} title={`${pos.Codigo} · ${pos.MotivoBloqueo || "Bloqueada"}`}
        className={`${base} bg-red-50 border-red-400 text-red-800${marca}`}>
        <span className="text-[10px] font-semibold text-slate-600">{corto}</span>
        <IconCandado className="w-4 h-4 mt-1" />
        <span className="text-[11px] text-red-800 line-clamp-2 w-full">{pos.MotivoBloqueo || ""}</span>
        <span className="mt-auto text-[11px] font-bold px-1.5 py-0.5 rounded-md bg-red-700 text-white">Bloqueada</span>
      </button>
    );
  }
  if (estado === "libre") {
    return (
      <button onClick={onClick} title={pos.Codigo}
        className={`${base} ${ubicando ? "bg-green-50 border-green-500 hover:bg-green-100" : "bg-green-50 border-dashed border-green-400 hover:border-green-600"}${marca}`}>
        <span className="text-[10px] font-semibold text-slate-600">{corto}</span>
        <span className="text-xs font-bold text-green-800">{ubicando ? "Disponible" : "Libre"}</span>
      </button>
    );
  }
  const coincide = busqueda !== undefined && busqueda !== null && busqueda.linea != null;
  const apagada = busqueda !== undefined && busqueda !== null && !coincide;
  // Si coincide, se muestra la línea buscada aunque no sea la de más masters.
  const linea = coincide
    ? (contenido?.Lineas?.find(l => l.Clase === busqueda.linea.Clase && l.Lote === busqueda.linea.Lote) ?? busqueda.linea)
    : contenido?.Lineas?.[0];
  const extra = (contenido?.Lineas?.length ?? 0) - 1;
  const tonoCasilla = coincide
    ? "bg-amber-50 border-amber-500 ring-[3px] ring-amber-200 hover:bg-amber-100"
    : `bg-blue-50 border-blue-500 hover:bg-blue-100${apagada ? " opacity-30" : ""}`;
  return (
    <button onClick={onClick} title={`${pos.Codigo} · ${pos.PalletCodigo}`}
      className={`${base} ${tonoCasilla} text-slate-900${marca}`}>
      <span className="text-[10px] font-semibold text-slate-600">{corto}</span>
      <span className="font-mono text-sm font-extrabold leading-tight truncate w-full">{pos.PalletCodigo}</span>
      {linea ? (
        <>
          <span className={`text-[11px] font-semibold truncate w-full ${coincide ? "text-amber-900 font-extrabold" : ""}`} title={`${linea.Proceso ?? ""} ${linea.Talla ?? ""}`}>{linea.Clase} · {linea.Talla}</span>
          {linea.Cliente && <span className="text-[11px] font-semibold text-slate-700 truncate w-full" title={linea.Cliente}>{linea.Cliente}</span>}
          <span className="text-[11px] text-slate-600 font-mono truncate w-full" title={linea.Lote}>{linea.Lote}</span>
          {extra > 0 && <span className="text-[10px] font-semibold text-blue-800">+{extra} más</span>}
        </>
      ) : (
        <span className="text-[11px] text-slate-400">{contenido ? "Sin masters" : "…"}</span>
      )}
      {/* En pantallas angostas la casilla no da para "masters": se abrevia a "m". */}
      <span className={`mt-auto text-[11px] font-bold px-1.5 py-0.5 rounded-md text-white tabular-nums whitespace-nowrap ${coincide ? "bg-amber-600" : "bg-blue-700"}`}
        title={contenido ? `${contenido.Masters} masters` : undefined}>
        {contenido ? <>{contenido.Masters}<span className="2xl:hidden"> m</span><span className="hidden 2xl:inline"> masters</span></> : "—"}
      </span>
    </button>
  );
}

export default function BodegaFisicaPage() {
  const puedeUbicar = usePuede("bodega", "escanear");
  const puedeEditar = usePuede("bodega", "editar");
  const puedeSupervisar = usePuede("bodega", "inventario");
  const esAdmin = useAuth()?.user?.rol === "admin";
  const { aviso, mostrarAlerta, pedirConfirmacion, cerrar } = useAviso();

  // Inventario físico: cada tablet elige su modo (la de la estación de conteo queda en "Contar",
  // la del montacargas en "Ubicar"); se recuerda en el equipo.
  const { inv, recargar: recargarInv } = useInventario();
  const hayInventario = !!inv?.Inventario;
  const [modo, setModo] = useState(() => localStorage.getItem("bodega_modo") === "contar" ? "contar" : "ubicar");
  useEffect(() => { localStorage.setItem("bodega_modo", modo); }, [modo]);
  const contando = hayInventario && puedeUbicar && modo === "contar";
  const [versionInv, setVersionInv] = useState(0);
  const cambioInventario = useCallback(() => { recargarInv(); setVersionInv(v => v + 1); }, [recargarInv]);
  const est = useEstacionConteo(cambioInventario);
  const [verSinPosicion, setVerSinPosicion] = useState(false);
  const [modalInv, setModalInv] = useState(null);           // "diferencias" | "cierre"
  const porContar = useMemo(() => new Set(inv?.PorContarIds ?? []), [inv]);

  const [mapa, setMapa] = useState({ Racks: [], Posiciones: [] });
  const [pendientes, setPendientes] = useState([]);
  const [sueltos, setSueltos] = useState([]);
  const [verTodosSueltos, setVerTodosSueltos] = useState(false);
  const [movimientos, setMovimientos] = useState([]);
  const [loading, setLoading] = useState(true);

  const [palletActivo, setPalletActivo] = useState(null);   // fila de pendientes
  const [rackActivo, setRackActivo] = useState(null);       // RackId elegido (null = el primero)
  const [seleccion, setSeleccion] = useState(null);         // posición elegida (objeto del mapa)
  const [posInfo, setPosInfo] = useState(null);             // posición consultada (ocupada/bloqueada/libre)
  // Contenido de los polines del rack visible, por PalletId (GET /racks/:id/contenido).
  const [contenido, setContenido] = useState({ rackId: null, porPallet: new Map() });

  const [valorEscaneo, setValorEscaneo] = useState("");
  const [mensaje, setMensaje] = useState(null);             // { ok, texto }
  const [enviando, setEnviando] = useState(false);
  const [motivoAccion, setMotivoAccion] = useState("");     // des-ubicar / bloquear
  // Buscar producto en racks: filas de GET /buscador (se piden al abrir y cada 5 min) y los filtros.
  const [buscador, setBuscador] = useState([]);
  const [filtro, setFiltro] = useState({ cliente: "", clase: "", talla: "" });

  const inputRef = useRef(null);
  const detalleRef = useRef(null);
  const pedidoContenido = useRef(0);

  const fetchTodo = useCallback(async () => {
    const [resMapa, resPend, resMov, resSueltos] = await Promise.all([
      fetch(`${API}/mapa`, { headers: authHeader() }),
      fetch(`${API}/pendientes`, { headers: authHeader() }),
      fetch(`${API}/movimientos?limit=12`, { headers: authHeader() }),
      fetch(`${API}/sueltos`, { headers: authHeader() }),
    ]);
    if (resMapa.ok) { const d = await resMapa.json(); if (d.Posiciones) setMapa(d); }
    if (resPend.ok) { const d = await resPend.json(); if (Array.isArray(d)) setPendientes(d); }
    if (resMov.ok) { const d = await resMov.json(); if (Array.isArray(d)) setMovimientos(d); }
    if (resSueltos.ok) { const d = await resSueltos.json(); if (Array.isArray(d)) setSueltos(d); }
    setLoading(false);
  }, []);

  useEffect(() => {
    fetchTodo();
    const t = setInterval(fetchTodo, POLL_MS);
    return () => clearInterval(t);
  }, [fetchTodo]);

  // El contenido por polín cambia poco (la posición la da /mapa cada 20 s): basta con cada 5 minutos.
  const fetchBuscador = useCallback(async () => {
    const res = await fetch(`${API}/buscador`, { headers: authHeader() });
    if (!res.ok) return;
    const d = await res.json();
    if (Array.isArray(d)) setBuscador(d);
  }, []);
  useEffect(() => {
    fetchBuscador();
    const t = setInterval(fetchBuscador, 5 * 60 * 1000);
    return () => clearInterval(t);
  }, [fetchBuscador]);

  // Lo escaneado se queda en el campo y seleccionado (usuario, 14 dic 2026): se ve qué polín se está
  // ubicando, y el siguiente escaneo lo reemplaza sin tener que borrarlo.
  useEffect(() => { inputRef.current?.focus(); inputRef.current?.select(); }, [palletActivo, mensaje]);

  // Sin rack elegido se muestra el primero: la pantalla nunca abre vacía.
  const rackVisibleId = rackActivo ?? mapa.Racks[0]?.RackId ?? null;

  // El contenido se pide solo del rack visible, y otra vez con cada refresco del mapa (cambia `mapa`).
  // El contador descarta respuestas viejas: si el operador cambia rápido de rack, gana el último.
  const fetchContenido = useCallback(async (rackId) => {
    if (!rackId) return;
    const n = ++pedidoContenido.current;
    const res = await fetch(`${API}/racks/${rackId}/contenido`, { headers: authHeader() });
    if (!res.ok || n !== pedidoContenido.current) return;
    const d = await res.json();
    if (Array.isArray(d)) setContenido({ rackId, porPallet: new Map(d.map(x => [x.PalletId, x])) });
  }, []);

  useEffect(() => { fetchContenido(rackVisibleId); }, [rackVisibleId, mapa, fetchContenido]);

  // Índice rack-nivel-posición → posición (se reconstruye con cada refresco del mapa).
  const posPorClave = useMemo(() => {
    const m = new Map();
    for (const pos of mapa.Posiciones) m.set(`${pos.RackId}-${pos.Nivel}-${pos.Posicion}`, pos);
    return m;
  }, [mapa]);

  const conteos = useMemo(() => {
    const c = { libre: 0, ocupada: 0, bloqueada: 0 };
    for (const pos of mapa.Posiciones) c[estadoDe(pos)]++;
    return c;
  }, [mapa]);
  const totalPos = mapa.Posiciones.length;
  const pctOcupacion = totalPos ? Math.round((conteos.ocupada / totalPos) * 100) : 0;

  // 80% es el punto que el usuario definió como "de aquí en adelante va a haber pallets en el
  // piso". No bloquea nada — a esa altura la decisión de dónde dejar el polín es del bodeguero;
  // el sistema solo tiene que avisar a tiempo para que no se descubra con el montacargas cargado.
  const UMBRAL_AVISO = 80, UMBRAL_CRITICO = 95;
  const nivelOcupacion = pctOcupacion >= UMBRAL_CRITICO ? "critico" : pctOcupacion >= UMBRAL_AVISO ? "aviso" : "normal";
  // Clases literales: Tailwind purga las que se arman concatenando.
  const TONO_OCUPACION = {
    normal:  { texto: "text-slate-900", caja: "bg-white border-slate-200", barra: "bg-blue-600" },
    aviso:   { texto: "text-amber-700", caja: "bg-amber-50 border-amber-300", barra: "bg-amber-500" },
    critico: { texto: "text-red-700", caja: "bg-red-50 border-red-300", barra: "bg-red-500" },
  };
  const tonoOcup = TONO_OCUPACION[nivelOcupacion];

  // Si el mapa se refrescó y la posición seleccionada dejó de estar libre (otra estación la ganó),
  // se suelta la selección — el candado real igual está en el servidor, esto solo avisa antes.
  useEffect(() => {
    if (!seleccion) return;
    const actual = mapa.Posiciones.find(p => p.PosicionId === seleccion.PosicionId);
    if (actual && estadoDe(actual) !== "libre") {
      setSeleccion(null);
      setMensaje({ ok: false, texto: `La posición ${actual.Codigo} acaba de ocuparse — elige otra.` });
    }
  }, [mapa, seleccion]);

  const cargarPallet = (fila) => {
    setPalletActivo(fila);
    setSeleccion(null);
    // Con inventario abierto se avisa (sin bloquear) si el polín todavía no pasó por la estación.
    const sinContar = porContar.has(fila.PalletId) ? " ⚠ No se ha contado en el inventario: pásalo por la estación de conteo." : "";
    setMensaje({ ok: true, texto: `${fila.Codigo} — ${fila.CantidadMasters} masters · ${fila.PesoKg.toFixed(2)} kg. Elige un rack verde y una posición disponible.${sinContar}` });
  };

  // Tocar un cerrado en la franja de "sin posición" = escanear su hoja: queda listo para elegir posición.
  const elegirPendiente = (fila) => {
    setValorEscaneo(fila.Codigo);
    cargarPallet(fila);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const abrirRack = (rackId) => {
    setRackActivo(rackId);
    setPosInfo(null);
    if (window.matchMedia("(max-width: 1279px)").matches) {
      setTimeout(() => detalleRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
    }
  };

  const consultarPosicion = (pos) => {
    setPosInfo(pos);
    setMotivoAccion("");
  };

  const handleEscanear = async (e) => {
    e.preventDefault();
    if (contando) {
      const valor = valorEscaneo.trim().toUpperCase();
      if (!valor || enviando) return;
      setEnviando(true);
      try { setMensaje(await est.escanear(valor)); } finally { setEnviando(false); }
      return;
    }
    buscarCodigo(valorEscaneo);
  };

  const cambiarModo = (m) => {
    setModo(m);
    setPalletActivo(null);
    setSeleccion(null);
    setMensaje(null);
    setValorEscaneo("");
  };

  // Desde la estación: el polín contado sube a una posición con el flujo de ubicar de siempre.
  const subirDesdeConteo = async (codigo) => {
    const res = await fetch(`${API}/pendientes`, { headers: authHeader() });
    const lista = res.ok ? await res.json() : [];
    if (Array.isArray(lista)) setPendientes(lista);
    const fila = Array.isArray(lista) ? lista.find(p => p.Codigo === codigo) : null;
    est.cerrar();
    setModo("ubicar");
    if (fila) { setValorEscaneo(codigo); cargarPallet(fila); }
    else setMensaje({ ok: false, texto: `${codigo} no aparece en pendientes de ubicar — recarga la pantalla.` });
    await fetchTodo();
  };

  const abrirEnEstacion = async (palletId) => {
    try { const d = await est.abrir(palletId, true); setValorEscaneo(d.Pallet.Codigo); setMensaje(null); }
    catch (err) { await mostrarAlerta(err.message); }
  };

  const handleIniciarInventario = async () => {
    const ok = await pedirConfirmacion(
      "¿Iniciar el inventario físico?\n\nLa lista a contar serán TODOS los polines cerrados con producto en este momento: los de los racks y los que están sin posición. Lo que se cierre después no se cuenta.\n\nLa bodega sigue trabajando normal (ubicar, bajar, remisiones).",
      { textoConfirmar: "Iniciar inventario" });
    if (!ok) return;
    try {
      const r = await iniciarInventario();
      await mostrarAlerta(`Inventario #${r.InventarioId} iniciado con ${r.Polines} polines por contar.`, "exito");
      cambioInventario();
      setModo("contar");
    } catch (err) {
      await mostrarAlerta(err.message);
    }
  };

  const handleReporte = async (id) => {
    try { await descargarReporte(id); } catch (err) { await mostrarAlerta(err.message); }
  };

  const buscarCodigo = (texto) => {
    const valor = texto.trim().toUpperCase();
    setValorEscaneo(valor);
    if (!valor) return;
    const fila = pendientes.find(p => p.Codigo === valor);
    if (fila) { cargarPallet(fila); return; }
    const ubicado = mapa.Posiciones.find(p => p.PalletCodigo === valor);
    if (ubicado) {
      // No es un error — ya está ubicado, así que en vez de solo avisarlo con texto, se salta
      // directo a su rack y posición (mismo efecto que si el operador la hubiera tocado a mano)
      // para que la encuentre de un vistazo, sin tener que buscarla ella misma en el mapa.
      setMensaje({ ok: true, tipo: "info", texto: `${valor} ya está ubicado en ${ubicado.Codigo} — mostrando su posición.` });
      abrirRack(ubicado.RackId);
      consultarPosicion(ubicado);
      return;
    }
    const abierto = sueltos.find(s => s.PalletCodigo === valor);
    if (abierto) {
      setMensaje({ ok: false, texto: `${valor} sigue ABIERTO${abierto.Dias ? ` (${abierto.Dias} día${abierto.Dias === 1 ? "" : "s"} sin moverse)` : ""}: ciérralo en Bodega — Pallets para poder ubicarlo.` });
      setVerTodosSueltos(true);
      return;
    }
    setMensaje({ ok: false, texto: `${valor}: QR no reconocido o el pallet no está pendiente de ubicar (¿ya se cerró?).` });
  };

  const clickPosicion = (pos) => {
    const estado = estadoDe(pos);
    if (estado !== "libre") { consultarPosicion(pos); return; }
    if (!palletActivo) {
      consultarPosicion(pos);
      setMensaje({ ok: false, texto: "Primero escanea o toca un pallet pendiente de ubicar." });
      return;
    }
    setPosInfo(null);
    setSeleccion(seleccion?.PosicionId === pos.PosicionId ? null : pos);
  };

  const handleConfirmar = async () => {
    if (!palletActivo || !seleccion || enviando) return;
    setEnviando(true);
    try {
      const res = await fetch(`${API}/ubicar`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeader() },
        body: JSON.stringify({ PalletId: palletActivo.PalletId, PosicionId: seleccion.PosicionId }),
      });
      const data = await leerJSON(res);
      if (res.ok) {
        setMensaje({ ok: true, texto: `${data.PalletCodigo} ubicado en ${data.PosicionCodigo} — movimiento registrado, contenido sellado.` });
        setPalletActivo(null);
        setSeleccion(null);
        setValorEscaneo("");
      } else {
        setMensaje({ ok: false, texto: data.error || "No se pudo ubicar el pallet" });
        setSeleccion(null);
      }
      await fetchTodo();
    } finally {
      setEnviando(false);
    }
  };

  const handleDesubicar = async () => {
    if (!posInfo?.PalletId) return;
    const motivo = motivoAccion.trim();
    if (!motivo) { await mostrarAlerta("Escribe el motivo de la des-ubicación."); return; }
    const confirmado = await pedirConfirmacion(
      `¿Des-ubicar el pallet ${posInfo.PalletCodigo} de ${posInfo.Codigo}? Volverá a pendientes de ubicar y el movimiento queda registrado.`,
      { textoConfirmar: "Des-ubicar" }
    );
    if (!confirmado) return;
    const res = await fetch(`${API}/desubicar`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeader() },
      body: JSON.stringify({ PalletId: posInfo.PalletId, Motivo: motivo }),
    });
    const data = await leerJSON(res);
    if (res.ok) {
      setMensaje({ ok: true, texto: `${data.PalletCodigo} des-ubicado de ${data.PosicionCodigo}.` });
      setPosInfo(null);
      await fetchTodo();
    } else {
      await mostrarAlerta("Error: " + (data.error || "No se pudo des-ubicar"));
    }
  };

  const handleBloqueo = async (accion) => {
    if (!posInfo) return;
    const motivo = motivoAccion.trim();
    if (accion === "bloquear" && !motivo) { await mostrarAlerta("Escribe el motivo del bloqueo."); return; }
    const res = await fetch(`${API}/posiciones/${posInfo.PosicionId}/${accion}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeader() },
      body: JSON.stringify(accion === "bloquear" ? { Motivo: motivo } : {}),
    });
    const data = await leerJSON(res);
    if (res.ok) { setPosInfo(null); await fetchTodo(); }
    else await mostrarAlerta("Error: " + (data.error || "No se pudo actualizar la posición"));
  };

  // Racks en dos filas, en el orden del catálogo (Racks.Orden): la primera mitad arriba, el pasillo
  // y la otra mitad abajo. La fila de abajo ya viene espejada en Orden (el Rack 20 frente al 1).
  const mitad = Math.ceil(mapa.Racks.length / 2);
  const fila1 = mapa.Racks.slice(0, mitad);
  const fila2 = mapa.Racks.slice(mitad);

  const idxRack = mapa.Racks.findIndex(r => r.RackId === rackVisibleId);
  const rackSel = idxRack >= 0 ? mapa.Racks[idxRack] : null;
  const irRack = (delta) => {
    if (!mapa.Racks.length) return;
    const i = (idxRack + delta + mapa.Racks.length) % mapa.Racks.length;
    abrirRack(mapa.Racks[i].RackId);
  };

  const resumenRack = useMemo(() => {
    const r = { ocupada: 0, libre: 0, bloqueada: 0 };
    if (!rackSel) return r;
    for (const pos of mapa.Posiciones) if (pos.RackId === rackSel.RackId) r[estadoDe(pos)]++;
    return r;
  }, [mapa, rackSel]);

  // ── Buscar producto: cada lista ofrece solo lo que existe con los OTROS dos filtros elegidos. ──
  const filtroActivo = !!(filtro.cliente || filtro.clase || filtro.talla);
  const pasa = (f, sin) =>
    (sin === "cliente" || !filtro.cliente || f.CodigoCliente === filtro.cliente) &&
    (sin === "clase" || !filtro.clase || f.Clase === filtro.clase) &&
    (sin === "talla" || !filtro.talla || f.CodigoTalla === filtro.talla);
  const opciones = useMemo(() => {
    const uniq = (sin, clave, etiqueta) => {
      const m = new Map();
      for (const f of buscador) if (pasa(f, sin) && !m.has(f[clave])) m.set(f[clave], etiqueta(f));
      return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1], "es", { numeric: true }));
    };
    const tallas = uniq("talla", "CodigoTalla", f => f.Talla);
    // Hay dos escalas de tallas con descripciones repetidas: si se repite, se agrega el código.
    const vistas = new Map();
    for (const [, d] of tallas) vistas.set(d, (vistas.get(d) ?? 0) + 1);
    return {
      cliente: uniq("cliente", "CodigoCliente", f => f.Cliente),
      clase: uniq("clase", "Clase", f => `${f.Clase}${f.Proceso ? ` · ${f.Proceso}` : ""}`),
      talla: tallas.map(([c, d]) => [c, vistas.get(d) > 1 ? `${d} (${c})` : d]),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buscador, filtro]);

  const posPorPallet = useMemo(() => {
    const m = new Map();
    for (const pos of mapa.Posiciones) if (pos.PalletId != null) m.set(pos.PalletId, pos);
    return m;
  }, [mapa]);

  // Polines que coinciden: masters y kilos de lo que coincide, y su línea principal.
  const resultado = useMemo(() => {
    if (!filtroActivo) return null;
    const porPallet = new Map();
    for (const f of buscador) {
      if (!pasa(f, null)) continue;
      const r = porPallet.get(f.PalletId);
      if (r) { r.Masters += f.Masters; r.PesoKg += f.PesoKg; if (f.Masters > r.linea.Masters) r.linea = f; }
      else porPallet.set(f.PalletId, { PalletId: f.PalletId, PalletCodigo: f.PalletCodigo, Masters: f.Masters, PesoKg: f.PesoKg, linea: f });
    }
    const ordenRack = new Map(mapa.Racks.map(r => [r.RackId, r.Orden]));
    const ubicados = [], sinUbicar = [], porRack = new Map();
    for (const r of porPallet.values()) {
      const pos = posPorPallet.get(r.PalletId);
      if (pos) { ubicados.push({ ...r, pos }); porRack.set(pos.RackId, (porRack.get(pos.RackId) ?? 0) + 1); }
      else sinUbicar.push(r);
    }
    ubicados.sort((a, b) => (ordenRack.get(a.pos.RackId) ?? 0) - (ordenRack.get(b.pos.RackId) ?? 0)
      || b.pos.Nivel - a.pos.Nivel || b.pos.Posicion - a.pos.Posicion);
    return {
      porPallet, ubicados, sinUbicar, porRack,
      masters: ubicados.reduce((a, r) => a + r.Masters, 0),
      kg: ubicados.reduce((a, r) => a + r.PesoKg, 0),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buscador, filtro, posPorPallet, mapa.Racks]);

  const etiquetaFiltro = [
    filtro.cliente && opciones.cliente.find(([c]) => c === filtro.cliente)?.[1],
    filtro.clase,
    filtro.talla && opciones.talla.find(([c]) => c === filtro.talla)?.[1],
  ].filter(Boolean).join(" · ");
  const cambiarFiltro = (campo, valor) => setFiltro(f => ({ ...f, [campo]: valor }));
  const coincidenEnRack = rackSel && resultado ? (resultado.porRack.get(rackSel.RackId) ?? 0) : 0;

  // El contenido guardado puede ser de otro rack mientras llega el del nuevo: solo se usa si coincide.
  const contenidoDe = (palletId) => (contenido.rackId === rackVisibleId ? contenido.porPallet.get(palletId) : undefined);

  const estadoPosInfo = posInfo ? estadoDe(posInfo) : null;
  const contenidoPosInfo = posInfo?.PalletId != null ? contenidoDe(posInfo.PalletId) : undefined;
  const ubicando = !!palletActivo;

  const encabezadoPosiciones = rackSel
    ? Array.from({ length: rackSel.PosicionesPorNivel }, (_, i) => rackSel.PosicionesPorNivel - i)
    : [];
  const niveles = rackSel ? Array.from({ length: rackSel.Niveles }, (_, i) => rackSel.Niveles - i) : [];
  const columnasRack = { gridTemplateColumns: `44px repeat(${rackSel?.PosicionesPorNivel ?? 8}, minmax(0, 1fr))` };

  return (
    <>
      <div className={`space-y-4 ${palletActivo && seleccion ? "pb-24" : ""}`}>

        {/* ── Encabezado compacto: ocupación · escaneo · buscar producto en racks ── */}
        <div className="grid gap-3 grid-cols-1 lg:grid-cols-2 xl:grid-cols-[0.9fr_1fr_1.6fr] items-stretch">
          <section className={`rounded-2xl border px-4 py-3 flex flex-col justify-center gap-1.5 ${tonoOcup.caja}`}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">Ocupación</p>
              <p className="text-xs text-slate-600 tabular-nums">
                <b className={`text-xl font-extrabold ${tonoOcup.texto}`}>{pctOcupacion}%</b> {conteos.ocupada} de {totalPos}
              </p>
            </div>
            <div className="h-1.5 w-full rounded-full bg-slate-200 overflow-hidden">
              <div className={`h-full rounded-full transition-all ${tonoOcup.barra}`} style={{ width: `${pctOcupacion}%` }} />
            </div>
            <div className="flex flex-wrap gap-x-2 text-xs text-slate-700">
              <span><b className="tabular-nums">{conteos.libre}</b> libres</span>·
              <span><b className="tabular-nums">{conteos.ocupada}</b> ocupadas</span>·
              <span><b className="tabular-nums">{conteos.bloqueada}</b> bloqueadas</span>·
              <span><b className="tabular-nums">{pendientes.length}</b> por ubicar</span>
            </div>
            {nivelOcupacion !== "normal" && (
              <p className={`text-xs leading-snug ${tonoOcup.texto}`}>
                {nivelOcupacion === "critico"
                  ? <><b>Bodega casi llena.</b> Quedan {conteos.libre} posicion{conteos.libre === 1 ? "" : "es"} libres.</>
                  : <><b>Bodega al {pctOcupacion}%.</b> Prevé dónde dejar los polines que ya no entren.</>}
              </p>
            )}
          </section>

          <section className={`rounded-2xl px-4 py-3 flex flex-col justify-center gap-1.5 ${contando ? "bg-violet-50 border-2 border-violet-500" : "bg-white border border-slate-200"}`}>
            {hayInventario && puedeUbicar && (
              <div role="radiogroup" aria-label="Modo de la estación" className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-slate-100">
                {[["ubicar", "Ubicar"], ["contar", "Contar (inventario)"]].map(([m, txt]) => (
                  <button key={m} role="radio" aria-checked={modo === m} onClick={() => cambiarModo(m)}
                    className={`min-h-[36px] rounded-lg text-sm font-bold transition ${modo === m
                      ? (m === "contar" ? "bg-violet-700 text-white" : "bg-blue-700 text-white")
                      : "text-slate-600 hover:bg-white"}`}>{txt}</button>
                ))}
              </div>
            )}
            {contando ? (
              <p className="text-[11px] font-bold uppercase tracking-wider text-violet-800">Inventario — escanea la hoja del polín o sus cajas</p>
            ) : (
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">Escanear polín</p>
              <div className="flex gap-1.5 text-[11px] text-slate-500">
                <span className="font-semibold text-blue-700">1 Escanear</span>
                <span aria-hidden="true">›</span>
                <span className={palletActivo ? "font-semibold text-blue-700" : ""}>2 Posición</span>
                <span aria-hidden="true">›</span>
                <span className={seleccion ? "font-semibold text-blue-700" : ""}>3 Confirmar</span>
              </div>
            </div>
            )}
            <form onSubmit={handleEscanear}>
              <label htmlFor="escaneo-ubicar" className="sr-only">Escanea la hoja del pallet</label>
              <input id="escaneo-ubicar" ref={inputRef} type="text" value={valorEscaneo} onChange={e => setValorEscaneo(e.target.value)}
                autoFocus disabled={!puedeUbicar}
                placeholder={contando ? (est.detalle?.Pallet?.EstatusInventario === "EnConteo" ? `Caja de ${est.detalle.Pallet.Codigo}...` : "Hoja del polín...") : "Escanea la hoja del pallet..."}
                className={`w-full min-h-[40px] border-2 rounded-xl px-3 py-1.5 text-base font-mono focus:outline-none disabled:bg-slate-50 ${
                  contando ? "border-violet-400 focus:border-violet-700 bg-white" : "border-slate-300 focus:border-blue-500"}`} />
            </form>
            {!puedeUbicar && <p className="text-xs font-semibold text-amber-700">No tienes permiso para ubicar pallets — solo consulta.</p>}
            {mensaje && (
              <p className={`text-xs font-semibold leading-snug ${
                mensaje.tipo === "info" ? "text-green-700" : mensaje.ok ? "text-green-700" : "text-red-700"
              }`}>
                {mensaje.ok ? "" : "⚠ "}{mensaje.texto}
              </p>
            )}
          </section>

          {contando ? (
            <PanelInventario inv={inv} puedeSupervisar={puedeSupervisar} esAdmin={esAdmin}
              onDiferencias={() => setModalInv("diferencias")} onCierre={() => setModalInv("cierre")}
              onReporte={() => handleReporte(inv.Inventario.InventarioId)} />
          ) : (
          <section aria-label="Buscar producto en racks"
            className={`lg:col-span-2 xl:col-span-1 bg-white rounded-2xl border px-4 py-3 flex flex-col justify-center gap-1.5 ${filtroActivo ? "border-amber-300" : "border-slate-200"}`}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">Buscar producto en racks</p>
              <p className="text-[11px] text-slate-500">solos o combinados · solo lo que hay en bodega</p>
            </div>
            <div className="flex gap-2">
              {[["cliente", "Cliente", "flex-[1.3]"], ["clase", "Clase", "flex-[1.1]"], ["talla", "Talla", "flex-[0.9]"]].map(([campo, nombre, ancho]) => (
                <label key={campo} className={`${ancho} min-w-0`}>
                  <span className="sr-only">{nombre}</span>
                  <select value={filtro[campo]} onChange={e => cambiarFiltro(campo, e.target.value)}
                    className={`w-full min-h-[40px] rounded-xl border-2 px-2 text-sm font-bold truncate focus:outline-none focus:ring-2 focus:ring-amber-300 ${
                      filtro[campo] ? "border-amber-500 bg-amber-50 text-slate-900" : "border-slate-300 bg-white text-slate-500"}`}>
                    <option value="">{nombre}: todos</option>
                    {opciones[campo].map(([c, d]) => <option key={c} value={c}>{d}</option>)}
                  </select>
                </label>
              ))}
              <button onClick={() => setFiltro({ cliente: "", clase: "", talla: "" })} disabled={!filtroActivo}
                aria-label="Limpiar búsqueda" title="Limpiar búsqueda"
                className="shrink-0 w-10 min-h-[40px] rounded-xl border-2 border-slate-300 text-slate-600 font-bold hover:bg-slate-50 disabled:opacity-40">✕</button>
            </div>
            <p className="text-xs text-slate-700 truncate">
              {!filtroActivo
                ? (buscador.length ? "Elige cliente, clase o talla para ver en qué racks está." : "Cargando producto…")
                : resultado.ubicados.length === 0 && resultado.sinUbicar.length === 0
                  ? "Nada en bodega con ese filtro."
                  : <>
                      <b className="text-amber-800">{resultado.ubicados.length} polín{resultado.ubicados.length === 1 ? "" : "es"}</b> en{" "}
                      <b className="text-amber-800">{resultado.porRack.size} rack{resultado.porRack.size === 1 ? "" : "s"}</b>
                      {" · "}{resultado.masters} masters · {fmtKg(resultado.kg)} kg
                      {resultado.sinUbicar.length > 0 && <> · <b>+{resultado.sinUbicar.length} sin ubicar</b></>}
                    </>}
            </p>
          </section>
          )}
        </div>

        {!hayInventario && inv && (
          <BarraSinInventario ultimo={inv.Ultimo} puedeSupervisar={puedeSupervisar} esAdmin={esAdmin}
            onIniciar={handleIniciarInventario} onReporte={handleReporte} onCambio={cambioInventario} mostrarAlerta={mostrarAlerta} />
        )}

        {/* ── Franja de polines sin posición: existen y se pueden despachar, pero no salen en el mapa. Va
            arriba de los racks y de lado a lado (antes era un panel abajo a la derecha y se perdía —
            usuario, 14 dic 2026). Lista los abiertos Y los cerrados que esperan posición: al cerrar uno
            pasa de un grupo al otro, no desaparece (usuario, 17 dic 2026). ── */}
        {(sueltos.length > 0 || pendientes.length > 0) && !contando && (() => {
          const mastersAbiertos = sueltos.reduce((a, s) => a + s.Masters, 0);
          const mastersCerrados = pendientes.reduce((a, p) => a + p.CantidadMasters, 0);
          const rezagados = [...sueltos, ...pendientes].filter(x => (x.Dias ?? 0) >= 1).length;
          const total = sueltos.length + pendientes.length;
          const rojo = rezagados > 0;
          const plural = (n, uno, varios) => `${fmtEntero(n)} ${n === 1 ? uno : varios}`;
          return (
            <section aria-label="Polines sin posición"
              className={`rounded-2xl border-2 overflow-hidden ${rojo ? "bg-red-50 border-red-400" : "bg-amber-50 border-amber-300"}`}>
              <div className="flex flex-wrap items-center gap-3 px-4 py-2.5">
                <span className={`w-9 h-9 shrink-0 rounded-full text-white font-black text-lg flex items-center justify-center ${rojo ? "bg-red-600" : "bg-amber-500"}`} aria-hidden="true">!</span>
                <div className={`min-w-0 flex-1 text-sm ${rojo ? "text-red-900" : "text-amber-900"}`}>
                  <p>
                    {sueltos.length > 0 && <><b>{plural(sueltos.length, "polín abierto", "polines abiertos")}</b> ({fmtEntero(mastersAbiertos)} masters)</>}
                    {sueltos.length > 0 && pendientes.length > 0 && " · "}
                    {pendientes.length > 0 && <><b>{plural(pendientes.length, "cerrado", "cerrados")} esperando posición</b> ({fmtEntero(mastersCerrados)} masters)</>}
                    {rezagados > 0 && <> — <b>{rezagados} lleva{rezagados === 1 ? "" : "n"} más de un día sin moverse</b></>}.
                  </p>
                  <p className="text-xs opacity-90">
                    No salen en el mapa. Los abiertos se cierran en Bodega — Pallets (o se consolidan en otro polín);
                    los cerrados se ubican: escanea su hoja{puedeUbicar ? " o tócalo en la lista" : ""}.
                  </p>
                </div>
                <button onClick={() => setVerTodosSueltos(v => !v)}
                  className={`min-h-[40px] px-4 rounded-xl text-white text-sm font-bold whitespace-nowrap ${rojo ? "bg-red-600 hover:bg-red-700" : "bg-amber-600 hover:bg-amber-700"}`}>
                  {verTodosSueltos ? "Ocultar" : `Ver los ${fmtEntero(total)}`}
                </button>
              </div>
              {verTodosSueltos && (
                <div className="px-4 pb-3 space-y-3 max-h-[480px] overflow-y-auto">
                  {sueltos.length > 0 && (
                    <div>
                      <p className={`text-[11px] font-bold uppercase tracking-wider mb-1.5 ${rojo ? "text-red-800" : "text-amber-800"}`}>
                        Abiertos ({sueltos.length}) — cerrarlos en Bodega — Pallets
                      </p>
                      <ul className="grid gap-2 grid-cols-[repeat(auto-fill,minmax(220px,1fr))]">
                        {sueltos.map(s => (
                          <li key={s.PalletId} className="bg-white rounded-xl border border-slate-200 px-3 py-2 text-xs">
                            <div className="flex items-center gap-2">
                              <span className="font-mono text-sm font-bold text-slate-900">{s.PalletCodigo}</span>
                              <span className="text-slate-600">{s.Masters} m</span>
                              <ChipDias dias={s.Dias} ultimo={s.UltimoCambio} />
                            </div>
                            <div className="text-[11px] text-slate-500 truncate" title={`${s.Clientes} · ${s.Productos}`}>
                              {s.Clientes} · {s.PesoKg.toFixed(0)} kg{s.NombreBodegaVirtual ? ` · ${s.NombreBodegaVirtual}` : ""}
                            </div>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {pendientes.length > 0 && (
                    <div>
                      <p className={`text-[11px] font-bold uppercase tracking-wider mb-1.5 ${rojo ? "text-red-800" : "text-amber-800"}`}>
                        Cerrados esperando posición ({pendientes.length}){puedeUbicar ? " — toca uno para ubicarlo" : ""}
                      </p>
                      <ul className="grid gap-2 grid-cols-[repeat(auto-fill,minmax(220px,1fr))]">
                        {[...pendientes].sort((a, b) => (b.Dias ?? -1) - (a.Dias ?? -1)).map(p => {
                          const contenido = (
                            <>
                              <div className="flex items-center gap-2">
                                <span className="font-mono text-sm font-bold text-slate-900">{p.Codigo}</span>
                                <span className="text-slate-600">{p.CantidadMasters} m</span>
                                <ChipDias dias={p.Dias} ultimo={p.UltimoCambio} />
                              </div>
                              <div className="text-[11px] text-slate-500 truncate" title={`${p.Clientes ?? ""} · ${p.Productos ?? ""}`}>
                                {p.Clientes ?? "Sin cliente"} · {p.PesoKg.toFixed(0)} kg{p.NombreBodegaVirtual ? ` · ${p.NombreBodegaVirtual}` : ""}
                              </div>
                            </>
                          );
                          const activo = palletActivo?.PalletId === p.PalletId;
                          return (
                            <li key={p.PalletId}>
                              {puedeUbicar ? (
                                <button type="button" onClick={() => elegirPendiente(p)} aria-pressed={activo}
                                  className={`w-full text-left rounded-xl border px-3 py-2 text-xs ${activo ? "bg-blue-50 border-blue-500 ring-2 ring-blue-300" : "bg-white border-slate-200 hover:border-blue-400 hover:bg-blue-50/40"}`}>
                                  {contenido}
                                </button>
                              ) : (
                                <div className="bg-white rounded-xl border border-slate-200 px-3 py-2 text-xs">{contenido}</div>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}
                </div>
              )}
            </section>
          );
        })()}

        {/* ── Racks: dos filas con el pasillo en medio, como están en la bodega ── */}
        <section aria-label="Racks" className="bg-white rounded-2xl border border-slate-200 p-4 space-y-2 overflow-x-auto">
          {loading ? (
            <p className="text-slate-400 text-sm py-8 text-center">Cargando mapa…</p>
          ) : (
            <>
              <div className="flex justify-between text-xs font-semibold text-slate-500">
                <span>Fila 1</span>
                <span className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
                  <span>{contando ? "Morado = polines contados del inventario · ✓ = rack marcado vacío · toca un rack para ver sus polines"
                    : ubicando ? `Elige un rack verde para ${palletActivo.Codigo}`
                    : filtroActivo ? `Racks en ámbar tienen ${etiquetaFiltro} — el número es cuántos polines` : "Toca un rack para verlo"}</span>
                </span>
              </div>
              <div className="grid gap-1.5" style={{ gridTemplateColumns: `repeat(${Math.max(fila1.length, 1)}, minmax(60px, 1fr))` }}>
                {fila1.map(r => (
                  <BotonRack key={r.RackId} rack={r} posPorClave={posPorClave} activo={rackVisibleId === r.RackId && !(contando && verSinPosicion)}
                    ubicando={ubicando} coincide={resultado ? (resultado.porRack.get(r.RackId) ?? 0) : null}
                    progreso={contando ? (inv.Racks.find(x => x.RackId === r.RackId) ?? null) : undefined}
                    onClick={() => { setVerSinPosicion(false); abrirRack(r.RackId); }} />
                ))}
              </div>
              {fila2.length > 0 && (
                <>
                  <div className="text-center text-[11px] tracking-[0.3em] text-slate-500 border-y border-dashed border-slate-300 py-1">PASILLO</div>
                  <div className="grid gap-1.5" style={{ gridTemplateColumns: `repeat(${Math.max(fila2.length, 1)}, minmax(60px, 1fr))` }}>
                    {fila2.map(r => (
                      <BotonRack key={r.RackId} rack={r} posPorClave={posPorClave} activo={rackVisibleId === r.RackId && !(contando && verSinPosicion)}
                        ubicando={ubicando} coincide={resultado ? (resultado.porRack.get(r.RackId) ?? 0) : null}
                        progreso={contando ? (inv.Racks.find(x => x.RackId === r.RackId) ?? null) : undefined}
                        onClick={() => { setVerSinPosicion(false); abrirRack(r.RackId); }} />
                    ))}
                  </div>
                  <p className="text-xs font-semibold text-slate-500">Fila 2 · el {fila2[0].Nombre} queda frente al {fila1[0].Nombre}</p>
                </>
              )}
              {contando && (() => {
                const sp = inv.Racks.find(x => x.RackId == null);
                if (!sp) return null;
                return (
                  <button onClick={() => setVerSinPosicion(true)}
                    className={`relative overflow-hidden w-full min-h-[40px] rounded-xl border-2 px-3 flex items-center gap-3 text-sm bg-white ${
                      verSinPosicion ? "outline outline-[3px] outline-offset-2 outline-slate-900" : ""} ${sp.PorLocalizar ? "border-red-400" : "border-violet-200 hover:border-violet-500"}`}>
                    <span className="absolute inset-y-0 left-0 bg-violet-200" style={{ width: `${sp.Total ? (sp.Contado / sp.Total) * 100 : 0}%` }} aria-hidden="true" />
                    <span className="relative font-extrabold text-slate-900">Sin posición</span>
                    <span className="relative text-xs text-slate-700">polines cerrados que no estaban en un rack al iniciar</span>
                    <span className="relative ml-auto font-bold tabular-nums">{sp.Contado}/{sp.Total}</span>
                  </button>
                );
              })()}
            </>
          )}
        </section>

        {contando && (
          <div className="flex flex-wrap gap-4 items-start">
            <div className="flex-[999_1_640px] min-w-0">
              <EstacionConteo est={est} puedeSupervisar={puedeSupervisar} onSubir={subirDesdeConteo}
                pedirConfirmacion={pedirConfirmacion} mostrarAlerta={mostrarAlerta} />
            </div>
            <aside className="flex-[1_1_320px] space-y-4">
              <PadronRack key={verSinPosicion ? 0 : rackVisibleId}
                rackId={verSinPosicion ? 0 : (rackVisibleId ?? 0)}
                nombre={verSinPosicion ? "Sin posición" : (rackSel?.Nombre ?? "Rack")}
                inv={inv} puedeSupervisar={puedeSupervisar} onAbrir={abrirEnEstacion} version={versionInv}
                pedirConfirmacion={pedirConfirmacion} mostrarAlerta={mostrarAlerta} onCambio={() => { cambioInventario(); fetchTodo(); }} />
              <EnConteoLista inv={inv} onAbrir={abrirEnEstacion} />
            </aside>
          </div>
        )}

        <div className={`flex flex-wrap gap-4 items-start ${contando ? "hidden" : ""}`}>

          {/* ── Rack visible: niveles de arriba (4) a abajo (1), posiciones de 8 a 1 ── */}
          <section ref={detalleRef} aria-label="Rack seleccionado"
            className="flex-[999_1_640px] min-w-0 bg-white rounded-2xl border border-slate-200 p-4 space-y-3">
            {rackSel && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <h2 className="text-xl font-extrabold text-slate-900">{rackSel.Nombre}</h2>
                    <span className="text-sm text-slate-600">
                      {resumenRack.ocupada} ocupadas · {resumenRack.libre} libres{resumenRack.bloqueada ? ` · ${resumenRack.bloqueada} bloqueadas` : ""}
                    </span>
                    {filtroActivo && (
                      <span className="text-xs font-bold px-2 py-0.5 rounded-lg border border-amber-300 bg-amber-50 text-amber-800">
                        {coincidenEnRack ? `${coincidenEnRack} polín${coincidenEnRack === 1 ? "" : "es"} de lo que buscas` : "Nada de lo que buscas aquí"}
                      </span>
                    )}
                  </div>
                  <div className="flex gap-2">
                    <button onClick={() => irRack(-1)}
                      className="min-h-[44px] px-4 rounded-xl border border-slate-300 bg-white text-sm font-semibold text-slate-700 hover:bg-slate-50 transition">
                      Rack anterior
                    </button>
                    <button onClick={() => irRack(1)}
                      className="min-h-[44px] px-4 rounded-xl border border-slate-300 bg-white text-sm font-semibold text-slate-700 hover:bg-slate-50 transition">
                      Rack siguiente
                    </button>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <div className="min-w-[640px] space-y-1.5">
                    <div className="grid gap-1.5 text-[11px] font-bold text-slate-500 text-center" style={columnasRack}>
                      <span />
                      {encabezadoPosiciones.map(p => <span key={p}>P{p}</span>)}
                    </div>
                    {niveles.map(n => (
                      <div key={n} className="grid gap-1.5" style={columnasRack}>
                        <span className="text-xs font-extrabold text-slate-500 flex items-center">N{n}</span>
                        {encabezadoPosiciones.map(p => {
                          const pos = posPorClave.get(`${rackSel.RackId}-${n}-${p}`);
                          if (!pos) return <span key={p} />;
                          return (
                            <CasillaPosicion key={p} pos={pos}
                              contenido={pos.PalletId != null ? contenidoDe(pos.PalletId) : undefined}
                              seleccionada={seleccion?.PosicionId === pos.PosicionId}
                              consultada={posInfo?.PosicionId === pos.PosicionId}
                              ubicando={ubicando}
                              busqueda={resultado && pos.PalletId != null ? { linea: resultado.porPallet.get(pos.PalletId)?.linea ?? null } : null}
                              onClick={() => clickPosicion(pos)} />
                          );
                        })}
                      </div>
                    ))}
                    <div className="ml-[50px] h-1.5 rounded-full bg-slate-400" />
                    <div className="ml-[50px] text-[11px] font-semibold text-slate-500">Piso</div>
                  </div>
                </div>

                <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs text-slate-700">
                  {filtroActivo && <span className="inline-flex items-center gap-1.5"><span className="w-3.5 h-3.5 rounded bg-amber-50 border-2 border-amber-500" />Lo que buscas</span>}
                  <span className="inline-flex items-center gap-1.5"><span className="w-3.5 h-3.5 rounded bg-blue-50 border-2 border-blue-500" />Ocupada</span>
                  <span className="inline-flex items-center gap-1.5"><span className="w-3.5 h-3.5 rounded bg-green-50 border-2 border-dashed border-green-400" />Libre</span>
                  <span className="inline-flex items-center gap-1.5"><span className="w-3.5 h-3.5 rounded bg-green-50 border-2 border-green-500" />Disponible al ubicar</span>
                  <span className="inline-flex items-center gap-1.5"><span className="w-3.5 h-3.5 rounded bg-red-50 border-2 border-red-400" />Bloqueada</span>
                  <span className="inline-flex items-center gap-1.5"><span className="w-3.5 h-3.5 rounded bg-white border-2 border-blue-700 ring-2 ring-blue-200" />Seleccionada</span>
                </div>
              </>
            )}
          </section>

          {/* ── Panel derecho: polín por ubicar, posición consultada y polines sin ubicar ── */}
          <aside className="flex-[1_1_320px] space-y-4">
            {palletActivo && (
              <div className="bg-white rounded-2xl border-2 border-blue-300 overflow-hidden">
                <div className="px-4 py-2.5 border-b border-blue-100 bg-blue-50 flex items-center gap-2">
                  <h3 className="text-xs font-bold text-blue-800 uppercase tracking-wide">Por ubicar</h3>
                  {palletActivo.Cuadre && (
                    <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full ${CUADRE_BADGE[palletActivo.Cuadre] || "bg-gray-100 text-gray-600"}`}>{palletActivo.Cuadre}</span>
                  )}
                </div>
                <div className="p-4 space-y-2 text-sm">
                  <p className="font-mono text-2xl font-extrabold text-slate-900">{palletActivo.Codigo}</p>
                  <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                    <dt className="text-slate-500">Bodega virtual</dt><dd className="font-medium text-right">{palletActivo.NombreBodegaVirtual || "-"}</dd>
                    <dt className="text-slate-500">Masters</dt><dd className="font-medium text-right">{palletActivo.CantidadMasters}{palletActivo.CantidadMaster != null ? ` / ${palletActivo.CantidadMaster}` : ""}</dd>
                    <dt className="text-slate-500">Peso</dt><dd className="font-medium text-right">{palletActivo.PesoKg.toFixed(2)} kg · {palletActivo.PesoLb.toFixed(2)} lb</dd>
                    {palletActivo.Productos && <><dt className="text-slate-500">Producto</dt><dd className="font-medium text-right">{palletActivo.Productos}</dd></>}
                    {palletActivo.Lotes && <><dt className="text-slate-500">Lote{palletActivo.Lotes.includes(",") ? "s" : ""}</dt><dd className="font-mono font-medium text-right">{palletActivo.Lotes}</dd></>}
                    {palletActivo.Clientes && <><dt className="text-slate-500">Cliente</dt><dd className="font-medium text-right">{palletActivo.Clientes}</dd></>}
                  </dl>
                  {palletActivo.Cuadre === "Incompleto" && (
                    <div className="px-3 py-2 rounded-lg bg-amber-50 text-amber-700 border border-amber-200 text-xs">
                      Cuadre Incompleto ({palletActivo.CantidadMasters} de {palletActivo.CantidadMaster}) — puede ubicarse; la diferencia queda registrada.
                    </div>
                  )}
                  <button onClick={() => { setPalletActivo(null); setSeleccion(null); setMensaje(null); setValorEscaneo(""); }}
                    className="w-full min-h-[44px] rounded-xl border border-slate-300 text-slate-600 font-semibold hover:bg-slate-50 transition">
                    Cancelar — volver a pendientes
                  </button>
                </div>
              </div>
            )}

            {resultado && (resultado.ubicados.length > 0 || resultado.sinUbicar.length > 0) && (
              <div className="bg-white rounded-2xl border border-amber-300 overflow-hidden">
                <div className="px-4 py-2.5 border-b border-amber-200 bg-amber-50 flex items-center gap-2">
                  <h3 className="text-xs font-bold text-amber-800 truncate" title={etiquetaFiltro}>{etiquetaFiltro}</h3>
                  <span className="ml-auto text-xs font-bold text-amber-800 tabular-nums whitespace-nowrap">{resultado.ubicados.length} polines</span>
                </div>
                <ul className="max-h-80 overflow-y-auto">
                  {resultado.ubicados.map(r => (
                    <li key={r.PalletId}>
                      <button onClick={() => { abrirRack(r.pos.RackId); consultarPosicion(r.pos); }}
                        className={`w-full text-left px-4 py-1.5 border-b border-slate-100 grid grid-cols-[1fr_auto] gap-x-2 hover:bg-amber-50 ${
                          r.pos.RackId === rackVisibleId ? "bg-amber-100/70" : ""}`}>
                        <span className="text-sm truncate">
                          <b className="font-mono">{r.PalletCodigo}</b>
                          <span className="text-xs text-slate-500"> · {nombreCorto(mapa.Racks.find(x => x.RackId === r.pos.RackId)?.Nombre)} N{r.pos.Nivel}-P{r.pos.Posicion}</span>
                        </span>
                        <span className="text-sm font-extrabold tabular-nums">{r.Masters} m</span>
                        <span className="text-[11px] text-slate-500 truncate col-span-2">
                          {r.linea.Clase} · {r.linea.Talla} · <span className="font-mono">{r.linea.Lote}</span>{filtro.cliente ? "" : ` · ${r.linea.Cliente}`}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
                {resultado.sinUbicar.length > 0 && (
                  <p className="px-4 py-2 text-xs text-slate-600 bg-slate-50">
                    <b>+{resultado.sinUbicar.length} polín{resultado.sinUbicar.length === 1 ? "" : "es"} sin ubicar</b> con este producto
                    ({resultado.sinUbicar.slice(0, 6).map(r => r.PalletCodigo).join(", ")}{resultado.sinUbicar.length > 6 ? "…" : ""}) — no salen en el mapa.
                  </p>
                )}
              </div>
            )}

            <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-3">
              {!posInfo ? (
                <p className="text-sm text-slate-500 text-center py-6">Toca una posición del rack<br />para ver qué tiene.</p>
              ) : (
                <>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-sm font-bold text-slate-600">{posInfo.Codigo}</span>
                    <span className={`text-xs font-bold px-2 py-0.5 rounded-md ${
                      estadoPosInfo === "ocupada" ? "bg-blue-700 text-white" : estadoPosInfo === "bloqueada" ? "bg-red-700 text-white" : "bg-slate-200 text-slate-700"
                    }`}>
                      {estadoPosInfo === "ocupada" ? "Ocupada" : estadoPosInfo === "bloqueada" ? "Bloqueada" : "Libre"}
                    </span>
                    <button onClick={() => setPosInfo(null)} aria-label="Cerrar detalle de la posición"
                      className="ml-auto w-9 h-9 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 text-xl leading-none">&times;</button>
                  </div>

                  {estadoPosInfo === "ocupada" && (
                    <>
                      <p className="font-mono text-3xl font-extrabold text-slate-900">{posInfo.PalletCodigo}</p>
                      {contenidoPosInfo ? (
                        <>
                          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
                            <dt className="text-slate-500">Masters</dt>
                            <dd className="font-semibold text-right">
                              {contenidoPosInfo.Masters}
                              {contenidoPosInfo.Salidos > 0 && (
                                <span className="text-slate-500 font-normal"> · {contenidoPosInfo.Salidos} despachado{contenidoPosInfo.Salidos === 1 ? "" : "s"}</span>
                              )}
                            </dd>
                            <dt className="text-slate-500">Peso</dt>
                            <dd className="font-semibold text-right">{fmtKg(contenidoPosInfo.PesoKg)} kg · {fmtKg(contenidoPosInfo.PesoLb)} lb</dd>
                            {posInfo.UbicadoEn && <>
                              <dt className="text-slate-500">Ubicado</dt>
                              <dd className="text-right">{fmtFecha(posInfo.UbicadoEn)}{posInfo.UbicadoPor ? ` · ${posInfo.UbicadoPor}` : ""}</dd>
                            </>}
                          </dl>
                          <div>
                            <p className="text-xs font-bold uppercase tracking-wide text-slate-500 mb-1.5">
                              {contenidoPosInfo.Lineas.length === 1 ? "Producto" : `${contenidoPosInfo.Lineas.length} productos`}
                            </p>
                            <ul className="space-y-1.5 max-h-64 overflow-y-auto pr-1">
                              {contenidoPosInfo.Lineas.map((l, i) => (
                                <li key={i} className="rounded-lg bg-slate-50 px-3 py-2 text-sm">
                                  <div className="flex justify-between gap-2">
                                    <span className="font-semibold">{l.Clase} · {l.Talla}</span>
                                    <span className="font-semibold tabular-nums whitespace-nowrap">{l.Masters} m · {fmtKg(l.PesoKg)} kg</span>
                                  </div>
                                  <div className="text-xs text-slate-600">{l.Proceso}</div>
                                  <div className="text-xs text-slate-600"><span className="font-mono">{l.Lote}</span>{l.Cliente ? ` · ${l.Cliente}` : ""}</div>
                                </li>
                              ))}
                            </ul>
                          </div>
                        </>
                      ) : (
                        <p className="text-sm text-slate-400">Cargando contenido…</p>
                      )}
                      {puedeEditar && (
                        <div className="space-y-2 pt-1">
                          <label htmlFor="motivo-desubicar" className="sr-only">Motivo de la des-ubicación</label>
                          <input id="motivo-desubicar" type="text" value={motivoAccion} onChange={e => setMotivoAccion(e.target.value)}
                            placeholder="Motivo de la des-ubicación..."
                            className="w-full min-h-[44px] border border-slate-300 rounded-xl px-3 text-sm focus:outline-none focus:ring-2 focus:ring-orange-300" />
                          <button onClick={handleDesubicar}
                            className="w-full min-h-[44px] rounded-xl bg-orange-600 text-white font-semibold hover:bg-orange-700 transition">
                            Des-ubicar (corrección)
                          </button>
                        </div>
                      )}
                    </>
                  )}

                  {estadoPosInfo === "bloqueada" && (
                    <>
                      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
                        <dt className="text-slate-500">Motivo</dt><dd className="font-medium text-right">{posInfo.MotivoBloqueo || "-"}</dd>
                        <dt className="text-slate-500">Bloqueada</dt><dd className="text-right">{fmtFecha(posInfo.BloqueadaEn)}{posInfo.BloqueadaPor ? ` · ${posInfo.BloqueadaPor}` : ""}</dd>
                      </dl>
                      {puedeEditar && (
                        <button onClick={() => handleBloqueo("desbloquear")}
                          className="w-full min-h-[44px] rounded-xl border border-slate-300 text-slate-700 font-semibold hover:bg-slate-50 transition">
                          Desbloquear posición
                        </button>
                      )}
                    </>
                  )}

                  {estadoPosInfo === "libre" && (
                    <>
                      <p className="text-sm text-slate-500">{palletActivo ? "Tócala de nuevo para seleccionarla." : "Escanea un pallet para poder seleccionarla."}</p>
                      {puedeEditar && (
                        <div className="space-y-2">
                          <label htmlFor="motivo-bloqueo" className="sr-only">Motivo del bloqueo</label>
                          <input id="motivo-bloqueo" type="text" value={motivoAccion} onChange={e => setMotivoAccion(e.target.value)}
                            placeholder="Motivo del bloqueo..."
                            className="w-full min-h-[44px] border border-slate-300 rounded-xl px-3 text-sm focus:outline-none focus:ring-2 focus:ring-red-300" />
                          <button onClick={() => handleBloqueo("bloquear")}
                            className="w-full min-h-[44px] rounded-xl border border-red-300 text-red-700 font-semibold hover:bg-red-50 transition">
                            Bloquear posición
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </>
              )}
            </div>

          </aside>
        </div>

        {/* ── Kardex reciente ── */}
        <section className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-100">
            <h3 className="text-xs font-bold text-slate-500 uppercase tracking-wide">Últimos movimientos</h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="text-slate-500 border-b border-slate-100">
                <tr>
                  <th className="px-4 py-2 text-left font-semibold">Fecha</th>
                  <th className="px-4 py-2 text-left font-semibold">Tipo</th>
                  <th className="px-4 py-2 text-left font-semibold">Pallet</th>
                  <th className="px-4 py-2 text-left font-semibold">Origen</th>
                  <th className="px-4 py-2 text-left font-semibold">Destino</th>
                  <th className="px-4 py-2 text-left font-semibold">Usuario</th>
                  <th className="px-4 py-2 text-left font-semibold">Motivo</th>
                </tr>
              </thead>
              <tbody>
                {movimientos.map(m => (
                  <tr key={m.MovimientoId} className="border-t border-slate-50">
                    <td className="px-4 py-2 whitespace-nowrap text-slate-600">{fmtFecha(m.Fecha)}</td>
                    <td className="px-4 py-2">
                      <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${TIPO_MOV_BADGE[m.Tipo] || "bg-gray-100 text-gray-600"}`}>{m.Tipo}</span>
                    </td>
                    <td className="px-4 py-2 font-mono font-semibold">{m.PalletCodigo}</td>
                    <td className="px-4 py-2 font-mono whitespace-nowrap">{m.PosicionOrigen || (m.NombreBodegaVirtual ? `BV ${m.NombreBodegaVirtual}` : "-")}</td>
                    <td className="px-4 py-2 font-mono whitespace-nowrap">{m.PosicionDestino || "-"}</td>
                    <td className="px-4 py-2 whitespace-nowrap">{m.Usuario || "-"}</td>
                    <td className="px-4 py-2 text-slate-600">{m.Motivo || "-"}</td>
                  </tr>
                ))}
                {!loading && movimientos.length === 0 && (
                  <tr><td colSpan={7} className="px-4 py-6 text-center text-slate-400">Sin movimientos todavía</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {/* ── Barra fija de confirmación (paso 3) — visible sin importar el scroll ── */}
      {palletActivo && seleccion && (
        <div className="fixed inset-x-0 bottom-0 z-40 bg-white/95 border-t-2 border-blue-600 shadow-[0_-8px_24px_rgba(16,24,40,0.14)]">
          <div className="max-w-screen-2xl mx-auto px-4 py-2.5 flex items-center gap-3 flex-wrap">
            <div>
              <div className="text-sm">
                Ubicar <span className="font-mono font-bold">{palletActivo.Codigo}</span> en <span className="font-mono font-bold">{seleccion.Codigo}</span>
              </div>
              <div className="text-[11px] text-slate-500">
                {mapa.Racks.find(r => r.RackId === seleccion.RackId)?.Nombre ?? "Rack"} · Nivel {seleccion.Nivel} · Posición {seleccion.Posicion} — al confirmar se asigna la ubicación y se registra el movimiento.
              </div>
            </div>
            <div className="ml-auto flex items-center gap-2">
              <button onClick={() => setSeleccion(null)}
                className="min-h-[44px] px-3 rounded-lg border border-slate-200 text-xs text-slate-600 hover:bg-slate-50 transition">
                Quitar selección
              </button>
              <button onClick={handleConfirmar} disabled={enviando}
                className="min-h-[44px] px-6 rounded-lg bg-blue-600 text-white text-sm font-bold hover:bg-blue-700 transition disabled:opacity-50">
                {enviando ? "Ubicando..." : "✓ Confirmar ubicación"}
              </button>
            </div>
          </div>
        </div>
      )}

      {modalInv === "diferencias" && hayInventario && (
        <DiferenciasModal inventarioId={inv.Inventario.InventarioId} puedeSupervisar={puedeSupervisar}
          onCerrar={() => setModalInv(null)} onCambio={() => { cambioInventario(); fetchTodo(); }}
          pedirConfirmacion={pedirConfirmacion} mostrarAlerta={mostrarAlerta} />
      )}
      {modalInv === "cierre" && hayInventario && (
        <CierreModal onCerrar={() => setModalInv(null)} mostrarAlerta={mostrarAlerta}
          onCerrado={async (r) => {
            setModalInv(null);
            est.cerrar();
            cambioInventario();
            fetchTodo();
            await mostrarAlerta(`Inventario #${r.InventarioId} cerrado. ${r.NoAparecieron} polín(es) no aparecieron · ${r.Ajustados} caja(s) a Ajustes${r.PolinAjuste ? ` (${r.PolinAjuste})` : ""}.`, "exito");
            handleReporte(r.InventarioId);
          }} />
      )}
      {aviso && <AvisoModal {...aviso} onCerrar={() => cerrar(true)} onCancelar={() => cerrar(false)} />}
    </>
  );
}
