import { useState, useEffect } from "react";
import { authHeader, useAuth, usePuede } from "../context/AuthContext.jsx";
import { useColWidths, useOrden, ordenarFilas, Th, Colgroup } from "../components/ResizableTh.jsx";

const API = "/api/usuarios";

const COL_DEFAULTS = { usuario: 130, nombre: 190, rol: 130, modulos: 260, estado: 100, acciones: 110 };
const COLS = Object.keys(COL_DEFAULTS);

// ── Estructura de módulos y acciones ──────────────────────────────────
// Cada grupo (separador) organiza visualmente la matriz
const MODULOS = [
  // ── Gestión de personal
  { key: "empleados",      label: "Empleados",                      acciones: ["ver","crear","editar","baja"],     grupo: "Personal" },
  // ── Kioscos físicos (tablets dedicadas)
  { key: "kiosco",         label: "Kiosco · Entrada / Salida",      acciones: ["ver"],                             grupo: "Kioscos"  },
  { key: "kiosco_areas",   label: "Kiosco · Transferencia de Áreas", acciones: ["ver"],                            grupo: "Kioscos"  },
  { key: "kiosco_destajo", label: "Kiosco · Mi Producción (Destajo)", acciones: ["ver"],                           grupo: "Kioscos"  },
  { key: "kiosco_ranking", label: "Kiosco · Ranking de Producción",  acciones: ["ver"],                            grupo: "Kioscos"  },
  { key: "equipo",         label: "Kiosco · Entrega de Uniformes",  acciones: ["ver"],                             grupo: "Kioscos"  },
  // Pantalla de pesaje del cabezal (#/pesaje). Aparte de "Básculas" (configuración) para dársela a
  // quien pesa. "anular_caja" quita una caja ya guardada: es de supervisor.
  { key: "pesaje_bascula", label: "Báscula · Pesaje",               acciones: ["usar","anular_caja"],              grupo: "Kioscos"  },
  // ── Módulo de Entradas/Salidas (corrección admin)
  { key: "movimientos",    label: "Entradas / Salidas — Corrección", acciones: ["ver","editar","eliminar"],         grupo: "Admin"    },
  // ── Módulo de Transferencias (corrección + futuras páginas)
  { key: "transferencias", label: "Transferencias — Corrección",     acciones: ["ver","editar","eliminar"],         grupo: "Admin"    },
  // ── Planificación
  { key: "planificacion",  label: "Planificación por Área",         acciones: ["ver","editar"],                    grupo: "Config"   },
  // ── Destajo (producción)
  // "cerrar" es aparte de "editar" a propósito: capturar renglones lo hace el operador de turno,
  // pero cerrar la hoja fija la merma y el rendimiento del día, y reabrirla los borra.
  { key: "descongelado",   label: "Descongelado de Materia Prima",   acciones: ["ver","crear","editar","eliminar","cerrar"], grupo: "Operación" },
  // Clasificado Cola (16 dic 2026): "editar" = termos, pesos, talla de QC, mandar, descarte y unir lotes;
  // "cerrar" = terminar un lote (fija su diferencia) y reabrirlo.
  { key: "clasificado_cola", label: "Clasificado Cola",              acciones: ["ver","editar","cerrar"], grupo: "Operación",
    etiquetas: { cerrar: "Terminar y reabrir lotes" } },
  // Igual que Descongelado: "cerrar" fija las diferencias de báscula del día y reabrir las borra.
  { key: "tratamiento",    label: "Tratamiento de Camarón (químico)", acciones: ["ver","crear","editar","eliminar","cerrar"], grupo: "Operación" },
  { key: "destajo",        label: "Destajo — Materia Prima y Pesaje", acciones: ["ver","crear","editar","eliminar"], grupo: "Operación" },
  // Empanizado (20 nov 2026): aparte de Destajo, su pesaje y su pago no se mezclan con los de Pelado.
  // "editar" = tomar del piso, bajar, descartar, cerrar y reabrir lotes; "reporte" = producción por persona.
  { key: "empanizado",     label: "Empanizado — Lotes y producción", acciones: ["ver","editar","reporte"], grupo: "Operación",
    etiquetas: { reporte: "Ver producción por persona" } },
  { key: "etiquetado",     label: "Etiquetado — Orden de Trabajo",   acciones: ["ver","crear","editar","eliminar","imprimir"], grupo: "Operación" },
  // "trasladar" es la acción fuerte de bodega: mueve cajas de un polín SELLADO (cerrado y ubicado en
  // el rack) a otro, sin des-ubicarlo. Se separa de "editar" —que es la operación diaria de armar y
  // quitar cajas de un polín abierto— porque romper el sello de un polín ya posicionado es de unos
  // pocos, no de toda la cuadrilla. Mismo criterio que "anular" en remisiones.
  // "inventario" = supervisor del inventario físico: iniciarlo, marcar rack vacío y mandar faltantes a
  // Ajustes (16 dic 2026). Contar en la estación usa "escanear"; cerrar y dar de baja, solo admin.
  { key: "bodega",         label: "Bodega — Pallets y Escaneo",      acciones: ["ver","escanear","editar","trasladar","eliminar","inventario"], grupo: "Operación",
    etiquetas: { inventario: "Inventario físico (supervisor)" } },
  // "anular" es la acción fuerte: devuelve al inventario producto ya despachado. Se separa de
  // "editar" (armar y confirmar, la operación diaria) y de "eliminar" (borrar borradores).
  // "muestra" habilita la remisión "Muestra para análisis" sin dar el poder de liberar contenedores.
  { key: "remisiones",     label: "Bodega — Remisiones y Despacho",  acciones: ["ver","crear","editar","eliminar","imprimir","anular","muestra"], grupo: "Operación" },
  // Un contenedor importado no sale de bodega hasta que alguien con "liberar" lo libera completo.
  // También habilita la remisión "Muestra para análisis" (igual que remisiones → muestra).
  { key: "liberar_mp",    label: "Liberar materia prima",            acciones: ["ver","liberar"], grupo: "Operación" },
  // Panorama de planta para gerencia: solo consulta (recorrido del producto por área).
  { key: "gerencia",      label: "Reportes — Panorama de planta",    acciones: ["ver"], grupo: "Operación" },
  // Básculas de empaque: "configurar" registra equipos y emite tokens; "comandos" reinicia o cambia
  // parámetros de un cabezal en marcha (operación de turno, no de alta de equipos).
  // "reporte" (19 nov 2026): solo la pestaña Reporte de pesadas, sin ver equipos, empaques ni áreas.
  { key: "basculas",      label: "Básculas — Equipos en línea",      acciones: ["ver","configurar","comandos","reporte"], grupo: "Operación",
    etiquetas: { reporte: "Ver reporte de pesadas" } },
  // ── Pedidos
  // Separado de `catalogos` porque es trabajo diario: capturar y corregir proformas, y dar de alta
  // clientes. Con `catalogos` venía de regalo Presentaciones, donde CajasXMaster define el objetivo
  // de todos los pedidos.
  { key: "pedidos",       label: "Pedidos y Clientes",               acciones: ["ver","crear","editar","eliminar"], grupo: "Operación" },
  // Importaciones de materia prima: "crear" registra solicitudes y envía el reporte por correo;
  // "editar" las corrige, marca recibidas/pagadas, anula y lleva los ajustes; "eliminar" solo borra
  // lo que nunca se envió.
  { key: "importaciones", label: "Importaciones de Materia Prima",   acciones: ["ver","crear","editar","eliminar"], grupo: "Operación" },
  // ── Configuración
  { key: "areas",          label: "Áreas",                          acciones: ["ver","crear","editar","eliminar"], grupo: "Config"   },
  { key: "permisos",       label: "Permisos",                       acciones: ["ver","crear","editar","eliminar"], grupo: "Config"   },
  { key: "tipos_permiso",  label: "Tipos de Permiso",                acciones: ["ver","crear","editar","eliminar"], grupo: "Config"   },
  { key: "usuarios",       label: "Usuarios",                       acciones: ["ver","crear","editar","eliminar"], grupo: "Config"   },
  { key: "catalogos",      label: "Catálogos de Producción",        acciones: ["ver","crear","editar","eliminar"], grupo: "Config"   },
  // Pestaña dentro de Catálogos, pero aparte de `catalogos`: solo la supervisora de pelado administra
  // mesas y personas (ver/crear/editar/eliminar). "reporte" es la producción del día por mesa
  // (Destajo → Por Mesa y el QR de cada mesa), para supervisores que no mueven personas.
  { key: "mesas",          label: "Mesas de Pelado",                acciones: ["ver","crear","editar","eliminar","reporte"], grupo: "Config"   },
  // Mesas y bandas de Empanizado con posición fija (pestaña de Catálogos), aparte de las de Pelado.
  { key: "mesas_empanizado", label: "Mesas de Empanizado",          acciones: ["ver","editar"], grupo: "Config"   },
  // Pestaña dentro de Catálogos con permiso propio porque es dinero (base de la planilla): "editar"
  // prepara versiones en borrador; "aprobar" las pone en vigor o las anula y registra el salario mínimo.
  { key: "tarifas",        label: "Tarifas de Destajo",             acciones: ["ver","editar","aprobar"], grupo: "Config"   },
];

