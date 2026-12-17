// Un color por lote (usuario, 17 dic 2026: para identificarlos y no mezclarlos). Lo usan Clasificado Cola y
// Destajo (Pesaje). `lotes` = objetos con .Lote. El color sale del código del lote,
// así no cambia al recargar; si dos lotes de la lista caen en el mismo, el segundo toma el siguiente libre.
// Las clases van completas: Tailwind solo genera las que encuentra escritas.
export const COLORES_LOTE = [
  { franja: "border-l-sky-500",     codigo: "bg-sky-100 text-sky-900",         grupo: "border-sky-400 bg-sky-50",         raya: "bg-sky-400" },
  { franja: "border-l-emerald-500", codigo: "bg-emerald-100 text-emerald-900", grupo: "border-emerald-400 bg-emerald-50", raya: "bg-emerald-400" },
  { franja: "border-l-amber-500",   codigo: "bg-amber-100 text-amber-900",     grupo: "border-amber-400 bg-amber-50",     raya: "bg-amber-400" },
  { franja: "border-l-violet-500",  codigo: "bg-violet-100 text-violet-900",   grupo: "border-violet-400 bg-violet-50",   raya: "bg-violet-400" },
  { franja: "border-l-rose-500",    codigo: "bg-rose-100 text-rose-900",       grupo: "border-rose-400 bg-rose-50",       raya: "bg-rose-400" },
  { franja: "border-l-teal-500",    codigo: "bg-teal-100 text-teal-900",       grupo: "border-teal-400 bg-teal-50",       raya: "bg-teal-400" },
  { franja: "border-l-orange-500",  codigo: "bg-orange-100 text-orange-900",   grupo: "border-orange-400 bg-orange-50",   raya: "bg-orange-400" },
  { franja: "border-l-fuchsia-500", codigo: "bg-fuchsia-100 text-fuchsia-900", grupo: "border-fuchsia-400 bg-fuchsia-50", raya: "bg-fuchsia-400" },
  { franja: "border-l-lime-600",    codigo: "bg-lime-100 text-lime-900",       grupo: "border-lime-500 bg-lime-50",       raya: "bg-lime-500" },
  { franja: "border-l-indigo-500",  codigo: "bg-indigo-100 text-indigo-900",   grupo: "border-indigo-400 bg-indigo-50",   raya: "bg-indigo-400" },
];
export function coloresDeLotes(lotes) {
  const hash = (t) => [...String(t)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
  const usados = new Set(), m = new Map();
  for (const lote of [...new Set(lotes.map(l => l.Lote))].sort()) {
    let i = hash(lote) % COLORES_LOTE.length;
    for (let n = 0; n < COLORES_LOTE.length && usados.has(i); n++) i = (i + 1) % COLORES_LOTE.length;
    usados.add(i); m.set(lote, COLORES_LOTE[i]);
  }
  return (lote) => m.get(lote) ?? COLORES_LOTE[0];
}
