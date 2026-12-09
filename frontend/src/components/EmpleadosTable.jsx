import { useColWidths, useOrden, ordenarFilas, Th, Colgroup } from "./ResizableTh.jsx";

const COL_DEFAULTS = { codigo: 110, nombre: 220, ingreso: 110, baja: 110, bajaPor: 150, sexo: 90, civil: 130, dpi: 150, etalent: 110, estado: 100, acciones: 130 };
const BASE_COLS = ["codigo", "nombre", "ingreso", "sexo", "civil", "dpi", "etalent", "estado"];
// Pestaña Baja (8 dic 2026, pedido del usuario): quién dio la baja en vez de Sexo y Estado Civil.
const BAJA_COLS = ["codigo", "nombre", "ingreso", "baja", "bajaPor", "dpi", "etalent", "estado"];

const fmt =(dateStr) => {
  if (!dateStr) return "-";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr));
  if (!m) return "-";
  const [, y, mo, d] = m;
  if (Number(y) < 1900) return "-";
  return `${d}/${mo}/${y}`;
};

export default function EmpleadosTable({ empleados, loading, isAdmin, onEdit, onBaja, onReactivar, mostrarBaja }) {
  const [widths, startResize] = useColWidths("empleados", COL_DEFAULTS);
  const [ordenElegido, alternarOrden] = useOrden();
  // En la pestaña Baja, sin orden elegido, la baja más reciente va primero (8 dic 2026, pedido del
  // usuario). Se pasa también a los encabezados para que la flecha de F. Baja lo muestre.
  const orden = ordenElegido ?? (mostrarBaja ? { key: "baja", dir: "desc" } : null);
  // DPI se compara como número: son 13 dígitos y como texto se ordenaría raro con los
  // registros incompletos (0 o vacío).
  const filas = ordenarFilas(empleados, orden, {
    codigo: e => e.Codigo, nombre: e => e.NombreCompleto, ingreso: e => e.FechaIngreso, baja: e => e.FechaBaja,
    bajaPor: e => e.BajaRegistradaPor ?? "",
    sexo: e => e.Sexo, civil: e => e.EstadoCivil, dpi: e => Number(e.DPI) || null,
    etalent: e => e.CodigoEtalent, estado: e => e.Estado,
  });
  const columnas = mostrarBaja ? BAJA_COLS : BASE_COLS;
  const COLS = isAdmin ? [...columnas, "acciones"] : columnas;

  if (loading) {
    return (
      <div className="flex justify-center items-center py-20">
        <div className="w-8 h-8 border-4 border-blue-600 border-t-transparent rounded-full animate-spin"></div>
      </div>
    );
  }

  if (empleados.length === 0) {
    return (
      <div className="text-center py-16 text-gray-400">
        <p className="text-lg">No se encontraron empleados</p>
      </div>
    );
  }

  return (
    <div className="bg-white rounded-xl shadow overflow-hidden">
      <div className="overflow-x-auto overflow-y-auto max-h-[70vh]">
        <table className="w-full text-sm table-fixed">
          <Colgroup columns={COLS} widths={widths} />
          <thead className="sticky top-0 z-10 bg-gray-100">
            <tr className="text-gray-600 uppercase text-xs tracking-wider">
              <Th width={widths.codigo} onResizeStart={startResize("codigo")} sortKey="codigo" orden={orden} onOrdenar={alternarOrden} className="px-4 py-3 text-left">Código</Th>
              <Th width={widths.nombre} onResizeStart={startResize("nombre")} sortKey="nombre" orden={orden} onOrdenar={alternarOrden} className="px-4 py-3 text-left">Nombre Completo</Th>
              <Th width={widths.ingreso} onResizeStart={startResize("ingreso")} sortKey="ingreso" orden={orden} onOrdenar={alternarOrden} className="px-4 py-3 text-left">F. Ingreso</Th>
              {mostrarBaja && <Th width={widths.baja} onResizeStart={startResize("baja")} sortKey="baja" orden={orden} onOrdenar={alternarOrden} className="px-4 py-3 text-left">F. Baja</Th>}
              {mostrarBaja && <Th width={widths.bajaPor} onResizeStart={startResize("bajaPor")} sortKey="bajaPor" orden={orden} onOrdenar={alternarOrden} className="px-4 py-3 text-left">Dio de baja</Th>}
              {!mostrarBaja && <Th width={widths.sexo} onResizeStart={startResize("sexo")} sortKey="sexo" orden={orden} onOrdenar={alternarOrden} className="px-4 py-3 text-left">Sexo</Th>}
              {!mostrarBaja && <Th width={widths.civil} onResizeStart={startResize("civil")} sortKey="civil" orden={orden} onOrdenar={alternarOrden} className="px-4 py-3 text-left">Estado Civil</Th>}
              <Th width={widths.dpi} onResizeStart={startResize("dpi")} sortKey="dpi" orden={orden} onOrdenar={alternarOrden} className="px-4 py-3 text-left">DPI</Th>
              <Th width={widths.etalent} onResizeStart={startResize("etalent")} sortKey="etalent" orden={orden} onOrdenar={alternarOrden} className="px-4 py-3 text-left">Etalent</Th>
              <Th width={widths.estado} onResizeStart={startResize("estado")} sortKey="estado" orden={orden} onOrdenar={alternarOrden} className="px-4 py-3 text-center">Estado</Th>
              {isAdmin && <Th width={widths.acciones} onResizeStart={startResize("acciones")} className="px-4 py-3 text-center">Acciones</Th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {filas.map(emp => (
              <tr key={emp.Codigo} className="hover:bg-gray-50 transition">
                <td className="px-4 py-3 font-mono text-gray-700">{emp.Codigo}</td>
                <td className="px-4 py-3 font-medium text-gray-900">{emp.NombreCompleto}</td>
                <td className="px-4 py-3 text-gray-600">{fmt(emp.FechaIngreso)}</td>
                {mostrarBaja && <td className="px-4 py-3 text-gray-600">{fmt(emp.FechaBaja)}</td>}
                {mostrarBaja && (
                  <td className="px-4 py-3 text-gray-600 truncate" title={emp.BajaMotivo ? `Motivo: ${emp.BajaMotivo}` : undefined}>
                    {emp.BajaRegistradaPor || "-"}
                  </td>
                )}
                {!mostrarBaja && <td className="px-4 py-3 text-gray-600">{emp.Sexo || "-"}</td>}
                {!mostrarBaja && <td className="px-4 py-3 text-gray-600">{emp.EstadoCivil || "-"}</td>}
                <td className="px-4 py-3 font-mono text-gray-600">{emp.DPI > 0 ? emp.DPI : "-"}</td>
                <td className="px-4 py-3 text-gray-600">{emp.CodigoEtalent || "-"}</td>
                <td className="px-4 py-3 text-center">
                  <span className={`inline-block px-2 py-0.5 rounded-full text-xs font-semibold ${
                    emp.Estado === "Activo"
                      ? "bg-green-100 text-green-700"
                      : "bg-red-100 text-red-600"
                  }`}>
                    {emp.Estado}
                  </span>
                </td>
                {isAdmin && (
                  <td className="px-4 py-3 text-center">
                    {emp.Estado === "Activo" ? (
                      <div className="flex justify-center gap-2">
                        <button
                          onClick={() => onEdit(emp)}
                          className="text-blue-600 hover:text-blue-800 text-xs font-medium px-2 py-1 rounded hover:bg-blue-50 transition"
                        >
                          Editar
                        </button>
                        <button
                          onClick={() => onBaja(emp)}
                          className="text-red-500 hover:text-red-700 text-xs font-medium px-2 py-1 rounded hover:bg-red-50 transition"
                        >
                          Baja
                        </button>
                      </div>
                    ) : (
                      <button
                        onClick={() => onReactivar(emp)}
                        className="text-green-600 hover:text-green-800 text-xs font-medium px-2 py-1 rounded hover:bg-green-50 transition"
                      >
                        Reactivar
                      </button>
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
