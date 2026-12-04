import { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import { authHeader } from "../context/AuthContext.jsx";
import logo from "../assets/pacific-gold-logo.png";
import { agruparLineasRemision } from "./HojaRemisionModal.jsx";

// Certificado de calidad de una remisión confirmada (18 nov 2026, pedido del usuario): SUMINISTROS lo
// pide en cada despacho. Es la plantilla que ya usaban en Word; lo único que cambia de una remisión a
// otra es la tabla, que sale de los masters que salieron en ella.
//   · Número = folio de la remisión (decisión del usuario): reimprimir da siempre el mismo y no hace
//     falta llevar otro correlativo.
//   · Sale de los renglones de la remisión impresa (agruparLineasRemision, compartida con
//     HojaRemisionModal), en su orden, para que las cantidades cuadren con ese papel; lo que la
//     remisión separa solo por pedido aquí se suma (ver filasCertificado). Total = Total Lb.
//   · Fecha de producción = la del lote en su orden de etiquetado; vencimiento = 2 años después.
// Mismo patrón de impresión que HojaRemisionModal: vista previa en el modal y copia en #print-root.
// Carta nueva (usuario, 4 dic 2026): Talla en su propia columna, un renglón por producto + talla +
// presentación con sus lotes uno debajo del otro (lote, producción, vencimiento y libras alineados),
// "Cola Shell On", el segundo párrafo completo y sin fila de total.

// Quién recibe y quién firma: fijos, como en la plantilla de Word. Si cambia la gerencia, es aquí.
// Clientes que lo piden (Clientes.Codigo → a quién va dirigido). WALMART se agregó el 4 dic 2026.
const DESTINATARIOS = { 52: "SUMINISTROS Y ALIMENTOS", 51: "WALMART" };
export const llevaCertificado = codigoCliente => Number(codigoCliente) in DESTINATARIOS;
const FIRMA = ["ING. Mercedes Castillo", "Gerente de Planta", "ORO DE PACÍFICO, S. A"];
const ANOS_VIDA_UTIL = 2;

const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
// Fechas como texto "YYYY-MM-DD", sin pasar por Date: la Z del backend miente (ver utils/fecha.js).
const fechaLarga = iso => { const [a, m, d] = iso.slice(0, 10).split("-"); return `${Number(d)} de ${MESES[Number(m) - 1]} de ${a}`; };
const dma = iso => { const [a, m, d] = iso.slice(0, 10).split("-"); return `${d}/${m}/${a}`; };
const masAnos = (iso, n) => `${Number(iso.slice(0, 4)) + n}${iso.slice(4, 10)}`;
const libras = v => v.toLocaleString("en-US", { maximumFractionDigits: 2 });

// Nombre del proceso como lo escribe el certificado: "P&D" se escribe completo y la cola con
// cáscara es "Shell On". El asterisco de los procesos internos no va al papel.
function nombreProducto(proceso) {
  const p = String(proceso ?? "").replace(/\s*\*\s*$/, "").trim();
  if (/^COLA$/i.test(p)) return "Cola Shell On";
  // Guion que no se corta: "T-OFF" partido en "T-" / "OFF" se lee mal en la celda.
  return p.replace(/P&D/g, "Pelado y Desvenado").replace(/-/g, "‑");
}

// Parte de los renglones de la remisión impresa (mismo orden). Un renglón por producto + talla +
// presentación; dentro, un lote por línea. Lo que la remisión separa solo por pedido se suma: mismo
// lote y fecha de producción van juntos (corrección del usuario, 18 nov 2026: en VL-0120 el 61/70 del
// G546Q009 sale 580 + 220 = 800). La suma de todo sigue siendo el Total Lb de la remisión.
function filasCertificado(remision) {
  const filas = new Map();
  for (const g of agruparLineasRemision(remision)) {
    const k = `${g.DescripcionProceso}|${g.DescripcionTalla}|${g.PesoLbCaja}`;
    if (!filas.has(k)) filas.set(k, {
      k, Producto: nombreProducto(g.DescripcionProceso), Talla: g.DescripcionTalla,
      Caja: g.PesoLbCaja, lotes: new Map(),
    });
    const lotes = filas.get(k).lotes, kl = `${g.Lote}|${g.FechaProduccion ?? ""}`;
    if (!lotes.has(kl)) lotes.set(kl, { Lote: g.Lote, Produccion: g.FechaProduccion, Libras: 0 });
    lotes.get(kl).Libras += g.Lb;
  }
  return [...filas.values()].map(f => ({ ...f, lotes: [...f.lotes.values()] }));
}

export function Certificado({ remision }) {
  const filas = filasCertificado(remision);
  const td = { border: "1px solid #111", padding: "4px 8px", textAlign: "center", verticalAlign: "middle" };
  // Un lote por línea dentro de la celda: lote, fechas y libras quedan alineados entre columnas.
  const porLote = (f, valor) => f.lotes.map((l, i) => <div key={i}>{valor(l)}</div>);
  return (
    <div style={{ fontFamily: "Arial, Helvetica, sans-serif", color: "#111", fontSize: "14px", lineHeight: 1.35 }}>
      <img src={logo} alt="Pacific Gold" style={{ height: "78px" }} />

      <div style={{ textAlign: "right", marginTop: "6px" }}>
        <div>Guatemala, {fechaLarga(remision.Fecha)}</div>
        <div style={{ fontWeight: 700 }}>CERTIFICADO DE CALIDAD {remision.Folio}</div>
      </div>

      <p style={{ marginTop: "22px", fontWeight: 400 }}>Estimados señores {DESTINATARIOS[Number(remision.CodigoCliente)]}:</p>
      <p style={{ textIndent: "48px", textAlign: "justify", marginTop: "14px" }}>
        Por este medio, certificamos que el producto en el listado abajo descrito, fue procesado y/o almacenado, bajo
        estándares de inocuidad, por lo que se garantiza, que es apto para el consumo humano y no representan riesgo a
        la salud del consumidor.
      </p>
      <p style={{ textIndent: "48px", textAlign: "justify", marginTop: "10px" }}>
        Se garantiza que fueron verificados antes y durante su producción y/o almacenaje y cumple con parámetros de
        calidad establecidos en ficha técnica del cliente.
      </p>

      <table style={{ borderCollapse: "collapse", width: "100%", marginTop: "10px", fontSize: "13px" }}>
        <thead>
          <tr>
            <th style={{ ...td, width: "24%" }}>Producto</th>
            <th style={{ ...td, width: "9%" }}>Talla</th>
            <th style={td}>No. Lote</th>
            <th style={td}>Fecha de Producción</th>
            <th style={td}>Fecha de Vencimiento</th>
            <th style={td}>Libras</th>
          </tr>
        </thead>
        <tbody>
          {filas.map(f => (
            <tr key={f.k}>
              <td style={td}>
                {f.Producto}{f.Caja ? ` (${libras(f.Caja)} ${f.Caja === 1 ? "Libra" : "Libras"})` : ""}
              </td>
              <td style={td}>{f.Talla}</td>
              {/* Sin cortar el lote: partido en dos líneas se desalinea de sus fechas y libras. */}
              <td style={{ ...td, whiteSpace: "nowrap" }}>{porLote(f, l => l.Lote)}</td>
              <td style={td}>{porLote(f, l => (l.Produccion ? dma(l.Produccion) : "—"))}</td>
              <td style={td}>{porLote(f, l => (l.Produccion ? dma(masAnos(l.Produccion, ANOS_VIDA_UTIL)) : "—"))}</td>
              <td style={td}>{porLote(f, l => libras(l.Libras))}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <p style={{ marginTop: "40px", fontWeight: 700 }}>
        Por lo que se emite el siguiente CERTIFICADO DE CALIDAD, SIENDO LA RESPONSABLE DE LA VERIFICACIÓN LA ABAJO FIRMANTE.
      </p>
      <p style={{ textAlign: "center", marginTop: "14px", fontSize: "12px" }}>Atentamente,</p>
      <div style={{ textAlign: "center", marginTop: "64px" }}>
        {FIRMA.map(l => <div key={l}>{l}</div>)}
      </div>
    </div>
  );
}

export default function CertificadoCalidadModal({ remisionId, onCerrar }) {
  const [remision, setRemision] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch(`/api/remisiones/${remisionId}`, { headers: authHeader() })
      .then(res => res.json())
      .then(data => { setRemision(data); setLoading(false); })
      .catch(() => setLoading(false));
  }, [remisionId]);

  const sinFecha = remision?.Lineas?.some(l => !l.FechaProduccion);

  return (
    <>
      <div className="fixed inset-0 z-[55] flex items-center justify-center bg-black/40 p-4 print:hidden"
        onClick={(e) => { if (e.target === e.currentTarget) onCerrar(); }}>
        <div className="bg-white rounded-2xl shadow-xl w-full max-w-3xl max-h-full flex flex-col">
          <div className="px-6 py-4 border-b flex items-center justify-between shrink-0">
            <h2 className="text-base font-semibold text-gray-800">Certificado de calidad</h2>
            <div className="flex items-center gap-2">
              <button onClick={() => window.print()} disabled={loading || !remision?.Folio}
                className="px-4 py-2 rounded-lg text-sm font-semibold bg-blue-600 text-white hover:bg-blue-700 transition disabled:opacity-50">
                Imprimir
              </button>
              <button onClick={onCerrar} className="text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg p-2 text-xl leading-none transition">&times;</button>
            </div>
          </div>
          {sinFecha && (
            <p className="px-8 pt-3 text-sm text-amber-700">Hay producto sin fecha de producción: esos renglones salen con "—".</p>
          )}
          <div className="px-10 py-8 overflow-y-auto">
            {loading ? <p className="text-gray-400 text-sm">Cargando…</p>
              : !remision?.Folio ? <p className="text-sm text-red-600">No se pudo cargar la remisión.</p>
              : <Certificado remision={remision} />}
          </div>
        </div>
      </div>

      {remision?.Folio && createPortal(
        <div className="hidden print:block">
          <style>{"@media print { @page { size: letter; margin: 2cm 2.2cm; } }"}</style>
          <Certificado remision={remision} />
        </div>,
        document.getElementById("print-root")
      )}
    </>
  );
}
