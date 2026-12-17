// Clasificado Cola — verifica la talla. Ver backend/src/lib/clasificadoCola.ts (diseño del 16 dic 2026).
//
// De arriba hacia abajo, como trabaja la planta:
//   1. Pesando     los termos abiertos (varios lotes a la vez). Se escoge uno y se teclean los pesos de las
//                  canastas (solo pesos, sin tara); QC pone la talla; "Mandar a…" lo pasa al piso del destino.
//   2. Lotes       por lote, como Destajo: debajo de cada uno, los termos que tiene al piso (Descongelado
//                  manda por termo). "Tomar" toma un termo del piso completo y entra al lote sin clasificar;
//                  ese termo se reparte en varias tallas, y cada talla va en su termo ("+ Termo"), que puede
//                  terminarse con lo del siguiente termo tomado. El tope al pesar es del LOTE (lo tomado
//                  +2 %), no del termo; un termo de más de 210 kg solo avisa "Termo lleno". Después "Descarte", "Bajar al piso" (lo no clasificado) y
//                  "Terminar lote" (±2 %).
//   3. Movimientos del día (tomado, mandado, bajado, descarte) con su deshacer; y los lotes terminados.
// Un lote y sus termos pueden seguir abiertos de un día para otro.
import { useState, useEffect, useCallback, useMemo, useRef, Fragment } from "react";
import { fmtNum } from "../utils/numero.js";
import { authHeader, usePuede } from "../context/AuthContext.jsx";
import { useAviso } from "../hooks/useAviso.js";
import AvisoModal from "../components/AvisoModal.jsx";

const API = "/api/clasificado-cola";
const hoyGT = () => new Date().toLocaleDateString("sv-SE", { timeZone: "America/Guatemala" });
const fmtDia = (iso) => { if (!iso) return "—"; const [a, m, d] = String(iso).slice(0, 10).split("-"); return `${d}/${m}/${a}`; };
const hora = (dt) => (dt ? String(dt).slice(11, 16) : "");
async function leerJSON(res) { try { return await res.json(); } catch { return {}; } }

const VIENE = { DESCONGELADO: "Descongelado", PELADO: "Pelado", DESCABEZADO: "Descabezado", BODEGA: "Bodega",
                TRATAMIENTO: "Tratamiento", CLASIFICADO_COLA: "Bajado aquí", OTRO: "Otro" };
const nombreViene = (v) => VIENE[v] ?? v;
const claveLote = (l) => (l.LoteId ? `L${l.LoteId}` : `P${l.Lote}|${l.Clase}`);

