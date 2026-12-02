// Productos de Empanizado: varias clases son el mismo producto (E95/E96/E98 coco, E90/E97 plano) y se
// suman juntas (usuario, 1 dic 2026). Una clase nueva sale con su código hasta que se agregue aquí.
// Lo usan la pantalla (pages/EmpanizadoPage.jsx) y el resumen diario del servidor
// (backend/src/lib/resumenEmpanizado.ts): si cambia el mapa, hay que recalcular el resumen
// (backend/scripts/llenarResumenEmpanizado.ts --todo).
export const PRODUCTO = { E95: "Coco", E96: "Coco", E98: "Coco", E90: "Plano", E97: "Plano", E83: "P&D", E94: "Jalapeño", E88: "Queso" };
export const ORDEN_PRODUCTO = ["Coco", "Plano", "P&D", "Jalapeño", "Queso"];
export const productoDe = clase => PRODUCTO[clase] ?? clase ?? "Sin producto";
export const ordenarProductos = lista => [...lista].sort((a, b) => {
  const ia = ORDEN_PRODUCTO.indexOf(a), ib = ORDEN_PRODUCTO.indexOf(b);
  return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || String(a).localeCompare(String(b), "es");
});
