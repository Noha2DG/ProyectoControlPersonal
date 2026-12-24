import { Router, Request, Response } from "express";
import prisma from "../lib/prisma.ts";
import { requireAuth, requirePerm, tienePermiso, AuthRequest } from "../middleware/auth.ts";
import { historicoDestajo } from "../lib/historicoDestajo.ts";
import { sqlAjustesLote, rendimientoLote, rendimientosEntero, esEntero } from "../lib/destajoPiso.ts";
const router = Router();

function hoyGT(): string {
  return new Date().toLocaleDateString("sv-SE", { timeZone: "America/Guatemala" });
}

function primerDiaMes(): string {
  const hoy = hoyGT();
  return `${hoy.slice(0, 7)}-01`;
}

function numerizar(rows: any[], campos: string[]) {
  return rows.map(r => {
    const out = { ...r };
    for (const c of campos) out[c] = Number(out[c]);
    return out;
  });
}

const MAX_CONSULTAS_REPORTE = 2;

// Corre las tareas con a lo sumo `limite` en vuelo y devuelve los resultados en el mismo orden.
async function conLimite(tareas: (() => Promise<unknown>)[], limite: number): Promise<unknown[]> {
  const resultados: unknown[] = new Array(tareas.length);
  let siguiente = 0;
  const carril = async () => {
    while (siguiente < tareas.length) {
      const i = siguiente++;
      resultados[i] = await tareas[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limite, tareas.length) }, carril));
  return resultados;
}

