import * as XLSX from "xlsx";
import { fmtFechaHora } from "./fecha.js";

// Reporte del inventario físico (GET /api/inventario-fisico/:id/reporte): resumen, el padrón polín por
// polín y las cajas faltantes con lo que pasó con cada una. Archivo aparte de exportExcel.js para no
// cruzarse con sus cambios.
const ESTADO_POLIN = { SinContar: "Sin contar", EnConteo: "En conteo", Contado: "Contado", PorLocalizar: "Por localizar" };
const ESTADO_FALTANTE = {
  Pendiente: "Por mandar a Ajustes", EnAjuste: "En Ajustes", Encontrado: "Encontrada",
  Resuelto: "Resuelta (salió o se movió)", Baja: "De baja",
};

function anchoAuto(ws, datos) {
  if (!datos.length) return;
  ws["!cols"] = Object.keys(datos[0]).map(k => ({
    wch: Math.min(60, Math.max(k.length, ...datos.map(r => String(r[k] ?? "").length)) + 2),
  }));
}

export function exportarInventario({ Inventario: inv, Polines: polines, Faltantes: faltantes }) {
  const cuenta = (arr, k, v) => arr.filter(x => x[k] === v).length;
  const resumen = [
    { Dato: "Inventario", Valor: `#${inv.InventarioId}` },
    { Dato: "Estado", Valor: inv.Estatus },
    { Dato: "Iniciado", Valor: `${fmtFechaHora(inv.IniciadoEn)} · ${inv.IniciadoPor ?? ""}` },
    { Dato: "Cerrado", Valor: inv.CerradoEn ? `${fmtFechaHora(inv.CerradoEn)} · ${inv.CerradoPor ?? ""}` : "" },
    { Dato: "Polines en el padrón", Valor: polines.length },
    { Dato: "Masters al iniciar", Valor: polines.reduce((a, p) => a + Number(p.MastersInicio || 0), 0) },
    { Dato: "Polines contados", Valor: cuenta(polines, "Estatus", "Contado") },
    { Dato: "Polines sin contar", Valor: cuenta(polines, "Estatus", "SinContar") },
    { Dato: "Polines por localizar", Valor: cuenta(polines, "Estatus", "PorLocalizar") },
    { Dato: "Polines para revisar", Valor: polines.filter(p => p.Revisar).length },
    ...Object.entries(ESTADO_FALTANTE).map(([k, txt]) => ({ Dato: `Cajas faltantes — ${txt}`, Valor: cuenta(faltantes, "Estatus", k) })),
  ];
  const filasPolines = polines.map(p => ({
    "Polín": p.Codigo,
    "Estado": ESTADO_POLIN[p.Estatus] ?? p.Estatus,
    "Rack al iniciar": p.RackInicial ?? "Sin posición",
    "Posición al iniciar": p.PosicionInicial ?? "",
    "Posición actual": p.PosicionActual ?? "",
    "Masters al iniciar": p.MastersInicio,
    "Cómo se contó": p.Metodo === "PorCaja" ? "Caja por caja" : p.Metodo ?? "",
    "Sistema al contar": p.MastersSistema ?? "",
    "Leídas": p.MastersLeidos ?? "",
    "Faltantes": p.Faltantes ?? "",
    "Pasadas de otros polines": p.Trasladados ?? "",
    "Contado": p.ContadoEn ? fmtFechaHora(p.ContadoEn) : "",
    "Contó": p.ContadoPor ?? "",
    "Revisar": p.Revisar ? (p.NotaRevisar || "Sí") : "",
  }));
  const filasFaltantes = faltantes.map(f => ({
    "Caja": f.Correlativo,
    "Faltó en": f.PolinFalto,
    "Estado": ESTADO_FALTANTE[f.Estatus] ?? f.Estatus,
    "Clase": f.Clase, "Proceso": f.Proceso, "Talla": f.Talla, "Presentación": f.Presentacion,
    "Lote": f.Lote, "Cliente": f.Cliente,
    "Kg": f.PesoKg != null ? +Number(f.PesoKg).toFixed(2) : "",
    "Detectada": f.DetectadoEn ? fmtFechaHora(f.DetectadoEn) : "",
    "Apareció en": f.PolinEncontrado ?? "",
    "Nota": f.Nota ?? "",
  }));

  const wb = XLSX.utils.book_new();
  for (const [nombre, datos] of [["Resumen", resumen], ["Polines", filasPolines], ["Faltantes", filasFaltantes]]) {
    const ws = XLSX.utils.json_to_sheet(datos.length ? datos : [{ "": "Sin datos" }]);
    anchoAuto(ws, datos);
    XLSX.utils.book_append_sheet(wb, ws, nombre);
  }
  XLSX.writeFile(wb, `InventarioFisico_${inv.InventarioId}.xlsx`);
}