// Etiqueta de cada acción en la matriz de permisos — cualquier acción que un módulo
// declare en su lista `acciones` aparece aquí automáticamente como checkbox propio.
// (Antes la matriz tenía 4 columnas fijas Ver/Crear/Editar/Baja-Elim y una acción como
// "escanear" o "imprimir" que no encajaba en ninguna quedaba sin forma de marcarse desde
// aquí — solo el botón de preset completo la activaba.)
const ACCION_LABELS = {
  ver: "Ver", crear: "Crear", editar: "Editar", eliminar: "Eliminar",
  baja: "Dar de baja", escanear: "Escanear", imprimir: "Imprimir", anular: "Anular salida",
  // Sin entrada acá se pinta la clave cruda en minúscula, que se lee como algo a medio hacer.
  trasladar: "Trasladar cajas",
  reporte: "Ver reporte",
  liberar: "Liberar / rechazar",
  configurar: "Registrar y configurar",
  comandos: "Enviar comandos",
  usar: "Usar",
  anular_caja: "Anular caja",
  muestra: "Muestra para análisis",
};

// Deriva la matriz de permisos de MODULOS en vez de enumerarla a mano por rol:
// así un módulo nuevo (como Bodega en su momento) aparece automáticamente con
// todo en true para "admin" y todo en false para el resto, sin tener que
// recordar tocar cada preset por separado.
function permisosPara(valor) {
  return MODULOS.reduce((acc, m) => {
    acc[m.key] = Object.fromEntries(m.acciones.map(a => [a, valor]));
    return acc;
  }, {});
}

