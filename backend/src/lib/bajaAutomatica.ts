import prisma from "./prisma.ts";
import { hoyGT, diaSemanaDe } from "./dateGT.ts";
import { cerrarMesaPorBaja } from "./mesaAsignacion.ts";
import { cerrarPosicionPorBaja } from "./posicionEmpanizado.ts";
import { cerrarTransferenciasPorBaja, cerrarCicloKioscoPorBaja } from "./transferenciasReglas.ts";

// Baja automática por faltas (regla del usuario, 11 dic 2026; antes eran 2–3 días seguidos sin marcar):
// FALTAS_MES faltas dentro del MISMO MES CALENDARIO, seguidas o no, y la persona queda de baja sola.
//
// · Día que cuenta = lunes a sábado (el domingo nunca, aunque la planta trabaje) en que la planta
//   TRABAJÓ: al menos MIN_PERSONAS_DIA personas marcaron en el kiosco. Sin esto un feriado (24/25
//   dic, Semana Santa) le contaría falta a toda la planta.
// · Solo días YA TERMINADOS (de ayer para atrás).
// · Falta = ese día no dejó ningún rastro: kiosco general, cambio de área o pesada de destajo. Lo
//   que pone el sistema solo (corte de medianoche, Operador/RegistradoPor 'Sistema') no cuenta.
// · No es falta: un día antes de su ingreso o de su último reingreso (Altas), ni un día cubierto por
//   un permiso o vacaciones (traslape, ver project_permisos_rango_fechas) — EXCEPTO el tipo
//   "Ausente sin séptimo" (TIPO_AUSENTE), que es RRHH anotando la falta: ese día sí cuenta.
// · El barrido corre de madrugada y revisa el mes de AYER: el 1 de enero a las 2 am todavía cierra
//   diciembre (la falta del 31 cuenta en diciembre); desde ahí cada mes empieza en cero.
// · La baja es la misma de la pantalla: Abandono de trabajo, recontratable, FechaBaja = día de la
//   tercera falta; cierra su mesa de pelado, su puesto de Empanizado, su área abierta y su ciclo de
//   kiosco abierto (23:59:59 de ese día, como el corte de medianoche). La observación empieza con
//   OBS_PREFIJO y lleva las fechas de las faltas, para revisarlas o revertirlas.
// · Corre SOLO con BAJA_AUTOMATICA=1 en el .env: el backend/.env local apunta a producción
//   (project_backend_env_apunta_a_produccion) y un `npm run dev` daría bajas reales.

export const MIN_PERSONAS_DIA = 20;
export const FALTAS_MES = 3;
export const TIPO_AUSENTE = "06"; // TipoPermiso "Ausente sin septimo": cuenta como falta
export const OBS_PREFIJO = `Baja automática: ${FALTAS_MES} faltas en el mes`;
const USUARIO = "Sistema";

const dma = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;
const MESES = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];

