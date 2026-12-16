import { useState, useEffect, useCallback, useMemo } from "react";
import { fmtFechaHora } from "../../utils/fecha.js";
import { fmtNum } from "../../utils/numero.js";
import ModalMotivo from "../ModalMotivo.jsx";
import { API_INV, pedir } from "./inventarioApi.js";

// Inventario físico dentro de Bodega — Ubicaciones (modo "Contar"). Las reglas viven en el backend
// (routes/inventarioFisico.ts); aquí solo la estación de conteo, el avance y las acciones del
// supervisor. Morado = inventario, para que nadie confunda contar con ubicar.

const ESTADO_INV = {
  SinContar:    { txt: "Sin contar",    chip: "bg-slate-100 text-slate-700 border-slate-300" },
  EnConteo:     { txt: "En conteo",     chip: "bg-amber-100 text-amber-800 border-amber-300" },
  Contado:      { txt: "Contado",       chip: "bg-green-100 text-green-800 border-green-300" },
  PorLocalizar: { txt: "Por localizar", chip: "bg-red-100 text-red-800 border-red-300" },
};

function ChipEstado({ estado, className = "" }) {
  const e = ESTADO_INV[estado] ?? { txt: estado ?? "Fuera del inventario", chip: "bg-gray-100 text-gray-600 border-gray-300" };
  return <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full border whitespace-nowrap ${e.chip} ${className}`}>{e.txt}</span>;
}

const BADGE_TIPO = {
  OtroPolin: (l) => <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-blue-100 text-blue-800">de {l.PalletCodigo}</span>,
  Ajuste:    () => <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-violet-100 text-violet-800">estaba en Ajustes</span>,
  Salido:    (l) => <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-red-100 text-red-800">{l.Remision?.Folio ? `ya va en ${l.Remision.Folio}` : "el sistema dice que salió"}</span>,
  SeLaLlevaron: (l) => <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-200 text-slate-700">se fue en {l.Remision?.Folio ?? "remisión"}</span>,
};

// Producto que el sistema espera, agrupado por clase · talla · lote.
function agruparProducto(masters) {
  const m = new Map();
  for (const x of masters) {
    const k = `${x.Clase}|${x.Talla}|${x.Lote}`;
    const g = m.get(k) ?? { Clase: x.Clase, Talla: x.Talla, Lote: x.Lote, Cliente: x.Cliente, n: 0 };
    g.n++;
    m.set(k, g);
  }
  return [...m.values()].sort((a, b) => b.n - a.n);
}

// ── Panel de la estación ──
export function EstacionConteo({ est, puedeSupervisar, onSubir, pedirConfirmacion, mostrarAlerta }) {
  const [verFaltan, setVerFaltan] = useState(false);
  const [trabajando, setTrabajando] = useState(false);
  const d = est.detalle;

  const correr = async (fn) => {
    if (trabajando) return;
    setTrabajando(true);
    try { await fn(); } catch (e) { await mostrarAlerta(e.message); } finally { setTrabajando(false); }
  };

  if (!d) {
    return (
      <div className="bg-white rounded-2xl border-2 border-dashed border-violet-300 p-8 text-center space-y-2">
        <p className="text-lg font-extrabold text-violet-900">Estación de conteo</p>
        <p className="text-sm text-slate-600">Escanea la hoja de un polín, o tócalo en la lista del rack.</p>
        <p className="text-xs text-slate-500">Completo = un toque · Incompleto = se leen las cajas una por una, se guardan al momento y se puede seguir otro día.</p>
      </div>
    );
  }

  const p = d.Pallet;
  const estado = p.EstatusInventario;
  const esperadas = d.Sistema.length;
  const leidasPropias = d.Sistema.filter(m => m.Leido).length;
  const faltan = d.Sistema.filter(m => !m.Leido);
  const deOtros = d.Lecturas.filter(l => l.Tipo === "OtroPolin").length;
  const deAjuste = d.Lecturas.filter(l => l.Tipo === "Ajuste").length;
  const salidos = d.Lecturas.filter(l => l.Tipo === "Salido").length;
  const llevadas = d.Lecturas.filter(l => l.Tipo === "SeLaLlevaron").length;
  const salidasDurante = (d.Salidas ?? []).filter(g => g.DuranteConteo).reduce((s, g) => s + g.Cajas - g.YaLeidas, 0);
  const despachado = p.Estatus === "Despachado";
  const producto = agruparProducto(d.Sistema);
  const origen = p.PosicionInicialCodigo ? `venía de ${p.PosicionInicialCodigo}` : p.EnPadron === false ? "" : "sin posición al iniciar";

  const terminar = () => correr(async () => {
    const partes = [`Leídas ${d.Lecturas.length} · el sistema tiene ${esperadas} en este polín.`];
    if (faltan.length) partes.push(`• Faltan ${faltan.length}: ${faltan.slice(0, 8).map(m => m.Correlativo).join(", ")}${faltan.length > 8 ? "…" : ""}`);
    if (deOtros) partes.push(`• ${deOtros} caja(s) de otros polines se pasan a ${p.Codigo}.`);
    if (deAjuste) partes.push(`• ${deAjuste} caja(s) que estaban en Ajustes regresan a bodega.`);
    if (salidos) partes.push(`• ${salidos} caja(s) que el sistema da por salidas: quedan para revisar.`);
    if (llevadas) partes.push(`• ${llevadas} caja(s) leídas se fueron después en remisión: ya no cuentan aquí.`);
    if (salidasDurante) partes.push(`• ${salidasDurante} caja(s) salieron en remisión mientras se contaba: ya no se esperan.`);
    if (!faltan.length && !deOtros && !deAjuste && !salidos) partes.push("Todo cuadra.");
    if (!(await pedirConfirmacion(partes.join("\n"), { textoConfirmar: "Terminar conteo" }))) return;
    await est.terminar();
  });

  const r = est.resultado;
  return (
    <div className="bg-white rounded-2xl border-2 border-violet-300 overflow-hidden">
      <div className="px-4 py-3 bg-violet-50 border-b border-violet-200 flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-mono text-3xl font-extrabold text-slate-900">{p.Codigo}</span>
        <ChipEstado estado={estado} />
        {p.Revisar ? <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-orange-100 text-orange-800 border border-orange-300" title={p.NotaRevisar ?? ""}>Revisar</span> : null}
        <span className="text-sm text-slate-600">{origen}{p.PosicionCodigo && p.PosicionCodigo !== p.PosicionInicialCodigo ? ` · ahora en ${p.PosicionCodigo}` : ""}</span>
        <button onClick={est.cerrar} aria-label="Quitar el polín de la estación"
          className="ml-auto w-10 h-10 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-white text-2xl leading-none">&times;</button>
      </div>

      <div className="p-4 space-y-4">
        {!d.EnPadron && (
          <p className="rounded-xl bg-slate-100 text-slate-700 px-4 py-3 text-sm font-semibold">{p.Codigo} {p.MotivoFuera}.</p>
        )}

        {d.EnPadron && d.Salidas?.length > 0 && <SalidasRemision salidas={d.Salidas} estado={estado} despachado={despachado} />}
        {est.ultima?.alerta && estado !== "EnConteo" && (
          <p className="rounded-xl px-4 py-2.5 text-base font-bold bg-amber-100 text-amber-900">{est.ultima.texto}</p>
        )}

        {d.EnPadron && (estado === "SinContar" || estado === "PorLocalizar") && (
          <>
            {estado === "PorLocalizar" && (
              <p className="rounded-xl bg-red-50 text-red-800 border border-red-200 px-4 py-2 text-sm">
                Estaba <b>por localizar</b> (su rack se marcó vacío sin que pasara por aquí). Cuéntalo normal: deja de estar perdido.
              </p>
            )}
            <ResumenEsperado esperadas={esperadas} producto={producto} />
            <div className="grid gap-3 sm:grid-cols-2">
              <button onClick={() => correr(est.completo)} disabled={trabajando}
                className="min-h-[72px] rounded-2xl bg-green-600 text-white text-lg font-extrabold hover:bg-green-700 disabled:opacity-50">
                ✓ Completo<span className="block text-sm font-semibold opacity-90">tiene las {esperadas} cajas</span>
              </button>
              <button onClick={() => correr(est.contar)} disabled={trabajando}
                className="min-h-[72px] rounded-2xl bg-orange-500 text-white text-lg font-extrabold hover:bg-orange-600 disabled:opacity-50">
                Incompleto<span className="block text-sm font-semibold opacity-90">contar caja por caja</span>
              </button>
            </div>
          </>
        )}

        {estado === "EnConteo" && (
          <>
            <div className="flex flex-wrap items-end gap-4">
              <div>
                <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">Leídas de este polín</p>
                <p className="text-4xl font-extrabold tabular-nums text-slate-900">{leidasPropias}<span className="text-xl text-slate-400"> / {esperadas}</span></p>
              </div>
              {(deOtros > 0 || deAjuste > 0 || salidos > 0 || llevadas > 0) && (
                <p className="text-sm text-slate-700 pb-1">
                  {deOtros > 0 && <>+{deOtros} de otros polines </>}
                  {deAjuste > 0 && <>· +{deAjuste} de Ajustes </>}
                  {salidos > 0 && <span className="text-red-700 font-bold">· {salidos} ya en remisión</span>}
                  {llevadas > 0 && <span className="text-slate-500"> · {llevadas} se fueron después de leerlas</span>}
                </p>
              )}
              <p className="text-xs text-slate-500 pb-1.5">Desde {fmtFechaHora(p.ConteoIniciadoEn)}{p.ConteoIniciadoPor ? ` · ${p.ConteoIniciadoPor}` : ""}</p>
            </div>
            <p className="text-sm font-semibold text-violet-800">Escanea cada caja en el lector de arriba. Cada lectura queda guardada al instante.</p>
            {est.ultima && (
              <p className={`rounded-xl px-4 py-2.5 text-base font-bold ${!est.ultima.ok ? "bg-red-100 text-red-800" : est.ultima.alerta ? "bg-amber-100 text-amber-900" : est.ultima.aviso ? "bg-blue-50 text-blue-900" : "bg-green-50 text-green-800"}`}>
                {est.ultima.texto}
              </p>
            )}
            <div className="grid gap-3 lg:grid-cols-2">
              <div className="rounded-xl border border-slate-200 overflow-hidden">
                <p className="px-3 py-2 bg-slate-50 text-xs font-bold uppercase tracking-wide text-slate-600">Leídas ({d.Lecturas.length})</p>
                <ul className="max-h-72 overflow-y-auto divide-y divide-slate-100">
                  {d.Lecturas.map(l => (
                    <li key={l.MasterId} className="px-3 py-1.5 flex items-center gap-2 text-sm">
                      <span className={`font-mono font-bold ${l.Tipo === "SeLaLlevaron" ? "line-through text-slate-400" : ""}`}>{l.Correlativo}</span>
                      {BADGE_TIPO[l.Tipo]?.(l)}
                      <span className="text-xs text-slate-500 truncate">{l.Clase} · {l.Talla}</span>
                      <button onClick={() => correr(() => est.quitarLectura(l.MasterId))} aria-label={`Quitar la lectura de ${l.Correlativo}`}
                        className="ml-auto w-8 h-8 shrink-0 rounded-lg text-slate-400 hover:text-red-700 hover:bg-red-50">&times;</button>
                    </li>
                  ))}
                  {!d.Lecturas.length && <li className="px-3 py-6 text-center text-sm text-slate-400">Aún no hay cajas leídas</li>}
                </ul>
              </div>
              <div className="rounded-xl border border-slate-200 overflow-hidden">
                <button onClick={() => setVerFaltan(v => !v)} className="w-full px-3 py-2 bg-slate-50 text-left text-xs font-bold uppercase tracking-wide text-slate-600 flex">
                  Faltan por leer ({faltan.length})<span className="ml-auto normal-case font-semibold text-violet-700">{verFaltan ? "ocultar" : "ver"}</span>
                </button>
                {verFaltan && (
                  <ul className="max-h-72 overflow-y-auto divide-y divide-slate-100">
                    {faltan.map(m => (
                      <li key={m.MasterId} className="px-3 py-1.5 text-sm flex gap-2">
                        <span className="font-mono font-bold">{m.Correlativo}</span>
                        <span className="text-xs text-slate-500 truncate">{m.Clase} · {m.Talla} · {m.Lote}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
            <button onClick={terminar} disabled={trabajando}
              className="w-full min-h-[56px] rounded-2xl bg-violet-700 text-white text-lg font-extrabold hover:bg-violet-800 disabled:opacity-50">
              Terminar conteo de {p.Codigo}
            </button>
          </>
        )}

        {estado === "Contado" && (
          <>
            <div className={`rounded-xl px-4 py-3 text-sm ${(p.Faltantes ?? 0) > 0 ? "bg-amber-50 border border-amber-200 text-amber-900" : "bg-green-50 border border-green-200 text-green-900"}`}>
              <p className="font-bold text-base">
                {p.Metodo === "Completo" ? `Contado completo · ${p.MastersSistema} cajas` : `Contado caja por caja · ${p.MastersLeidos} leídas de ${p.MastersSistema}`}
                {(p.Faltantes ?? 0) > 0 && ` · faltan ${p.Faltantes}`}
              </p>
              <p className="text-xs">{fmtFechaHora(p.ContadoEn)}{p.ContadoPor ? ` · ${p.ContadoPor}` : ""}</p>
              {r && (
                <ul className="mt-1.5 space-y-0.5 text-xs">
                  {r.Faltantes.length > 0 && <li><b>Faltantes:</b> {r.Faltantes.join(", ")} — quedan para que el supervisor los mande a Ajustes.</li>}
                  {r.Trasladados.length > 0 && <li><b>Se pasaron a este polín:</b> {r.Trasladados.join(", ")}</li>}
                  {r.Regresados.length > 0 && <li><b>Regresaron de Ajustes:</b> {r.Regresados.join(", ")}</li>}
                  {r.SalidosPresentes.length > 0 && <li className="text-red-800"><b>El sistema las da por salidas:</b> {r.SalidosPresentes.join(", ")}</li>}
                  {r.SeLasLlevaron?.length > 0 && <li><b>Se fueron en remisión después de leerlas:</b> {r.SeLasLlevaron.join(", ")}</li>}
                  {r.Comprometidos?.length > 0 && <li><b>No se movieron (en remisión):</b> {r.Comprometidos.join(", ")}</li>}
                  {r.Revisar.length > 0 && <li><b>Marcados para revisar:</b> {r.Revisar.join(", ")}</li>}
                  {r.OrigenesTerminados.length > 0 && <li><b>Quedaron vacíos:</b> {r.OrigenesTerminados.join(", ")}</li>}
                </ul>
              )}
            </div>
            {despachado ? (
              <button onClick={est.cerrar}
                className="w-full min-h-[56px] rounded-xl bg-slate-700 text-white font-bold hover:bg-slate-800">Listo: el polín salió completo, no hay nada que subir</button>
            ) : (
            <div>
              <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-1.5">¿A dónde va?</p>
              <div className="grid gap-2 sm:grid-cols-3">
                {p.PosicionId ? (
                  <>
                    <button onClick={est.cerrar}
                      className="min-h-[56px] rounded-xl bg-blue-700 text-white font-bold hover:bg-blue-800">Vuelve a {p.PosicionCodigo}</button>
                    <button disabled={trabajando} onClick={() => correr(async () => { await est.bajar("otra"); await onSubir(p.Codigo); })}
                      className="min-h-[56px] rounded-xl border-2 border-blue-600 text-blue-800 font-bold hover:bg-blue-50 disabled:opacity-50">Otra posición</button>
                    <button disabled={trabajando} onClick={() => correr(async () => { await est.bajar("abajo"); est.cerrar(); })}
                      className="min-h-[56px] rounded-xl border-2 border-slate-300 text-slate-700 font-bold hover:bg-slate-50 disabled:opacity-50">Se queda abajo</button>
                  </>
                ) : (
                  <>
                    <button onClick={() => onSubir(p.Codigo)}
                      className="min-h-[56px] rounded-xl bg-blue-700 text-white font-bold hover:bg-blue-800">Subir a una posición</button>
                    <button onClick={est.cerrar}
                      className="min-h-[56px] rounded-xl border-2 border-slate-300 text-slate-700 font-bold hover:bg-slate-50">Se queda abajo</button>
                  </>
                )}
              </div>
            </div>
            )}
            {puedeSupervisar && (
              <button disabled={trabajando}
                onClick={() => correr(async () => {
                  if (!(await pedirConfirmacion(`¿Volver a contar ${p.Codigo}? Se borran sus lecturas y se cuenta caja por caja de nuevo.`, { textoConfirmar: "Volver a contar" }))) return;
                  await est.recontar();
                })}
                className="text-sm font-semibold text-violet-700 hover:underline disabled:opacity-50">Volver a contar este polín</button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

// Lo que salió de este polín en remisiones desde que empezó el inventario (los despachos no se
// detienen). Explica por qué el sistema espera menos de lo que dice la hoja impresa.
function SalidasRemision({ salidas, estado, despachado }) {
  const total = salidas.reduce((s, g) => s + g.Cajas, 0);
  const antesDeContar = estado === "SinContar" || estado === "PorLocalizar";
  return (
    <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950 space-y-1.5">
      <p className="font-bold">
        {despachado ? "Este polín salió completo en remisión: no queda nada que contar." : `Salieron ${total} caja${total === 1 ? "" : "s"} de este polín en remisión — ya no se esperan aquí.`}
      </p>
      <ul className="space-y-1">
        {salidas.map(g => (
          <li key={g.Folio ?? "-"} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <b className="font-mono">{g.Folio ?? "sin remisión"}</b>
            <span>· {g.Cajas} caja{g.Cajas === 1 ? "" : "s"}{g.YaLeidas > 0 ? ` (${g.YaLeidas} ya estaban leídas)` : ""}</span>
            <span className="text-amber-800">· {g.Usuarios.join(", ") || "—"} · {fmtFechaHora(g.Hasta)}</span>
            {g.DuranteConteo && <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-200 text-amber-900">mientras se contaba</span>}
            <details className="w-full">
              <summary className="cursor-pointer text-xs font-semibold text-amber-800">ver cajas</summary>
              <p className="font-mono text-xs break-words">{g.Correlativos.join(", ")}</p>
            </details>
          </li>
        ))}
      </ul>
      {antesDeContar && !despachado && <p className="text-xs text-amber-800">La hoja impresa del polín todavía las muestra: cuenta contra el número del sistema, no contra la hoja.</p>}
    </div>
  );
}

function ResumenEsperado({ esperadas, producto }) {
  return (
    <div>
      <p className="text-sm text-slate-700">El sistema espera <b className="text-2xl text-slate-900 tabular-nums">{esperadas}</b> caja{esperadas === 1 ? "" : "s"}:</p>
      <ul className="mt-1.5 grid gap-1.5 sm:grid-cols-2">
        {producto.map(g => (
          <li key={`${g.Clase}|${g.Talla}|${g.Lote}`} className="rounded-lg bg-slate-50 px-3 py-1.5 text-sm flex justify-between gap-2">
            <span className="truncate"><b>{g.Clase} · {g.Talla}</b> <span className="font-mono text-xs text-slate-600">{g.Lote}</span></span>
            <b className="tabular-nums">{g.n}</b>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ── Resumen del inventario (encabezado en modo Contar) ──
export function PanelInventario({ inv, puedeSupervisar, esAdmin, onDiferencias, onCierre, onReporte }) {
  const t = inv.Totales;
  const pct = t.Total ? Math.round((t.Contado / t.Total) * 100) : 0;
  const f = inv.Faltantes;
  return (
    <section aria-label="Inventario físico" className="lg:col-span-2 xl:col-span-1 bg-violet-50 rounded-2xl border-2 border-violet-300 px-4 py-3 flex flex-col justify-center gap-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-[11px] font-bold uppercase tracking-wider text-violet-800">Inventario físico #{inv.Inventario.InventarioId}</p>
        <p className="text-[11px] text-violet-800">desde {fmtFechaHora(inv.Inventario.IniciadoEn)}</p>
      </div>
      <div className="flex items-baseline gap-2">
        <b className="text-xl font-extrabold text-violet-900 tabular-nums">{pct}%</b>
        <span className="text-xs text-slate-700 tabular-nums">{fmtNum(t.Contado, 0)} de {fmtNum(t.Total, 0)} polines contados</span>
      </div>
      <div className="h-1.5 w-full rounded-full bg-violet-200 overflow-hidden">
        <div className="h-full rounded-full bg-violet-700 transition-all" style={{ width: `${pct}%` }} />
      </div>
      <p className="text-xs text-slate-700">
        <b>{t.SinContar}</b> sin contar · <b>{t.EnConteo}</b> en conteo · <b className={t.PorLocalizar ? "text-red-700" : ""}>{t.PorLocalizar}</b> por localizar
        {" · "}<b className={f.Pendiente ? "text-amber-700" : ""}>{f.Pendiente}</b> faltante{f.Pendiente === 1 ? "" : "s"} por mandar
        {f.EnAjuste ? <> · <b>{f.EnAjuste}</b> en Ajustes{inv.Inventario.PalletAjusteCodigo ? ` (${inv.Inventario.PalletAjusteCodigo})` : ""}</> : null}
        {f.Encontrado ? <> · <b>{f.Encontrado}</b> encontrada{f.Encontrado === 1 ? "" : "s"}</> : null}
      </p>
      <div className="flex flex-wrap gap-2 pt-0.5">
        <button onClick={onDiferencias} className="min-h-[36px] px-3 rounded-lg bg-white border border-violet-300 text-violet-800 text-xs font-bold hover:bg-violet-100">
          Diferencias{f.Pendiente ? ` (${f.Pendiente})` : ""}
        </button>
        <button onClick={onReporte} className="min-h-[36px] px-3 rounded-lg bg-white border border-violet-300 text-violet-800 text-xs font-bold hover:bg-violet-100">Reporte Excel</button>
        {esAdmin && (
          <button onClick={onCierre} className="min-h-[36px] px-3 rounded-lg bg-violet-700 text-white text-xs font-bold hover:bg-violet-800">Cerrar inventario</button>
        )}
        {!puedeSupervisar && <span className="text-[11px] text-slate-500 self-center">Mandar a Ajustes: solo supervisor</span>}
      </div>
    </section>
  );
}

// ── Lista del rack (o de "Sin posición") con el estado de cada polín, y "Rack vacío". ──
export function PadronRack({ rackId, nombre, inv, puedeSupervisar, onAbrir, pedirConfirmacion, mostrarAlerta, onCambio, version }) {
  const [filas, setFilas] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let vivo = true;
    pedir(`${API_INV}/rack/${rackId}/padron`)
      .then(d => { if (vivo) { setFilas(d); setError(null); } })
      .catch(e => { if (vivo) setError(e.message); });
    return () => { vivo = false; };
  }, [rackId, version]);

  const info = inv.Racks.find(r => (r.RackId ?? 0) === rackId);
  const vaciado = info?.Vaciado;

  const marcarVacio = async () => {
    try {
      const v = await pedir(`${API_INV}/rack/${rackId}/vacio`);
      const lista = v.PorLocalizar.map(p => `${p.Codigo} (${p.PosicionCodigo}, ${p.Masters} cajas)`);
      const msg = [
        `¿${nombre} quedó vacío? El montacargas ya bajó todo.`,
        lista.length
          ? `\nEl sistema todavía tiene ${lista.length} polín(es) sin contar en este rack. Sueltan su posición y quedan POR LOCALIZAR:\n${lista.join("\n")}`
          : "\nNo queda ningún polín sin contar en este rack.",
        v.SiguenEnRack.length ? `\nSiguen en el rack (contados o nuevos, no se tocan): ${v.SiguenEnRack.map(p => p.Codigo).join(", ")}` : "",
      ].join("\n");
      if (!(await pedirConfirmacion(msg, { textoConfirmar: `Marcar ${nombre} vacío` }))) return;
      await pedir(`${API_INV}/rack/${rackId}/vacio`, { method: "POST" });
      onCambio?.();
    } catch (e) {
      await mostrarAlerta(e.message);
    }
  };

  return (
    <div className="bg-white rounded-2xl border border-violet-200 overflow-hidden">
      <div className="px-4 py-2.5 bg-violet-50 border-b border-violet-200 flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-extrabold text-violet-900">{nombre}</h3>
        {info && <span className="text-xs text-slate-700 tabular-nums">{info.Contado} de {info.Total} contados</span>}
        {vaciado && <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-800 text-white" title={`${fmtFechaHora(vaciado.VaciadoEn)} · ${vaciado.VaciadoPor ?? ""}`}>vaciado</span>}
      </div>
      {error && <p className="px-4 py-3 text-sm text-red-700">{error}</p>}
      {!filas && !error && <p className="px-4 py-3 text-sm text-slate-400">Cargando…</p>}
      {filas && (
        <ul className="max-h-[28rem] overflow-y-auto divide-y divide-slate-100">
          {filas.map(f => (
            <li key={f.PalletId}>
              <button onClick={() => onAbrir(f.PalletId)} className="w-full text-left px-4 py-2 hover:bg-violet-50 grid grid-cols-[auto_1fr_auto] items-center gap-x-2">
                <span className="text-[11px] font-semibold text-slate-500 w-12">{f.Nivel ? `N${f.Nivel}-P${f.Posicion}` : "—"}</span>
                <span className="min-w-0">
                  <span className="font-mono text-sm font-bold">{f.Codigo}</span>
                  <span className="text-xs text-slate-500"> · {f.MastersInicio} cajas{f.PosicionActual && f.PosicionActual !== f.PosicionInicial ? ` · ahora ${f.PosicionActual}` : ""}</span>
                  {f.Estatus === "Contado" && f.Faltantes > 0 && <span className="text-xs font-bold text-amber-700"> · faltan {f.Faltantes}</span>}
                  {f.Revisar ? <span className="text-xs font-bold text-orange-700"> · revisar</span> : null}
                </span>
                <ChipEstado estado={f.Estatus} />
              </button>
            </li>
          ))}
          {!filas.length && <li className="px-4 py-6 text-center text-sm text-slate-400">Sin polines del inventario aquí</li>}
        </ul>
      )}
      {puedeSupervisar && rackId > 0 && (
        <div className="p-3 border-t border-violet-100">
          <button onClick={marcarVacio}
            className="w-full min-h-[44px] rounded-xl border-2 border-slate-800 text-slate-900 font-bold hover:bg-slate-50">
            {vaciado ? `Volver a marcar ${nombre} vacío` : `${nombre} quedó vacío`}
          </button>
        </div>
      )}
    </div>
  );
}

// ── Polines a medio contar y los que hay que revisar ──
export function EnConteoLista({ inv, onAbrir }) {
  if (!inv.EnConteo.length && !inv.Revisar.length) return null;
  return (
    <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
      {inv.EnConteo.length > 0 && (
        <>
          <p className="px-4 py-2 bg-amber-50 border-b border-amber-200 text-xs font-bold uppercase tracking-wide text-amber-800">A medio contar ({inv.EnConteo.length})</p>
          <ul className="divide-y divide-slate-100">
            {inv.EnConteo.map(e => (
              <li key={e.PalletId}>
                <button onClick={() => onAbrir(e.PalletId)} className="w-full text-left px-4 py-2 hover:bg-amber-50 flex items-center gap-2 text-sm">
                  <span className="font-mono font-bold">{e.Codigo}</span>
                  <span className="text-xs text-slate-600 tabular-nums">{e.Leidas}/{e.Sistema}</span>
                  <span className={`ml-auto text-[11px] font-bold ${e.Minutos >= 120 ? "text-red-700" : "text-slate-500"}`}>
                    {e.Minutos >= 60 ? `${Math.floor(e.Minutos / 60)} h ${e.Minutos % 60} min` : `${e.Minutos} min`}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {inv.Revisar.length > 0 && (
        <>
          <p className="px-4 py-2 bg-orange-50 border-y border-orange-200 text-xs font-bold uppercase tracking-wide text-orange-800">Revisar ({inv.Revisar.length})</p>
          <ul className="divide-y divide-slate-100">
            {inv.Revisar.map(e => (
              <li key={e.PalletId}>
                <button onClick={() => onAbrir(e.PalletId)} className="w-full text-left px-4 py-2 hover:bg-orange-50 text-sm">
                  <span className="font-mono font-bold">{e.Codigo}</span>
                  <span className="block text-xs text-slate-600">{e.NotaRevisar}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

const PESTANAS_FALTANTE = [
  ["Pendiente", "Por mandar a Ajustes"],
  ["EnAjuste", "En Ajustes"],
  ["Encontrado", "Encontradas"],
  ["Resuelto", "Resueltas"],
  ["Baja", "De baja"],
];

// ── Diferencias: faltantes por estado y el botón del supervisor ──
export function DiferenciasModal({ inventarioId, puedeSupervisar, onCerrar, onCambio, pedirConfirmacion, mostrarAlerta }) {
  const [filas, setFilas] = useState(null);
  const [pestana, setPestana] = useState("Pendiente");
  const [enviando, setEnviando] = useState(false);

  const cargar = useCallback(async () => {
    try { setFilas((await pedir(`${API_INV}/diferencias?id=${inventarioId}`)).Faltantes); }
    catch (e) { await mostrarAlerta(e.message); onCerrar(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inventarioId]);
  useEffect(() => { cargar(); }, [cargar]);

  const porEstado = useMemo(() => {
    const m = {};
    for (const f of filas ?? []) (m[f.Estatus] ??= []).push(f);
    return m;
  }, [filas]);
  const lista = porEstado[pestana] ?? [];
  const pendientes = porEstado.Pendiente?.length ?? 0;

  const mandar = async () => {
    if (!(await pedirConfirmacion(
      `¿Mandar ${pendientes} caja(s) faltante(s) a Ajustes?\n\nPasan al polín AJ del inventario y ya no se pueden despachar. Si alguna aparece después, se escanea en cualquier polín y regresa sola.\nLas que ya salieron en una remisión o se movieron de polín se dan por resueltas.`,
      { textoConfirmar: "Mandar a Ajustes" }))) return;
    setEnviando(true);
    try {
      const r = await pedir(`${API_INV}/ajustes`, { method: "POST" });
      await mostrarAlerta(`${r.Ajustados} caja(s) a Ajustes${r.PolinAjuste ? ` (${r.PolinAjuste})` : ""} · ${r.Resueltos} resuelta(s)${r.PolinesTerminados.length ? `\nQuedaron vacíos: ${r.PolinesTerminados.join(", ")}` : ""}`, "exito");
      await cargar();
      onCambio?.();
    } catch (e) {
      await mostrarAlerta(e.message);
    } finally {
      setEnviando(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={(e) => { if (e.target === e.currentTarget) onCerrar(); }}>
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-5xl max-h-[90vh] flex flex-col overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-200 flex items-center gap-3">
          <h2 className="text-lg font-extrabold text-slate-900">Diferencias del inventario #{inventarioId}</h2>
          <button onClick={onCerrar} aria-label="Cerrar" className="ml-auto w-10 h-10 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 text-2xl leading-none">&times;</button>
        </div>
        <div className="px-5 pt-3 flex flex-wrap gap-1.5">
          {PESTANAS_FALTANTE.map(([k, txt]) => (
            <button key={k} onClick={() => setPestana(k)}
              className={`min-h-[36px] px-3 rounded-lg text-sm font-bold border ${pestana === k ? "bg-violet-700 text-white border-violet-700" : "bg-white text-slate-700 border-slate-300 hover:bg-slate-50"}`}>
              {txt} ({porEstado[k]?.length ?? 0})
            </button>
          ))}
        </div>
        <div className="flex-1 overflow-auto px-5 py-3">
          {!filas ? <p className="text-sm text-slate-400 py-8 text-center">Cargando…</p> : (
            <table className="w-full text-sm table-fixed">
              <thead className="text-xs text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="py-2 text-left font-semibold w-[16%]">Caja</th>
                  <th className="py-2 text-left font-semibold w-[12%]">Faltó en</th>
                  <th className="py-2 text-left font-semibold w-[22%]">Producto</th>
                  <th className="py-2 text-left font-semibold w-[14%]">Lote</th>
                  <th className="py-2 text-left font-semibold w-[16%]">Cliente</th>
                  <th className="py-2 text-left font-semibold w-[20%]">{pestana === "Encontrado" ? "Apareció en" : pestana === "Resuelto" ? "Nota" : "Detectada"}</th>
                </tr>
              </thead>
              <tbody>
                {lista.map(f => (
                  <tr key={f.MasterId} className="border-b border-slate-100">
                    <td className="py-1.5 font-mono font-bold truncate">{f.Correlativo}</td>
                    <td className="py-1.5 font-mono truncate">{f.PolinFalto}</td>
                    <td className="py-1.5 truncate" title={`${f.Proceso ?? ""} ${f.Talla ?? ""}`}>{f.Clase} · {f.Talla}</td>
                    <td className="py-1.5 font-mono text-xs truncate">{f.Lote}</td>
                    <td className="py-1.5 truncate" title={f.Cliente}>{f.Cliente}</td>
                    <td className="py-1.5 text-xs text-slate-600 truncate">
                      {pestana === "Encontrado" ? `${f.PolinEncontrado ?? ""} · ${fmtFechaHora(f.EncontradoEn)}`
                        : pestana === "Resuelto" ? (f.Nota ?? "")
                        : `${fmtFechaHora(f.DetectadoEn)}${f.DetectadoPor ? ` · ${f.DetectadoPor}` : ""}`}
                    </td>
                  </tr>
                ))}
                {!lista.length && <tr><td colSpan={6} className="py-8 text-center text-slate-400">Nada aquí</td></tr>}
              </tbody>
            </table>
          )}
        </div>
        {pestana === "Pendiente" && puedeSupervisar && pendientes > 0 && (
          <div className="px-5 py-3 border-t border-slate-200 flex justify-end">
            <button onClick={mandar} disabled={enviando}
              className="min-h-[44px] px-5 rounded-xl bg-violet-700 text-white font-bold hover:bg-violet-800 disabled:opacity-50">
              {enviando ? "Mandando…" : `Mandar ${pendientes} a Ajustes`}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// ── Cerrar el inventario (solo admin) ──
export function CierreModal({ onCerrar, onCerrado, mostrarAlerta }) {
  const [vista, setVista] = useState(null);
  const [enviando, setEnviando] = useState(false);
  useEffect(() => {
    pedir(`${API_INV}/cierre`).then(setVista).catch(async e => { await mostrarAlerta(e.message); onCerrar(); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const e = vista?.PorEstatus ?? {};
  const enConteo = e.EnConteo?.Polines ?? 0;
  const noVistos = (e.SinContar?.Polines ?? 0) + (e.PorLocalizar?.Polines ?? 0);
  const cajasNoVistas = (e.SinContar?.Masters ?? 0) + (e.PorLocalizar?.Masters ?? 0);

  const cerrar = async () => {
    setEnviando(true);
    try {
      const r = await pedir(`${API_INV}/cerrar`, { method: "POST" });
      onCerrado(r);
    } catch (err) {
      await mostrarAlerta(err.message);
    } finally {
      setEnviando(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={(ev) => { if (ev.target === ev.currentTarget) onCerrar(); }}>
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-lg overflow-hidden">
        <div className="h-1.5 bg-violet-700" />
        <div className="px-6 py-5 space-y-3">
          <h2 className="text-lg font-extrabold text-slate-900">Cerrar el inventario{vista ? ` #${vista.InventarioId}` : ""}</h2>
          {!vista ? <p className="text-sm text-slate-400">Cargando…</p> : (
            <>
              <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm">
                <dt>Polines contados</dt><dd className="font-bold tabular-nums text-right">{fmtNum(e.Contado?.Polines ?? 0, 0)}</dd>
                <dt>A medio contar</dt><dd className={`font-bold tabular-nums text-right ${enConteo ? "text-red-700" : ""}`}>{enConteo}</dd>
                <dt>Sin contar</dt><dd className="font-bold tabular-nums text-right">{fmtNum(e.SinContar?.Polines ?? 0, 0)}</dd>
                <dt>Por localizar</dt><dd className="font-bold tabular-nums text-right">{fmtNum(e.PorLocalizar?.Polines ?? 0, 0)}</dd>
                <dt>Faltantes sin mandar a Ajustes</dt><dd className="font-bold tabular-nums text-right">{fmtNum(vista.FaltantesPendientes, 0)}</dd>
              </dl>
              {enConteo > 0 ? (
                <p className="rounded-xl bg-red-50 border border-red-200 text-red-800 px-4 py-2 text-sm">Termina los {enConteo} polín(es) a medio contar antes de cerrar.</p>
              ) : (
                <p className="rounded-xl bg-amber-50 border border-amber-200 text-amber-900 px-4 py-2 text-sm">
                  Al cerrar, las <b>{fmtNum(cajasNoVistas, 0)}</b> cajas de los <b>{noVistos}</b> polines que no pasaron por la estación y los
                  {" "}<b>{vista.FaltantesPendientes}</b> faltantes pendientes pasan a <b>Ajustes</b>. Si después aparecen, se escanean en un polín y regresan.
                  {(e.SinContar?.Polines ?? 0) > 0 && <><br /><b>Ojo:</b> hay polines sin contar; si su rack no se bajó, siguen físicamente ahí.</>}
                </p>
              )}
            </>
          )}
        </div>
        <div className="px-6 py-4 flex justify-end gap-3 border-t border-slate-100">
          <button onClick={onCerrar} className="px-4 py-2 text-sm text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50">Cancelar</button>
          <button onClick={cerrar} disabled={!vista || enConteo > 0 || enviando}
            className="px-5 py-2 text-sm text-white font-semibold rounded-lg bg-violet-700 hover:bg-violet-800 disabled:opacity-40">
            {enviando ? "Cerrando…" : "Cerrar inventario"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Franja cuando no hay inventario abierto: iniciar (supervisor) o el último cerrado ──
export function BarraSinInventario({ ultimo, puedeSupervisar, esAdmin, onIniciar, onReporte, onCambio, mostrarAlerta }) {
  const [pidiendoBaja, setPidiendoBaja] = useState(false);
  if (!puedeSupervisar && !(esAdmin && ultimo?.EnAjuste)) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
      <span className="font-bold uppercase tracking-wider text-violet-800">Inventario físico</span>
      {ultimo && (
        <span>
          · último: #{ultimo.InventarioId}, cerrado {fmtFechaHora(ultimo.CerradoEn)}
          {ultimo.EnAjuste ? <> · <b className="text-violet-800">{ultimo.EnAjuste} caja{ultimo.EnAjuste === 1 ? "" : "s"} en Ajustes</b></> : null}
        </span>
      )}
      {ultimo && <button onClick={() => onReporte(ultimo.InventarioId)} className="font-bold text-violet-700 hover:underline">Reporte</button>}
      {esAdmin && ultimo?.EnAjuste > 0 && (
        <button onClick={() => setPidiendoBaja(true)} className="font-bold text-red-700 hover:underline">Dar de baja lo de Ajustes</button>
      )}
      {puedeSupervisar && (
        <button onClick={onIniciar} className="ml-auto min-h-[32px] px-3 rounded-lg border border-violet-300 bg-violet-50 text-violet-800 font-bold hover:bg-violet-100">
          Iniciar inventario físico
        </button>
      )}
      {pidiendoBaja && (
        <ModalMotivo
          titulo={`Dar de baja ${ultimo.EnAjuste} caja(s) del inventario #${ultimo.InventarioId}`}
          descripcion="Baja definitiva de lo que sigue en Ajustes. Queda en el kardex; si una caja aparece después, al escanearla en un polín regresa a bodega."
          textoConfirmar="Dar de baja"
          onCerrar={() => setPidiendoBaja(false)}
          onConfirmar={async (motivo) => {
            try {
              const r = await pedir(`${API_INV}/${ultimo.InventarioId}/bajas`, { method: "POST", body: JSON.stringify({ Motivo: motivo }) });
              setPidiendoBaja(false);
              await mostrarAlerta(`${r.Bajas} caja(s) dadas de baja.`, "exito");
              onCambio?.();
            } catch (e) {
              await mostrarAlerta(e.message);
            }
          }} />
      )}
    </div>
  );
}