// GET /api/reportes/produccion?desde=&hasta=&finca=
router.get("/produccion", requireAuth, requirePerm("destajo", "ver"), async (req: Request, res: Response) => {
  try {
    const desde = (req.query.desde as string) || primerDiaMes();
    const hasta = (req.query.hasta as string) || hoyGT();
    const finca = req.query.finca as string | undefined;

    const filtroFinca = finca ? "AND f.Codigo = ?" : "";
    const argsFinca = finca ? [finca] : [];

    // Mesa de pelado de la persona EL DÍA de cada pesada (MesaAsignacion por rango de fechas, así un
    // reporte de días pasados no se mueve si después la cambian de mesa). Solo para quien tiene
    // mesas.reporte: ver producción por mesa es de supervisores, no de todo el que ve el Reporte.
    // FechaFin es DATE y FechaHora DATETIME: "< FechaFin + 1 día" incluye todo el último día.
    const conMesa = tienePermiso(req as AuthRequest, "mesas", "reporte");
    const colMesa = conMesa ? ", m.Nombre AS Mesa" : "";
    const joinMesa = conMesa ? `
      LEFT JOIN MesaAsignacion ma ON ma.Codigo = pd.Codigo AND ma.FechaInicio <= pd.FechaHora
        AND (ma.FechaFin IS NULL OR pd.FechaHora < DATE_ADD(ma.FechaFin, INTERVAL 1 DAY))
      LEFT JOIN Mesas m ON m.Codigo = ma.MesaCodigo` : "";

    // Las siete consultas son independientes entre sí, pero NO se lanzan todas juntas: el pool de
    // Prisma en kronos es de 3 conexiones y compartido con pesaje, etiquetas y kioscos. Siete a la
    // vez dejaban 4 en cola y, con un rango de un mes, pasaban los 10 s de pool_timeout y el reporte
    // entero reventaba ("Timed out fetching a new connection"). Van como funciones y corren de a
    // MAX_CONSULTAS_REPORTE, lo que siempre deja al menos una conexión libre para el resto.
    const pLote = () => prisma.$queryRawUnsafe(`
      SELECT l.Lote, f.Codigo AS CodigoFinca, f.Descripcion AS NombreFinca, l.Clase, c.Descripcion AS DescripcionClase,
             l.Fecha, l.PesoIngreso, l.UM, l.Notas, ${sqlAjustesLote("l")},
             COALESCE((SELECT SUM(pd.Peso) FROM PesajeDetalle pd
                       JOIN TransaccionesProduccion tp ON pd.TransaccionId = tp.TransaccionId
                       WHERE tp.Lote = l.Lote AND tp.ClaseOrigen = l.Clase), 0) AS Procesado,
             -- Quién pesó el lote, para la Hoja de Lote: antes imprimía el nombre de quien tenía la
             -- sesión abierta, que casi nunca es quien trabajó. Sale del pesaje y no de la
             -- transacción porque el 14% de las pesadas las registra alguien distinto del que abrió
             -- la transacción; por eso también van todos los nombres y no uno solo: en 70 de 271
             -- lotes del último bimestre pesó más de una persona.
             (SELECT GROUP_CONCAT(DISTINCT pd.RegistradoPor ORDER BY pd.RegistradoPor SEPARATOR ', ')
                FROM PesajeDetalle pd
                JOIN TransaccionesProduccion tp ON pd.TransaccionId = tp.TransaccionId
               WHERE tp.Lote = l.Lote AND tp.ClaseOrigen = l.Clase) AS RegistradoPor,
             (SELECT COUNT(*) FROM TransaccionesProduccion tp WHERE tp.Lote = l.Lote AND tp.ClaseOrigen = l.Clase) AS NumTransacciones
      FROM Lotes l
      JOIN Clase c ON l.Clase = c.Clase
      JOIN Piscina p ON l.PiscinaId = p.PiscinaId
      JOIN Finca f ON p.CodigoFinca = f.Codigo
      WHERE l.Fecha BETWEEN ? AND ? ${filtroFinca}
      ORDER BY l.Fecha DESC, l.Lote DESC, l.Clase ASC
    `, desde, hasta, ...argsFinca);

    const pTermo = () => prisma.$queryRawUnsafe(`
      SELECT t.TermoId, t.NumeroTermo, tp.Lote, tp.ClaseOrigen, tp.Talla, ta.Descripcion AS DescripcionTalla,
             tp.Proceso, pr.Descripcion AS DescripcionProceso, tp.FechaProduccion,
             -- Solo para la vista en tarjetas (agrupa por lote + clase PT + talla); el Excel no los usa.
             tp.ClasePT, cpt.Descripcion AS DescripcionClasePT, COUNT(pd.PesajeId) AS Pesadas,
             DATE_FORMAT(MAX(pd.FechaHora), '%H:%i') AS UltimaPesada,
             -- Tratamiento se llevó este termo con la transacción abierta (lib/tratamiento.ts, tomarTermoDePelado).
             EXISTS (SELECT 1 FROM MovimientoPiso mt WHERE mt.Tipo = 'PROCESADO' AND mt.TransaccionId = t.TransaccionId
                        AND mt.NumeroTermo = t.NumeroTermo) AS TomadoTratamiento,
             COALESCE(SUM(pd.Peso), 0) AS Procesado
      FROM Termos t
      JOIN TransaccionesProduccion tp ON t.TransaccionId = tp.TransaccionId
      JOIN Procesos pr ON tp.Proceso = pr.Proceso
      LEFT JOIN Clase cpt ON tp.ClasePT = cpt.Clase
      JOIN Tallas ta ON tp.Talla = ta.Codigo
      JOIN Lotes l ON tp.Lote = l.Lote AND tp.ClaseOrigen = l.Clase
      JOIN Piscina p ON l.PiscinaId = p.PiscinaId
      JOIN Finca f ON p.CodigoFinca = f.Codigo
      LEFT JOIN PesajeDetalle pd ON pd.TermoId = t.TermoId
      WHERE l.Fecha BETWEEN ? AND ? ${filtroFinca}
      GROUP BY t.TermoId
      -- Un termo sin pesadas es uno mal capturado y ya corregido (400RAM0042): no existe en la planta.
      HAVING COUNT(pd.PesajeId) > 0
      ORDER BY tp.FechaProduccion DESC, tp.Lote DESC, t.NumeroTermo ASC
    `, desde, hasta, ...argsFinca);

    // Los termos de COLA (Descabezado), aparte de porTermo: esos son los del pesaje y también suman el
    // "Total Pelado/Cabeza" de la Hoja de Lote, donde la cola no debe entrar. Solo el Reporte Termos
    // los muestra, marcados como cola.
    const pTermoCola = () => prisma.$queryRawUnsafe(`
      SELECT m.MovimientoId, m.NumeroTermo, m.Lote, m.ClaseProceso AS ClaseOrigen, m.Clase AS ClaseCola,
             cc.Descripcion AS DescripcionClaseCola, m.Talla, ta.Descripcion AS DescripcionTalla,
             DATE_FORMAT(m.FechaHora, '%Y-%m-%d') AS FechaProduccion, m.Peso AS Procesado, m.UM, bd.Nombre AS NombreDestino
        FROM MovimientoPiso m
        JOIN Lotes l ON l.Lote = m.LoteProceso AND l.Clase = m.ClaseProceso
        JOIN Piscina p ON l.PiscinaId = p.PiscinaId
        JOIN Finca f ON p.CodigoFinca = f.Codigo
        JOIN Clase cc ON cc.Clase = m.Clase
        JOIN Tallas ta ON ta.Codigo = m.Talla
        LEFT JOIN BodegaVirtual bd ON bd.Codigo = m.BodegaDestino
       WHERE m.Tipo = 'COLA' AND l.Fecha BETWEEN ? AND ? ${filtroFinca}
       ORDER BY m.FechaHora DESC, m.Lote DESC, m.NumeroTermo
    `, desde, hasta, ...argsFinca);

    // Materia prima BAJADA de las mesas (sobrante o rojo) en el termo en que quedó al piso. También
    // aparte de porTermo: no es procesado ni suma el total del pesaje. Los bajados de antes del
    // 9 nov 2026 no tienen termo y no salen aquí.
    const pTermoBajado = () => prisma.$queryRawUnsafe(`
      SELECT m.MovimientoId, m.NumeroTermo, m.LoteProceso AS Lote, m.ClaseProceso AS ClaseOrigen, m.Motivo,
             m.Talla, ta.Descripcion AS DescripcionTalla,
             DATE_FORMAT(m.FechaHora, '%Y-%m-%d') AS FechaProduccion, m.Peso AS Procesado, m.UM, bd.Nombre AS NombreDestino
        FROM MovimientoPiso m
        JOIN Lotes l ON l.Lote = m.LoteProceso AND l.Clase = m.ClaseProceso
        JOIN Piscina p ON l.PiscinaId = p.PiscinaId
        JOIN Finca f ON p.CodigoFinca = f.Codigo
        JOIN Tallas ta ON ta.Codigo = m.Talla
        LEFT JOIN BodegaVirtual bd ON bd.Codigo = m.BodegaDestino
       WHERE m.Tipo = 'BAJADO' AND m.NumeroTermo IS NOT NULL AND l.Fecha BETWEEN ? AND ? ${filtroFinca}
       ORDER BY m.FechaHora DESC, m.LoteProceso DESC, m.NumeroTermo
    `, desde, hasta, ...argsFinca);

    const pLoteTalla = () => prisma.$queryRawUnsafe(`
      SELECT tp.Lote, tp.ClaseOrigen, tp.Talla, ta.Descripcion AS DescripcionTalla, tp.ClasePT, cl.Descripcion AS DescripcionClasePT,
             tp.Estado, COALESCE(SUM(pd.Peso), 0) AS Procesado, COUNT(pd.PesajeId) AS NumPesajes
      FROM TransaccionesProduccion tp
      JOIN Lotes l ON tp.Lote = l.Lote AND tp.ClaseOrigen = l.Clase
      JOIN Piscina p ON l.PiscinaId = p.PiscinaId
      JOIN Finca f ON p.CodigoFinca = f.Codigo
      JOIN Tallas ta ON tp.Talla = ta.Codigo
      JOIN Clase cl ON tp.ClasePT = cl.Clase
      LEFT JOIN PesajeDetalle pd ON pd.TransaccionId = tp.TransaccionId
      WHERE l.Fecha BETWEEN ? AND ? ${filtroFinca}
      GROUP BY tp.TransaccionId
      ORDER BY tp.Lote DESC
    `, desde, hasta, ...argsFinca);

    const pTalla = () => prisma.$queryRawUnsafe(`
      SELECT tp.Talla, ta.Descripcion AS DescripcionTalla,
             COALESCE(SUM(pd.Peso), 0) AS Procesado, COUNT(pd.PesajeId) AS NumPesajes
      FROM TransaccionesProduccion tp
      JOIN Lotes l ON tp.Lote = l.Lote AND tp.ClaseOrigen = l.Clase
      JOIN Piscina p ON l.PiscinaId = p.PiscinaId
      JOIN Finca f ON p.CodigoFinca = f.Codigo
      JOIN Tallas ta ON tp.Talla = ta.Codigo
      LEFT JOIN PesajeDetalle pd ON pd.TransaccionId = tp.TransaccionId
      WHERE l.Fecha BETWEEN ? AND ? ${filtroFinca}
      GROUP BY tp.Talla
      ORDER BY Procesado DESC
    `, desde, hasta, ...argsFinca);

    // El rango de fechas va como `FechaHora >= desde AND < hasta+1día` y NO como
    // `DATE(FechaHora) BETWEEN desde AND hasta`: envolver la columna en DATE() obliga a evaluarla fila
    // por fila y deja inservible el índice idx_pesaje_fecha. Escrito así es un rango de índice.
    // Mismo criterio en /ranking-produccion y en el kiosco (pesajeDetalle.ts) — si se vuelve a meter
    // DATE() alrededor de la columna, se pierde el índice otra vez.
    const pPersona = () => prisma.$queryRawUnsafe(`
      SELECT e.Codigo AS IdEmpleado,
             CONCAT_WS(' ', e.PrimerNombre, e.SegundoNombre, e.PrimerApellido, e.SegundoApellido) AS Nombre,
             a.Nombre AS Area, tra.FechaHora AS EntradaArea,
             tp.Lote, tp.ClaseOrigen, pd.FechaHora, tp.ClasePT, cl.Descripcion AS Producto, tp.Talla, ta.Descripcion AS DescripcionTalla,
             pd.Peso AS Kilos${colMesa}
      -- La transferencia vigente de cada pesada se busca UNA vez (su id) y de ahí salen el área y la
      -- hora de entrada; antes eran dos búsquedas iguales por pesada (27 nov 2026: 4.3 s → ~1 s con un
      -- mes, junto con el índice idx_trans_codigo_cobertura). El desempate (id DESC) es el mismo orden
      -- en que el índice las devolvía.
      FROM (SELECT pd0.*,
                   (SELECT tr.id FROM Transferencias tr
                     WHERE tr.Codigo = pd0.Codigo
                       AND tr.FechaHora <= pd0.FechaHora
                       AND (tr.FechaSalida IS NULL OR tr.FechaSalida >= pd0.FechaHora)
                     ORDER BY tr.FechaHora DESC, tr.id DESC LIMIT 1) AS TrId
              FROM PesajeDetalle pd0
             WHERE pd0.FechaHora >= ? AND pd0.FechaHora < DATE_ADD(?, INTERVAL 1 DAY)) pd
      LEFT JOIN Transferencias tra ON tra.id = pd.TrId
      LEFT JOIN Areas a ON a.Codigo = tra.CodigoArea
      JOIN Empleados e ON pd.Codigo = e.Codigo
      JOIN TransaccionesProduccion tp ON pd.TransaccionId = tp.TransaccionId
      JOIN Clase cl ON tp.ClasePT = cl.Clase
      JOIN Tallas ta ON tp.Talla = ta.Codigo
      JOIN Lotes l ON tp.Lote = l.Lote AND tp.ClaseOrigen = l.Clase
      JOIN Piscina p ON l.PiscinaId = p.PiscinaId
      JOIN Finca f ON p.CodigoFinca = f.Codigo${joinMesa}
      WHERE 1 = 1 ${filtroFinca}
      ORDER BY pd.FechaHora DESC
    `, desde, hasta, ...argsFinca);

    // Transferencias a áreas que no generan paga (Areas.GeneraPaga = 0: cafetería, baño, permisos,
    // etc.) que se solapan con el rango del reporte. calcularLbHora
    // (utils/destajo.js) las usa para restar del bloque de tiempo entre dos pesadas consecutivas de
    // la misma persona: sin esto, si alguien sale a cafetería y vuelve a pesar en la misma área, ese
    // hueco se contaba entero como horas trabajadas y diluía su Lb/Hora real.
    const pPausas = () => prisma.$queryRawUnsafe(`
      SELECT tr.Codigo AS IdEmpleado, tr.FechaHora, tr.FechaSalida
      FROM Transferencias tr
      JOIN Areas a ON tr.CodigoArea = a.Codigo
      WHERE a.GeneraPaga = 0
        AND tr.FechaHora < DATE_ADD(?, INTERVAL 1 DAY)
        AND (tr.FechaSalida IS NULL OR tr.FechaSalida >= ?)
    `, hasta, desde);

    // ?solo=personas — "Producción por persona" de Destajo (24 dic 2026) solo necesita las pesadas por
    // persona y las pausas sin paga: no se corren las otras once consultas (lotes, termos, tallas…).
    if (req.query.solo === "personas") {
      const [soloPersona, soloPausas] = await conLimite([pPersona, pPausas], MAX_CONSULTAS_REPORTE) as any[][];
      return res.json({ desde, hasta, porPersona: numerizar(soloPersona, ["Talla", "Kilos"]), pausasNoPaga: soloPausas });
    }

    // Fincas con lotes en el rango para el selector de Finca. Va SIN el filtro de finca a propósito:
    // si se filtrara, al elegir una finca el selector se quedaría solo con esa.
    const pFincas = () => prisma.$queryRawUnsafe(`
      SELECT DISTINCT f.Codigo, f.Descripcion
      FROM Lotes l
      JOIN Piscina p ON l.PiscinaId = p.PiscinaId
      JOIN Finca f ON p.CodigoFinca = f.Codigo
      WHERE l.Fecha BETWEEN ? AND ?
      ORDER BY f.Codigo
    `, desde, hasta);

    // Materia prima que recibió cada lote del piso (DESTAJO: piso → lote), para la Hoja de Lote: el
    // lote y la talla de ORIGEN —  un lote unificado junta varios—, de qué bodega salió y cuántos
    // termos. Un lote capturado a mano no tiene renglones aquí.
    const pRecibidoLote = () => prisma.$queryRawUnsafe(`
      SELECT m.LoteProceso AS Lote, m.ClaseProceso AS ClaseLote, m.Lote AS LoteOrigen, m.Clase,
             cl.Descripcion AS DescripcionClase, m.Talla, ta.Descripcion AS DescripcionTalla,
             bv.Nombre AS Bodega, COUNT(*) AS Termos, ROUND(SUM(m.PesoKg), 2) AS Kg,
             -- Quién mandó esa materia prima al piso: las entradas al mismo piso del mismo lote, clase
             -- y talla. Descongelado traslada con su hoja; la cola llega de Descabezado; lo bajado de
             -- una mesa y retomado otro día dice "Bajado de mesa".
             (SELECT GROUP_CONCAT(DISTINCT COALESCE(bh.Nombre,
                       CASE WHEN e.Tipo = 'COLA' THEN 'Descabezado' WHEN e.Tipo = 'BAJADO' THEN 'Bajado de mesa'
                            WHEN e.RemisionId IS NOT NULL THEN 'Bodega (remisión)' ELSE e.Tipo END)
                     ORDER BY 1 SEPARATOR ', ')
                FROM MovimientoPiso e
                LEFT JOIN HojaProceso h ON h.HojaId = e.HojaOrigenId
                LEFT JOIN BodegaVirtual bh ON bh.Codigo = h.BodegaCodigo
               WHERE e.BodegaDestino = m.BodegaOrigen AND e.Lote = m.Lote AND e.Clase = m.Clase
                 AND e.Talla = m.Talla AND e.Tipo <> 'AJUSTE') AS EnviadoPor
        FROM MovimientoPiso m
        JOIN Lotes l ON l.Lote = m.LoteProceso AND l.Clase = m.ClaseProceso
        JOIN Clase cl ON cl.Clase = m.Clase
        JOIN Tallas ta ON ta.Codigo = m.Talla
        LEFT JOIN BodegaVirtual bv ON bv.Codigo = m.BodegaOrigen
       WHERE m.Tipo = 'DESTAJO' AND l.Fecha BETWEEN ? AND ?
       GROUP BY m.LoteProceso, m.ClaseProceso, m.Lote, m.Clase, cl.Descripcion, m.Talla, ta.Descripcion, m.BodegaOrigen, bv.Nombre
       ORDER BY m.Lote, m.Talla
    `, desde, hasta);

    // Encargado y personal de apoyo por día, para la Hoja de Lote: quién marcó en las áreas de
    // encargado, soporte (Pelado DY, Descabezado SD), chequeador y QC. Las Transferencias que
    // EMPIEZAN en el día (el corte de medianoche abre una por día). La gente que pesó en el lote sale
    // de porPersona, no de aquí.
    const pPersonalDia = () => prisma.$queryRawUnsafe(`
      SELECT DATE_FORMAT(tr.FechaHora, '%Y-%m-%d') AS Fecha, tr.CodigoArea, COUNT(DISTINCT tr.Codigo) AS Personas,
             GROUP_CONCAT(DISTINCT CONCAT_WS(' ', e.PrimerNombre, e.PrimerApellido) ORDER BY e.PrimerNombre SEPARATOR ', ') AS Nombres
        FROM Transferencias tr
        JOIN Empleados e ON e.Codigo = tr.Codigo
       WHERE tr.CodigoArea IN ('DB', 'DY', 'SD', 'DJ', 'DC')
         AND tr.FechaHora >= ? AND tr.FechaHora < DATE_ADD(?, INTERVAL 1 DAY)
       GROUP BY Fecha, tr.CodigoArea
    `, desde, hasta);

    // Horario del lote, para la Hoja de Lote: de la gente que pesó en el lote, la marca de ENTRADA al
    // área más temprana y la de SALIDA del área más tarde. La marca es la Transferencia que contiene
    // cada pesada (la misma regla que EntradaArea en pPersona). Abiertas cuenta las que aún no tienen
    // salida en un lote DE HOY; quien no marcó salida NO frena la hora final: se da la última salida
    // que sí se marcó, y en pantalla se avisa cuántos faltan. En un lote viejo una abierta es un
    // marcaje olvidado y ni se cuenta.
    // La salida final solo cuenta si cae el MISMO día del lote: quien no marcó salida queda cerrado a
    // la mañana siguiente (visto 06:43–08:12 del otro día) y eso no es la hora en que terminó el lote.
    // DATE_FORMAT y no la fecha cruda: la Z que pone el driver miente (ver utils/fecha.js).
    const pHorarioLote = () => prisma.$queryRawUnsafe(`
      SELECT x.Lote, x.Clase,
             DATE_FORMAT(MIN(tr.FechaHora), '%Y-%m-%d %H:%i') AS Inicio,
             DATE_FORMAT(MAX(CASE WHEN tr.FechaSalida < x.Fecha + INTERVAL 1 DAY THEN tr.FechaSalida END), '%Y-%m-%d %H:%i') AS Fin,
             SUM(tr.FechaSalida IS NULL AND x.Fecha >= CURDATE()) AS Abiertas
        FROM (SELECT DISTINCT tp.Lote, tp.ClaseOrigen AS Clase, l.Fecha,
                     (SELECT tr2.id FROM Transferencias tr2
                       WHERE tr2.Codigo = pd.Codigo
                         AND tr2.FechaHora <= pd.FechaHora
                         AND (tr2.FechaSalida IS NULL OR tr2.FechaSalida >= pd.FechaHora)
                       ORDER BY tr2.FechaHora DESC LIMIT 1) AS TrId
                FROM PesajeDetalle pd
                JOIN TransaccionesProduccion tp ON pd.TransaccionId = tp.TransaccionId
                JOIN Lotes l ON tp.Lote = l.Lote AND tp.ClaseOrigen = l.Clase
               WHERE l.Fecha BETWEEN ? AND ?) x
        JOIN Transferencias tr ON tr.id = x.TrId
       GROUP BY x.Lote, x.Clase, x.Fecha
    `, desde, hasta);

    // pPersona es la más pesada: va primero para que las livianas corran en el otro carril mientras tanto.
    // Lo bajado al piso y lo descartado de cada lote, renglón por renglón: es lo que antes se anotaba
    // a mano en Lotes.Notas ("se bajó 22 kg de 51/60…") y ahora sale del control de Materia Prima.
    // Y los termos de cola de los lotes entero (Tipo COLA): su clase es la de la cola (D30…).
    const pAjustes = () => prisma.$queryRawUnsafe(`
      SELECT m.LoteProceso AS Lote, m.ClaseProceso AS Clase, m.Tipo, m.Motivo, m.Talla, ta.Descripcion AS DescripcionTalla,
             m.Peso, m.UM, m.NumeroTermo, m.Clase AS ClaseCola, cc.Descripcion AS DescripcionClaseCola,
             bd.Nombre AS NombreDestino
        FROM MovimientoPiso m
        JOIN Lotes l ON l.Lote = m.LoteProceso AND l.Clase = m.ClaseProceso
        JOIN Tallas ta ON ta.Codigo = m.Talla
        JOIN Clase cc ON cc.Clase = m.Clase
        LEFT JOIN BodegaVirtual bd ON bd.Codigo = m.BodegaDestino
       WHERE m.Tipo IN ('BAJADO', 'DESCARTE', 'COLA') AND l.Fecha BETWEEN ? AND ?
       ORDER BY m.MovimientoId
    `, desde, hasta);

    const [porPersona, porLote, porTermo, porLoteTalla, porTalla, pausasNoPaga, fincasConLotes, ajustes, termosCola, termosBajado, personalDia, recibidoLote, horarioLote] =
      await conLimite([pPersona, pLote, pTermo, pLoteTalla, pTalla, pPausas, pFincas, pAjustes, pTermoCola, pTermoBajado, pPersonalDia, pRecibidoLote, pHorarioLote], MAX_CONSULTAS_REPORTE) as any[][];
    const horarioDe = new Map<string, { Inicio: string | null; Fin: string | null; SinSalida: number }>();
    for (const h of horarioLote) {
      horarioDe.set(`${h.Lote}|${h.Clase}`, { Inicio: h.Inicio ?? null, Fin: h.Fin ?? null, SinSalida: Number(h.Abiertas) });
    }
    const recibidoDe = new Map<string, any[]>();
    for (const r of recibidoLote) {
      const k = `${r.Lote}|${r.ClaseLote}`;
      recibidoDe.set(k, [...(recibidoDe.get(k) ?? []),
        { LoteOrigen: r.LoteOrigen, Clase: r.Clase, DescripcionClase: r.DescripcionClase, Talla: Number(r.Talla),
          DescripcionTalla: r.DescripcionTalla, Bodega: r.Bodega, EnviadoPor: r.EnviadoPor ?? null,
          Termos: Number(r.Termos), Kg: Number(r.Kg) }]);
    }
    const ajustesDe = new Map<string, any[]>();
    for (const a of ajustes) {
      const k = `${a.Lote}|${a.Clase}`;
      ajustesDe.set(k, [...(ajustesDe.get(k) ?? []),
        { Tipo: a.Tipo, Motivo: a.Motivo, Talla: Number(a.Talla), DescripcionTalla: a.DescripcionTalla, Peso: Number(a.Peso), UM: a.UM,
          NumeroTermo: a.NumeroTermo, ClaseCola: a.ClaseCola, DescripcionClaseCola: a.DescripcionClaseCola,
          NombreDestino: a.NombreDestino }]);
    }

    // Rendimiento sobre lo TRABAJADO: lo bajado al piso no se trabajó en este lote (se retoma en el
    // del día siguiente), y el descarte sí, así que se queda dentro como merma. Ver lib/destajoPiso.ts.
    //
    // Lote ENTERO (C20 → cola): lo pesado es CABEZA, no producto, así que su rendimiento es el de cola
    // (Cola ÷ trabajado) y el total Cabeza + Cola va aparte como cuadre. `Salida` es lo que cuenta
    // para el rendimiento total del reporte: la cola en un entero, lo procesado en los demás.
    //
    // Un entero SIN cola registrada (todos los de antes del 21 oct 2026) no tiene rendimiento que
    // medir: va como SinCola y queda fuera del rendimiento total —  ni su salida ni su trabajado—  en
    // vez de entrar con 0 % y hundir el promedio de cualquier rango histórico.
    const lotesFmt = numerizar(porLote, ["PesoIngreso", "Procesado", "NumTransacciones", "Bajado", "Descarte", "Cola"])
      .map(l => {
        const entero = esEntero(l.Clase);
        const sinCola = entero && !(l.Cola > 0);
        const base = { ...l,
          Ajustes: ajustesDe.get(`${l.Lote}|${l.Clase}`) ?? [],
          Recibido: recibidoDe.get(`${l.Lote}|${l.Clase}`) ?? [],
          Horario: horarioDe.get(`${l.Lote}|${l.Clase}`) ?? null,
          Pendiente: l.PesoIngreso - l.Bajado - l.Descarte - l.Procesado,
          EsEntero: entero, SinCola: sinCola,
          Salida: sinCola ? 0 : entero ? l.Cola : l.Procesado,
          TrabajadoRend: sinCola ? 0 : l.PesoIngreso - l.Bajado };
        if (!entero) return { ...base, Rendimiento: rendimientoLote(l.PesoIngreso, l.Bajado, l.Procesado) };
        const e = rendimientosEntero(l.PesoIngreso, l.Bajado, l.Procesado, l.Cola, l.Descarte);
        return { ...base, ...e, Rendimiento: e.RendimientoCola };
      });
    const detalleFmt = numerizar(porLoteTalla, ["Talla", "Procesado", "NumPesajes"]);
    const tallaFmt = numerizar(porTalla, ["Talla", "Procesado", "NumPesajes"]);
    const termoFmt = numerizar(porTermo, ["TermoId", "Talla", "Proceso", "Procesado", "Pesadas", "TomadoTratamiento"]);
    const personaFmt = numerizar(porPersona, ["Talla", "Kilos"]);

    const totales = lotesFmt.reduce((acc, l) => ({
      PesoIngreso: acc.PesoIngreso + l.PesoIngreso,
      Procesado: acc.Procesado + l.Procesado,
      Bajado: acc.Bajado + l.Bajado,
      Descarte: acc.Descarte + l.Descarte,
      Cola: acc.Cola + l.Cola,
      Salida: acc.Salida + l.Salida,
      TrabajadoRend: acc.TrabajadoRend + l.TrabajadoRend,
    }), { PesoIngreso: 0, Procesado: 0, Bajado: 0, Descarte: 0, Cola: 0, Salida: 0, TrabajadoRend: 0 });

    res.json({
      desde, hasta,
      porLote: lotesFmt,
      porLoteTalla: detalleFmt,
      porTalla: tallaFmt,
      porTermo: termoFmt,
      porTermoCola: numerizar(termosCola, ["MovimientoId", "Talla", "Procesado"]),
      porTermoBajado: numerizar(termosBajado, ["MovimientoId", "Talla", "Procesado"]),
      porPersona: personaFmt,
      pausasNoPaga,
      fincasConLotes,
      personalDia: numerizar(personalDia, ["Personas"]),
      totales: { ...totales, Pendiente: totales.PesoIngreso - totales.Bajado - totales.Descarte - totales.Procesado,
                 Rendimiento: totales.TrabajadoRend > 0 ? totales.Salida / totales.TrabajadoRend * 100 : 0 },
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/reportes/destajo-historico?desde&hasta — Análisis histórico de Destajo (24 dic 2026): días
// cerrados, por día × área × persona × producto, ya calculados (lib/historicoDestajo.ts). Máx. 62 días.
router.get("/destajo-historico", requireAuth, requirePerm("destajo", "ver"), async (req: Request, res: Response) => {
  try {
    const fecha = /^\d{4}-\d{2}-\d{2}$/;
    const desde = String(req.query.desde ?? ""), hasta = String(req.query.hasta ?? "");
    if (!fecha.test(desde) || !fecha.test(hasta)) return res.status(400).json({ error: "Fechas inválidas" });
    if (desde > hasta) return res.status(400).json({ error: "La fecha inicial es posterior a la final" });
    if ((Date.parse(hasta) - Date.parse(desde)) / 86400000 > 62) return res.status(400).json({ error: "Elija a lo sumo 62 días" });
    res.json(await historicoDestajo(prisma, desde, hasta, tienePermiso(req as AuthRequest, "mesas", "reporte")));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/reportes/ranking-produccion?fecha=YYYY-MM-DD
// Endpoint chico y aparte del reporte completo (/produccion) para la pantalla de pared de ranking:
// esa pantalla hace polling cada 3 min (30 s si falló) con una cuenta kiosco que solo tiene este permiso, no
// "destajo:ver" completo, y no necesita porLote/porTermo/porTalla — solo el desglose del día por
// persona, ya agregado en SQL. El Área de cada pesada se resuelve igual que en porPersona (la
// Transferencia vigente al momento de esa pesada), pero acá se calcula una sola vez por fila en la
// subconsulta derivada y se agrega afuera con SUM(CASE...) — así no se repite el correlacionado dos
// veces por fila como pasaría metiéndolo directo en cada CASE.
//
// DiasIngreso (días desde la PRIMERA alta hasta la fecha consultada) separa a los aprendices en la
// pantalla. Es la más antigua entre Empleados.FechaIngreso y Altas.FechaAlta: en un reingreso RRHH
// suele sobrescribir FechaIngreso con la fecha del recontrato (HER0007: alta 2026-06-11, reingreso
// 2026-09-29 con FechaIngreso = 2026-09-29), y con solo esa columna salía como aprendiz alguien con
// experiencia. El MIN de Altas es una búsqueda por índice (Codigo) por persona, no por pesada.
//
// Resultado en memoria por fecha: la pantalla de pared (y cualquier otra que se encienda) pregunta
// lo mismo cada pocos minutos, y un retraso de hasta un minuto en el ranking no lo nota nadie. Las
// peticiones simultáneas comparten la misma consulta en vuelo.
const CACHE_RANKING_MS = 60_000;
const cacheRanking = new Map<string, { en: number; datos?: any; vuelo?: Promise<any> }>();

async function consultarRanking(fecha: string) {
    const ranking: any[] = await prisma.$queryRawUnsafe(`
      SELECT IdEmpleado, Nombre,
             SUM(CASE WHEN Area = 'DESCABEZADO' THEN Kilos ELSE 0 END) AS KilosDescabezado,
             SUM(CASE WHEN Area = 'PELADO Y DEVENADO' THEN Kilos ELSE 0 END) AS KilosPelado,
             SUM(CASE WHEN Area = 'PELADO Y PINCHADO' THEN Kilos ELSE 0 END) AS KilosPinchado,
             SUM(CASE WHEN Area = 'REPROCESO DESCOLADO' THEN Kilos ELSE 0 END) AS KilosReprocesoDescolado,
             SUM(CASE WHEN Area = 'REPROCESO CORTE' THEN Kilos ELSE 0 END) AS KilosReprocesoCorte,
             SUM(Kilos) AS KilosTotal,
             DATEDIFF(?, NULLIF(LEAST(
               CASE WHEN MAX(FechaIngreso) > '1900-01-01' THEN MAX(FechaIngreso) ELSE CAST('9999-12-31' AS DATE) END,
               COALESCE((SELECT MIN(al.FechaAlta) FROM Altas al WHERE al.Codigo = t.IdEmpleado), CAST('9999-12-31' AS DATE))
             ), CAST('9999-12-31' AS DATE))) AS DiasIngreso
      FROM (
        SELECT e.Codigo AS IdEmpleado,
               CONCAT_WS(' ', e.PrimerNombre, e.SegundoNombre, e.PrimerApellido, e.SegundoApellido) AS Nombre,
               e.FechaIngreso,
               pd.Peso AS Kilos,
               (SELECT a.Nombre FROM Transferencias tr
                JOIN Areas a ON tr.CodigoArea = a.Codigo
                WHERE tr.Codigo = pd.Codigo
                  AND tr.FechaHora <= pd.FechaHora
                  AND (tr.FechaSalida IS NULL OR tr.FechaSalida >= pd.FechaHora)
                ORDER BY tr.FechaHora DESC LIMIT 1) AS Area
        FROM PesajeDetalle pd
        JOIN Empleados e ON pd.Codigo = e.Codigo
        WHERE pd.FechaHora >= ? AND pd.FechaHora < DATE_ADD(?, INTERVAL 1 DAY)
      ) t
      GROUP BY IdEmpleado
      ORDER BY KilosTotal DESC
    `, fecha, fecha, fecha);

    // DiasIngreso queda null (no 0) para quien no tiene fecha de ingreso cargada ('0000-00-00'): sin
    // dato no se le puede llamar aprendiz, y numerizar lo volvería 0 = "ingresó hoy".
    return { fecha, ranking: numerizar(ranking, ["KilosDescabezado", "KilosPelado", "KilosPinchado", "KilosReprocesoDescolado", "KilosReprocesoCorte", "KilosTotal"]) };
}

router.get("/ranking-produccion", requireAuth, requirePerm("kiosco_ranking", "ver"), async (req: Request, res: Response) => {
  try {
    const fecha = (req.query.fecha as string) || hoyGT();
    let hit = cacheRanking.get(fecha);
    if (hit?.datos && Date.now() - hit.en < CACHE_RANKING_MS) { res.json(hit.datos); return; }
    if (!hit?.vuelo) {
      const vuelo = consultarRanking(fecha);
      hit = { en: hit?.en ?? 0, datos: hit?.datos, vuelo };
      cacheRanking.set(fecha, hit);
      vuelo.then(datos => cacheRanking.set(fecha, { en: Date.now(), datos }), () => cacheRanking.delete(fecha));
    }
    res.json(await hit.vuelo);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