/** "YYYY-MM-DD" ± n días, sin zona horaria. */
function sumarDias(ymd: string, n: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// Asuetos y paros de planta: NO cuentan como falta aunque vengan algunas áreas (con 20 o más marcando,
// el día contaría para todos los demás). Fin de año 2026 (usuario, 22 dic): paro del 24 al 27 (el 27
// vienen algunas áreas), se trabaja del 28 al 30, se descansa el 31 y se vuelve el 4 de enero.
export const DIAS_NO_LABORABLES = new Set([
  "2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27",
  "2026-12-31", "2027-01-01", "2027-01-02", "2027-01-03",
]);

/** Días que cuentan de [desde, hasta): lunes a sábado en que la planta trabajó, fuera de asuetos. */
export async function diasQueCuentan(desde: string, hasta: string): Promise<string[]> {
  if (desde >= hasta) return [];
  const filas: any[] = await prisma.$queryRawUnsafe(`
    SELECT DATE_FORMAT(FechaHora, '%Y-%m-%d') AS Dia, COUNT(DISTINCT Codigo) AS Personas
      FROM Movimientos
     WHERE FechaHora >= ? AND FechaHora < ? AND Operador <> 'Sistema'
     GROUP BY Dia ORDER BY Dia`, desde, hasta);
  return filas
    .filter(f => diaSemanaDe(f.Dia) !== "Domingo" && !DIAS_NO_LABORABLES.has(f.Dia) && Number(f.Personas) >= MIN_PERSONAS_DIA)
    .map(f => f.Dia as string);
}

export type FaltasEmpleado = { Codigo: string; Nombre: string; Area: string | null; Faltas: string[] };

/**
 * Faltas de cada empleado activo en los días dados (todos del mismo mes). Con `codigo` revisa solo a
 * esa persona (lo usa la revisión final dentro de la transacción, con el renglón bloqueado).
 */
export async function faltasEnDias(dias: string[], db: any = prisma, codigo?: string): Promise<FaltasEmpleado[]> {
  if (!dias.length) return [];
  const desde = dias[0], hasta = sumarDias(dias[dias.length - 1], 1);
  const filtro = codigo ? "AND e.Codigo = ?" : "";
  const args = codigo ? [codigo] : [];
  const [emps, marcas, permisos]: any[][] = await Promise.all([
    db.$queryRawUnsafe(`
      SELECT e.Codigo, CONCAT_WS(' ', e.PrimerNombre, e.SegundoNombre, e.PrimerApellido, e.SegundoApellido) AS Nombre,
             DATE_FORMAT(GREATEST(e.FechaIngreso,
               COALESCE((SELECT MAX(a.FechaAlta) FROM Altas a WHERE a.Codigo = e.Codigo), '1970-01-01')), '%Y-%m-%d') AS Desde,
             (SELECT ar.Nombre FROM Transferencias t JOIN Areas ar ON ar.Codigo = t.CodigoArea
               WHERE t.Codigo = e.Codigo ORDER BY t.FechaHora DESC LIMIT 1) AS Area
        FROM Empleados e
       WHERE e.Estado = 'Activo' ${filtro}`, ...args),
    db.$queryRawUnsafe(`
      SELECT Codigo, DATE_FORMAT(FechaHora, '%Y-%m-%d') AS Dia FROM Movimientos
       WHERE FechaHora >= ? AND FechaHora < ? AND Operador <> 'Sistema' ${codigo ? "AND Codigo = ?" : ""}
      UNION
      SELECT Codigo, DATE_FORMAT(FechaHora, '%Y-%m-%d') FROM Transferencias
       WHERE FechaHora >= ? AND FechaHora < ? AND RegistradoPor <> 'Sistema' ${codigo ? "AND Codigo = ?" : ""}
      UNION
      SELECT Codigo, DATE_FORMAT(FechaHora, '%Y-%m-%d') FROM PesajeDetalle
       WHERE FechaHora >= ? AND FechaHora < ? ${codigo ? "AND Codigo = ?" : ""}`,
      desde, hasta, ...args, desde, hasta, ...args, desde, hasta, ...args),
    db.$queryRawUnsafe(`
      SELECT CodigoEmpleado AS Codigo, DATE_FORMAT(Fecha, '%Y-%m-%d') AS F, DATE_FORMAT(FechaFin, '%Y-%m-%d') AS FF
        FROM Permisos
       WHERE Fecha < ? AND FechaFin >= ? AND codigoPermiso <> ? ${codigo ? "AND CodigoEmpleado = ?" : ""}`,
      hasta, desde, TIPO_AUSENTE, ...args),
  ]);
  // La base compara códigos sin distinguir mayúsculas (chi0001 en Empleados marca como CHI0001 en el
  // kiosco); aquí en JS hay que normalizar igual o esa persona sale con faltas todos los días.
  const llave = (c: string) => String(c).trim().toUpperCase();
  const marco = new Set(marcas.map(m => `${llave(m.Codigo)}|${m.Dia}`));
  const permisosDe = new Map<string, { F: string; FF: string }[]>();
  for (const p of permisos) permisosDe.set(llave(p.Codigo), [...(permisosDe.get(llave(p.Codigo)) ?? []), p]);

  return emps.map(e => {
    const perm = permisosDe.get(llave(e.Codigo)) ?? [];
    const faltas = dias.filter(d =>
      d >= e.Desde && !marco.has(`${llave(e.Codigo)}|${d}`) && !perm.some(p => p.F <= d && p.FF >= d));
    return { Codigo: e.Codigo, Nombre: e.Nombre, Area: e.Area ?? null, Faltas: faltas };
  });
}

/** Faltas del mes en curso, de ayer para atrás (para la lista "en riesgo" de Permisos). */
export async function faltasMesEnCurso(hoy = hoyGT()) {
  const dias = await diasQueCuentan(`${hoy.slice(0, 7)}-01`, hoy);
  const empleados = (await faltasEnDias(dias)).filter(e => e.Faltas.length > 0);
  return { mes: hoy.slice(0, 7), dias, faltasParaBaja: FALTAS_MES, empleados };
}

/** Lo que revisa el barrido de `hoy`: el mes de AYER, desde el día 1 hasta ayer. */
async function diasDelBarrido(hoy: string) {
  const ayer = sumarDias(hoy, -1);
  return { mes: ayer.slice(0, 7), dias: await diasQueCuentan(`${ayer.slice(0, 7)}-01`, hoy) };
}

/** Quiénes cumplen la regla hoy (no modifica nada). */
export async function candidatosBajaAutomatica(hoy = hoyGT()) {
  const { mes, dias } = await diasDelBarrido(hoy);
  const candidatos = (await faltasEnDias(dias)).filter(e => e.Faltas.length >= FALTAS_MES);
  return { mes, dias, candidatos };
}

/** Da de baja a cada candidato, cada uno en su propia transacción (uno que falle no frena a los demás). */
export async function aplicarBajaAutomatica(hoy = hoyGT()) {
  const { mes, dias, candidatos } = await candidatosBajaAutomatica(hoy);
  const hechas: string[] = [], fallidas: string[] = [];
  for (const c of candidatos) {
    try {
      await prisma.$transaction(async tx => {
        const [e]: any[] = await tx.$queryRawUnsafe(`SELECT Estado FROM Empleados WHERE Codigo = ? FOR UPDATE`, c.Codigo);
        if (!e || e.Estado !== "Activo") return;
        // Revisión final con el renglón bloqueado: un permiso cargado o un marcaje de último momento la frena.
        const [r] = await faltasEnDias(dias, tx, c.Codigo);
        if (!r || r.Faltas.length < FALTAS_MES) return;
        const fechaBaja = r.Faltas[FALTAS_MES - 1]; // el día de la tercera falta
        const obs = `${OBS_PREFIJO} de ${MESES[Number(mes.slice(5, 7)) - 1]} (${r.Faltas.map(dma).join(", ")})`;

        await tx.$executeRawUnsafe(`UPDATE Empleados SET Estado = 'Baja', FechaBaja = ? WHERE Codigo = ?`, fechaBaja, c.Codigo);
        await tx.$executeRawUnsafe(
          `INSERT INTO Bajas (Codigo, FechaBaja, Motivo, Recontratable, Observaciones, RegistradoPor) VALUES (?, ?, 'Abandono de trabajo', 1, ?, ?)`,
          c.Codigo, fechaBaja, obs, USUARIO);
        await cerrarMesaPorBaja(tx, c.Codigo, fechaBaja);
        await cerrarPosicionPorBaja(tx, c.Codigo, fechaBaja);
        await cerrarTransferenciasPorBaja(tx, c.Codigo);
        await cerrarCicloKioscoPorBaja(tx, c.Codigo, USUARIO);
        hechas.push(c.Codigo);
      }, { timeout: 30_000 });
    } catch (err: any) {
      fallidas.push(`${c.Codigo}: ${err.message}`);
    }
  }
  return { mes, dias, hechas, fallidas };
}

// Una vez al día, SOLO entre HORA_BARRIDO y HORA_FIN (hora de Guatemala), cuando no hay producción.
// El intervalo de 15 min del servidor solo pregunta; si ya corrió hoy no hace nada. Si el servidor
// estuvo apagado en esa ventana, ese día no corre: lo hace la madrugada siguiente (las faltas siguen ahí).
const HORA_BARRIDO = 2;
const HORA_FIN = 5;
let ultimoDia: string | null = null;

export async function barridoBajaAutomatica() {
  if (process.env.BAJA_AUTOMATICA !== "1") return;
  const hoy = hoyGT();
  const hora = Number(new Date().toLocaleString("en-US", { timeZone: "America/Guatemala", hour: "numeric", hour12: false }));
  if (ultimoDia === hoy || hora < HORA_BARRIDO || hora >= HORA_FIN) return;
  const r = await aplicarBajaAutomatica(hoy);
  ultimoDia = hoy;
  console.log(`Baja automática (${r.mes}, ${r.dias.length} días): ${r.hechas.length} baja(s)${r.hechas.length ? ` — ${r.hechas.join(", ")}` : ""}` +
    (r.fallidas.length ? ` · FALLARON: ${r.fallidas.join(" | ")}` : ""));
}
