import { useState, useEffect } from "react";
import { useAuth, authHeader } from "./context/AuthContext.jsx";
import LoginPage from "./pages/LoginPage.jsx";
import KioscoPage from "./pages/KioscoPage.jsx";
import MiProduccionPage from "./pages/MiProduccionPage.jsx";
import RankingProduccionPage from "./pages/RankingProduccionPage.jsx";
import MesaMovilPage from "./pages/MesaMovilPage.jsx";
import TransferenciasPage from "./pages/TransferenciasPage.jsx";
import UsuariosPage from "./pages/UsuariosPage.jsx";
import MovimientosAdminPage from "./pages/MovimientosAdminPage.jsx";
import TransferenciasAdminPage from "./pages/TransferenciasAdminPage.jsx";
import PlanificacionPage from "./pages/PlanificacionPage.jsx";
import PermisosPage from "./pages/PermisosPage.jsx";
import EquipoUniformesPage from "./pages/EquipoUniformesPage.jsx";
import PedidosClientesPage from "./pages/PedidosClientesPage.jsx";
import CatalogosPage from "./pages/CatalogosPage.jsx";
import DestajoPage from "./pages/DestajoPage.jsx";
import DescongeladoPage from "./pages/DescongeladoPage.jsx";
import TratamientoPage from "./pages/TratamientoPage.jsx";
import ClasificadoColaPage from "./pages/ClasificadoColaPage.jsx";
import EmpanizadoPage from "./pages/EmpanizadoPage.jsx";
import EtiquetadoPage from "./pages/EtiquetadoPage.jsx";
import ImpresionEtiquetasPage from "./pages/ImpresionEtiquetasPage.jsx";
import PalletsPage from "./pages/PalletsPage.jsx";
import BodegaFisicaPage from "./pages/BodegaFisicaPage.jsx";
import ExistenciaBodegaPage from "./pages/ExistenciaBodegaPage.jsx";
import RemisionesPage from "./pages/RemisionesPage.jsx";
import LiberarMateriaPrimaPage from "./pages/LiberarMateriaPrimaPage.jsx";
import ReportesPage from "./pages/ReportesPage.jsx";
import ImportacionesPage from "./pages/ImportacionesPage.jsx";
import BasculasPage from "./pages/BasculasPage.jsx";
import PesajeBasculaPage from "./pages/PesajeBasculaPage.jsx";
import EmpleadosTable from "./components/EmpleadosTable.jsx";
import CampanaNotificaciones from "./components/CampanaNotificaciones.jsx";
import BotonSalir from "./components/BotonSalir.jsx";
import { exportarEmpleados } from "./utils/exportExcel.js";
import EmpleadoModal from "./components/EmpleadoModal.jsx";
import BajaModal from "./components/BajaModal.jsx";
import ConfirmModal from "./components/ConfirmModal.jsx";

const API = "/api/empleados";

// ── Helper de permisos ─────────────────────────────────────────────
// Si permisos es null (usuario creado antes del sistema de permisos),
// se aplica el fallback según el rol guardado.
function hasPerm(user, mod, accion) {
  if (user?.rol === "admin" && !user?.permisos) return true;
  if (user?.permisos != null) return !!user.permisos[mod]?.[accion];
  // Fallback legacy: sin permisos configurados → acceso por rol
  if (user?.rol === "rrhh" || user?.rol === "readonly") {
    return mod === "empleados" && accion === "ver";
  }
  if (user?.rol === "kiosco") {
    return (mod === "kiosco" || mod === "kiosco_areas" || mod === "kiosco_destajo" || mod === "kiosco_ranking" || mod === "equipo") && accion === "ver";
  }
  return false;
}

