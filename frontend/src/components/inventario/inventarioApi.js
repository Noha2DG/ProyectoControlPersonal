import { useState, useEffect, useCallback, useRef } from "react";
import { authHeader } from "../../context/AuthContext.jsx";
import { exportarInventario } from "../../utils/exportInventario.js";

// Llamadas y estado del inventario físico (las pantallas están en InventarioFisico.jsx).
export const API_INV = "/api/inventario-fisico";

async function leerJSON(res) {
  try { return await res.json(); } catch { return {}; }
}

export async function pedir(url, opciones = {}) {
  const res = await fetch(url, {
    ...opciones,
    headers: { "Content-Type": "application/json", ...authHeader(), ...(opciones.headers ?? {}) },
  });
  const data = await leerJSON(res);
  if (!res.ok) {
    const e = new Error(data.error || "No se pudo completar la acción");
    e.status = res.status;
    throw e;
  }
  return data;
}

// ── Estado del inventario abierto (o el último cerrado), refrescado cada 20 s como el mapa. ──
export function useInventario() {
  const [inv, setInv] = useState(null);
  const recargar = useCallback(async () => {
    const res = await fetch(`${API_INV}/actual`, { headers: authHeader() });
    if (res.ok) setInv(await res.json());
  }, []);
  useEffect(() => {
    recargar();
    const t = setInterval(recargar, 20000);
    return () => clearInterval(t);
  }, [recargar]);
  return { inv, recargar };
}

