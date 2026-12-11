import { useState, useRef, useEffect } from "react";

// Botón de cerrar sesión de la barra superior (11 dic 2026, pedido del usuario): una puerta que se
// entreabre al pasar el mouse y, al dar clic, se abre por completo, sale la flecha y recién entonces
// se cierra la sesión. La puerta gira sobre su bisagra (lado izquierdo): se simula con scaleX + skewY
// para que el borde libre se vea acercándose, sin 3D real (más barato y se ve igual en tablets).
// Quien tenga "reducir movimiento" activado en su equipo sale al instante, sin animación.
// (Se probó una escena con un personaje que saluda y entra por la puerta; el usuario prefirió esta.)

const DURACION_MS = 650;

export default function BotonSalir({ onSalir, className = "" }) {
  const [hover, setHover] = useState(false);
  const [saliendo, setSaliendo] = useState(false);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);

  const salir = () => {
    if (saliendo) return;
    const sinMovimiento = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (sinMovimiento) { onSalir(); return; }
    setSaliendo(true);
    timer.current = setTimeout(onSalir, DURACION_MS);
  };

  // Puerta: cerrada, entreabierta (hover) o abierta (al salir).
  const puerta = saliendo ? "scaleX(0.28) skewY(-10deg)" : hover ? "scaleX(0.78) skewY(-4deg)" : "none";
  // Flecha: asoma a la derecha; al salir se va por la puerta y se desvanece.
  const flecha = saliendo ? "translateX(7px)" : hover ? "translateX(2px)" : "none";
  const t = `transform ${saliendo ? DURACION_MS * 0.7 : 220}ms cubic-bezier(.4,0,.2,1), opacity ${DURACION_MS * 0.6}ms ease-in`;

  return (
    <button type="button" onClick={salir} disabled={saliendo} title="Cerrar sesión" aria-label="Cerrar sesión"
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      onFocus={() => setHover(true)} onBlur={() => setHover(false)}
      className={`group flex items-center gap-1.5 rounded-xl px-2 py-1 text-blue-100 hover:text-white hover:bg-blue-600/70 transition disabled:cursor-default ${className}`}>
      <svg viewBox="0 0 32 32" className="w-9 h-9" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        {/* Marco y el hueco oscuro que se ve al abrir */}
        <rect x="6" y="3" width="14" height="26" rx="1.5" />
        <rect x="7" y="4" width="12" height="24" fill="currentColor" stroke="none" opacity={saliendo || hover ? 0.18 : 0} style={{ transition: "opacity 200ms" }} />
        {/* Hoja de la puerta, con bisagra en x=6 */}
        <g style={{ transform: puerta, transformOrigin: "6px 16px", transition: t }}>
          <path d="M6 3 H20 V29 H6 Z" fill="currentColor" fillOpacity="0.22" />
          <circle cx="16.5" cy="16.5" r="1.3" fill="currentColor" stroke="none" />
        </g>
        {/* Flecha que sale */}
        <g style={{ transform: flecha, opacity: saliendo ? 0 : 1, transition: t }}>
          <path d="M17 16 H29" />
          <path d="M25 12 L29 16 L25 20" />
        </g>
      </svg>
      <span className="hidden md:inline text-sm font-semibold">{saliendo ? "Saliendo…" : "Salir"}</span>
    </button>
  );
}