// ── Íconos SVG inline ──────────────────────────────────────────────
const Icon = {
  empleados: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z" />,
  kiosco:    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />,
  transf:    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4" />,
  areas:     <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-5 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4" />,
  usuarios:  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />,
  planif:    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-3 7h3m-3 4h3m-6-4h.01M9 16h.01" />,
  tiposPermiso: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />,
  permisos:  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />,
  pedidos: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h2a2 2 0 014 0h2a2 2 0 012 2v14a2 2 0 01-2 2z" />,
  catalogos: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m0 12.75h7.5m-7.5 3H12M10.5 2.25H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z" />,
  // Destajo = materia prima y pesaje: balanza. Antes era un cubo, igual al de Descongelado y
  // Tratamiento y casi igual al de Bodega; en el menú no se distinguían.
  destajo:   <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M12 3v17.25m0 0c-1.472 0-2.882.265-4.185.75M12 20.25c1.472 0 2.882.265 4.185.75M18.75 4.97A48.416 48.416 0 0012 4.5c-2.291 0-4.545.16-6.75.47m13.5 0c1.01.143 2.01.317 3 .52m-3-.52l2.62 10.726c.122.499-.106 1.028-.589 1.202a5.988 5.988 0 01-2.031.352 5.988 5.988 0 01-2.031-.352c-.483-.174-.711-.703-.59-1.202L18.75 4.971zm-16.5.52c.99-.203 1.99-.377 3-.52m0 0l2.62 10.726c.122.499-.106 1.028-.589 1.202a5.989 5.989 0 01-2.031.352 5.989 5.989 0 01-2.031-.352c-.483-.174-.711-.703-.59-1.202L5.25 4.971z" />,
  // Copo de nieve: lo que se descongela.
  descongelado: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9M12 3l-2 2m2-2l2 2M12 21l-2-2m2 2l2-2M4.2 7.5l.73 2.73M4.2 7.5l2.73-.73M19.8 16.5l-.73-2.73M19.8 16.5l-2.73.73M4.2 16.5l2.73.73M4.2 16.5l.73-2.73M19.8 7.5l-2.73-.73M19.8 7.5l-.73 2.73" />,
  // Embudo: Clasificado Cola separa por talla.
  clasificado: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M12 3c2.755 0 5.455.232 8.083.678.533.09.917.556.917 1.096v1.044a2.25 2.25 0 01-.659 1.591l-5.432 5.432a2.25 2.25 0 00-.659 1.591v2.927a2.25 2.25 0 01-1.244 2.013L9.75 21v-6.568a2.25 2.25 0 00-.659-1.591L3.659 7.409A2.25 2.25 0 013 5.818V4.774c0-.54.384-1.006.917-1.096A48.32 48.32 0 0112 3z" />,
  // Capas apiladas: el producto empanizado (camarón, harina, empaque).
  empanizado: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M6.429 9.75L2.25 12l4.179 2.25m0-4.5l5.571 3 5.571-3m-11.142 0L2.25 7.5 12 2.25l9.75 5.25-4.179 2.25m0 0L21.75 12l-4.179 2.25m0 0l4.179 2.25L12 21.75 2.25 16.5l4.179-2.25m11.142 0l-5.571 3-5.571-3" />,
  // Matraz: el tratamiento químico.
  tratamiento: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M9.75 3.104v5.714a2.25 2.25 0 01-.659 1.591L5 14.5M9.75 3.104c-.251.023-.501.05-.75.082m.75-.082a24.301 24.301 0 014.5 0m0 0v5.714c0 .597.237 1.17.659 1.591L19.8 15.3M14.25 3.104c.251.023.501.05.75.082M19.8 15.3l-1.57.393A9.065 9.065 0 0112 15a9.065 9.065 0 00-6.23-.693L5 14.5m14.8.8l1.402 1.402c1.232 1.232.65 3.318-1.067 3.611A48.309 48.309 0 0112 21c-2.773 0-5.491-.235-8.135-.687-1.718-.293-2.3-2.379-1.067-3.61L5 14.5" />,
  etiquetado: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M9.568 3H5.25A2.25 2.25 0 003 5.25v4.318c0 .597.237 1.169.659 1.591l9.581 9.581a2.25 2.25 0 003.182 0l4.318-4.318a2.25 2.25 0 000-3.182L10.16 3.66A2.25 2.25 0 008.568 3zM6 6h.008v.008H6V6z" />,
  imprimir: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M6.72 13.829c-.24.03-.48.062-.72.096m.72-.096a42.415 42.415 0 0110.56 0m-10.56 0L6.34 18m10.94-4.171c.24.03.48.062.72.096m-.72-.096L17.66 18m0 0l.229 2.523a1.125 1.125 0 01-1.12 1.227H7.231c-.662 0-1.18-.568-1.12-1.227L6.34 18m11.318 0h1.091A2.25 2.25 0 0021 15.75V9.456c0-1.081-.768-2.015-1.837-2.175a48.055 48.055 0 00-1.913-.247M6.34 18H5.25A2.25 2.25 0 013 15.75V9.456c0-1.081.768-2.015 1.837-2.175a48.041 48.041 0 011.913-.247m10.5 0a48.536 48.536 0 00-10.5 0m10.5 0V3.375c0-.621-.504-1.125-1.125-1.125h-8.25c-.621 0-1.125.504-1.125 1.125v3.659M18 10.5h.008v.008H18V10.5zm-3 0h.008v.008H15V10.5z" />,
  bodega: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M20.25 7.5l-8.25-4.5-8.25 4.5m16.5 0l-8.25 4.5m8.25-4.5v9l-8.25 4.5m0-9L3.75 7.5m8.25 4.5v9M3.75 7.5v9l8.25 4.5M12 12.75l4.5-2.475M12 12.75l-4.5-2.475" />,
  ubicaciones: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M15 10.5a3 3 0 11-6 0 3 3 0 016 0zM19.5 10.5c0 7.142-7.5 11.25-7.5 11.25S4.5 17.642 4.5 10.5a7.5 7.5 0 1115 0z" />,
  existencias: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M3.75 3.75v16.5h16.5M7.5 15.75l3-3 3 3 4.5-4.5" />,
  // Gráfica de área: Reportes (panorama de planta, permiso `gerencia`).
  gerencia: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M3 3v18h18M7 15l4-4 3 3 6-6" />,
  // Señal de conexión: las básculas y si están en línea.
  basculas: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M8.288 15.038a5.25 5.25 0 017.424 0M5.106 11.856c3.807-3.808 9.98-3.808 13.788 0M1.924 8.674c5.565-5.565 14.587-5.565 20.152 0M12.53 18.22l-.53.53-.53-.53a.75.75 0 011.06 0z" />,
  // Candado abierto: liberar el contenedor importado.
  liberar: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M13.5 10.5V6.75a4.5 4.5 0 119 0v3.75M3.75 21.75h10.5a2.25 2.25 0 002.25-2.25v-6.75a2.25 2.25 0 00-2.25-2.25H3.75a2.25 2.25 0 00-2.25 2.25v6.75a2.25 2.25 0 002.25 2.25z" />,
  // Barco: la materia prima que llega importada en contenedor.
  importaciones: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M3 15l1.5 4.5h15L21 15M3 15h18M3 15l2-6h14l2 6M8 9V5h8v4M12 5V3" />,
  remisiones: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M8.25 18.75a1.5 1.5 0 01-3 0m3 0a1.5 1.5 0 00-3 0m3 0h6m-9 0H3.375a1.125 1.125 0 01-1.125-1.125V14.25m17.25 4.5a1.5 1.5 0 01-3 0m3 0a1.5 1.5 0 00-3 0m3 0h1.125c.621 0 1.129-.504 1.09-1.124a17.902 17.902 0 00-3.213-9.193 2.056 2.056 0 00-1.58-.86H14.25M16.5 18.75h-2.25m0-11.177v-.958c0-.568-.422-1.048-.987-1.106a48.554 48.554 0 00-10.026 0 1.106 1.106 0 00-.987 1.106v7.635m12-6.677v6.677m0 4.5v-4.5m0 0h-12" />,
};