const EMPTY_PERMISOS = permisosPara(false);

// Pantallas fijas de planta: una cuenta que solo tiene estas queda con rol kiosco, y el rol kiosco
// es el que recibe sesión SIN vencimiento (ver firmarToken en backend/src/routes/auth.ts). La báscula
// entra aquí aunque su acción sea "usar" y no "ver": con rol "Solo lectura" la sesión vencía a las
// 8 h a mitad del turno y la tablet dejaba de guardar pesadas ("Token inválido o expirado").
const KIOSCO_KEYS = ["kiosco", "kiosco_areas", "kiosco_destajo", "kiosco_ranking", "equipo", "pesaje_bascula"];
const pantallaActiva = (p, k) => Boolean(p?.[k]?.ver || p?.[k]?.usar);

const PRESETS = {
  admin:        permisosPara(true),
  readonly:     { ...EMPTY_PERMISOS, empleados: { ...EMPTY_PERMISOS.empleados, ver: true } },
  kiosco:       { ...EMPTY_PERMISOS, kiosco: { ver: true } },
  kiosco_areas: { ...EMPTY_PERMISOS, kiosco_areas: { ver: true } },
  kiosco_destajo: { ...EMPTY_PERMISOS, kiosco_destajo: { ver: true } },
  kiosco_ranking: { ...EMPTY_PERMISOS, kiosco_ranking: { ver: true } },
  equipo:       { ...EMPTY_PERMISOS, equipo: { ver: true } },
  pesaje_bascula: { ...EMPTY_PERMISOS, pesaje_bascula: { usar: true, anular_caja: false } },
};

