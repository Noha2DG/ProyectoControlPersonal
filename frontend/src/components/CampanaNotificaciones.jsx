import { useState, useEffect, useRef, useCallback } from "react";
import { authHeader } from "../context/AuthContext.jsx";
import { pedirAvanceDePedido } from "../utils/abrirPedido.js";

// Campana de notificaciones de la barra superior (usuario, 23 dic 2026). La ve todo el que tiene
// sesión. Dos avisos, los arma GET /api/pedidos/notificaciones:
//   · Pedido nuevo: creado en los últimos 7 días.
//   · Entrega: pedido en proceso con fecha de entrega, con los días que faltan y el avance real contra
//     el que debería llevar a la fecha. Atrasado o vencido se pinta en rojo.
//   · Despachado (29 dic 2026): pedido con cada línea al 100 % en remisiones confirmadas, SOLO el día de
//     la confirmación que lo completó y mientras siga en Proceso (con 7 días se juntaban y se confundían
//     con el pedido nuevo del mismo cliente). Ya no sale en Entregas. Cuenta una vez como no visto.
// El número rojo cuenta lo que esta persona no ha visto: los pedidos nuevos una sola vez y las
// entregas atrasadas o vencidas una vez por día (mientras sigan así, vuelven a contar al día siguiente).
// Lo visto se guarda en este navegador, por usuario.

const CADA_MS = 5 * 60 * 1000;

const fmtDia = (iso) => { if (!iso) return ""; const [a, m, d] = String(iso).slice(0, 10).split("-"); return `${d}/${m}/${a}`; };
const enDias = (n) => (n === 0 ? "hoy" : n === 1 ? "mañana" : n > 0 ? `en ${n} días` : n === -1 ? "venció ayer" : `venció hace ${-n} días`);
const pct = (n) => (n == null ? "—" : `${n.toFixed(1)} %`);

// Tema propio del panel (usuario, 23 dic 2026: "que se note diferente"): cabecera verde (distinta de la barra azul de
// arriba; el índigo no se notaba), fondo gris azulado y cada aviso como tarjeta con borde de color según su estado.
const ESTADO = {
  Vencido:  { txt: "Vencido",  cls: "bg-red-600 text-white",       barra: "bg-red-500",   borde: "border-l-red-500" },
  Atrasado: { txt: "Atrasado", cls: "bg-red-100 text-red-700",     barra: "bg-red-500",   borde: "border-l-red-500" },
  AlDia:    { txt: "Al día",   cls: "bg-blue-100 text-blue-700",   barra: "bg-blue-500",  borde: "border-l-blue-500" },
  Completo: { txt: "Completo", cls: "bg-green-100 text-green-700", barra: "bg-green-600", borde: "border-l-green-600" },
};
// Con onClick la tarjeta lleva al pedido, en la pestaña Avance (usuario, 23 dic 2026).
const Tarjeta = ({ borde, onClick, children }) => (
  <li onClick={onClick} title={onClick ? "Ver el avance del pedido" : undefined}
    className={`bg-white rounded-lg border border-slate-200 border-l-4 ${borde} px-3 py-2 shadow-sm ${
      onClick ? "cursor-pointer hover:bg-green-50 hover:border-green-300 transition" : ""}`}>
    {children}
  </li>
);
const TituloSeccion = ({ children, cuenta }) => (
  <h4 className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-wide text-green-900 mb-1.5">
    {children}
    {cuenta > 0 && <span className="rounded-full bg-green-700 text-white text-[10px] px-1.5 leading-4">{cuenta}</span>}
  </h4>
);
const alerta = (e) => e.Estado === "Atrasado" || e.Estado === "Vencido";

const traer = () => fetch("/api/pedidos/notificaciones", { headers: authHeader() })
  .then(r => (r.ok ? r.json() : null)).catch(() => null);

function leerVistos(clave) {
  try { return new Set(JSON.parse(localStorage.getItem(clave) || "[]")); } catch { return new Set(); }
}