// ── Sección Empleados ──────────────────────────────────────────────
function EmpleadosSection({ canCrear, canEditar, canBaja }) {
  const { logout } = useAuth();
  const [empleados, setEmpleados] = useState([]);
  const [loading, setLoading]     = useState(true);
  const [search, setSearch]       = useState("");
  const [filtroEstado, setFiltroEstado] = useState("Activo");
  const [modal, setModal]         = useState({ open: false, empleado: null });
  const [bajaModal, setBajaModal] = useState({ open: false, empleado: null });
  const [confirm, setConfirm]     = useState({ open: false, empleado: null, ultimaBaja: null });

  const fetchEmpleados = async () => {
    setLoading(true);
    try {
      const res = await fetch(API, { headers: authHeader() });
      if (res.status === 401) { logout(); return; }
      const data = await res.json();
      if (Array.isArray(data)) setEmpleados(data);
    } finally { setLoading(false); }
  };
  useEffect(() => { fetchEmpleados(); }, []);

  const handleSave = async (formData) => {
    const isEdit = !!formData.Codigo && empleados.some(e => e.Codigo === formData.Codigo);
    const res = await fetch(isEdit ? `${API}/${formData.Codigo}` : API, {
      method: isEdit ? "PUT" : "POST",
      headers: { "Content-Type": "application/json", ...authHeader() },
      body: JSON.stringify(formData),
    });
    if (res.ok) { setModal({ open: false, empleado: null }); fetchEmpleados(); }
    else { const err = await res.json(); alert("Error: " + err.error); }
  };

  // Si la persona marcó o pesó DESPUÉS de la fecha de baja, el servidor no guarda y avisa (409): o la
  // fecha está mal, o es la persona equivocada, u otra persona usa su código (12 nov 2026). Se guarda
  // solo si quien da la baja lo confirma.
  const handleBaja = async (codigo, datosBaja) => {
    const enviar = (datos) => fetch(`${API}/${codigo}`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json", ...authHeader() },
      body: JSON.stringify(datos),
    });
    let res = await enviar(datosBaja);
    if (res.status === 409) {
      const { aviso } = await res.json().catch(() => ({}));
      const [a, m, d] = String(datosBaja.FechaBaja).split("-");
      const lineas = [
        `${codigo} tiene actividad DESPUÉS del ${d}/${m}/${a}:`,
        aviso?.Marcajes ? `• ${aviso.Marcajes} marcaje(s), el último ${aviso.UltimoMarcaje}` : null,
        aviso?.Pesadas ? `• ${aviso.Pesadas} pesada(s), la última ${aviso.UltimaPesada}` : null,
        "",
        "Revise la fecha y que sea la persona correcta. Si dejó de venir, alguien más podría estar usando su código.",
        "",
        "¿Dar de baja con esa fecha de todos modos?",
      ].filter(l => l !== null);
      if (!window.confirm(lineas.join("\n"))) return;
      res = await enviar({ ...datosBaja, Confirmar: true });
    }
    if (res.ok) { setBajaModal({ open: false, empleado: null }); fetchEmpleados(); }
    else { const err = await res.json().catch(() => ({})); alert("Error: " + (err.error || "no se pudo dar de baja")); }
  };

  const abrirReactivar = (emp) => {
    setConfirm({ open: true, empleado: emp, ultimaBaja: null });
    fetch(`${API}/${emp.Codigo}/bajas`, { headers: authHeader() })
      .then(r => r.json())
      .then(data => { if (Array.isArray(data) && data.length > 0) setConfirm(prev => ({ ...prev, ultimaBaja: data[0] })); })
      .catch(() => {});
  };

  const handleReactivar = async (codigo) => {
    const res = await fetch(`${API}/${codigo}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", ...authHeader() },
      body: JSON.stringify({ Estado: "Activo" }),
    });
    if (res.ok) { setConfirm({ open: false, empleado: null, ultimaBaja: null }); fetchEmpleados(); }
    else { const text = await res.text(); let msg = `HTTP ${res.status}`; try { msg = JSON.parse(text).error ?? msg; } catch { msg = text.slice(0, 120) || msg; } alert("Error al reactivar: " + msg); }
  };

  const q = search.toLowerCase();
  const filtrados = empleados.filter(e => {
    const matchEstado = filtroEstado === "Todos" || e.Estado === filtroEstado;
    const matchSearch = !q || String(e.NombreCompleto ?? "").toLowerCase().includes(q) || String(e.Codigo ?? "").toLowerCase().includes(q) || String(e.DPI ?? "").toLowerCase().includes(q) || String(e.CodigoEtalent ?? "").toLowerCase().includes(q);
    return matchEstado && matchSearch;
  });

  return (
    <>
      <div className="flex flex-wrap gap-3 items-center mb-4">
        <input type="text" placeholder="Buscar por nombre, código, DPI o etalent..."
          value={search} onChange={e => setSearch(e.target.value)}
          className="border border-gray-300 rounded-lg px-3 py-2 text-sm w-72 focus:outline-none focus:ring-2 focus:ring-blue-400" />
        <div className="flex gap-1 bg-gray-200 rounded-lg p-1">
          {["Activo","Baja","Todos"].map(est => (
            <button key={est} onClick={() => setFiltroEstado(est)}
              className={`px-3 py-1 rounded-md text-sm font-medium transition ${filtroEstado === est ? "bg-white shadow text-blue-700" : "text-gray-600 hover:text-gray-800"}`}>
              {est}
            </button>
          ))}
        </div>
        <span className="text-sm text-gray-500 ml-auto">{filtrados.length} empleado{filtrados.length !== 1 ? "s" : ""}</span>
        {/* Exporta lo filtrado, no la tabla completa: el botón sale de la misma lista que se está
            viendo, así que el filtro de estado y la búsqueda ya vienen aplicados en el archivo. */}
        {filtrados.length > 0 && (
          <button onClick={() => exportarEmpleados(filtrados, filtroEstado)}
            className="flex items-center gap-1.5 bg-green-600 hover:bg-green-700 text-white text-sm font-semibold px-3 py-2 rounded-lg transition">
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
            </svg>
            Exportar Excel
          </button>
        )}
        {canCrear && (
          <button onClick={() => setModal({ open: true, empleado: null })}
            className="bg-blue-600 text-white font-semibold px-4 py-2 rounded-lg hover:bg-blue-700 transition text-sm">
            + Nuevo
          </button>
        )}
      </div>

      <EmpleadosTable empleados={filtrados} loading={loading} isAdmin={canEditar || canBaja}
        mostrarBaja={filtroEstado === "Baja"}
        onEdit={canEditar ? (emp => setModal({ open: true, empleado: emp })) : null}
        onBaja={canBaja ? (emp => setBajaModal({ open: true, empleado: emp })) : null}
        onReactivar={canEditar ? abrirReactivar : null} />

      {modal.open && (canCrear || (canEditar && modal.empleado)) && (
        <EmpleadoModal empleado={modal.empleado} onSave={handleSave}
          onClose={() => setModal({ open: false, empleado: null })} />
      )}
      {bajaModal.open && canBaja && (
        <BajaModal empleado={bajaModal.empleado}
          onConfirm={(datos) => handleBaja(bajaModal.empleado.Codigo, datos)}
          onClose={() => setBajaModal({ open: false, empleado: null })} />
      )}
      {confirm.open && canEditar && (
        <ConfirmModal empleado={confirm.empleado} ultimaBaja={confirm.ultimaBaja}
          onConfirm={() => handleReactivar(confirm.empleado.Codigo)}
          onClose={() => setConfirm({ open: false, empleado: null, ultimaBaja: null })} />
      )}
    </>
  );
}

// ── Dashboard principal ────────────────────────────────────────────
// `inicio` = { seccion, tab } para abrir directo en una sección; hoy solo lo usa #/mesas.
function Dashboard({ inicio }) {
  const { user, logout } = useAuth();
  const perm = (mod, accion) => hasPerm(user, mod, accion);

  const nav = [];
  if (perm("empleados",      "ver")) nav.push({ key: "empleados", label: "Empleados",          icon: "empleados" });
  if (perm("movimientos",    "ver")) nav.push({ key: "kiosco",    label: "Entradas / Salidas",  icon: "kiosco"   });
  if (perm("transferencias", "ver")) nav.push({ key: "transf",    label: "Transferencias",      icon: "transf"   });
  if (perm("planificacion",   "ver")) nav.push({ key: "planif",    label: "Planificación",       icon: "planif"   });
  if (perm("descongelado",   "ver")) nav.push({ key: "descongelado", label: "Descongelado",     icon: "descongelado" });
  if (perm("clasificado_cola", "ver")) nav.push({ key: "clasificado", label: "Clasificado Cola", icon: "clasificado" });
  if (perm("tratamiento",    "ver")) nav.push({ key: "tratamiento",  label: "Tratamiento",      icon: "tratamiento"  });
  // Empanizado: también con solo `empanizado.reporte` (quien revisa la producción para el pago).
  const verEmpanizado = perm("empanizado", "ver") || perm("empanizado", "reporte");
  if (verEmpanizado)                 nav.push({ key: "empanizado",   label: "Empanizado",       icon: "empanizado"   });
  // Destajo también aparece con solo `mesas.reporte` (supervisores que consultan la producción por
  // mesa); adentro DestajoPage muestra solo las pestañas de cada permiso.
  const verDestajo = perm("destajo", "ver") || perm("mesas", "reporte");
  if (verDestajo)                    nav.push({ key: "destajo",   label: "Destajo",             icon: "destajo"  });
  if (perm("pedidos",        "ver")) nav.push({ key: "pedidos",   label: "Pedidos",             icon: "pedidos" });
  if (perm("importaciones",  "ver")) nav.push({ key: "importaciones", label: "Importaciones MP", icon: "importaciones" });
  if (perm("etiquetado",     "ver")) nav.push({ key: "etiquetado", label: "Agrupación",          icon: "etiquetado" });
  if (perm("etiquetado",     "imprimir")) nav.push({ key: "imprimirEtiquetas", label: "Impresión de Etiquetas", icon: "imprimir" });
  if (perm("bodega",        "ver")) nav.push({ key: "bodega",     label: "Bodega — Pallets",     icon: "bodega"   });
  if (perm("bodega",        "ver")) nav.push({ key: "bodegaFisica", label: "Bodega — Ubicaciones", icon: "ubicaciones" });
  if (perm("bodega",        "ver")) nav.push({ key: "bodegaExistencias", label: "Bodega — Existencias", icon: "existencias" });
  if (perm("remisiones",    "ver")) nav.push({ key: "remisiones", label: "Bodega — Remisiones",   icon: "remisiones" });
  if (perm("liberar_mp",    "ver")) nav.push({ key: "liberarMP",  label: "Liberar materia prima", icon: "liberar" });
  if (perm("gerencia",      "ver")) nav.push({ key: "reportes",   label: "Reportes",              icon: "gerencia" });
  if (perm("basculas", "ver") || perm("basculas", "reporte")) nav.push({ key: "basculas",   label: "Básculas",              icon: "basculas" });
  if (perm("permisos",       "ver")) nav.push({ key: "permisos",  label: "Permisos",            icon: "permisos" });
  if (perm("usuarios",       "ver")) nav.push({ key: "usuarios",  label: "Usuarios",            icon: "usuarios" });
  // Mesas de Pelado, Tarifas, Áreas y Tipos de Permiso viven dentro de Catálogos, cada una con su
  // permiso propio: basta cualquiera de ellos para entrar (y adentro solo se ven sus pestañas).
  const verCatalogos = perm("catalogos", "ver") || perm("mesas", "ver") || perm("mesas_empanizado", "ver") || perm("tarifas", "ver")
    || perm("areas", "ver") || perm("tipos_permiso", "ver");
  if (verCatalogos)                  nav.push({ key: "catalogos", label: "Catálogos",           icon: "catalogos" });

  const [seccion, setSeccion] = useState(() =>
    nav.some(n => n.key === inicio?.seccion) ? inicio.seccion : (nav[0]?.key ?? "empleados"));
  // En escritorio el sidebar inicia expandido; en móvil inicia oculto (se abre como overlay)
  // para no robarle ancho a la pantalla angosta.
  const [sidebarOpen, setSidebarOpen] = useState(() => window.matchMedia("(min-width: 768px)").matches);

  const seleccionarSeccion = (key) => {
    setSeccion(key);
    if (!window.matchMedia("(min-width: 768px)").matches) setSidebarOpen(false);
  };

  const TITULOS = {
    empleados: "Empleados",
    kiosco:    "Entradas / Salidas — Corrección",
    transf:    "Transferencias — Corrección",
    planif:    "Planificación por Área",
    descongelado: "Descongelado de Materia Prima",
    clasificado: "Clasificado Cola — Talla por termo",
    tratamiento: "Tratamiento de Camarón",
    empanizado: "Empanizado — Lotes y producción",
    destajo:   "Destajo — Materia Prima y Pesaje",
    etiquetado: "Agrupación — Orden de Trabajo",
    imprimirEtiquetas: "Impresión de Etiquetas",
    bodega:    "Bodega — Pallets y Escaneo",
    bodegaFisica: "Bodega — Recepción y Ubicaciones",
    bodegaExistencias: "Bodega — Existencias",
    remisiones: "Bodega — Remisiones y Despacho",
    liberarMP: "Liberar materia prima",
    reportes: "Reportes",
    basculas: "Básculas — Equipos en línea",
    permisos:  "Permisos",
    usuarios:  "Usuarios",
    pedidos: "Pedidos y Clientes",
    importaciones: "Importaciones de Materia Prima",
    catalogos: "Catálogos de Producción",
  };

  const ROL_BADGE = {
    admin:    { label: "Administrador", cls: "bg-yellow-400 text-yellow-900" },
    readonly: { label: "Solo lectura",  cls: "bg-blue-500 text-white"        },
    rrhh:     { label: "RRHH",          cls: "bg-blue-500 text-white"        },
    kiosco:   { label: "Kiosco",        cls: "bg-purple-500 text-white"      },
  };
  const badge = ROL_BADGE[user?.rol] ?? { label: user?.rol, cls: "bg-gray-400 text-white" };

  return (
    <div className="min-h-screen bg-gray-100 flex flex-col">

      {/* Header */}
      {/* z-40: el panel de la campana va dentro y debe quedar sobre los encabezados fijos de las tablas (hasta z-30); los modales (z-50+) siguen encima. */}
      <header className="bg-blue-800 text-white shadow-md z-40 shrink-0">
        <div className="px-4 py-3 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <button onClick={() => setSidebarOpen(o => !o)}
              className="p-1.5 rounded-lg hover:bg-blue-600 transition" title="Menú">
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
              </svg>
            </button>
            <div>
              <h1 className="text-lg font-bold tracking-wide leading-none">ORO BI</h1>
              <p className="text-blue-200 text-xs mt-0.5">Planta Proceso · Oropsa</p>
            </div>
          </div>

          <div className="flex items-center gap-4">
            {perm("kiosco", "ver") && (
              <a href="#/kiosco" onClick={() => { window.location.hash = "#/kiosco"; }}
                className="hidden sm:flex items-center gap-1.5 text-blue-200 hover:text-white text-xs border border-blue-200 px-2.5 py-1.5 rounded-lg transition">
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                Kiosco E/S
              </a>
            )}
            {perm("kiosco_areas", "ver") && (
              <a href="#/transferencias" onClick={() => { window.location.hash = "#/transferencias"; }}
                className="hidden sm:flex items-center gap-1.5 text-blue-200 hover:text-white text-xs border border-blue-200 px-2.5 py-1.5 rounded-lg transition">
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4" />
                </svg>
                Transferencias Áreas
              </a>
            )}
            {perm("equipo", "ver") && (
              <a href="#/equipo" onClick={() => { window.location.hash = "#/equipo"; }}
                className="hidden sm:flex items-center gap-1.5 text-blue-200 hover:text-white text-xs border border-blue-200 px-2.5 py-1.5 rounded-lg transition">
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4" />
                </svg>
                Asignación Uniformes
              </a>
            )}
            {perm("kiosco_destajo", "ver") && (
              <a href="#/mi-produccion" onClick={() => { window.location.hash = "#/mi-produccion"; }}
                className="hidden sm:flex items-center gap-1.5 text-blue-200 hover:text-white text-xs border border-blue-200 px-2.5 py-1.5 rounded-lg transition">
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" />
                </svg>
                Mi Producción
              </a>
            )}
            {perm("kiosco_ranking", "ver") && (
              <a href="#/ranking-produccion" onClick={() => { window.location.hash = "#/ranking-produccion"; }}
                className="hidden sm:flex items-center gap-1.5 text-blue-200 hover:text-white text-xs border border-blue-200 px-2.5 py-1.5 rounded-lg transition">
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" />
                </svg>
                Ranking Producción
              </a>
            )}
            {perm("pesaje_bascula", "usar") && (
              <a href="#/pesaje" onClick={() => { window.location.hash = "#/pesaje"; }}
                className="hidden sm:flex items-center gap-1.5 text-blue-200 hover:text-white text-xs border border-blue-200 px-2.5 py-1.5 rounded-lg transition">
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 3v17.25M5.25 4.97c2.2-.31 4.47-.47 6.75-.47s4.55.16 6.75.47M5.25 4.97L2.6 15.7c.75.5 1.8.8 2.65.8s1.9-.3 2.65-.8L5.25 4.97zm13.5 0L16.1 15.7c.75.5 1.8.8 2.65.8s1.9-.3 2.65-.8L18.75 4.97zM8 20.25h8" />
                </svg>
                Pesaje en báscula
              </a>
            )}

            <CampanaNotificaciones usuario={user?.username}
              onIrPedidos={perm("pedidos", "ver") ? () => seleccionarSeccion("pedidos") : undefined} />
            <div className="hidden sm:block text-right">
              <p className="text-sm font-medium leading-none">{user?.nombre}</p>
              <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${badge.cls}`}>
                {badge.label}
              </span>
            </div>
            <BotonSalir onSalir={logout} />
          </div>
        </div>
      </header>

      {/* Cuerpo con sidebar */}
      <div className="flex flex-1 overflow-hidden">

        {/* Fondo oscuro tras el sidebar cuando está abierto como overlay en móvil */}
        {sidebarOpen && (
          <div className="fixed inset-0 bg-black/40 z-30 md:hidden" onClick={() => setSidebarOpen(false)} />
        )}

        <aside className={
          sidebarOpen
            ? "fixed inset-y-0 left-0 z-40 w-64 bg-white border-r border-gray-200 shadow-lg flex flex-col transition-transform duration-200 md:static md:z-auto md:w-52 md:shadow-sm"
            : "fixed inset-y-0 left-0 z-40 w-64 -translate-x-full bg-white border-r border-gray-200 shadow-lg flex flex-col transition-transform duration-200 md:static md:translate-x-0 md:z-auto md:w-14 md:shadow-sm md:overflow-hidden"
        }>
          <nav className="flex-1 py-3 overflow-y-auto">
            {nav.map(item => {
              const active = seccion === item.key;
              return (
                <button key={item.key} onClick={() => seleccionarSeccion(item.key)}
                  title={item.label}
                  className={`w-full flex items-center gap-3 px-3.5 py-3 text-sm font-medium transition-all ${
                    active ? "bg-blue-50 text-blue-700 border-r-2 border-blue-600" : "text-gray-600 hover:bg-gray-50 hover:text-gray-900"
                  }`}>
                  <svg className="w-5 h-5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    {Icon[item.icon]}
                  </svg>
                  {sidebarOpen && <span className="truncate">{item.label}</span>}
                </button>
              );
            })}
          </nav>
        </aside>

        <main className="flex-1 min-w-0 overflow-auto">
          <div className="px-4 py-4 sm:px-6 sm:py-5">
            {seccion !== "destajo" && <h2 className="text-xl font-bold text-gray-800 mb-5">{TITULOS[seccion]}</h2>}

            {seccion === "empleados" && perm("empleados", "ver") && (
              <EmpleadosSection
                canCrear={perm("empleados", "crear")}
                canEditar={perm("empleados", "editar")}
                canBaja={perm("empleados", "baja")}
              />
            )}
            {seccion === "kiosco"   && perm("movimientos",    "ver") && <MovimientosAdminPage />}
            {seccion === "transf"   && perm("transferencias", "ver") && <TransferenciasAdminPage />}
            {seccion === "planif"   && perm("planificacion",   "ver") && <PlanificacionPage />}
            {seccion === "descongelado" && perm("descongelado", "ver") && <DescongeladoPage />}
            {seccion === "clasificado"  && perm("clasificado_cola", "ver") && <ClasificadoColaPage />}
            {seccion === "tratamiento"  && perm("tratamiento",  "ver") && <TratamientoPage />}
            {seccion === "empanizado"   && verEmpanizado && <EmpanizadoPage />}
            {seccion === "destajo"  && verDestajo && <DestajoPage tabInicial={inicio?.tab} />}
            {seccion === "pedidos"   && perm("pedidos",       "ver") && <PedidosClientesPage />}
            {seccion === "importaciones" && perm("importaciones", "ver") && <ImportacionesPage />}
            {seccion === "etiquetado" && perm("etiquetado",    "ver") && <EtiquetadoPage />}
            {seccion === "imprimirEtiquetas" && perm("etiquetado", "imprimir") && <ImpresionEtiquetasPage />}
            {seccion === "bodega"   && perm("bodega",          "ver") && <PalletsPage />}
            {seccion === "bodegaFisica" && perm("bodega",      "ver") && <BodegaFisicaPage />}
            {seccion === "bodegaExistencias" && perm("bodega", "ver") && <ExistenciaBodegaPage />}
            {seccion === "remisiones" && perm("remisiones", "ver") && <RemisionesPage />}
            {seccion === "liberarMP" && perm("liberar_mp", "ver") && <LiberarMateriaPrimaPage />}
            {seccion === "reportes" && perm("gerencia", "ver") && <ReportesPage />}
            {seccion === "basculas" && (perm("basculas", "ver") || perm("basculas", "reporte")) && (
              <BasculasPage puedeVer={perm("basculas", "ver")} puedeConfigurar={perm("basculas", "configurar")} puedeComandos={perm("basculas", "comandos")} />
            )}
            {seccion === "permisos" && perm("permisos",       "ver") && <PermisosPage />}
            {seccion === "usuarios" && perm("usuarios",       "ver") && <UsuariosPage />}
            {seccion === "catalogos" && verCatalogos && <CatalogosPage />}
          </div>
        </main>
      </div>
    </div>
  );
}