// Un color por lote (usuario, 17 dic 2026: para identificarlos y no mezclarlos). Sale del código del lote,
// así no cambia al recargar; si dos lotes de la lista caen en el mismo, el segundo toma el siguiente libre.
// Las clases van completas: Tailwind solo genera las que encuentra escritas.
const COLORES_LOTE = [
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
function coloresDeLotes(lotes) {
  const hash = (t) => [...String(t)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
  const usados = new Set(), m = new Map();
  for (const lote of [...new Set(lotes.map(l => l.Lote))].sort()) {
    let i = hash(lote) % COLORES_LOTE.length;
    for (let n = 0; n < COLORES_LOTE.length && usados.has(i); n++) i = (i + 1) % COLORES_LOTE.length;
    usados.add(i); m.set(lote, COLORES_LOTE[i]);
  }
  return (lote) => m.get(lote) ?? COLORES_LOTE[0];
}
// Las dos escalas de tallas repiten descripciones (225 y 326 son 31/35): siempre con el código.
const tallaTxt = (codigo, desc) => (codigo == null ? "" : `${codigo} · ${desc ?? ""}`);
const plural = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`;
const r2 = (n) => Math.round(n * 100) / 100;
// Lo que el lote tiene al piso más lo que ya se tomó y no ha salido.
const kgLote = (l) => l.AlPiso + (l.EnProceso ?? 0);
// El kardex guarda "Descarte en Clasificado Cola: <motivo>"; en pantalla basta el motivo.
const motivoCorto = (m) => String(m ?? "").replace(/^Descarte en Clasificado Cola:?\s*/, "") || "sin motivo";
const campo = "w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400";
const Etiqueta = ({ children }) => <label className="block text-xs text-gray-500 mb-1">{children}</label>;

function Marco({ titulo, ancho = "max-w-lg", onClose, children }) {
  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className={`bg-white rounded-xl shadow-xl w-full ${ancho} max-h-full flex flex-col`} onClick={e => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-gray-200 flex items-center justify-between shrink-0">
          <h3 className="text-lg font-bold text-gray-800">{titulo}</h3>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-xl leading-none">&times;</button>
        </div>
        <div className="px-5 py-4 overflow-y-auto space-y-4">{children}</div>
      </div>
    </div>
  );
}

function Botones({ onCancelar, onAceptar, texto, ocupado, deshabilitado, color = "bg-blue-600 hover:bg-blue-700" }) {
  return (
    <div className="flex justify-end gap-3 pt-1">
      <button onClick={onCancelar} className="px-4 py-2 text-sm text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50">Cancelar</button>
      <button onClick={onAceptar} disabled={ocupado || deshabilitado}
        className={`px-5 py-2 text-sm text-white font-semibold rounded-lg disabled:opacity-40 ${color}`}>
        {ocupado ? "Guardando…" : texto}
      </button>
    </div>
  );
}

function SelectTalla({ cat, value, onChange, autoFocus, vacio = "— Escoja la talla —", className = "", obligatoria = false }) {
  return (
    <select value={value ?? ""} onChange={e => onChange(e.target.value)} autoFocus={autoFocus}
      className={`${campo} ${!value ? "border-amber-500 bg-amber-50" : ""} ${className}`}>
      {(!value || !obligatoria) && <option value="">{vacio}</option>}
      {cat.Tallas.map(t => <option key={t.Codigo} value={t.Codigo}>{tallaTxt(t.Codigo, t.Descripcion)}</option>)}
    </select>
  );
}

// Diferencia del cuadre: positiva = se perdió (merma), negativa = salió más (ganancia).
function Diferencia({ kg, pct, tol }) {
  const fuera = Math.abs(pct) > tol + 1e-9;
  const que = kg > 0.005 ? "Faltan" : kg < -0.005 ? "Sobran" : "Cuadra";
  return (
    <span className={`font-semibold ${fuera ? "text-red-600" : "text-green-700"}`}
      title={`${kg > 0.005 ? "Salió menos de lo que entró" : kg < -0.005 ? "Salió más de lo que entró" : "Salió lo mismo que entró"} · ${fuera ? "fuera" : "dentro"} de ±${tol} %`}>
      {que}{que !== "Cuadra" && <> {fmtNum(Math.abs(kg))} kg</>} <span className="whitespace-nowrap">({fmtNum(Math.abs(pct), 2)} %){fuera ? " ⚠" : ""}</span>
    </span>
  );
}

/* Un termo lleva unos 210 kg (CAPACIDAD_TERMO en el backend). No frena: solo avisa que está lleno. */
const capacidad = (cat) => cat?.CapacidadTermo ?? 210;
const estaLleno = (t, cat) => t.Kg >= capacidad(cat) - 0.005;

/* ── Modales ─────────────────────────────────────────────────────────── */
function ModalNumero({ termo, onConfirmar, onCerrar }) {
  const [numero, setNumero] = useState(termo.NumeroTermo);
  const [ocupado, setOcupado] = useState(false);
  const confirmar = async () => { setOcupado(true); await onConfirmar(numero); setOcupado(false); };
  return (
    <Marco titulo={`Cambiar el número del termo ${termo.NumeroTermo}`} onClose={onCerrar}>
      <input value={numero} onChange={e => setNumero(e.target.value)} autoFocus onKeyDown={e => { if (e.key === "Enter") confirmar(); }}
        className={`${campo} text-2xl font-mono font-bold`} />
      <Botones onCancelar={onCerrar} onAceptar={confirmar} texto="Guardar" ocupado={ocupado} deshabilitado={!numero.trim() || numero.trim() === termo.NumeroTermo} />
    </Marco>
  );
}

// El destino se escoge siempre (no se propone): igual que el cierre de Pelado.
function ModalMandar({ termo, cat, onConfirmar, onCerrar }) {
  const [destino, setDestino] = useState("");
  const [ocupado, setOcupado] = useState(false);
  const nombre = cat.Destinos.find(d => d.Codigo === destino)?.Nombre;
  const confirmar = async () => { setOcupado(true); await onConfirmar(destino); setOcupado(false); };
  return (
    <Marco titulo={`Mandar el termo ${termo.NumeroTermo}`} ancho="max-w-2xl" onClose={onCerrar}>
      <div className="rounded-lg bg-gray-50 border border-gray-200 px-4 py-3 flex flex-wrap gap-x-6 gap-y-1 text-sm">
        <span>Lote <b className="font-mono">{termo.Lote}</b></span>
        <span>{termo.DescripcionClase}</span>
        <span>Talla <b>{tallaTxt(termo.Talla, termo.DescripcionTalla)}</b></span>
        <span className="ml-auto font-bold text-gray-800">{fmtNum(termo.Kg)} kg · {termo.Pesos.length} pesos</span>
      </div>
      <div>
        <Etiqueta>¿A dónde va?</Etiqueta>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {cat.Destinos.map(d => (
            <button key={d.Codigo} onClick={() => setDestino(d.Codigo)}
              className={`px-3 py-3 rounded-lg border-2 text-sm font-semibold transition ${destino === d.Codigo ? "border-emerald-600 bg-emerald-50 text-emerald-800" : "border-gray-200 text-gray-700 hover:bg-gray-50"}`}>
              {d.Nombre}
            </button>
          ))}
        </div>
      </div>
      <Botones onCancelar={onCerrar} onAceptar={confirmar} texto={nombre ? `Mandar a ${nombre}` : "Escoja el destino"}
        ocupado={ocupado} deshabilitado={!destino} color="bg-emerald-600 hover:bg-emerald-700" />
    </Marco>
  );
}

// Mandar a otra área un termo del piso SIN clasificar (usuario, 17 dic 2026: lo que no se alcanzó a trabajar),
// como "Mandar a otra área" de Pelado: sale completo, con la talla de la etiqueta y su número de termo.
function ModalMandarPiso({ fila, cat, onConfirmar, onCerrar }) {
  const [destino, setDestino] = useState("");
  const [nota, setNota] = useState("");
  const [ocupado, setOcupado] = useState(false);
  const nombre = cat.Destinos.find(d => d.Codigo === destino)?.Nombre;
  const confirmar = async () => { setOcupado(true); await onConfirmar(destino, nota); setOcupado(false); };
  return (
    <Marco titulo={`Mandar sin clasificar · termo ${fila.Termo ?? "sin número"}`} ancho="max-w-2xl" onClose={onCerrar}>
      <div className="rounded-lg bg-gray-50 border border-gray-200 px-4 py-3 flex flex-wrap gap-x-6 gap-y-1 text-sm">
        <span>Lote <b className="font-mono">{fila.Lote}</b></span>
        <span>Etiqueta <b>{tallaTxt(fila.Talla, fila.DescripcionTalla)}</b></span>
        <span className="text-gray-500">{String(fila.VieneDe ?? "").split(" + ").map(nombreViene).join(" + ")}{fila.Folio ? ` · ${fila.Folio}` : ""}</span>
        <span className="ml-auto font-bold text-gray-800">{fmtNum(fila.Kg)} kg · completo</span>
      </div>
      <p className="text-sm text-gray-600">Sale del piso de Clasificado Cola sin clasificar, con la talla de la etiqueta, y entra al piso del área que escoja.</p>
      <div>
        <Etiqueta>¿A qué área va?</Etiqueta>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {cat.Destinos.map(d => (
            <button key={d.Codigo} onClick={() => setDestino(d.Codigo)}
              className={`px-3 py-3 rounded-lg border-2 text-sm font-semibold transition ${destino === d.Codigo ? "border-emerald-600 bg-emerald-50 text-emerald-800" : "border-gray-200 text-gray-700 hover:bg-gray-50"}`}>
              {d.Nombre}
            </button>
          ))}
        </div>
      </div>
      <div>
        <Etiqueta>Nota (opcional)</Etiqueta>
        <input value={nota} onChange={e => setNota(e.target.value)} maxLength={120} placeholder="Ej. no se alcanzó a clasificar" className={campo} />
      </div>
      <Botones onCancelar={onCerrar} onAceptar={confirmar} texto={nombre ? `Mandar ${fmtNum(fila.Kg)} kg a ${nombre}` : "Escoja el área"}
        ocupado={ocupado} deshabilitado={!destino} color="bg-emerald-600 hover:bg-emerald-700" />
    </Marco>
  );
}

// Unir lotes, como "Unificar" de Destajo: se marcan los lotes (misma clase) y se escoge, sin nada
// preescogido, con qué código sale. Si uno ya se está clasificando, los demás se le unen con su código.
function ModalUnir({ lote, lotes, onConfirmar, onCerrar }) {
  const candidatos = lotes.filter(x => x.Clase === lote.Clase && claveLote(x) !== claveLote(lote));
  const [sel, setSel] = useState(() => new Set());
  const [base, setBase] = useState("");
  const [ocupado, setOcupado] = useState(false);
  const escogidos = [lote, ...candidatos.filter(x => sel.has(claveLote(x)))];
  const activo = (x) => x.LoteId && (x.Termos.length > 0 || (x.Cuadre?.Tomado ?? 0) > 0 || (x.Cuadre?.Mandado ?? 0) > 0);
  const activos = escogidos.filter(activo);
  const codigos = [...new Set(escogidos.flatMap(x => x.Origenes))];
  const fijo = activos.length === 1 ? activos[0].Lote : null;
  const codigo = fijo ?? base;
  const kg = escogidos.reduce((a, x) => a + kgLote(x), 0);
  const alternar = (x) => setSel(s => { const n = new Set(s); const k = claveLote(x); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const confirmar = async () => {
    setOcupado(true);
    await onConfirmar({ Lotes: escogidos.map(x => ({ Lote: x.Lote, Clase: x.Clase })), Base: codigo });
    setOcupado(false);
  };
  return (
    <Marco titulo={`Unir lotes · ${lote.DescripcionClase}`} ancho="max-w-2xl" onClose={onCerrar}>
      <p className="text-sm text-gray-600">Se clasifican juntos y salen con un solo código. Solo la misma clase y la misma finca.</p>
      {!candidatos.length && <p className="text-sm text-amber-700">No hay otro lote de {lote.DescripcionClase} al piso.</p>}
      <div className="space-y-2">
        <div className="flex items-center gap-3 rounded-lg border border-blue-300 bg-blue-50 px-3 py-2">
          <input type="checkbox" checked disabled className="w-4 h-4" />
          <span className="font-mono font-bold">{lote.Lote}</span>
          {lote.Origenes.length > 1 && <span className="text-xs text-gray-500">con {lote.Origenes.filter(o => o !== lote.Lote).join(" + ")}</span>}
          <span className="ml-auto text-sm font-semibold">{fmtNum(kgLote(lote))} kg</span>
        </div>
        {candidatos.map(x => (
          <label key={claveLote(x)} className={`flex items-center gap-3 rounded-lg border px-3 py-2 cursor-pointer ${sel.has(claveLote(x)) ? "border-amber-500 bg-amber-50" : "border-gray-200 hover:bg-gray-50"}`}>
            <input type="checkbox" checked={sel.has(claveLote(x))} onChange={() => alternar(x)} className="w-4 h-4 accent-amber-600" />
            <span className="font-mono font-bold">{x.Lote}</span>
            {x.Origenes.length > 1 && <span className="text-xs text-gray-500">con {x.Origenes.filter(o => o !== x.Lote).join(" + ")}</span>}
            {activo(x) && <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-sky-100 text-sky-800">YA SE CLASIFICA</span>}
            <span className="ml-auto text-sm font-semibold">{fmtNum(kgLote(x))} kg</span>
          </label>
        ))}
      </div>
      {escogidos.length > 1 && (activos.length > 1
        ? <p className="text-sm text-red-600 font-semibold">{activos.map(x => x.Lote).join(" y ")} ya se clasifican por separado: no se pueden unir.</p>
        : fijo
          ? <p className="text-sm text-gray-700">{fijo} ya se está clasificando: los demás se unen a <b className="font-mono">{fijo}</b>.</p>
          : (
            <div>
              <Etiqueta>¿Con qué código sale?</Etiqueta>
              <div className="flex flex-wrap gap-2">
                {codigos.map(c => (
                  <label key={c} className={`flex items-center gap-2 px-3 py-2 rounded-lg border cursor-pointer ${base === c ? "border-amber-500 bg-amber-50" : "border-gray-200"}`}>
                    <input type="radio" name="base" checked={base === c} onChange={() => setBase(c)} className="accent-amber-600" />
                    <span className="font-mono font-bold">{c}</span>
                  </label>
                ))}
              </div>
            </div>
          ))}
      <Botones onCancelar={onCerrar} onAceptar={confirmar} ocupado={ocupado} color="bg-amber-600 hover:bg-amber-700"
        deshabilitado={escogidos.length < 2 || activos.length > 1 || !codigo}
        texto={escogidos.length < 2 ? "Marque otro lote" : codigo ? `Unir en ${codigo} · ${fmtNum(kg)} kg` : "Escoja el código"} />
    </Marco>
  );
}

// Bajar al piso y descarte van por lote y se cuadra al final (usuario, 17 dic 2026): tope = sin clasificar
// + el 2 % de lo tomado, igual que al pesar y que el servidor (margenLote).
const topeLote = (lote, cat) => r2(lote.SinClasificar + (lote.Cuadre?.Entro ?? 0) * (cat?.Tolerancia ?? 2) / 100);

function ModalDescarte({ lote, cat, onConfirmar, onCerrar }) {
  const [kg, setKg] = useState("");
  const [motivo, setMotivo] = useState("");
  const [ocupado, setOcupado] = useState(false);
  const n = Number(String(kg).replace(",", "."));
  const tope = topeLote(lote, cat);
  const pasa = n > tope + 0.001;
  const confirmar = async () => { setOcupado(true); await onConfirmar({ Kg: n, Motivo: motivo }); setOcupado(false); };
  return (
    <Marco titulo={`Descarte · ${lote.Lote}`} onClose={onCerrar}>
      <p className="text-sm text-gray-600">Es del lote, no de un termo: se resta de lo tomado y al terminar el lote se cuadra. Sin clasificar ahora: <b>{fmtNum(lote.SinClasificar)} kg</b>.</p>
      <div className="grid grid-cols-[8rem_1fr] gap-3">
        <div>
          <Etiqueta>Kilos</Etiqueta>
          <input value={kg} onChange={e => setKg(e.target.value)} inputMode="decimal" autoFocus className={`${campo} text-right text-lg font-semibold`} />
        </div>
        <div>
          <Etiqueta>Motivo (opcional)</Etiqueta>
          <input value={motivo} onChange={e => setMotivo(e.target.value)} maxLength={120} className={campo} />
        </div>
      </div>
      {pasa && <p className="text-xs text-red-600">Se pueden descartar hasta {fmtNum(Math.max(0, tope))} kg (sin clasificar + {cat?.Tolerancia ?? 2} % de lo tomado).</p>}
      <Botones onCancelar={onCerrar} onAceptar={confirmar} texto="Registrar descarte" ocupado={ocupado} deshabilitado={!(n > 0) || pasa}
        color="bg-red-600 hover:bg-red-700" />
    </Marco>
  );
}

// Tomar del piso: una fila por termo que mandó Descongelado (o por línea si llegó sin termo). Vienen todas
// marcadas: así se toma el lote entero; se desmarca lo que se deja para otro día.
// Lo que un lote tiene al piso, termo por termo (Descongelado manda por termo); una línea sin termos va entera.
const filasPiso = (l) => l.Lineas.flatMap(x => {
  const base = { RemisionId: x.RemisionId ?? null, Lote: x.Lote, Clase: x.Clase, Talla: x.Talla, FechaLote: x.FechaLote ?? null,
                 DescripcionTalla: x.DescripcionTalla, VieneDe: x.VieneDe, FechaIngreso: x.FechaIngreso, Folio: x.FolioRemision };
  const det = (x.TermosDetalle ?? []).filter(t => t.Kg > 0.001);
  return det.length ? det.map((t, i) => ({ ...base, Clave: `${x.Clave}#${t.Termo ?? `s${i}`}`, Termo: t.Termo ?? null, Kg: t.Kg }))
                    : [{ ...base, Clave: x.Clave, Termo: null, Kg: x.Kg }];
});