// ── La estación: un solo lector para todo. Con un polín en conteo caja por caja, lo escaneado es una
// caja; si no es una caja, se prueba como hoja de otro polín (así el contador nunca cambia de campo). ──
export function useEstacionConteo(onCambio) {
  const [detalle, setDetalle] = useState(null);
  const [resultado, setResultado] = useState(null);
  const [ultima, setUltima] = useState(null);
  // Cada cambio hecho aquí sube la versión: un refresco que salió antes no pisa una lectura recién hecha.
  const versionRef = useRef(0);
  const salidasRef = useRef(null);

  const cambio = () => { versionRef.current++; onCambio?.(); };

  const abrir = async (codigo, porId = false) => {
    versionRef.current++;
    const d = await pedir(`${API_INV}/polin/${encodeURIComponent(codigo)}${porId ? "?porId=1" : ""}`);
    setDetalle(d);
    setResultado(null);
    setUltima(null);
    salidasRef.current = { palletId: d.Pallet.PalletId, cajas: cajasSalidas(d) };
    return d;
  };

  // Mientras un polín está en la estación sin terminar, se refresca solo: si otra persona lo despacha
  // (total o en parte) en una remisión, aquí baja el "/ N" y sale el aviso, sin que nadie recargue.
  const palletVivo = detalle?.EnPadron && detalle.Pallet.EstatusInventario !== "Contado" ? detalle.Pallet.PalletId : null;
  useEffect(() => {
    if (!palletVivo) return;
    const t = setInterval(async () => {
      const v = versionRef.current;
      let d;
      try { d = await pedir(`${API_INV}/polin/${palletVivo}?porId=1`); } catch { return; }
      if (v !== versionRef.current) return; // hubo una lectura en medio: la siguiente vuelta trae todo
      const antes = salidasRef.current?.palletId === palletVivo ? salidasRef.current.cajas : null;
      const ahora = cajasSalidas(d);
      salidasRef.current = { palletId: palletVivo, cajas: ahora };
      setDetalle(prev => (prev?.Pallet?.PalletId === palletVivo ? d : prev));
      if (antes != null && ahora > antes) {
        const folios = d.Salidas.map(g => g.Folio).filter(Boolean).join(", ");
        setUltima({ alerta: true, ok: true, texto:
          `Salieron ${ahora - antes} caja(s) de ${d.Pallet.Codigo} en remisión${folios ? ` ${folios}` : ""}: ya no se esperan aquí.` });
      }
    }, 15000);
    return () => clearInterval(t);
  }, [palletVivo]);

  const recargar = async () => { if (detalle) await abrir(detalle.Pallet.PalletId, true); };

  const escanear = async (valor) => {
    const enConteo = detalle?.Pallet?.EstatusInventario === "EnConteo";
    if (enConteo) {
      try {
        const r = await pedir(`${API_INV}/polin/${detalle.Pallet.PalletId}/leer`, {
          method: "POST", body: JSON.stringify({ Correlativo: valor }),
        });
        if (r.Duplicada) {
          setUltima({ ok: true, aviso: true, texto: `${r.Correlativo} ya estaba leída` });
          return { ok: true, tipo: "info", texto: `${r.Correlativo} ya estaba leída — no cuenta doble.` };
        }
        const l = r.Lectura;
        versionRef.current++;
        setDetalle(d => d && ({
          ...d,
          Lecturas: [l, ...d.Lecturas],
          Sistema: d.Sistema.map(m => (m.MasterId === l.MasterId ? { ...m, Leido: true } : m)),
        }));
        const texto = TEXTO_TIPO[l.Tipo](l) + (r.QuitadaDe?.length ? ` · se quitó de la lectura de ${r.QuitadaDe.join(", ")}` : "");
        setUltima({ ok: l.Tipo !== "Salido", aviso: l.Tipo !== "Propia", texto: `${l.Correlativo} — ${texto}` });
        cambio();
        return { ok: true, texto: `${l.Correlativo} leída (${r.Leidas})` };
      } catch (e) {
        if (e.status !== 404) {
          setUltima({ ok: false, texto: e.message });
          return { ok: false, texto: e.message };
        }
        // 404 = no es una caja: puede ser la hoja de otro polín.
      }
    }
    try {
      const d = await abrir(valor);
      return { ok: true, texto: d.EnPadron ? `${d.Pallet.Codigo} en la estación` : `${d.Pallet.Codigo}: ${d.Pallet.MotivoFuera}` };
    } catch (e) {
      return { ok: false, texto: enConteo ? `${valor}: no es una caja ni la hoja de un polín` : e.message };
    }
  };

  const accion = async (ruta, cuerpo) => {
    versionRef.current++;
    const d = await pedir(`${API_INV}/polin/${detalle.Pallet.PalletId}/${ruta}`, { method: "POST", body: JSON.stringify(cuerpo ?? {}) });
    if (d.Pallet) setDetalle(d);
    if (d.Resultado) setResultado(d.Resultado);
    setUltima(null);
    cambio();
    return d;
  };

  const quitarLectura = async (masterId) => {
    versionRef.current++;
    await pedir(`${API_INV}/polin/${detalle.Pallet.PalletId}/lectura/${masterId}`, { method: "DELETE" });
    setDetalle(d => d && ({
      ...d,
      Lecturas: d.Lecturas.filter(l => l.MasterId !== masterId),
      Sistema: d.Sistema.map(m => (m.MasterId === masterId ? { ...m, Leido: false } : m)),
    }));
    cambio();
  };

  const bajar = async (destino) => {
    const r = await pedir(`${API_INV}/polin/${detalle.Pallet.PalletId}/bajar`, { method: "POST", body: JSON.stringify({ Destino: destino }) });
    await recargar();
    cambio();
    return r;
  };

  return {
    detalle, resultado, ultima, abrir, escanear, recargar, quitarLectura, bajar,
    completo: () => accion("completo"),
    contar: () => accion("contar"),
    terminar: () => accion("terminar"),
    recontar: () => accion("recontar"),
    cerrar: () => { setDetalle(null); setResultado(null); setUltima(null); },
  };
}

const cajasSalidas = (d) => (d?.Salidas ?? []).reduce((s, g) => s + g.Cajas, 0);

const TEXTO_TIPO = {
  Propia: () => "de este polín",
  OtroPolin: (l) => `el sistema la tenía en ${l.PalletCodigo}: se pasa a este al terminar`,
  Ajuste: () => "estaba en Ajustes (faltante): regresa a bodega al terminar",
  Salido: (l) => l.Remision?.Folio
    ? `ya va en la remisión ${l.Remision.Folio}${l.Remision.Usuario ? ` (${l.Remision.Usuario})` : ""}: apártala y avisa al supervisor`
    : "el sistema dice que ya salió: apártala y avisa al supervisor",
  SeLaLlevaron: (l) => `se fue en la remisión ${l.Remision?.Folio ?? ""} después de leerla`,
};

export async function descargarReporte(inventarioId) {
  const rep = await pedir(`${API_INV}/${inventarioId}/reporte`);
  exportarInventario(rep);
}

export async function iniciarInventario() {
  return pedir(`${API_INV}/iniciar`, { method: "POST" });
}
