import { useState, useEffect, useRef } from "react";

// Accesos de la barra superior a las pantallas de kiosco (usuario, 23 dic 2026: en teléfono acostado
// y tablet "no se ajusta a la pantalla, queda un espacio en blanco al lado derecho"). Eran hasta seis
// botones en fila desde 640 px: no cabían, la barra quedaba más ancha que la pantalla y estiraba la
// página. Ahora:
//   · desde 1280 px (xl) van en fila, como antes;
//   · más angosto, un solo botón "Accesos" con la lista (y así también se llega a ellos en un
//     teléfono parado, donde antes no se mostraban).

const ICONO = {
  reloj: "M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z",
  flechas: "M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4",
  caja: "M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4",
  barras: "M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z",
  bascula: "M12 3v17.25M5.25 4.97c2.2-.31 4.47-.47 6.75-.47s4.55.16 6.75.47M5.25 4.97L2.6 15.7c.75.5 1.8.8 2.65.8s1.9-.3 2.65-.8L5.25 4.97zm13.5 0L16.1 15.7c.75.5 1.8.8 2.65.8s1.9-.3 2.65-.8L18.75 4.97zM8 20.25h8",
};

const ACCESOS = [
  { hash: "#/kiosco",             texto: "Kiosco E/S",           icono: "reloj",   permiso: ["kiosco", "ver"] },
  { hash: "#/transferencias",     texto: "Transferencias Áreas", icono: "flechas", permiso: ["kiosco_areas", "ver"] },
  { hash: "#/equipo",             texto: "Asignación Uniformes", icono: "caja",    permiso: ["equipo", "ver"] },
  { hash: "#/mi-produccion",      texto: "Mi Producción",        icono: "barras",  permiso: ["kiosco_destajo", "ver"] },
  { hash: "#/ranking-produccion", texto: "Ranking Producción",   icono: "barras",  permiso: ["kiosco_ranking", "ver"] },
  { hash: "#/pesaje",             texto: "Pesaje en báscula",    icono: "bascula", permiso: ["pesaje_bascula", "usar"] },
];

const Icono = ({ nombre, className }) => (
  <svg className={className} fill="none" stroke="currentColor" viewBox="0 0 24 24">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={ICONO[nombre]} />
  </svg>
);

const ir = (hash) => { window.location.hash = hash; };

export default function AccesosRapidos({ perm }) {
  const [abierto, setAbierto] = useState(false);
  const caja = useRef(null);
  const accesos = ACCESOS.filter(a => perm(...a.permiso));

  useEffect(() => {
    if (!abierto) return;
    const fuera = (e) => { if (caja.current && !caja.current.contains(e.target)) setAbierto(false); };
    document.addEventListener("mousedown", fuera);
    return () => document.removeEventListener("mousedown", fuera);
  }, [abierto]);

  if (!accesos.length) return null;

  return (
    <>
      {/* Pantalla ancha: en fila, como siempre. */}
      {accesos.map(a => (
        <a key={a.hash} href={a.hash} onClick={() => ir(a.hash)}
          className="hidden xl:flex items-center gap-1.5 text-blue-200 hover:text-white text-xs border border-blue-200 px-2.5 py-1.5 rounded-lg transition whitespace-nowrap">
          <Icono nombre={a.icono} className="w-3.5 h-3.5" />
          {a.texto}
        </a>
      ))}

      {/* Pantalla angosta: un botón con la lista. */}
      <div className="relative xl:hidden" ref={caja}>
        <button type="button" onClick={() => setAbierto(v => !v)} aria-expanded={abierto}
          className="flex items-center gap-1.5 text-blue-200 hover:text-white text-xs border border-blue-200 px-2.5 py-1.5 rounded-lg transition">
          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2V6zm10 0a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2V6zM4 16a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2v-2zm10 0a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2v-2z" />
          </svg>
          <span className="hidden sm:inline">Accesos</span>
        </button>
        {abierto && (
          <div className="absolute right-0 mt-2 w-56 max-w-[calc(100vw-1rem)] bg-white text-gray-800 rounded-xl shadow-2xl ring-1 ring-blue-900/20 z-50 overflow-hidden py-1">
            {accesos.map(a => (
              <a key={a.hash} href={a.hash} onClick={() => { setAbierto(false); ir(a.hash); }}
                className="flex items-center gap-2.5 px-4 py-2.5 text-sm hover:bg-blue-50">
                <Icono nombre={a.icono} className="w-4 h-4 text-blue-700" />
                {a.texto}
              </a>
            ))}
          </div>
        )}
      </div>
    </>
  );
}