export default function CampanaNotificaciones({ usuario, onIrPedidos }) {
  const [datos, setDatos] = useState(null);
  const [abierto, setAbierto] = useState(false);
  const claveVistos = `notificaciones_vistas_${usuario ?? "anon"}`;
  const [vistos, setVistos] = useState(() => leerVistos(claveVistos));
  const caja = useRef(null);

  // Sin red se reintenta en la siguiente vuelta.
  const cargar = useCallback(() => traer().then(d => { if (d) setDatos(d); }), []);

  useEffect(() => {
    let vivo = true;
    const vuelta = () => traer().then(d => { if (vivo && d) setDatos(d); });
    vuelta();
    const t = setInterval(vuelta, CADA_MS);
    return () => { vivo = false; clearInterval(t); };
  }, []);

  // Cerrar al hacer clic fuera.
  useEffect(() => {
    if (!abierto) return;
    const fuera = (e) => { if (caja.current && !caja.current.contains(e.target)) setAbierto(false); };
    document.addEventListener("mousedown", fuera);
    return () => document.removeEventListener("mousedown", fuera);
  }, [abierto]);

  const nuevos = datos?.Nuevos ?? [];
  const entregas = datos?.Entregas ?? [];
  const despachados = datos?.Despachados ?? [];
  const llaves = [
    ...despachados.map(d => `despachado|${d.CodigoPedido}|${d.Folio}`),
    ...nuevos.map(n => `nuevo|${n.CodigoPedido}`),
    ...entregas.filter(alerta).map(e => `entrega|${e.CodigoPedido}|${e.Estado}|${datos.Hoy}`),
  ];
  const sinVer = llaves.filter(k => !vistos.has(k)).length;

  const abrir = () => {
    const nuevoAbierto = !abierto;
    setAbierto(nuevoAbierto);
    if (nuevoAbierto) cargar();
    if (nuevoAbierto && sinVer) {
      // Solo se guardan las llaves vigentes: así la lista no crece sin fin.
      const v = new Set(llaves);
      localStorage.setItem(claveVistos, JSON.stringify([...v]));
      setVistos(v);
    }
  };

  const ir = () => { setAbierto(false); onIrPedidos?.(); };
  // Solo quien puede ver pedidos (onIrPedidos) puede abrir uno.
  const abrirPedido = onIrPedidos ? (codigo) => { pedirAvanceDePedido(codigo); ir(); } : null;

  return (
    <div className="relative" ref={caja}>
      <button type="button" onClick={abrir} title="Notificaciones" aria-label="Notificaciones"
        className="relative flex items-center justify-center w-9 h-9 rounded-lg text-blue-100 hover:text-white hover:bg-white/10 transition">
        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8}
            d="M14.857 17.082a23.848 23.848 0 005.454-1.31A8.967 8.967 0 0118 9.75V9A6 6 0 006 9v.75a8.967 8.967 0 01-2.312 6.022c1.733.64 3.56 1.085 5.455 1.31m5.714 0a24.255 24.255 0 01-5.714 0m5.714 0a3 3 0 11-5.714 0" />
        </svg>
        {sinVer > 0 && (
          <span className="absolute -top-0.5 -right-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-red-600 text-white text-[10px] font-bold leading-[18px] text-center">
            {sinVer > 99 ? "99+" : sinVer}
          </span>
        )}
      </button>

      {abierto && (
        <div className="absolute right-0 mt-2 w-[23rem] max-w-[calc(100vw-1rem)] bg-slate-100 text-gray-800 rounded-xl shadow-2xl ring-1 ring-green-900/25 z-50 overflow-hidden">
          <div className="px-4 py-3 bg-green-700 text-white flex items-center gap-2">
            <svg className="w-4 h-4 text-green-200" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                d="M14.857 17.082a23.848 23.848 0 005.454-1.31A8.967 8.967 0 0118 9.75V9A6 6 0 006 9v.75a8.967 8.967 0 01-2.312 6.022c1.733.64 3.56 1.085 5.455 1.31m5.714 0a24.255 24.255 0 01-5.714 0m5.714 0a3 3 0 11-5.714 0" />
            </svg>
            <h3 className="text-sm font-semibold">Notificaciones</h3>
            {onIrPedidos && (
              <button onClick={ir} className="ml-auto text-xs font-medium text-green-800 bg-white hover:bg-green-50 rounded-md px-2.5 py-1 transition">Ver pedidos</button>
            )}
          </div>
          <div className="max-h-[min(60vh,32rem)] overflow-y-auto overscroll-contain [scrollbar-width:thin] [scrollbar-color:var(--color-green-700)_transparent]">
            {despachados.length > 0 && (
              <section className="px-3 pt-3">
                <TituloSeccion cuenta={despachados.length}>
                  Despachados <span className="normal-case font-normal text-slate-500">(hoy)</span>
                </TituloSeccion>
                <ul className="space-y-2">
                  {despachados.map(d => (
                    <Tarjeta key={d.CodigoPedido} borde="border-l-green-600" onClick={abrirPedido ? () => abrirPedido(d.CodigoPedido) : undefined}>
                      <div className="flex items-center gap-2">
                        {/* La descripción del pedido va de título (usuario, 29 dic 2026); el cliente, abajo. */}
                        <span className="min-w-0 truncate text-sm font-bold text-gray-800">{d.Descripcion || d.Cliente}</span>
                        <span className="shrink-0 text-[10px] font-semibold rounded-full px-2 py-0.5 bg-green-600 text-white">Despachado 100 %</span>
                        <span className="ml-auto shrink-0 text-[11px] text-gray-500">{fmtDia(d.ConfirmadaEn)} {String(d.ConfirmadaEn ?? "").slice(11, 16)}</span>
                      </div>
                      <p className="text-xs text-gray-600 truncate">
                        <span className="font-mono font-semibold text-gray-700">{d.CodigoPedido}</span> · {d.Cliente}
                      </p>
                      <p className="text-[11px] text-gray-500 truncate">
                        {d.Master} master entregados · lo completó <b className="font-mono text-gray-700">{d.Folio}</b>
                        {" · "}falta pasarlo a Terminado
                      </p>
                    </Tarjeta>
                  ))}
                </ul>
              </section>
            )}
            <section className="px-3 py-3">
              <TituloSeccion cuenta={entregas.filter(alerta).length}>Entregas</TituloSeccion>
              {entregas.length === 0 ? (
                <p className="text-xs text-gray-400 py-1">Ningún pedido pendiente tiene fecha de entrega.</p>
              ) : (
                <ul className="space-y-2">
                  {entregas.map(e => {
                    const est = ESTADO[e.Estado] ?? ESTADO.AlDia;
                    return (
                      <Tarjeta key={e.CodigoPedido} borde={est.borde} onClick={abrirPedido ? () => abrirPedido(e.CodigoPedido) : undefined}>
                        <div className="flex items-center gap-2">
                          {/* Título = descripción del pedido; el cliente va abajo junto al código (usuario, 30 dic 2026). */}
                          <span className="min-w-0 truncate text-sm font-bold text-gray-800">{e.Descripcion || e.Cliente}</span>
                          <span className={`shrink-0 text-[10px] font-semibold rounded-full px-2 py-0.5 ${est.cls}`}>{est.txt}</span>
                          {/* Atrasado o vencido: los días en rojo fuerte, que se note (usuario, 23 dic 2026). */}
                          <span className={`ml-auto shrink-0 text-xs ${alerta(e) ? "bg-red-600 text-white font-bold rounded-full px-2 py-0.5 shadow-sm" : "text-gray-600"}`}>
                            {enDias(e.DiasFaltan)}
                          </span>
                        </div>
                        <p className="text-xs text-gray-600 truncate">
                          <span className="font-mono font-semibold text-gray-700">{e.CodigoPedido}</span> · {e.Cliente}
                        </p>
                        <div className="mt-1 h-1.5 rounded-full bg-gray-200 overflow-hidden relative">
                          <div className={`h-full ${est.barra}`} style={{ width: `${Math.min(100, e.AvancePct ?? 0)}%` }} />
                          {e.EsperadoPct != null && (
                            <div className="absolute top-0 h-full w-0.5 bg-gray-800" style={{ left: `${Math.min(100, e.EsperadoPct)}%` }}
                              title={`Debería ir en ${pct(e.EsperadoPct)}`} />
                          )}
                        </div>
                        <p className="text-[11px] text-gray-500 mt-0.5">
                          Entrega {fmtDia(e.FechaEntrega)} · avance <b className="text-gray-700">{pct(e.AvancePct)}</b>
                          {e.EsperadoPct != null && <> · debería ir en {pct(e.EsperadoPct)}</>}
                        </p>
                      </Tarjeta>
                    );
                  })}
                </ul>
              )}
            </section>
            <section className="px-3 pb-3">
              <TituloSeccion cuenta={nuevos.length}>
                Pedidos nuevos <span className="normal-case font-normal text-slate-500">(últimos {datos?.DiasNuevo ?? 7} días)</span>
              </TituloSeccion>
              {nuevos.length === 0 ? (
                <p className="text-xs text-gray-400 py-1">No hay pedidos nuevos.</p>
              ) : (
                <ul className="space-y-2">
                  {nuevos.map(n => (
                    <Tarjeta key={n.CodigoPedido} borde="border-l-emerald-500" onClick={abrirPedido ? () => abrirPedido(n.CodigoPedido) : undefined}>
                      <div className="flex items-center gap-2">
                        <span className="min-w-0 truncate text-sm font-bold text-gray-800">{n.Descripcion || n.Cliente}</span>
                        <span className="shrink-0 text-[10px] font-semibold rounded-full px-2 py-0.5 bg-emerald-100 text-emerald-700">Nuevo</span>
                        <span className="ml-auto shrink-0 text-[11px] text-gray-500">{fmtDia(n.CreadoEn)} {String(n.CreadoEn ?? "").slice(11, 16)}</span>
                      </div>
                      <p className="text-xs text-gray-600 truncate">
                        <span className="font-mono font-semibold text-gray-700">{n.CodigoPedido}</span> · {n.Cliente}
                      </p>
                      <p className="text-[11px] text-gray-500 truncate">
                        {[n.Subcliente, n.CreadoPor && `creado por ${n.CreadoPor}`, n.FechaEntrega && `entrega ${fmtDia(n.FechaEntrega)}`]
                          .filter(Boolean).join(" · ")}
                      </p>
                    </Tarjeta>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </div>
      )}
    </div>
  );
}