// ── App root ───────────────────────────────────────────────────────
export default function App() {
  const { user, loading } = useAuth();
  const [hash, setHash] = useState(window.location.hash);

  useEffect(() => {
    const onHash = () => setHash(window.location.hash);
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  if (loading) return (
    <div className="min-h-screen flex items-center justify-center bg-blue-700">
      <div className="w-8 h-8 border-4 border-white border-t-transparent rounded-full animate-spin" />
    </div>
  );

  // Pantallas de terminal de kiosco: requieren una sesión con permiso sobre ese módulo.
  // Sin sesión válida, cualquier hash de kiosco cae a LoginPage en vez de exponer la pantalla.
  const KIOSCO_ROUTES = {
    "#/kiosco":        { mod: "kiosco",        Page: KioscoPage },
    "#/transferencias": { mod: "kiosco_areas", Page: TransferenciasPage },
    "#/equipo":        { mod: "equipo",        Page: EquipoUniformesPage },
    "#/mi-produccion": { mod: "kiosco_destajo", Page: MiProduccionPage },
    "#/ranking-produccion": { mod: "kiosco_ranking", Page: RankingProduccionPage },
  };
  // QR pegado en cada mesa de pelado: #/mesa/MESA03. Va aparte de KIOSCO_ROUTES porque lleva el
  // código en la dirección (no es match exacto) y porque quien ya inició sesión sin el permiso debe
  // ver "sin permiso", no la pantalla de login como si no hubiera entrado. Sin sesión cae a
  // LoginPage y, como el hash se conserva, al entrar llega directo a la mesa.
  if (hash.startsWith("#/mesa/")) {
    if (!user) return <LoginPage />;
    if (!hasPerm(user, "mesas", "reporte")) return (
      <div className="min-h-screen flex flex-col items-center justify-center gap-3 bg-gray-100 px-6 text-center">
        <p className="text-lg font-semibold text-gray-800">Sin permiso para ver la producción por mesa</p>
        <p className="text-sm text-gray-600">Pide que te asignen "Ver reporte" en Mesas de Pelado.</p>
        <a href="#/" className="text-sm text-blue-700">Abrir el sistema</a>
      </div>
    );
    return <MesaMovilPage codigo={decodeURIComponent(hash.slice("#/mesa/".length)).toUpperCase()} />;
  }

  // Pesaje en báscula: pantalla del cabezal, con permiso propio (aparte de la configuración de básculas).
  if (hash === "#/pesaje") {
    if (!user) return <LoginPage />;
    if (!hasPerm(user, "pesaje_bascula", "usar")) return (
      <div className="min-h-screen flex flex-col items-center justify-center gap-3 bg-gray-100 px-6 text-center">
        <p className="text-lg font-semibold text-gray-800">Sin permiso para pesar en báscula</p>
        <p className="text-sm text-gray-600">Pide que te asignen "Báscula · Pesaje" en Usuarios.</p>
        <a href="#/" className="text-sm text-blue-700">Abrir el sistema</a>
      </div>
    );
    return <PesajeBasculaPage />;
  }

  const kioscoRoute = KIOSCO_ROUTES[hash];
  if (kioscoRoute) {
    if (!user || !hasPerm(user, kioscoRoute.mod, "ver")) return <LoginPage />;
    const { Page } = kioscoRoute;
    return <Page />;
  }

  if (!user) return <LoginPage />;

  // Si solo tiene acceso a pantallas kiosco → redirigir directamente
  const hasDashboard = ["empleados","movimientos","transferencias","planificacion","areas","permisos","tipos_permiso","usuarios"]
    .some(m => hasPerm(user, m, "ver"));
  if (!hasDashboard) {
    if (hasPerm(user, "kiosco", "ver"))       return <KioscoPage />;
    if (hasPerm(user, "kiosco_areas", "ver")) return <TransferenciasPage />;
    if (hasPerm(user, "kiosco_destajo", "ver")) return <MiProduccionPage />;
    if (hasPerm(user, "equipo", "ver"))       return <EquipoUniformesPage />;
    if (hasPerm(user, "pesaje_bascula", "usar")) return <PesajeBasculaPage />;
  }

  // "Abrir el sistema" desde el QR de una mesa: entra a Destajo → Por Mesa en vez de la primera
  // sección del menú. Sin sesión, LoginPage conserva el hash y al entrar llega aquí igual.
  const inicio = hash === "#/mesas" ? { seccion: "destajo", tab: "porMesa" } : undefined;
  return <Dashboard inicio={inicio} />;
}