// "Al piso" de un lote, como en Destajo: un renglón por termo que llegó, y se toma termo por termo.
function PisoDelLote({ lote, editable, onTomar, onMandar }) {
  const filas = useMemo(() => filasPiso(lote), [lote]);
  const unido = lote.Origenes.length > 1;
  return (
    <div className="mt-3 rounded-lg border border-gray-200 overflow-hidden">
      <table className="w-full text-sm table-fixed">
        <colgroup>
          <col className="w-28" />{unido && <col className="w-28" />}<col className="w-36" />
          <col /><col className="w-24" /><col className="w-24" /><col className="w-48" />
        </colgroup>
        <thead className="bg-gray-50 text-xs text-gray-500">
          <tr>
            <th className="py-1.5 pl-3 text-left">Termo al piso</th>{unido && <th className="text-left">Lote</th>}
            <th className="text-left">Talla etiqueta</th><th className="text-left">Viene de</th><th className="text-left">Llegó</th>
            <th className="text-right">Kg</th><th />
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100">
          {filas.map(f => (
            <tr key={f.Clave}>
              <td className="py-1.5 pl-3 truncate font-mono font-bold text-gray-900">
                {f.Termo ?? <span className="font-sans font-normal italic text-gray-500">sin termo</span>}</td>
              {unido && <td className="font-mono truncate">{f.Lote}</td>}
              <td className="truncate">{tallaTxt(f.Talla, f.DescripcionTalla)}</td>
              <td className="truncate text-gray-600">{String(f.VieneDe ?? "").split(" + ").map(nombreViene).join(" + ")}{f.Folio ? ` · ${f.Folio}` : ""}</td>
              <td className="truncate text-gray-600">{fmtDia(f.FechaIngreso)}</td>
              <td className="text-right font-semibold">{fmtNum(f.Kg)}</td>
              <td className="text-right pr-3 py-1">
                {editable && <span className="inline-flex gap-1.5">
                  <button onClick={() => onMandar(f)} title="Mandarlo a otra área sin clasificar"
                    className="px-3 py-1 text-sm border border-emerald-600 text-emerald-700 rounded-lg font-semibold hover:bg-emerald-50">Mandar a…</button>
                  <button onClick={() => onTomar(f)} className="px-3 py-1 text-sm bg-blue-600 text-white rounded-lg font-semibold hover:bg-blue-700">Tomar</button>
                </span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// Un termo por talla (usuario, 17 dic 2026): un termo del piso se reparte en 4 tallas o más y cada talla va
// en su termo. El termo se abre en el lote y recibe canastas de cualquier termo tomado del lote.
function ModalNuevoTermo({ lotes, loteId, cat, onConfirmar, onCerrar }) {
  const [id, setId] = useState(loteId ?? lotes[0]?.LoteId ?? null);
  const [numero, setNumero] = useState("");
  const [talla, setTalla] = useState("");
  const [ocupado, setOcupado] = useState(false);
  const lote = lotes.find(l => l.LoteId === Number(id));
  const mismaTalla = lote && talla ? lote.Termos.filter(t => String(t.Talla) === String(talla)) : [];
  const listo = !!(lote && numero.trim() && talla);
  const confirmar = async () => {
    if (!listo) return;
    setOcupado(true);
    await onConfirmar({ LoteId: lote.LoteId, NumeroTermo: numero, Talla: talla });
    setOcupado(false);
  };
  return (
    <Marco titulo="Termo nuevo" onClose={onCerrar}>
      {loteId == null && lotes.length > 1 ? (
        <div>
          <Etiqueta>Lote</Etiqueta>
          <select value={id ?? ""} onChange={e => setId(Number(e.target.value))} className={`${campo} font-mono`}>
            {lotes.map(l => <option key={l.LoteId} value={l.LoteId}>{l.Lote} · sin clasificar {fmtNum(l.SinClasificar)} kg</option>)}
          </select>
        </div>
      ) : lote ? <p className="text-sm text-gray-600"><b className="font-mono">{lote.Lote}</b> · {lote.DescripcionClase} · sin clasificar {fmtNum(lote.SinClasificar)} kg.</p>
        : <p className="text-sm text-gray-500">Cargando el lote…</p>}
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Etiqueta>Número del termo</Etiqueta>
          <input value={numero} onChange={e => setNumero(e.target.value)} autoFocus placeholder="Ej. 25"
            onKeyDown={e => { if (e.key === "Enter") confirmar(); }}
            className={`${campo} text-2xl font-mono font-bold`} />
        </div>
        <div>
          <Etiqueta>Talla (obligatoria: cada talla va en su termo)</Etiqueta>
          {cat && <SelectTalla cat={cat} value={talla} onChange={setTalla} />}
        </div>
      </div>
      {mismaTalla.length > 0 && (
        <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          Ya hay {mismaTalla.length === 1 ? "un termo abierto" : "termos abiertos"} de esa talla: {mismaTalla.map(t => `${t.NumeroTermo} (${fmtNum(t.Kg)} kg)`).join(", ")}.
          Si todavía cabe, termine ese primero.</p>
      )}
      <Botones onCancelar={onCerrar} onAceptar={confirmar} ocupado={ocupado} deshabilitado={!listo}
        texto={!numero.trim() ? "Anote el número" : !talla ? "Escoja la talla" : "Abrir termo"} />
    </Marco>
  );
}

// Lo tomado que no se clasificó vuelve al piso (como "Bajar al piso" de Pelado y Túnel): se anotan los kilos.
function ModalBajar({ lote, cat, onConfirmar, onCerrar }) {
  const [kg, setKg] = useState("");
  const [termo, setTermo] = useState("");
  const [ocupado, setOcupado] = useState(false);
  const n = Number(String(kg).replace(",", "."));
  const tope = topeLote(lote, cat);
  const pasa = n > tope + 0.001;
  const confirmar = async () => { setOcupado(true); await onConfirmar({ Kg: n, Termo: termo }); setOcupado(false); };
  return (
    <Marco titulo={`Bajar al piso · ${lote.Lote}`} onClose={onCerrar}>
      <p className="text-sm text-gray-600">Lo tomado que no se clasificó regresa al piso de Clasificado Cola y se vuelve a tomar otro día.
        Sin clasificar: <b>{fmtNum(lote.SinClasificar)} kg</b>.</p>
      <div className="grid grid-cols-[9rem_1fr] gap-3">
        <div>
          <Etiqueta>Kilos</Etiqueta>
          <input value={kg} onChange={e => setKg(e.target.value)} inputMode="decimal" autoFocus className={`${campo} text-right text-lg font-semibold`} />
        </div>
        <div>
          <Etiqueta>Termo en que queda (opcional)</Etiqueta>
          <input value={termo} onChange={e => setTermo(e.target.value)} maxLength={20} className={`${campo} font-mono`} />
        </div>
      </div>
      {pasa && <p className="text-xs text-red-600">Se pueden bajar hasta {fmtNum(Math.max(0, tope))} kg (sin clasificar + {cat?.Tolerancia ?? 2} % de lo tomado).</p>}
      <Botones onCancelar={onCerrar} onAceptar={confirmar} texto="Bajar al piso" ocupado={ocupado} deshabilitado={!(n > 0) || pasa}
        color="bg-amber-600 hover:bg-amber-700" />
    </Marco>
  );
}

// Cuadre de un lote: entró (por talla de la etiqueta) contra lo que salió (por talla de QC) y a dónde.
function TablaTallas({ c }) {
  return (
    <div className="grid md:grid-cols-2 gap-4">
      <div>
        <p className="text-xs font-bold text-gray-500 uppercase mb-1">Salió por talla (QC)</p>
        <table className="w-full text-sm">
          <thead className="text-xs text-gray-500 border-b"><tr><th className="text-left py-1">Talla</th><th className="text-right">Termos</th><th className="text-right">Kg</th><th className="text-right">%</th></tr></thead>
          <tbody>
            {c.PorTalla.map(t => (
              <tr key={t.Talla} className="border-b border-gray-100">
                <td className="py-1">{tallaTxt(t.Talla, t.Descripcion)}</td><td className="text-right">{t.Termos}</td>
                <td className="text-right font-semibold">{fmtNum(t.Kg)}</td><td className="text-right">{fmtNum(t.Pct, 1)} %</td>
              </tr>))}
            {!c.PorTalla.length && <tr><td colSpan={4} className="py-2 text-gray-400">Todavía no sale ningún termo.</td></tr>}
          </tbody>
        </table>
      </div>
      <div className="space-y-3">
        <div>
          <p className="text-xs font-bold text-gray-500 uppercase mb-1">Venía como (etiqueta)</p>
          {c.TallaEtiqueta.length ? c.TallaEtiqueta.map(t => (
            <p key={t.Talla} className="text-sm flex justify-between border-b border-gray-100 py-1"><span>{tallaTxt(t.Talla, t.Descripcion)}</span><b>{fmtNum(t.Kg)} kg</b></p>
          )) : <p className="text-sm text-gray-400">—</p>}
        </div>
        <div>
          <p className="text-xs font-bold text-gray-500 uppercase mb-1">A dónde fue</p>
          {c.PorDestino.length ? c.PorDestino.map(d => (
            <p key={d.Destino} className="text-sm flex justify-between border-b border-gray-100 py-1"><span>{d.Nombre} · {d.Termos} termo{d.Termos !== 1 ? "s" : ""}</span><b>{fmtNum(d.Kg)} kg</b></p>
          )) : <p className="text-sm text-gray-400">—</p>}
        </div>
      </div>
    </div>
  );
}

function NumerosCuadre({ c, tol }) {
  return (
    <div className="grid grid-cols-2 md:grid-cols-5 gap-2 text-sm">
      {[["Tomado del piso", c.Tomado], ["Bajado al piso", c.Bajado], ["Mandado", c.Mandado], ["Descarte", c.Descarte]].map(([t, v]) => (
        <div key={t} className="rounded-lg border border-gray-200 px-3 py-2"><p className="text-xs text-gray-500">{t}</p><p className="font-bold text-gray-800">{fmtNum(v)} kg</p></div>
      ))}
      <div className="rounded-lg border border-gray-200 px-3 py-2"><p className="text-xs text-gray-500">Diferencia (±{tol} %)</p><Diferencia kg={c.Diferencia} pct={c.Pct} tol={tol} /></div>
    </div>
  );
}

function useCuadre(loteId) {
  const [c, setC] = useState(null);
  useEffect(() => {
    fetch(`${API}/lotes/${loteId}/cuadre`, { headers: authHeader() }).then(leerJSON).then(d => setC(d?.LoteId ? d : { error: d?.error || "No se pudo leer" }));
  }, [loteId]);
  return c;
}

function ModalCuadre({ loteId, tol, onCerrar }) {
  const c = useCuadre(loteId);
  return (
    <Marco titulo={c?.Lote ? `Cuadre · ${c.Lote} · ${c.DescripcionClase}` : "Cuadre"} ancho="max-w-4xl" onClose={onCerrar}>
      {!c && <p className="text-sm text-gray-400">Cargando…</p>}
      {c?.error && <p className="text-sm text-red-600">{c.error}</p>}
      {c?.LoteId && <>
        <p className="text-sm text-gray-600">
          {c.Origenes.length > 1 && <>Unido: {c.Origenes.join(" + ")} · </>}
          {c.Estado === "Abierto" ? "Se está clasificando" : <>Terminado {c.TerminadoEn} por {c.TerminadoPor}{c.FueraDeRango ? " · fuera de rango, confirmado" : ""}</>}
        </p>
        <NumerosCuadre c={c} tol={tol} />
        <TablaTallas c={c} />
        <div>
          <p className="text-xs font-bold text-gray-500 uppercase mb-1">Termos</p>
          <table className="w-full text-sm">
            <tbody>
              {c.Termos.map(t => (
                <tr key={t.TermoId} className="border-b border-gray-100">
                  <td className="py-1 font-mono font-semibold">{t.NumeroTermo}</td><td>{t.Talla ? tallaTxt(t.Talla, t.DescripcionTalla) : <span className="text-amber-700">sin talla</span>}</td>
                  <td className="text-right">{fmtNum(t.Kg)} kg</td><td className="text-gray-500 pl-3">{t.Estado === "Mandado" ? `→ ${t.NombreDestino} · ${fmtDia(t.MandadoEn)} ${hora(t.MandadoEn)}` : "abierto"}</td>
                </tr>))}
            </tbody>
          </table>
        </div>
      </>}
    </Marco>
  );
}

function ModalTerminar({ lote, tol, onConfirmar, onCerrar }) {
  const c = useCuadre(lote.LoteId);
  const [ocupado, setOcupado] = useState(false);
  const pct = c?.LoteId ? c.Pct : 0;
  const fuera = Math.abs(pct) > tol + 1e-9;
  const confirmar = async () => { setOcupado(true); await onConfirmar(fuera); setOcupado(false); };
  return (
    <Marco titulo={`Terminar ${lote.Lote}`} ancho="max-w-4xl" onClose={onCerrar}>
      {!c && <p className="text-sm text-gray-400">Cargando…</p>}
      {c?.error && <p className="text-sm text-red-600">{c.error}</p>}
      {c?.LoteId && <>
        {lote.Termos.length > 0 && <p className="text-sm font-semibold text-red-600">Hay {plural(lote.Termos.length, "termo abierto", "termos abiertos")}: mándelos o bórrelos antes de terminar.</p>}
        <p className="text-sm text-gray-600">Termine el lote cuando ya no quede nada de lo tomado. Lo que el sistema diga que sigue en proceso
          ({fmtNum(c.EnProceso)} kg) queda como diferencia; si físicamente queda producto sin clasificar, bájelo al piso primero.
          {c.AlPiso > 0 && <> Lo que sigue al piso sin tomar ({fmtNum(c.AlPiso)} kg) no se toca.</>}</p>
        <NumerosCuadre c={c} tol={tol} />
        {fuera && <p className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">
          La diferencia es {fmtNum(pct, 2)} %, fuera de ±{tol} %. Si queda producto de este lote sin clasificar, bájelo al piso
          antes de terminar. Si termina así, queda marcado en el reporte.</p>}
        <TablaTallas c={c} />
        <Botones onCancelar={onCerrar} onAceptar={confirmar} ocupado={ocupado} deshabilitado={lote.Termos.length > 0}
          texto={fuera ? "Terminar así" : "Terminar lote"} color={fuera ? "bg-red-600 hover:bg-red-700" : "bg-gray-800 hover:bg-gray-900"} />
      </>}
    </Marco>
  );
}

function ModalReporte({ fecha, onCerrar }) {
  const [r, setR] = useState(null);
  useEffect(() => { fetch(`${API}/reporte?fecha=${fecha}`, { headers: authHeader() }).then(leerJSON).then(setR); }, [fecha]);
  return (
    <Marco titulo={`Reporte del día · ${fmtDia(fecha)}`} ancho="max-w-5xl" onClose={onCerrar}>
      {!r && <p className="text-sm text-gray-400">Cargando…</p>}
      {r?.error && <p className="text-sm text-red-600">{r.error}</p>}
      {r?.PorLote && <>
        <div className="grid grid-cols-2 md:grid-cols-5 gap-2 text-sm">
          {[["Tomado del piso", `${fmtNum(r.Totales.Tomado)} kg`, ""],
            ["Clasificado y mandado", `${fmtNum(r.Totales.Kg)} kg`, plural(r.Totales.Termos, "termo", "termos")],
            ["Bajado al piso", `${fmtNum(r.Totales.Bajado)} kg`, ""], ["Descarte", `${fmtNum(r.Totales.Descarte)} kg`, ""],
            ["Lotes terminados", r.Terminados.length, ""]].map(([t, v, s]) => (
            <div key={t} className="rounded-lg border border-gray-200 px-3 py-2"><p className="text-xs text-gray-500">{t}</p><p className="text-lg font-bold">{v}</p><p className="text-xs text-gray-400">{s}</p></div>
          ))}
        </div>
        <div>
          <p className="text-xs font-bold text-gray-500 uppercase mb-1">Por lote y talla</p>
          <table className="w-full text-sm">
            <thead className="text-xs text-gray-500 border-b"><tr><th className="text-left py-1">Lote</th><th className="text-left">Talla</th><th className="text-right">Termos</th><th className="text-right">Kg</th><th className="text-right">%</th><th className="text-left pl-4">Destino</th></tr></thead>
            <tbody>
              {r.PorLote.map(l => (
                <Fragment key={l.LoteId}>
                  {l.Tallas.map((t, i) => (
                    <tr key={t.Talla} className={i === 0 ? "border-t border-gray-300" : ""}>
                      <td className="py-1">{i === 0 && <><span className="font-mono font-semibold">{l.Lote}</span> <span className="text-xs text-gray-500">{l.DescripcionClase}</span></>}</td>
                      <td>{tallaTxt(t.Talla, t.Descripcion)}</td><td className="text-right">{t.Termos}</td>
                      <td className="text-right">{fmtNum(t.Kg)}</td><td className="text-right">{fmtNum(t.Pct, 1)} %</td><td className="pl-4 text-gray-600">{t.Destinos}</td>
                    </tr>))}
                  <tr className="font-semibold"><td /><td className="text-xs text-gray-500">Total {l.Lote}</td><td className="text-right">{l.Termos}</td><td className="text-right">{fmtNum(l.Kg)}</td><td /><td /></tr>
                </Fragment>
              ))}
              {!r.PorLote.length && <tr><td colSpan={6} className="py-3 text-gray-400">Ese día no se mandó ningún termo.</td></tr>}
            </tbody>
          </table>
        </div>
        <div className="grid md:grid-cols-2 gap-4">
          <div>
            <p className="text-xs font-bold text-gray-500 uppercase mb-1">Por destino</p>
            {r.PorDestino.map(d => <p key={d.Destino} className="text-sm flex justify-between border-b border-gray-100 py-1"><span>{d.Nombre} · {plural(d.Termos, "termo", "termos")}</span><b>{fmtNum(d.Kg)} kg</b></p>)}
            {!r.PorDestino.length && <p className="text-sm text-gray-400">—</p>}
          </div>
          <div>
            <p className="text-xs font-bold text-gray-500 uppercase mb-1">Descartes</p>
            {r.Descartes.map(d => <p key={d.Grupo} className="text-sm flex justify-between border-b border-gray-100 py-1"><span>{hora(d.FechaHora)} · {d.Lote} · {motivoCorto(d.Motivo)}</span><b>{fmtNum(d.Kg)} kg</b></p>)}
            {!r.Descartes.length && <p className="text-sm text-gray-400">—</p>}
          </div>
        </div>
        {r.Terminados.length > 0 && <div>
          <p className="text-xs font-bold text-gray-500 uppercase mb-1">Lotes terminados</p>
          <table className="w-full text-sm">
            <thead className="text-xs text-gray-500 border-b"><tr><th className="text-left py-1">Lote</th><th className="text-right">Entró</th><th className="text-right">Mandado</th><th className="text-right">Descarte</th><th className="text-right">Diferencia</th></tr></thead>
            <tbody>
              {r.Terminados.map(t => (
                <tr key={t.LoteId} className="border-b border-gray-100">
                  <td className="py-1"><span className="font-mono font-semibold">{t.Lote}</span> <span className="text-xs text-gray-500">{t.Hora} · {t.TerminadoPor}</span></td>
                  <td className="text-right">{fmtNum(t.Entro)}</td><td className="text-right">{fmtNum(t.Mandado)}</td><td className="text-right">{fmtNum(t.Descarte)}</td>
                  <td className="text-right"><Diferencia kg={t.Diferencia} pct={t.Pct} tol={r.Tolerancia} /></td>
                </tr>))}
            </tbody>
          </table>
        </div>}
      </>}
    </Marco>
  );
}

/* ── Panel del termo que se está pesando ────────────────────────────── */
function PanelTermo({ termo, cat, sinClasificar, editable, onPeso, onQuitarPeso, onTalla, onMandar, onBorrar, onNumero }) {
  const [peso, setPeso] = useState("");
  const [ocupado, setOcupado] = useState(false);
  const ref = useRef(null);
  useEffect(() => { setPeso(""); ref.current?.focus(); }, [termo.TermoId]);
  const n = Number(String(peso).replace(",", "."));
  const agregar = async () => {
    if (!(n > 0) || ocupado) return;
    setOcupado(true);
    const bien = await onPeso(termo.TermoId, n);
    setOcupado(false);
    if (bien) setPeso("");
    ref.current?.focus();
  };
  const pesos = [...termo.Pesos].reverse();
  const cap = capacidad(cat), lleno = estaLleno(termo, cat);
  return (
    <div className="rounded-xl border-2 border-blue-500 bg-white shadow-sm">
      <div className="px-4 py-3 border-b border-blue-100 flex flex-wrap items-center gap-x-5 gap-y-2">
        <div>
          <p className="text-xs text-gray-500">Termo</p>
          <p className="text-3xl font-mono font-black text-gray-900 leading-none">{termo.NumeroTermo}</p>
        </div>
        <div>
          <p className="text-xs text-gray-500">Lote</p>
          <p className="font-mono font-bold text-gray-800">{termo.Lote}</p>
          <p className="text-xs text-gray-500" title={termo.Clase}>{termo.DescripcionClase}</p>
        </div>
        <div className="w-56">
          <p className="text-xs text-gray-500">Talla (QC)</p>
          <SelectTalla cat={cat} value={termo.Talla ?? ""} onChange={v => onTalla(termo.TermoId, v)} vacio="— Falta la talla —" obligatoria />
        </div>
        <div>
          <p className="text-xs text-gray-500">Del lote, sin clasificar</p>
          <p className={`text-sm font-bold ${sinClasificar < -0.005 ? "text-red-600" : "text-gray-800"}`}
            title="Lo tomado del piso que todavía no se pesa en ningún termo del lote">{fmtNum(sinClasificar)} kg</p>
        </div>
        <div className="ml-auto text-right">
          <p className="text-xs text-gray-500">Total</p>
          <p className={`text-3xl font-black leading-none ${lleno ? "text-amber-600" : "text-blue-700"}`}>{fmtNum(termo.Kg)} <span className="text-base font-semibold">kg</span></p>
          <div className="mt-1.5 w-36 ml-auto h-2 rounded-full bg-gray-200 overflow-hidden" title={`Caben unos ${fmtNum(cap, 0)} kg`}>
            <div className={`h-full rounded-full ${lleno ? "bg-amber-500" : "bg-blue-500"}`} style={{ width: `${Math.min(100, (termo.Kg / cap) * 100)}%` }} />
          </div>
          <p className="text-[11px] text-gray-500 mt-0.5">de {fmtNum(cap, 0)} kg</p>
        </div>
      </div>
      <div className="p-4 space-y-3">
        {lleno && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5 text-amber-900">
            <p className="font-bold">Termo lleno</p>
            <p className="text-sm">Lleva {fmtNum(termo.Kg)} kg y en un termo caben unos {fmtNum(cap, 0)} kg. Se puede seguir pesando si todavía cabe.</p>
          </div>
        )}
        {editable && (
          <div className="flex gap-2">
            <input ref={ref} value={peso} onChange={e => setPeso(e.target.value)} inputMode="decimal" placeholder="Peso de la canasta (kg)"
              onKeyDown={e => { if (e.key === "Enter") agregar(); }}
              className="flex-1 border-2 border-gray-300 rounded-lg px-4 py-3 text-2xl font-semibold text-right focus:outline-none focus:border-blue-500" />
            <button onClick={agregar} disabled={!(n > 0) || ocupado}
              className="px-6 py-3 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-lg font-bold disabled:opacity-40">Agregar</button>
          </div>
        )}
        {n > cat.MaxPeso && <p className="text-xs text-red-600">Una canasta no pesa {fmtNum(n)} kg: revise el número.</p>}
        {/* En tableta la × chica no se atinaba (usuario, 17 dic 2026): cada peso es un botón grande; se toca
            entero para quitarlo y pide confirmar. El más reciente va primero y en azul.
            Sin el "canasta N" y con scroll a 3 filas visibles (usuario, 17 dic 2026). */}
        {pesos.length > 0 ? (
          <div className="grid grid-cols-3 sm:grid-cols-4 lg:grid-cols-6 gap-2 max-h-[10rem] overflow-y-auto pr-1">
            {pesos.map((p, i) => {
              const contenido = <>
                <span className="text-base">{fmtNum(p.Kg)}</span>
                {editable && <span className="text-xs font-semibold text-red-600 whitespace-nowrap">Quitar ✕</span>}
              </>;
              const estilo = `h-12 px-3 py-1.5 rounded-lg border flex items-center justify-between gap-2 font-semibold ${
                i === 0 ? "bg-blue-50 border-blue-300 text-blue-900" : "bg-gray-50 border-gray-200 text-gray-800"}`;
              return editable ? (
                <button key={p.PesoId} onClick={() => onQuitarPeso(p)} title={`${hora(p.FechaHora)} · ${p.RegistradoPor ?? ""}`}
                  className={`${estilo} active:bg-red-100 hover:border-red-300`}>{contenido}</button>
              ) : (
                <div key={p.PesoId} title={`${hora(p.FechaHora)} · ${p.RegistradoPor ?? ""}`} className={estilo}>{contenido}</div>
              );
            })}
          </div>
        ) : <p className="text-sm text-gray-400">Todavía sin pesos.</p>}
        {editable && (
          <div className="flex flex-wrap gap-2 pt-1 border-t border-gray-100">
            <button onClick={() => onMandar(termo)} disabled={!termo.Talla || !(termo.Kg > 0)}
              title={!termo.Talla ? "Falta la talla" : !(termo.Kg > 0) ? "Sin pesos" : undefined}
              className="px-5 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-bold disabled:opacity-40">Mandar a…</button>
            {(!termo.Talla || !(termo.Kg > 0)) && (
              <span className="self-center text-sm text-amber-700">{!termo.Talla ? "Falta la talla de QC para mandarlo" : "Agregue los pesos para mandarlo"}</span>
            )}
            <button onClick={() => onNumero(termo)} className="px-3 py-2 text-sm border border-gray-300 rounded-lg hover:bg-gray-50">Cambiar número</button>
            <button onClick={() => onBorrar(termo)} className="ml-auto px-3 py-2 text-sm border border-red-300 text-red-700 rounded-lg hover:bg-red-50">Borrar termo</button>
          </div>
        )}
      </div>
    </div>
  );
}

/* ── Página ─────────────────────────────────────────────────────────── */
export default function ClasificadoColaPage() {
  const puedeEditar = usePuede("clasificado_cola", "editar");
  const puedeCerrar = usePuede("clasificado_cola", "cerrar");
  const { aviso, mostrarAlerta, pedirConfirmacion, cerrar } = useAviso();
  const [fecha, setFecha] = useState(hoyGT());
  const [tab, setTab] = useState(null);
  const [cat, setCat] = useState(null);
  const [activo, setActivo] = useState(null);          // TermoId del termo que se pesa
  const [loteVisto, setLoteVisto] = useState(null);    // LoteId abierto en "Pesando" (null = el del termo; -1 = ninguno)
  // La lista de termos al piso arranca cerrada: abierta de entrada confundía (usuario, 17 dic 2026). Se abre al tocar el lote.
  const [abiertos, setAbiertos] = useState(() => new Set());   // lotes con la lista del piso a la vista
  const [modal, setModal] = useState(null);

  // Cada peso se pinta en pantalla sin esperar el tablero y sube la versión: un tablero que se pidió
  // antes llegaría sin ese peso, así que se descarta (la recarga que sigue al peso trae todo).
  const version = useRef(0);
  const cargar = useCallback(async () => {
    const v = version.current;
    const d = await fetch(`${API}/tablero?fecha=${fecha}`, { headers: authHeader() }).then(leerJSON);
    if (d?.Lotes && v === version.current) setTab(d);
  }, [fecha]);
  useEffect(() => { cargar(); }, [cargar]);
  useEffect(() => { fetch(`${API}/catalogos`, { headers: authHeader() }).then(leerJSON).then(d => d?.Tallas && setCat(d)); }, []);
  // Dos personas pueden pesar a la vez en tabletas distintas: se refresca solo cada 30 s.
  useEffect(() => {
    if (modal) return undefined;
    const id = setInterval(cargar, 30000);
    return () => clearInterval(id);
  }, [cargar, modal]);

  const termos = useMemo(() => (tab?.Lotes ?? []).flatMap(l => l.Termos), [tab]);
  const termo = termos.find(t => t.TermoId === activo) ?? null;
  useEffect(() => { if (activo && tab && !termos.some(t => t.TermoId === activo)) setActivo(null); }, [tab, termos, activo]);

  const enviar = async (url, metodo, cuerpo, { silencio = false, recargar = true } = {}) => {
    const res = await fetch(url, { method: metodo, headers: { "Content-Type": "application/json", ...authHeader() },
                                   body: cuerpo ? JSON.stringify(cuerpo) : undefined });
    const d = await leerJSON(res);
    if (!res.ok) { if (!silencio) await mostrarAlerta(d.error || "No se pudo guardar"); return { error: d, status: res.status }; }
    if (recargar) await cargar();
    return d;
  };
  // Los pesos se ponen canasta por canasta: se pintan con la respuesta del servidor (el total del termo)
  // y el tablero se recarga detrás, sin hacer esperar a quien pesa.
  const aplicarPesos = (termoId, nuevoKg, cambio) => {
    version.current += 1;
    setTab(t => {
      if (!t) return t;
      let delta = 0;
      const Lotes = t.Lotes.map(l => {
        if (!l.Termos.some(x => x.TermoId === termoId)) return l;
        const Termos = l.Termos.map(x => {
          if (x.TermoId !== termoId) return x;
          const Kg = nuevoKg(x);
          delta = r2(Kg - x.Kg);
          return { ...x, Pesos: cambio(x.Pesos), Kg };
        });
        return { ...l, Termos, EnTermos: r2(l.EnTermos + delta), SinClasificar: r2(l.SinClasificar - delta) };
      });
      return { ...t, Lotes, Totales: { ...t.Totales, EnTermos: r2(t.Totales.EnTermos + delta) } };
    });
    cargar();
  };
  const bien = (d) => d && !d.error;

  const agregarPeso = async (termoId, kg) => {
    const d = await enviar(`${API}/termos/${termoId}/pesos`, "POST", { Kg: kg }, { recargar: false });
    if (!bien(d)) return false;
    aplicarPesos(termoId, () => d.Total,
      ps => [...ps, { PesoId: d.PesoId, Kg: d.Kg, FechaHora: d.FechaHora, RegistradoPor: d.RegistradoPor }]);
    return true;
  };
  const quitarPeso = async (p) => {
    if (!(await pedirConfirmacion(`¿Quitar el peso de ${fmtNum(p.Kg)} kg?`, { textoConfirmar: "Sí, quitarlo" }))) return;
    const d = await enviar(`${API}/pesos/${p.PesoId}`, "DELETE", null, { recargar: false });
    if (bien(d)) aplicarPesos(d.TermoId, x => r2(x.Kg - d.Kg), ps => ps.filter(x => x.PesoId !== p.PesoId));
  };
  const ponerTalla = async (termoId, talla) => { await enviar(`${API}/termos/${termoId}`, "PUT", { Talla: talla || null }); };
  const cambiarNumero = async (numero) => {
    if (bien(await enviar(`${API}/termos/${modal.termo.TermoId}`, "PUT", { NumeroTermo: numero }))) setModal(null);
  };
  const borrarTermo = async (t) => {
    const txt = t.Pesos.length ? ` Se borran también sus ${t.Pesos.length} pesos (${fmtNum(t.Kg)} kg), que vuelven a quedar sin clasificar en el lote.` : "";
    if (!(await pedirConfirmacion(`¿Borrar el termo ${t.NumeroTermo}?${txt}`))) return;
    if (bien(await enviar(`${API}/termos/${t.TermoId}`, "DELETE"))) setActivo(null);
  };
  const mandar = async (destino) => {
    const t = modal.termo;
    const d = await enviar(`${API}/termos/${t.TermoId}/mandar`, "POST", { Destino: destino });
    if (!bien(d)) return;
    setModal(null); setActivo(null);
    if (d.Ganancia > 0) await mostrarAlerta(`Termo ${t.NumeroTermo} mandado. De ${t.Lote} ya salieron ${fmtNum(d.Ganancia)} kg más de lo que se tomó: si al terminar sigue así, queda como ganancia (hasta ${tol} %).`, "advertencia");
  };
  const regresar = async (t) => {
    if (!(await pedirConfirmacion(`¿Regresar el termo ${t.NumeroTermo} (${fmtNum(t.Kg)} kg) de ${t.NombreDestino}? Vuelve a quedar abierto aquí.`))) return;
    const d = await enviar(`${API}/termos/${t.TermoId}/regresar`, "POST");
    if (bien(d)) escoger(t);
  };
  const unir = async (datos) => { if (bien(await enviar(`${API}/lotes/unir`, "POST", datos))) setModal(null); };
  const separar = async (l, origen) => {
    if (!(await pedirConfirmacion(`¿Separar ${origen} de ${l.Lote}? Vuelve a quedar como lote aparte.`))) return;
    await enviar(`${API}/lotes/${l.LoteId}/separar`, "POST", { LoteOrigen: origen });
  };
  const descartar = async (datos) => {
    const l = modal.lote;
    if (bien(await enviar(`${API}/descartes`, "POST", { LoteId: l.LoteId, Lote: l.Lote, Clase: l.Clase, ...datos }))) setModal(null);
  };
  const quitarDescarte = async (d) => {
    if (!(await pedirConfirmacion(`¿Quitar el descarte de ${fmtNum(d.Kg)} kg de ${d.Lote}? Vuelve a lo que falta clasificar.`))) return;
    await enviar(`${API}/descartes/${d.Grupo}`, "DELETE");
  };
  // Tomar un termo del piso: completo, entra al lote sin clasificar. Si el lote todavía no tiene termos
  // abiertos, de una vez pide el primero (uno por talla).
  const refPesando = useRef(null);
  const tomarTermo = async (l, f) => {
    if (!(await pedirConfirmacion(`¿Tomar el termo ${f.Termo ?? "sin número"} de ${f.Lote} (${fmtNum(f.Kg)} kg)? Se toma completo y queda para clasificar en el lote.`,
      { textoConfirmar: "Sí, tomarlo" }))) return;
    const d = await enviar(`${API}/tomar`, "POST", { LoteId: l.LoteId, Lote: l.Lote, Clase: l.Clase,
      Lineas: [{ RemisionId: f.RemisionId, Lote: f.Lote, Clase: f.Clase, Talla: f.Talla, FechaLote: f.FechaLote, Kg: f.Kg, Termo: f.Termo }] });
    if (bien(d) && !l.Termos.length) setModal({ tipo: "nuevo", loteId: d.LoteId });
  };
  const abrirTermo = async (datos) => {
    const d = await enviar(`${API}/termos`, "POST", datos);
    if (!bien(d)) return;
    setModal(null); setLoteVisto(datos.LoteId); setActivo(d.TermoId);
    refPesando.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  const mandarPiso = async (destino, nota) => {
    const f = modal.fila;
    const d = await enviar(`${API}/piso/mandar`, "POST", { Destino: destino, Nota: nota,
      Linea: { RemisionId: f.RemisionId, Lote: f.Lote, Clase: f.Clase, Talla: f.Talla, FechaLote: f.FechaLote, Kg: f.Kg, Termo: f.Termo } });
    if (bien(d)) setModal(null);
  };
  const quitarMandadoPiso = async (x) => {
    if (!(await pedirConfirmacion(`¿Quitar el envío ${x.NumeroTermo ? `del termo ${x.NumeroTermo} ` : ""}(${fmtNum(x.Kg)} kg) a ${x.NombreDestino}? Vuelve al piso de Clasificado Cola.`))) return;
    await enviar(`${API}/piso/mandados/${x.MovimientoId}`, "DELETE");
  };
  const quitarToma = async (x) => {
    if (!(await pedirConfirmacion(`¿Quitar la toma de ${fmtNum(x.Kg)} kg de ${x.Lote}? Vuelve al piso.`))) return;
    await enviar(`${API}/tomas/${x.Grupo}`, "DELETE");
  };
  const bajar = async (datos) => { if (bien(await enviar(`${API}/lotes/${modal.lote.LoteId}/bajar`, "POST", datos))) setModal(null); };
  const quitarBajado = async (x) => {
    if (!(await pedirConfirmacion(`¿Quitar el bajado de ${fmtNum(x.Kg)} kg de ${x.Lote}? Vuelve a lo que falta clasificar.`))) return;
    await enviar(`${API}/bajados/${x.Grupo}`, "DELETE");
  };
  const terminar = async (fuera) => {
    const l = modal.lote;
    const d = await enviar(`${API}/lotes/${l.LoteId}/terminar`, "POST", { Confirmar: fuera }, { silencio: true });
    if (d?.status === 409) {
      if (await pedirConfirmacion(`${d.error.error}.\n¿Terminar así? Queda marcado en el reporte.`, { textoConfirmar: "Terminar así" })) {
        if (bien(await enviar(`${API}/lotes/${l.LoteId}/terminar`, "POST", { Confirmar: true }))) setModal(null);
      }
      return;
    }
    if (d?.error) { await mostrarAlerta(d.error.error || "No se pudo terminar"); return; }
    setModal(null);
  };
  const reabrir = async (t) => {
    if (!(await pedirConfirmacion(`¿Reabrir ${t.Lote}? Se borra su diferencia y lo que quedaba vuelve a estar en proceso.`))) return;
    await enviar(`${API}/lotes/${t.LoteId}/reabrir`, "POST");
  };
  // Un lote del piso que todavía no se toma no tiene LoteId: solo se puede tomar o unir.
  const conLoteId = (l) => l.LoteId != null;
  const lotesConId = (tab?.Lotes ?? []).filter(conLoteId);
  const colorDe = useMemo(() => coloresDeLotes(tab?.Lotes ?? []), [tab]);
  // El lote abierto en "Pesando": el que se escogió (-1 = ninguno), o el del termo que se pesa, o el único.
  const loteAbiertoId = loteVisto === -1 ? null : (loteVisto ?? termo?.LoteId ?? (lotesConId.length === 1 ? lotesConId[0].LoteId : null));
  const verLote = (l) => {
    if (l.LoteId === loteAbiertoId) { setLoteVisto(-1); setActivo(null); return; }
    setLoteVisto(l.LoteId); setActivo(l.Termos[0]?.TermoId ?? null);
  };
  const escoger = (t) => { setLoteVisto(t.LoteId); setActivo(t.TermoId); };
  const plegar = (l) => setAbiertos(p => { const n = new Set(p); const k = claveLote(l); if (n.has(k)) n.delete(k); else n.add(k); return n; });

  const T = tab?.Totales;
  const tol = cat?.Tolerancia ?? 2;
  const abiertoYEdita = (x) => puedeEditar && x.EstadoLote === "Abierto";
  const movimientos = tab ? [
    ...tab.Tomas.map(x => ({ k: `t${x.Grupo}`, hora: x.FechaHora, que: "Tomado del piso", fila: "text-blue-900 bg-blue-50/40", lote: x.Lote,
      detalle: x.Termos ? `termo ${x.Termos}` : "", kg: x.Kg,
      accion: abiertoYEdita(x) ? ["Quitar", () => quitarToma(x)] : null })),
    ...tab.Mandados.map(t => ({ k: `m${t.TermoId}`, hora: t.MandadoEn, que: `Termo ${t.NumeroTermo} → ${t.NombreDestino}`, fila: "", lote: t.Lote,
      detalle: tallaTxt(t.Talla, t.DescripcionTalla), kg: t.Kg, accion: abiertoYEdita(t) ? ["Regresar", () => regresar(t)] : null })),
    ...tab.Bajados.map(x => ({ k: `b${x.Grupo}`, hora: x.FechaHora, que: "Bajado al piso", fila: "text-amber-900 bg-amber-50/40", lote: x.Lote,
      detalle: x.Termos ? `queda en el termo ${x.Termos}` : "", kg: x.Kg, accion: abiertoYEdita(x) ? ["Quitar", () => quitarBajado(x)] : null })),
    ...(tab.MandadosPiso ?? []).map(x => ({ k: `p${x.MovimientoId}`, hora: x.FechaHora, que: `Sin clasificar → ${x.NombreDestino ?? x.BodegaDestino}`,
      fila: "text-emerald-900 bg-emerald-50/40", lote: x.Lote,
      detalle: `${x.NumeroTermo ? `termo ${x.NumeroTermo} · ` : ""}etiqueta ${tallaTxt(x.Talla, x.DescripcionTalla)}`, kg: x.Kg,
      accion: puedeEditar ? ["Quitar", () => quitarMandadoPiso(x)] : null })),
    ...tab.Descartes.map(x => ({ k: `d${x.Grupo}`, hora: x.FechaHora, que: "Descarte", fila: "text-red-800 bg-red-50/40", lote: x.Lote,
      detalle: motivoCorto(x.Motivo), kg: x.Kg, accion: abiertoYEdita(x) ? ["Quitar", () => quitarDescarte(x)] : null })),
  ].sort((a, b) => String(b.hora).localeCompare(String(a.hora))) : [];
  const esHoy = fecha === hoyGT();
  return (
    <div className="p-4 md:p-6 space-y-4 max-w-7xl mx-auto">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-800">Clasificado Cola</h1>
          <p className="text-sm text-gray-500">Se toma un termo del piso → se reparte por talla, canasta por canasta, un termo por talla → destino.</p>
        </div>
        <div className="flex items-end gap-3">
          <div>
            <Etiqueta>Día (mandado y reporte)</Etiqueta>
            <input type="date" value={fecha} onChange={e => setFecha(e.target.value)} className={campo} />
          </div>
          <button onClick={() => setModal({ tipo: "reporte" })} className="px-4 py-2 text-sm border border-gray-300 rounded-lg hover:bg-gray-50 font-semibold text-gray-700">Reporte del día</button>
        </div>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[["Al piso", T ? `${fmtNum(T.AlPiso)} kg` : "—", "llegó y no se ha tomado"],
          ["En proceso", T ? `${fmtNum(T.EnProceso)} kg` : "—", T ? `${fmtNum(T.EnTermos)} kg en ${plural(T.TermosAbiertos, "termo abierto", "termos abiertos")}` : ""],
          [esHoy ? "Mandado hoy" : `Mandado ${fmtDia(fecha)}`, T ? `${fmtNum(T.MandadoHoy)} kg` : "—", T ? plural(T.TermosHoy, "termo", "termos") : ""],
          ["Descarte", T ? `${fmtNum(T.DescarteHoy)} kg` : "—", esHoy ? "hoy" : fmtDia(fecha)]].map(([t, v, s]) => (
          <div key={t} className="bg-white rounded-xl border border-gray-200 p-3">
            <p className="text-xs text-gray-500">{t}</p><p className="text-xl font-bold text-gray-800">{v}</p><p className="text-xs text-gray-400">{s}</p>
          </div>
        ))}
      </div>

      {/* 1. Pesando */}
      <section ref={refPesando} className="bg-white rounded-xl border border-gray-200 shadow-sm scroll-mt-4">
        <div className="px-4 py-3 border-b border-gray-100">
          <h2 className="text-sm font-bold text-gray-700 uppercase tracking-wide"><span className="text-blue-600">1</span> · Pesando · termos abiertos</h2>
        </div>
        <div className="p-4 space-y-4">
          {/* Agrupado por lote, como Destajo (usuario, 17 dic 2026): se abre un lote y solo se ven sus termos,
              para no pesar en el termo de otro lote. Mezclar lotes es "Unir". */}
          {lotesConId.length > 0 ? (
            <div className="flex flex-wrap gap-2 items-stretch">
              {lotesConId.map(l => {
                const abierto = l.LoteId === loteAbiertoId;
                const tarjeta = (
                  <button onClick={() => verLote(l)} title={abierto ? "Cerrar el lote" : "Ver los termos del lote"}
                    className="relative overflow-hidden text-left rounded-lg bg-slate-800 text-white pl-4 pr-3 py-2 w-48 min-h-[5.5rem] hover:bg-slate-700">
                    <span className={`absolute left-0 top-0 bottom-0 w-2 ${colorDe(l.Lote).raya}`} />
                    <span className="block font-mono font-bold text-base pr-8 truncate" title={l.Lote}>{l.Lote}</span>
                    <span className="block text-xs text-slate-300">{l.Clase} · {plural(l.Termos.length, "termo", "termos")}</span>
                    <span className="block text-sm font-bold text-amber-300">{fmtNum(l.EnTermos)} kg</span>
                    <span className={`block text-[11px] ${l.SinClasificar < -0.005 ? "text-red-300 font-semibold" : "text-slate-400"}`}>sin clasificar {fmtNum(l.SinClasificar)}</span>
                    <span className={`absolute top-2 right-2 w-7 h-7 rounded-full flex items-center justify-center text-lg font-bold leading-none ${abierto ? "bg-white text-slate-800" : "bg-slate-600 text-white"}`}>{abierto ? "−" : "+"}</span>
                  </button>
                );
                if (!abierto) return <Fragment key={l.LoteId}>{tarjeta}</Fragment>;
                return (
                  <div key={l.LoteId} className={`flex flex-wrap gap-2 p-1.5 rounded-xl border-2 max-w-full ${colorDe(l.Lote).grupo}`}>
                    {tarjeta}
                    {l.Termos.map(t => (
                      <button key={t.TermoId} onClick={() => setActivo(t.TermoId === activo ? null : t.TermoId)}
                        className={`w-40 text-left rounded-lg border-2 px-3 py-2 bg-white transition ${t.TermoId === activo ? "border-blue-600 bg-blue-50" : "border-gray-200 hover:border-blue-300"}`}>
                        <span className="flex items-baseline justify-between gap-2">
                          <span className="text-2xl font-mono font-black text-gray-900">{t.NumeroTermo}</span>
                          <span className={`font-bold ${estaLleno(t, cat) ? "text-amber-600" : "text-blue-700"}`}>{fmtNum(t.Kg)}</span>
                        </span>
                        {t.Talla ? <span className="block text-xs font-semibold text-gray-800 truncate">{tallaTxt(t.Talla, t.DescripcionTalla)}</span>
                          : <span className="block text-xs font-semibold text-amber-700">Falta la talla</span>}
                        {estaLleno(t, cat) && <span className="block text-xs font-bold text-amber-700">Termo lleno</span>}
                      </button>
                    ))}
                    {puedeEditar && (
                      <button onClick={() => setModal({ tipo: "nuevo", loteId: l.LoteId })}
                        className="w-40 rounded-lg border-2 border-dashed border-blue-400 bg-white px-3 py-2 text-blue-700 hover:bg-blue-50">
                        <span className="block text-base font-black whitespace-nowrap">+ Termo nuevo</span>
                        <span className="block text-xs text-gray-500">una talla por termo</span>
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          ) : <p className="text-sm text-gray-400">No hay lotes tomados. Abajo, en el lote, tome del piso el termo que va a clasificar; después abra aquí un termo por cada talla.</p>}
          {termo && cat && (
            <PanelTermo termo={termo} cat={cat} editable={puedeEditar}
              sinClasificar={tab?.Lotes.find(l => l.LoteId === termo.LoteId)?.SinClasificar ?? 0} onPeso={agregarPeso} onQuitarPeso={quitarPeso} onTalla={ponerTalla}
              onMandar={t => setModal({ tipo: "mandar", termo: t })} onBorrar={borrarTermo} onNumero={t => setModal({ tipo: "numero", termo: t })} />
          )}
        </div>
      </section>

      {/* 2. Al piso por lote */}
      <section className="bg-white rounded-xl border border-gray-200 shadow-sm">
        <div className="px-4 py-3 border-b border-gray-100">
          <h2 className="text-sm font-bold text-gray-700 uppercase tracking-wide"><span className="text-blue-600">2</span> · Lotes · al piso y en proceso</h2>
        </div>
        <div className="divide-y divide-gray-100">
          {(tab?.Lotes ?? []).map(l => {
            const k = claveLote(l);
            const hayPiso = l.Lineas.length > 0;
            const verPiso = hayPiso && abiertos.has(k);
            return (
              <div key={k} className={`px-4 py-3 border-l-[6px] ${colorDe(l.Lote).franja}`}>
                <div className="flex flex-wrap items-start gap-x-6 gap-y-2">
                  <div className="min-w-[13rem]">
                    {hayPiso ? (
                      <button onClick={() => plegar(l)} className="font-mono text-lg font-bold text-gray-900 hover:text-blue-700"
                        title={verPiso ? "Esconder los termos al piso" : "Ver los termos al piso"}>
                        <span className="text-blue-600 text-sm mr-1">{verPiso ? "▾" : "▸"}</span>
                        <span className={`px-2 py-0.5 rounded-md ${colorDe(l.Lote).codigo}`}>{l.Lote}</span>
                      </button>
                    ) : <p className="font-mono text-lg font-bold"><span className={`px-2 py-0.5 rounded-md ${colorDe(l.Lote).codigo}`}>{l.Lote}</span></p>}
                    <p className="text-xs text-gray-500" title={l.Clase}>{l.DescripcionClase}</p>
                    {l.Origenes.length > 1 && (
                      <p className="text-xs mt-1 flex flex-wrap gap-1 items-center"><span className="text-amber-700 font-semibold">Unido con</span>
                        {l.Origenes.filter(o => o !== l.Lote).map(o => (
                          <span key={o} className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 font-mono">{o}
                            {puedeEditar && <button onClick={() => separar(l, o)} className="text-amber-700 hover:text-red-600" title="Separar este lote">×</button>}</span>
                        ))}
                      </p>
                    )}
                  </div>
                  <div className="text-sm text-gray-600 min-w-[11rem]">
                    <p className="font-semibold text-gray-800" title={`Talla de la etiqueta: ${l.TallasEtiqueta.map(t => tallaTxt(t.Codigo, t.Descripcion)).join(", ")}`}>
                      {l.TallasEtiqueta.map(t => t.Descripcion).join(", ") || "—"}</p>
                    <p className="flex flex-wrap gap-1 mt-0.5">{l.VieneDe.map(v => <span key={v} className="px-1.5 py-0.5 rounded text-xs bg-gray-100 text-gray-700">{nombreViene(v)}</span>)}
                      {l.FechaIngreso && <span className={`text-xs ${l.DiasAlPiso >= 2 ? "text-red-600 font-semibold" : "text-gray-500"}`}>llegó {fmtDia(l.FechaIngreso)}{l.DiasAlPiso > 0 ? ` · ${l.DiasAlPiso} d` : ""}</span>}</p>
                  </div>
                  <div className="flex gap-5 text-right">
                    <div><p className="text-xs text-gray-500">Al piso</p><p className="font-semibold">{fmtNum(l.AlPiso)}</p></div>
                    {conLoteId(l) && <>
                      <div><p className="text-xs text-gray-500">En proceso</p><p className="font-semibold">{fmtNum(l.EnProceso)}</p></div>
                      <div><p className="text-xs text-gray-500">En termos</p><p className="font-semibold">{fmtNum(l.EnTermos)}</p></div>
                      <div><p className="text-xs text-gray-500">Sin clasificar</p>
                        <p className={`font-bold ${l.SinClasificar < -0.005 ? "text-red-600" : "text-gray-900"}`}
                          title={l.SinClasificar < -0.005 ? "Los termos pesan más de lo que se tomó: tome lo que falta del piso o revise los pesos" : undefined}>{fmtNum(l.SinClasificar)} kg</p></div>
                      {l.Cuadre?.Mandado > 0 && <div><p className="text-xs text-gray-500">Ya mandado</p><p className="font-semibold text-emerald-700">{fmtNum(l.Cuadre.Mandado)}</p></div>}
                    </>}
                  </div>
                  <div className="ml-auto flex flex-wrap gap-2 items-center justify-end">
                    {puedeEditar && conLoteId(l) && (l.Cuadre?.Entro ?? 0) > 0.005 && <>
                      <button onClick={() => setModal({ tipo: "bajar", lote: l })} className="px-3 py-2 text-sm border border-amber-500 text-amber-800 rounded-lg hover:bg-amber-50">Bajar al piso</button>
                      <button onClick={() => setModal({ tipo: "descarte", lote: l })} className="px-3 py-2 text-sm border border-red-300 text-red-700 rounded-lg hover:bg-red-50">Descarte</button>
                    </>}
                    {puedeEditar && <button onClick={() => setModal({ tipo: "unir", lote: l })} className="px-3 py-2 text-sm border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50">Unir…</button>}
                    {conLoteId(l) && <button onClick={() => setModal({ tipo: "cuadre", loteId: l.LoteId })} className="px-3 py-2 text-sm border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50">Cuadre</button>}
                    {puedeCerrar && conLoteId(l) && <button onClick={() => setModal({ tipo: "terminar", lote: l })} className="px-3 py-2 text-sm bg-gray-800 text-white rounded-lg hover:bg-gray-900">Terminar lote</button>}
                  </div>
                </div>
                {hayPiso && !verPiso && (
                  <button onClick={() => plegar(l)}
                    className="mt-3 w-full flex items-center justify-between gap-3 rounded-lg border border-dashed border-gray-300 bg-gray-50 px-4 py-2.5 text-sm text-gray-600 hover:bg-blue-50 hover:border-blue-300 active:bg-blue-100">
                    <span><span className="text-blue-600 mr-1">▸</span>Ver los <b className="text-gray-900">{filasPiso(l).length}</b> termos al piso</span>
                    <span className="font-semibold text-blue-700">Tocar para abrir</span>
                  </button>
                )}
                {verPiso && <PisoDelLote lote={l} editable={puedeEditar} onTomar={f => tomarTermo(l, f)} onMandar={f => setModal({ tipo: "mandarPiso", fila: f })} />}
                {l.Termos.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 mt-2">
                    <span className="text-xs text-gray-500 mr-1">Termos por talla:</span>
                    {l.Termos.map(t => (
                      <button key={t.TermoId} onClick={() => escoger(t)}
                        className={`px-2.5 py-1 rounded-full text-xs border ${t.TermoId === activo ? "border-blue-600 bg-blue-50 text-blue-800" : "border-gray-300 text-gray-700 hover:bg-gray-50"}`}>
                        termo <b className="font-mono">{t.NumeroTermo}</b> · {t.Talla ? tallaTxt(t.Talla, t.DescripcionTalla) : <span className="text-amber-700">sin talla</span>} · {fmtNum(t.Kg)} kg
                        {estaLleno(t, cat) && <b className="text-amber-700"> · lleno</b>}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
          {tab && !tab.Lotes.length && <p className="px-4 py-6 text-center text-gray-400 text-sm">Nada al piso ni en proceso en Clasificado Cola.</p>}
          {!tab && <p className="px-4 py-6 text-center text-gray-400 text-sm">Cargando…</p>}
        </div>
      </section>

      {/* 3. Movimientos del día */}
      <section className="bg-white rounded-xl border border-gray-200 shadow-sm">
        <div className="px-4 py-3 border-b border-gray-100">
          <h2 className="text-sm font-bold text-gray-700 uppercase tracking-wide"><span className="text-blue-600">3</span> · Movimientos {esHoy ? "de hoy" : `del ${fmtDia(fecha)}`}</h2>
        </div>
        <table className="w-full text-sm table-fixed">
          <colgroup><col className="w-20" /><col className="w-56" /><col className="w-48" /><col /><col className="w-24" /><col className="w-24" /></colgroup>
          <thead className="text-xs text-gray-500 bg-gray-50"><tr><th className="text-left py-2 pl-4">Hora</th><th className="text-left">Qué</th><th className="text-left">Lote</th><th className="text-left">Detalle</th><th className="text-right">Kg</th><th /></tr></thead>
          <tbody>
            {movimientos.map(m => (
              <tr key={m.k} className={`border-t border-gray-100 ${m.fila}`}>
                <td className="py-1.5 pl-4">{hora(m.hora)}</td>
                <td className="truncate font-semibold">{m.que}</td>
                <td className="truncate"><span className={`font-mono px-1.5 py-0.5 rounded ${colorDe(m.lote).codigo}`}>{m.lote}</span></td>
                <td className="truncate text-xs" title={m.detalle}>{m.detalle}</td>
                <td className="text-right font-semibold">{fmtNum(m.kg)}</td>
                <td className="text-right pr-4">{m.accion && <button onClick={m.accion[1]} className="text-xs hover:underline">{m.accion[0]}</button>}</td>
              </tr>))}
            {tab && !movimientos.length && <tr><td colSpan={6} className="py-4 text-center text-gray-400">Sin movimientos {esHoy ? "hoy" : "ese día"}.</td></tr>}
          </tbody>
        </table>
      </section>

      {/* 4. Lotes terminados */}
      {tab?.Terminados?.length > 0 && (
        <section className="bg-white rounded-xl border border-gray-200 shadow-sm">
          <div className="px-4 py-3 border-b border-gray-100">
            <h2 className="text-sm font-bold text-gray-700 uppercase tracking-wide"><span className="text-blue-600">4</span> · Lotes terminados · últimos 7 días</h2>
          </div>
          <table className="w-full text-sm">
            <thead className="text-xs text-gray-500 bg-gray-50"><tr><th className="text-left py-2 pl-4">Lote</th><th className="text-left">Terminado</th><th className="text-right">Entró</th><th className="text-right">Mandado</th><th className="text-right">Descarte</th><th className="text-right">Diferencia</th><th className="w-40"></th></tr></thead>
            <tbody>
              {tab.Terminados.map(t => (
                <tr key={t.LoteId} className="border-t border-gray-100">
                  <td className="py-1.5 pl-4"><span className="font-mono font-semibold">{t.Lote}</span> <span className="text-xs text-gray-500">{t.DescripcionClase}</span></td>
                  <td className="text-gray-600">{fmtDia(t.TerminadoEn)} {hora(t.TerminadoEn)}</td>
                  <td className="text-right">{fmtNum(t.Entro)}</td><td className="text-right">{fmtNum(t.Mandado)}</td><td className="text-right">{fmtNum(t.Descarte)}</td>
                  <td className="text-right"><Diferencia kg={t.Diferencia} pct={t.Pct} tol={tol} /></td>
                  <td className="text-right pr-4 space-x-3">
                    <button onClick={() => setModal({ tipo: "cuadre", loteId: t.LoteId })} className="text-xs text-blue-700 hover:underline">Cuadre</button>
                    {puedeCerrar && <button onClick={() => reabrir(t)} className="text-xs text-gray-600 hover:underline">Reabrir</button>}
                  </td>
                </tr>))}
            </tbody>
          </table>
        </section>
      )}

      {modal?.tipo === "numero" && <ModalNumero termo={modal.termo} onConfirmar={cambiarNumero} onCerrar={() => setModal(null)} />}
      {modal?.tipo === "mandarPiso" && cat && <ModalMandarPiso fila={modal.fila} cat={cat} onConfirmar={mandarPiso} onCerrar={() => setModal(null)} />}
      {modal?.tipo === "mandar" && cat && <ModalMandar termo={modal.termo} cat={cat} onConfirmar={mandar} onCerrar={() => setModal(null)} />}
      {modal?.tipo === "unir" && <ModalUnir lote={modal.lote} lotes={tab?.Lotes ?? []} onConfirmar={unir} onCerrar={() => setModal(null)} />}
      {modal?.tipo === "descarte" && <ModalDescarte lote={modal.lote} cat={cat} onConfirmar={descartar} onCerrar={() => setModal(null)} />}
      {modal?.tipo === "nuevo" && <ModalNuevoTermo lotes={lotesConId} loteId={modal.loteId} cat={cat} onConfirmar={abrirTermo} onCerrar={() => setModal(null)} />}
      {modal?.tipo === "bajar" && <ModalBajar lote={modal.lote} cat={cat} onConfirmar={bajar} onCerrar={() => setModal(null)} />}
      {modal?.tipo === "terminar" && <ModalTerminar lote={modal.lote} tol={tol} onConfirmar={terminar} onCerrar={() => setModal(null)} />}
      {modal?.tipo === "cuadre" && <ModalCuadre loteId={modal.loteId} tol={tol} onCerrar={() => setModal(null)} />}
      {modal?.tipo === "reporte" && <ModalReporte fecha={fecha} onCerrar={() => setModal(null)} />}
      {aviso && <AvisoModal {...aviso} onCerrar={() => cerrar(true)} onCancelar={() => cerrar(false)} />}
    </div>
  );
}