function mergePermisos(stored) {
  return MODULOS.reduce((acc, m) => {
    acc[m.key] = { ...EMPTY_PERMISOS[m.key], ...(stored?.[m.key] || {}) };
    return acc;
  }, {});
}

function derivarRol(p) {
  if (JSON.stringify(mergePermisos(p)) === JSON.stringify(PRESETS.admin)) return "admin";
  const soloPantallas = MODULOS.every(m => KIOSCO_KEYS.includes(m.key) || !p?.[m.key]?.ver);
  if (soloPantallas && KIOSCO_KEYS.some(k => pantallaActiva(p, k))) return "kiosco";
  return "readonly";
}

const EMPTY_FORM = {
  username: "", password: "", nombre: "",
  rol: "readonly", activo: true,
  permisos: mergePermisos(PRESETS.readonly),
};

// ── Modal ─────────────────────────────────────────────────────────────
function UsuarioModal({ usuario, onSave, onClose }) {
  const isEdit = !!usuario;
  const [form, setForm] = useState(() => {
    if (isEdit) {
      // Si no tiene permisos aún, usar el preset que corresponde a su rol actual
      const fallbackPreset = PRESETS[usuario.rol] ?? PRESETS.readonly;
      const p = usuario.permisos ?? fallbackPreset;
      return { nombre: usuario.nombre, rol: usuario.rol, activo: !!usuario.activo, password: "", permisos: mergePermisos(p) };
    }
    return { ...EMPTY_FORM, permisos: mergePermisos(PRESETS.readonly) };
  });
  const [error, setError] = useState("");

  const set = (f) => (e) =>
    setForm(v => ({ ...v, [f]: e.target.type === "checkbox" ? e.target.checked : e.target.value }));

  const applyPreset = (presetKey) => {
    setForm(v => ({ ...v, rol: presetKey, permisos: mergePermisos(PRESETS[presetKey]) }));
  };

  const togglePerm = (mod, accion) => {
    setForm(v => ({
      ...v,
      permisos: {
        ...v.permisos,
        [mod]: { ...v.permisos[mod], [accion]: !v.permisos[mod][accion] }
      }
    }));
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    const rolFinal = derivarRol(form.permisos);
    try {
      await onSave({ ...form, rol: rolFinal });
    } catch (err) {
      setError(err.message);
    }
  };

  const hasPerm = (mod, accion) => !!form.permisos[mod]?.[accion];

  const presetActivo = (key) => JSON.stringify(form.permisos) === JSON.stringify(mergePermisos(PRESETS[key]));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-xl mx-4 max-h-[90vh] overflow-y-auto">
        <div className="px-6 py-4 border-b flex items-center justify-between sticky top-0 bg-white z-10">
          <h2 className="text-base font-semibold text-gray-800">
            {isEdit ? "Editar Usuario" : "Nuevo Usuario"}
          </h2>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-xl">&times;</button>
        </div>

        <form onSubmit={handleSubmit} className="px-6 py-5 space-y-5">
          {/* Campos de datos */}
          <div className="grid grid-cols-1 gap-4">
            {!isEdit && (
              <div>
                <label className="block text-xs font-medium text-gray-500 mb-1">Nombre de usuario *</label>
                <input required value={form.username} onChange={set("username")}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400"
                  placeholder="ej: jperez" />
              </div>
            )}
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">Nombre completo *</label>
              <input required value={form.nombre} onChange={set("nombre")}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400"
                placeholder="Juan Pérez" />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">
                {isEdit ? "Nueva contraseña (vacío = no cambiar)" : "Contraseña *"}
              </label>
              <input type="password" required={!isEdit} value={form.password} onChange={set("password")}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400"
                placeholder={isEdit ? "••••••••" : "Mínimo 6 caracteres"}
                minLength={isEdit && !form.password ? 0 : 6} />
            </div>
          </div>

          {/* Permisos */}
          <div>
            <p className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-2">Pantallas y acciones</p>

            {/* Presets rápidos */}
            <div className="flex flex-wrap gap-2 mb-3">
              {[
                { key: "admin",       label: "Administrador"   },
                { key: "readonly",    label: "Solo lectura"    },
                { key: "kiosco",      label: "Kiosco E/S"      },
                { key: "kiosco_areas",label: "Kiosco Áreas"    },
                { key: "kiosco_destajo", label: "Kiosco Mi Producción" },
                { key: "kiosco_ranking", label: "Kiosco Ranking" },
                { key: "equipo",      label: "Kiosco Uniformes"},
                { key: "pesaje_bascula", label: "Kiosco Báscula" },
              ].map(p => (
                <button key={p.key} type="button" onClick={() => applyPreset(p.key)}
                  className={`text-xs px-3 py-1.5 rounded-lg border font-medium transition ${
                    presetActivo(p.key)
                      ? "bg-blue-600 text-white border-blue-600"
                      : "bg-gray-50 text-gray-600 border-gray-300 hover:border-blue-400 hover:text-blue-600"
                  }`}>
                  {p.label}
                </button>
              ))}
              <span className="ml-auto text-xs text-gray-400 self-center">o personaliza abajo</span>
            </div>

            {/* Matriz de permisos */}
            <div className="border border-gray-200 rounded-xl overflow-hidden">
              {/* La matriz de permisos tiene una columna por acción (hasta 6) más el nombre del
                  módulo: en pantalla chica no cabe y las últimas casillas quedan sin poder marcarse. */}
              <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="bg-gray-50 text-gray-500 uppercase tracking-wider">
                    <th className="px-3 py-2 text-left font-semibold">Módulo</th>
                    <th className="px-3 py-2 text-left font-semibold">Acciones</th>
                  </tr>
                </thead>
                <tbody>
                  {MODULOS.reduce((acc, m, i) => {
                    const prevGrupo = i > 0 ? MODULOS[i - 1].grupo : null;
                    if (m.grupo !== prevGrupo) {
                      acc.push(
                        <tr key={`sep-${m.grupo}`}>
                          <td colSpan={2} className="px-3 py-1 bg-gray-50 text-gray-400 text-xs font-semibold uppercase tracking-wider border-t border-gray-200">
                            {m.grupo}
                          </td>
                        </tr>
                      );
                    }
                    acc.push(
                      <tr key={m.key} className="hover:bg-gray-50 border-t border-gray-100">
                        <td className="px-3 py-2.5 font-medium text-gray-700 text-xs align-top whitespace-nowrap">{m.label}</td>
                        <td className="px-3 py-2.5">
                          <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                            {m.acciones.map(accion => (
                              <label key={accion} className="flex items-center gap-1.5 text-gray-600 cursor-pointer">
                                <input type="checkbox" checked={hasPerm(m.key, accion)}
                                  onChange={() => togglePerm(m.key, accion)}
                                  className="w-4 h-4 accent-blue-600 cursor-pointer" />
                                {m.etiquetas?.[accion] ?? ACCION_LABELS[accion] ?? accion}
                              </label>
                            ))}
                          </div>
                        </td>
                      </tr>
                    );
                    return acc;
                  }, [])}
                </tbody>
              </table>
              </div>
            </div>
          </div>

          {isEdit && (
            <label className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
              <input type="checkbox" checked={form.activo} onChange={set("activo")}
                className="w-4 h-4 accent-blue-600" />
              Usuario activo
            </label>
          )}

          {error && (
            <div className="bg-red-50 border border-red-200 text-red-600 text-sm rounded-lg px-3 py-2">
              {error}
            </div>
          )}

          <div className="flex justify-end gap-3 pt-1">
            <button type="button" onClick={onClose}
              className="px-4 py-2 text-sm text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50 transition">
              Cancelar
            </button>
            <button type="submit"
              className="px-5 py-2 text-sm bg-blue-600 text-white font-semibold rounded-lg hover:bg-blue-700 transition">
              {isEdit ? "Guardar cambios" : "Crear usuario"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ── Página principal ─────────────────────────────────────────────────
export default function UsuariosPage() {
  const { user, refreshUser } = useAuth();
  const puedeCrear = usePuede("usuarios", "crear");
  const puedeEditar = usePuede("usuarios", "editar");
  const puedeEliminar = usePuede("usuarios", "eliminar");
  const [usuarios, setUsuarios] = useState([]);
  const [loading, setLoading] = useState(true);
  const [modal, setModal] = useState({ open: false, usuario: null });
  const [confirmDelete, setConfirmDelete] = useState(null);
  const [widths, startResize] = useColWidths("usuarios", COL_DEFAULTS);
  const [orden, alternarOrden] = useOrden();
  // "Módulos" ordena por cuántos tiene concedidos: es lo que hace comparable a dos usuarios.
  const VALORES_USR = {
    usuario: u => u.username, nombre: u => u.nombre, rol: u => u.rol,
    modulos: u => (u.permisos ? Object.keys(u.permisos).length : null),
    estado: u => (u.activo ? "Activo" : "Inactivo"),
  };

  const fetchUsuarios = async () => {
    setLoading(true);
    try {
      const res = await fetch(API, { headers: authHeader() });
      setUsuarios(await res.json());
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { fetchUsuarios(); }, []);

  const handleSave = async (formData) => {
    const isEdit = !!modal.usuario;
    const url = isEdit ? `${API}/${modal.usuario.id}` : API;
    const method = isEdit ? "PUT" : "POST";
    const res = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json", ...authHeader() },
      body: JSON.stringify(formData),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    setModal({ open: false, usuario: null });
    // Si te editaste a ti mismo, la sesión activa sigue autorizando con el rol/permisos
    // viejos (van embebidos en el JWT) hasta reemitir el token.
    if (isEdit && modal.usuario.id === user?.id) await refreshUser();
    fetchUsuarios();
  };

  const handleDelete = async (id) => {
    const res = await fetch(`${API}/${id}`, { method: "DELETE", headers: authHeader() });
    const data = await res.json();
    if (!res.ok) { alert(data.error); return; }
    setConfirmDelete(null);
    fetchUsuarios();
  };

  const ROL_META = {
    admin:    { label: "Administrador", cls: "bg-yellow-100 text-yellow-800" },
    readonly: { label: "Solo lectura",  cls: "bg-blue-100 text-blue-700"    },
    rrhh:     { label: "RRHH",          cls: "bg-blue-100 text-blue-700"    },
    kiosco:   { label: "Kiosco",        cls: "bg-purple-100 text-purple-700" },
  };
  const rolMeta = (r) => ROL_META[r] ?? { label: r, cls: "bg-gray-100 text-gray-600" };

  return (
    <div>
      <div className="flex items-center justify-between mb-6">
        <div>
          <h2 className="text-lg font-bold text-gray-800">Usuarios del sistema</h2>
          <p className="text-sm text-gray-500">Gestión de acceso y permisos</p>
        </div>
        {puedeCrear && (
          <button onClick={() => setModal({ open: true, usuario: null })}
            className="bg-blue-600 text-white font-semibold px-4 py-2 rounded-lg hover:bg-blue-700 transition text-sm">
            + Nuevo usuario
          </button>
        )}
      </div>

      {loading ? (
        <div className="flex justify-center py-16">
          <div className="w-7 h-7 border-4 border-blue-600 border-t-transparent rounded-full animate-spin" />
        </div>
      ) : (
        <div className="bg-white rounded-xl shadow overflow-hidden">
          {/* Scroll horizontal: la columna "Acceso a módulos" crece con la cantidad de módulos que
              tenga cada usuario, y en una laptop chica la tabla se sale de la pantalla — sin esto,
              Estado y Acciones quedan fuera de alcance y no hay forma de llegar a ellas. */}
          <div className="overflow-x-auto">
          <table className="w-full text-sm table-fixed">
            <Colgroup columns={COLS} widths={widths} />
            <thead>
              <tr className="bg-gray-100 text-gray-600 uppercase text-xs tracking-wider">
                <Th width={widths.usuario} onResizeStart={startResize("usuario")} sortKey="usuario" orden={orden} onOrdenar={alternarOrden} className="px-5 py-3 text-left">Usuario</Th>
                <Th width={widths.nombre} onResizeStart={startResize("nombre")} sortKey="nombre" orden={orden} onOrdenar={alternarOrden} className="px-5 py-3 text-left">Nombre</Th>
                <Th width={widths.rol} onResizeStart={startResize("rol")} sortKey="rol" orden={orden} onOrdenar={alternarOrden} className="px-5 py-3 text-left">Rol</Th>
                <Th width={widths.modulos} onResizeStart={startResize("modulos")} sortKey="modulos" orden={orden} onOrdenar={alternarOrden} className="px-5 py-3 text-left">Acceso a módulos</Th>
                <Th width={widths.estado} onResizeStart={startResize("estado")} sortKey="estado" orden={orden} onOrdenar={alternarOrden} className="px-5 py-3 text-center">Estado</Th>
                <Th width={widths.acciones} onResizeStart={startResize("acciones")} className="px-5 py-3 text-center">Acciones</Th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {ordenarFilas(usuarios, orden, VALORES_USR).map(u => {
                // Legacy admin (sin permisos) = acceso total
                const esLegacyAdmin = u.rol === "admin" && !u.permisos;
                const rolEfectivo = esLegacyAdmin ? "admin" : derivarRol(u.permisos);
                const meta = rolMeta(rolEfectivo);
                const modulosActivos = MODULOS.filter(m =>
                  esLegacyAdmin || u.permisos?.[m.key]?.ver
                ).map(m => m.label);
                return (
                  <tr key={u.id} className="hover:bg-gray-50 transition">
                    <td className="px-5 py-3 font-mono text-gray-700">{u.username}</td>
                    <td className="px-5 py-3 font-medium text-gray-900">{u.nombre}</td>
                    <td className="px-5 py-3">
                      <span className={`px-2 py-0.5 rounded-full text-xs font-semibold ${meta.cls}`}>
                        {meta.label}
                      </span>
                    </td>
                    <td className="px-5 py-3">
                      <div className="flex flex-wrap gap-1">
                        {modulosActivos.length === 0
                          ? <span className="text-gray-400 text-xs">Sin acceso</span>
                          : modulosActivos.map(m => (
                              <span key={m} className="text-xs bg-gray-100 text-gray-600 px-1.5 py-0.5 rounded">
                                {m}
                              </span>
                            ))}
                      </div>
                    </td>
                    <td className="px-5 py-3 text-center">
                      <span className={`px-2 py-0.5 rounded-full text-xs font-semibold ${
                        u.activo ? "bg-green-100 text-green-700" : "bg-gray-100 text-gray-500"
                      }`}>
                        {u.activo ? "Activo" : "Inactivo"}
                      </span>
                    </td>
                    <td className="px-5 py-3 text-center">
                      <div className="flex justify-center gap-2">
                        {puedeEditar && (
                          <button onClick={() => setModal({ open: true, usuario: u })}
                            className="text-blue-600 hover:text-blue-800 text-xs font-medium px-2 py-1 rounded hover:bg-blue-50 transition">
                            Editar
                          </button>
                        )}
                        {puedeEliminar && u.id !== user?.id && (
                          <button onClick={() => setConfirmDelete(u)}
                            className="text-red-500 hover:text-red-700 text-xs font-medium px-2 py-1 rounded hover:bg-red-50 transition">
                            Eliminar
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
        </div>
      )}

      {modal.open && (
        <UsuarioModal usuario={modal.usuario} onSave={handleSave}
          onClose={() => setModal({ open: false, usuario: null })} />
      )}

      {confirmDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-sm mx-4 p-6">
            <h2 className="text-base font-semibold text-gray-800 mb-2">Eliminar usuario</h2>
            <p className="text-sm text-gray-600 mb-6">
              ¿Eliminar a <span className="font-semibold">{confirmDelete.nombre}</span> ({confirmDelete.username})?
              Esta acción no se puede deshacer.
            </p>
            <div className="flex justify-end gap-3">
              <button onClick={() => setConfirmDelete(null)}
                className="px-4 py-2 text-sm text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50 transition">
                Cancelar
              </button>
              <button onClick={() => handleDelete(confirmDelete.id)}
                className="px-4 py-2 text-sm bg-red-600 text-white font-semibold rounded-lg hover:bg-red-700 transition">
                Eliminar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
