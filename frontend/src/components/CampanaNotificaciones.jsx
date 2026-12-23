import { useState, useEffect, useRef, useCallback } from "react";
import { authHeader } from "../context/AuthContext.jsx";

// Campana de notificaciones de la barra superior (usuario, 23 dic 2026). La ve todo el que tiene
// sesión. Dos avisos, los arma GET /api/pedidos/notificaciones:
//   · Pedido nuevo: creado en los últimos 7 días.
//   · Entrega: pedido en proceso con fecha de entrega, con los días que faltan y el avance real contra
//     el que debería llevar a la fecha. Atrasado o vencido se pinta en rojo.
// El número rojo cuenta lo que esta persona no ha visto: los pedidos nuevos una sola vez y las
// entregas atrasadas o vencidas una vez por día (mientras sigan así, vuelven a contar al día siguiente).
// Lo visto se guarda en este navegador, por usuario.

const CADA_MS = 5 * 60 * 1000;

const fmtDia = (iso) => { if (!iso) return ""; const [a, m, d] = String(iso).slice(0, 10).split("-"); return `${d}/${m}/${a}`; };
const enDias = (n) => (n === 0 ? "hoy" : n === 1 ? "mañana" : n > 0 ? `en ${n} días` : n === -1 ? "venció ayer" : `venció hace ${-n} días`);
const pct = (n) => (n == null ? "—" : `${n.toFixed(1)} %`);

const ESTADO = {
  Vencido:  { txt: "Vencido",  cls: "bg-red-100 text-red-700",       barra: "bg-red-500" },
  Atrasado: { txt: "Atrasado", cls: "bg-red-100 text-red-700",       barra: "bg-red-500" },
  AlDia:    { txt: "Al día",   cls: "bg-blue-100 text-blue-700",     barra: "bg-blue-500" },
  Completo: { txt: "Completo", cls: "bg-green-100 text-green-700",   barra: "bg-green-600" },
};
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
  const llaves = [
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
        <div className="absolute right-0 mt-2 w-[22rem] max-w-[calc(100vw-1rem)] bg-white text-gray-800 rounded-xl shadow-2xl border border-gray-200 z-50 overflow-hidden">
          <div className="px-4 py-2.5 border-b border-gray-100 flex items-baseline justify-between">
            <h3 className="text-sm font-semibold">Notificaciones</h3>
            {onIrPedidos && (
              <button onClick={ir} className="text-xs text-blue-600 hover:underline">Ver pedidos</button>
            )}
          </div>
          <div className="max-h-[70vh] overflow-y-auto">
            <section className="px-4 py-2">
              <h4 className="text-[11px] font-semibold uppercase tracking-wide text-gray-500 mb-1">Entregas</h4>
              {entregas.length === 0 ? (
                <p className="text-xs text-gray-400 py-1">Ningún pedido en proceso tiene fecha de entrega.</p>
              ) : (
                <ul className="divide-y divide-gray-100">
                  {entregas.map(e => {
                    const est = ESTADO[e.Estado] ?? ESTADO.AlDia;
                    return (
                      <li key={e.CodigoPedido} className="py-2">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-xs font-bold text-gray-700">{e.CodigoPedido}</span>
                          <span className={`text-[10px] font-semibold rounded-full px-2 py-0.5 ${est.cls}`}>{est.txt}</span>
                          <span className={`ml-auto text-xs ${alerta(e) ? "text-red-700 font-semibold" : "text-gray-600"}`}>
                            {enDias(e.DiasFaltan)}
                          </span>
                        </div>
                        <p className="text-xs text-gray-600 truncate" title={`${e.Descripcion} — ${e.Cliente}`}>{e.Descripcion} · {e.Cliente}</p>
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
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
            <section className="px-4 py-2 border-t border-gray-100">
              <h4 className="text-[11px] font-semibold uppercase tracking-wide text-gray-500 mb-1">
                Pedidos nuevos <span className="normal-case font-normal">(últimos {datos?.DiasNuevo ?? 7} días)</span>
              </h4>
              {nuevos.length === 0 ? (
                <p className="text-xs text-gray-400 py-1">No hay pedidos nuevos.</p>
              ) : (
                <ul className="divide-y divide-gray-100">
                  {nuevos.map(n => (
                    <li key={n.CodigoPedido} className="py-2">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-xs font-bold text-gray-700">{n.CodigoPedido}</span>
                        <span className="ml-auto text-[11px] text-gray-500">{fmtDia(n.CreadoEn)} {String(n.CreadoEn ?? "").slice(11, 16)}</span>
                      </div>
                      <p className="text-xs text-gray-600 truncate" title={n.Descripcion}>{n.Descripcion}</p>
                      <p className="text-[11px] text-gray-500 truncate">
                        {n.Cliente}{n.Subcliente ? ` — ${n.Subcliente}` : ""}
                        {n.CreadoPor ? ` · creado por ${n.CreadoPor}` : ""}
                        {n.FechaEntrega ? ` · entrega ${fmtDia(n.FechaEntrega)}` : ""}
                      </p>
                    </li>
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
