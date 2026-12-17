import { Router, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { Prisma } from "@prisma/client";
import prisma from "../lib/prisma.ts";
import { requireAuth, requirePerm } from "../middleware/auth.ts";
import { hoyGT } from "../lib/dateGT.ts";
import { sqlAjustesLote } from "../lib/destajoPiso.ts";
import { posicionDe } from "../lib/empanizado.ts";

const router = Router();

// Familia (Clase.Familia, FK real a la tabla Familia — no una convención de texto) que le corresponde
// a cada área de destajo: D = CULTIVO COLA (Descabezado), E = CULTIVO PELADO (Pelado y Devenado y
// Pelado y Pinchado). Confirmado contra datos reales: sin este chequeo, ~9.6% de los pesajes en
// Descabezado y ~1.1% en Pelado y Devenado quedaban contra la transacción de la otra área (Producto
// distinto al que físicamente se estaba trabajando).
//
// DT (PELADO Y PINCHADO) se agregó en ago 2026: los pinchos (E63/E64/E65) se empezaron a trabajar sin
// estar en ningún plan y la gente que los pesa se transfiere a DT, no a DS. Comparte Familia E con DS
// porque es el mismo Producto pelado; lo que cambia es el área física, y por eso lleva su propia
// columna en el reporte y su propio ranking (ver AREAS_DESTAJO en frontend/src/utils/destajo.js).
//
// RD (REPROCESO DESCOLADO) y RC (REPROCESO CORTE) se agregaron el 27 ago 2026, las dos con Familia E:
// reprocesan Producto ya pelado. El caso que las destrabó es literal — ese día había dos
// transacciones abiertas de ClaseOrigen E40 (P&D T-ON) hacia ClasePT E41 (P&D T-OFF), que es
// exactamente "descolar", con 7 personas transferidas a RD sin poder pesar ninguna. Si algún día se
// reprocesa un Producto de Familia D (colas) en estas áreas, el mapa lo va a rechazar: admite una
// sola Familia por área y habría que decidir si se abre o si el reproceso de colas lleva área propia.
//
// Familia P (las clases con "*", ej. P34 → P14 "CULTIVO PELADO P&D T-OFF *") es el mismo Producto
// pelado con otra certificación: se agregó el 1 oct 2026 porque bloqueaba el pesaje en DS. Por eso
// cada área admite una lista de Familias.
//
// Familia R ("CULTIVO PELADO *") entró el 6 oct 2026 con R52 (CULTIVO PELADO BFT-ON *), que se pela
// en DS a partir de P34; va junto a E y P en todas las áreas de pelado.
const FAMILIAS_ESPERADAS_POR_AREA: Record<string, string[]> = {
  DS: ["E", "P", "R"], DU: ["D"], DT: ["E", "P", "R"], RD: ["E", "P", "R"], RC: ["E", "P", "R"],
};

// Clases sueltas que un área admite aunque su Familia no esté en la lista de arriba. Se abre la
// Clase y no la Familia para no dejar pesar en pelado cualquier transacción de cabeza (C20, C26…).
// C67 (CULTIVO CABEZA ENTERO BF, Familia C) entró el 17 dic 2026: se trabaja a destajo en Pelado
// y Devenado a partir de C20.
const CLASES_EXTRA_POR_AREA: Record<string, string[]> = {
  DS: ["C67"],
};

// Las únicas áreas donde se pesa a destajo — se derivan del mapa de arriba para no tener dos listas
// que se puedan desincronizar.
const AREAS_DESTAJO = Object.keys(FAMILIAS_ESPERADAS_POR_AREA);

function getOperador(req: Request): string {
  try {
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer ")) return "Sistema";
    const payload: any = jwt.verify(header.slice(7), process.env.JWT_SECRET!);
    return payload.nombre ?? payload.username ?? "Sistema";
  } catch {
    return "Sistema";
  }
}

// El número de termo es TEXTO libre (decisión del usuario, 16 nov 2026): puede llevar letras. Lo que
// no puede llevar es un carnet: el escáner metía ahí el código del empleado (MON0010) o lo pegaba al
// termo (400RAM0042), y cada uno creaba un termo nuevo que, ya corregida la pesada, quedaba vacío en
// los reportes con 0.00 kg. Se rechaza solo si el texto ES o TERMINA en el código de un empleado que
// existe; el punto final del teclado (357.) y los espacios se quitan solos.
async function normalizarTermo(valor: unknown): Promise<{ numero: string } | { error: string }> {
  const crudo = String(valor ?? "").trim();
  const numero = crudo.replace(/\.+$/, "").trim();
  if (!numero) return { error: "El número de termo es requerido" };
  if (numero.length > 20) return { error: `"${crudo}" es demasiado largo para un número de termo` };
  const carnet = numero.match(/[A-Za-z]{3}\d{4}$/)?.[0];
  if (carnet) {
    const emp: any[] = await prisma.$queryRaw`SELECT Codigo FROM Empleados WHERE Codigo = ${carnet.toUpperCase()} LIMIT 1`;
    if (emp.length) {
      return { error: `"${crudo}" trae el carnet ${emp[0].Codigo}: se escaneó el carnet en el campo del termo. Escriba solo el número del termo.` };
    }
  }
  return { numero };
}

// Un termo que se quedó sin pesadas (se corrigió o se borró la que lo creó) ya no existe en la
// planta: se borra para que no salga con 0.00 kg en los reportes. Solo PesajeDetalle apunta a Termos
// por llave; el piso lo nombra por número, así que también se revisa que nada en el piso lo mencione.
async function borrarTermoSiQuedoVacio(tx: any, termoId: number) {
  await tx.$executeRaw`
    DELETE t FROM Termos t
     WHERE t.TermoId = ${termoId}
       AND NOT EXISTS (SELECT 1 FROM PesajeDetalle pd WHERE pd.TermoId = t.TermoId)
       AND NOT EXISTS (SELECT 1 FROM MovimientoPiso m WHERE m.TransaccionId = t.TransaccionId AND m.NumeroTermo = t.NumeroTermo)`;
}

async function resolverTermo(tx: any, transaccionId: number, numeroTermo: string) {
  let termos: any[] = await tx.$queryRaw`
    SELECT TermoId FROM Termos WHERE TransaccionId = ${transaccionId} AND NumeroTermo = ${numeroTermo} LIMIT 1
  `;
  if (!termos.length) {
    try {
      await tx.$executeRaw`
        INSERT INTO Termos (TransaccionId, NumeroTermo, Capacidad) VALUES (${transaccionId}, ${numeroTermo}, 175) -- 175 desde el 28 nov 2026 (antes 150)
      `;
    } catch (err: any) {
      if (!err.message?.includes("Duplicate")) throw err; // creado en paralelo por otra estación justo ahora — se recupera abajo
    }
    termos = await tx.$queryRaw`
      SELECT TermoId FROM Termos WHERE TransaccionId = ${transaccionId} AND NumeroTermo = ${numeroTermo} LIMIT 1
    `;
  }
  return termos[0].TermoId;
}

// Un termo que Tratamiento ya se llevó (lib/tratamiento.ts, tomarTermoDePelado) queda cerrado para
// Pelado: sus kilos ya están en una hoja de Tratamiento, así que no se pesa más en él ni se corrigen
// o borran sus pesadas. Se llama con la transacción ya bloqueada (FOR UPDATE), que es la misma fila
// que bloquea Tratamiento al tomarlo: o gana la pesada o gana la toma, nunca las dos a medias.
export async function termoEnTratamiento(tx: any, transaccionId: number, numeroTermo: string) {
  const rows: any[] = await tx.$queryRawUnsafe(`
    SELECT DATE_FORMAT(p.FechaHora, '%H:%i') AS Hora, c.HojaDestinoId AS HojaId
      FROM MovimientoPiso p
      LEFT JOIN MovimientoPiso c ON c.Tipo = 'CONSUMO' AND c.TransaccionId = p.TransaccionId AND c.NumeroTermo = p.NumeroTermo
     WHERE p.Tipo = 'PROCESADO' AND p.TransaccionId = ? AND p.NumeroTermo = ? LIMIT 1`, transaccionId, numeroTermo);
  if (!rows.length) return null;
  const r = rows[0];
  return {
    status: 400,
    error: `Tratamiento tomó el termo ${numeroTermo} a las ${r.Hora}${r.HojaId ? ` (hoja #${r.HojaId})` : ""}: ` +
           `ya no se puede pesar ni corregir en él. Use otro termo.`,
  };
}

// Bloquea la fila de la transacción (FOR UPDATE) y revalida su Estado dentro de la transacción de BD —
// esto serializa contra un DELETE concurrente de la misma transacción (ver transaccionesProduccion.ts)
// y evita leer un Estado que cambió justo después de leerlo afuera.
async function bloquearTransaccionAbierta(tx: any, transaccionId: number) {
  const trans: any[] = await tx.$queryRaw`
    SELECT Lote, ClaseOrigen, ClasePT, Estado FROM TransaccionesProduccion WHERE TransaccionId = ${transaccionId} LIMIT 1 FOR UPDATE
  `;
  if (!trans.length) return { error: "Transacción no encontrada", status: 404 };
  if (trans[0].Estado !== "Abierta") return { error: "La transacción está cerrada", status: 400 };
  return { trans: trans[0] };
}

// Bloquea la fila del lote (FOR UPDATE) y calcula cuánta materia prima sigue disponible — al estar dentro
// de la misma transacción de BD que el INSERT/UPDATE de PesajeDetalle, dos pesadas concurrentes contra el
// mismo lote ya no pueden leer el mismo "disponible" y juntas exceder el 100% del peso de ingreso.
// `lote` (texto) puede repetirse entre Clases del mismo Piscina+Ciclo+Fecha — `claseOrigen` es obligatorio
// para identificar la fila real de Lotes (llave compuesta Lote+Clase).
async function verificarDisponibilidad(tx: any, lote: string, claseOrigen: string, pesoNuevo: number, excluirPesajeId?: number) {
  // Lo bajado al piso y el descarte ya salieron de la mesa: no se pueden pesar (lib/destajoPiso.ts).
  const lotes: any[] = await tx.$queryRawUnsafe(
    `SELECT l.PesoIngreso, l.UM, ${sqlAjustesLote("l")} FROM Lotes l WHERE l.Lote = ? AND l.Clase = ? LIMIT 1 FOR UPDATE`,
    lote, claseOrigen);
  if (!lotes.length) return { ok: false, error: "Lote no encontrado", status: 404 };
  const { PesoIngreso, UM } = lotes[0];
  const fueraDeMesa = Number(lotes[0].Bajado) + Number(lotes[0].Descarte);
  const procesado: any[] = await tx.$queryRaw`
    SELECT COALESCE(SUM(pd.Peso), 0) AS Procesado
    FROM PesajeDetalle pd
    JOIN TransaccionesProduccion tp ON pd.TransaccionId = tp.TransaccionId
    WHERE tp.Lote = ${lote} AND tp.ClaseOrigen = ${claseOrigen} ${excluirPesajeId ? Prisma.sql`AND pd.PesajeId != ${excluirPesajeId}` : Prisma.empty}
  `;
  const procesadoActual = Number(procesado[0].Procesado);
  const disponible = Number(PesoIngreso) - fueraDeMesa - procesadoActual;
  if (pesoNuevo > disponible) {
    return {
      ok: false, status: 400,
      error: `No hay suficiente materia prima en el lote. Disponible: ${disponible.toFixed(2)} ${UM}, intentando agregar ${pesoNuevo.toFixed(2)} ${UM}`,
    };
  }
  return { ok: true, disponible, pesoIngreso: Number(PesoIngreso), procesadoActual, UM };
}

function formatear(rows: any[]) {
  return rows.map(r => ({ ...r, PesajeId: Number(r.PesajeId), TransaccionId: Number(r.TransaccionId), TermoId: Number(r.TermoId), Peso: Number(r.Peso) }));
}

const SELECT_PESAJE = `
  SELECT pd.PesajeId, pd.TransaccionId, pd.TermoId, t.NumeroTermo, pd.Codigo,
         CONCAT_WS(' ', e.PrimerNombre, e.SegundoNombre, e.PrimerApellido, e.SegundoApellido) AS NombreCompleto,
         pd.Peso, pd.UM, pd.FechaHora, pd.RegistradoPor
  FROM PesajeDetalle pd
  JOIN Empleados e ON pd.Codigo = e.Codigo
  JOIN Termos t ON pd.TermoId = t.TermoId
`;

// GET /api/pesaje?transaccion=ID
router.get("/", requireAuth, requirePerm("destajo", "ver"), async (req: Request, res: Response) => {
  try {
    const transaccionId = req.query.transaccion ? Number(req.query.transaccion) : undefined;
    if (!transaccionId) { res.status(400).json({ error: "transaccion es requerido" }); return; }
    const rows: any[] = await prisma.$queryRawUnsafe(
      `${SELECT_PESAJE} WHERE pd.TransaccionId = ? ORDER BY pd.PesajeId DESC`, transaccionId
    );
    res.json(formatear(rows));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/pesaje/mi-dia/:codigo — consulta de la pantalla de planta: lo que UNA persona lleva
// procesado HOY. Es la misma consulta `porPersona` del reporte (routes/reportes.ts) acotada a un
// empleado y al día de Guatemala, con los mismos dos subselects contra Transferencias para resolver
// el Área y la hora de entrada al área vigentes al momento de cada pesada.
//
// Devuelve las pesadas crudas: las libras y el Lb/Hora los calcula el frontend con utils/destajo.js,
// el mismo módulo que usa el Reporte de Producción — así el número que ve el operario en la pantalla
// y el que ve administración en el reporte no pueden separarse.
//
// La hora viaja ya formateada como texto (DATE_FORMAT) porque las columnas DATETIME guardan hora
// local de Guatemala y Prisma las devuelve como Date en UTC: formatearlas en el navegador correría
// la hora 6 horas. FechaHora sí va cruda, pero solo se usa para restas entre pesadas, donde el
// corrimiento se cancela.
router.get("/mi-dia/:codigo", requireAuth, requirePerm("kiosco_destajo", "ver"), async (req: Request, res: Response) => {
  try {
    const codigo = String(req.params.codigo || "").trim().toUpperCase();
    if (!codigo) { res.status(400).json({ error: "Código requerido" }); return; }
    const hoy = hoyGT();

    const empleados: any[] = await prisma.$queryRaw`
      SELECT Codigo, CONCAT_WS(' ', PrimerNombre, SegundoNombre, PrimerApellido, SegundoApellido) AS Nombre, Estado
      FROM Empleados WHERE Codigo = ${codigo} LIMIT 1
    `;
    if (!empleados.length) { res.status(404).json({ error: "Carnet no reconocido" }); return; }
    if (empleados[0].Estado !== "Activo") { res.status(400).json({ error: "El empleado no está activo" }); return; }

    // Área donde está parada la persona ahora mismo (su transferencia abierta). Sirve para el
    // encabezado y para distinguir "todavía no has pesado hoy" de "tu área no trabaja por destajo".
    const areaActual: any[] = await prisma.$queryRaw`
      SELECT t.CodigoArea, a.Nombre AS NombreArea,
             DATE_FORMAT(t.FechaHora, '%H:%i') AS HoraEntradaArea,
             DATE(t.FechaHora) = ${hoy} AS EntradaEsDeHoy
      FROM Transferencias t
      JOIN Areas a ON t.CodigoArea = a.Codigo
      WHERE t.Codigo = ${codigo} AND t.FechaSalida IS NULL
      ORDER BY t.FechaHora DESC LIMIT 1
    `;

    const pesadas: any[] = await prisma.$queryRaw`
      SELECT pd.FechaHora, DATE_FORMAT(pd.FechaHora, '%H:%i') AS Hora,
             t.NumeroTermo, tp.Lote, tp.ClasePT, cl.Descripcion AS Producto,
             tp.Talla, ta.Descripcion AS DescripcionTalla, pd.Peso AS Kilos,
             (SELECT a.Nombre FROM Transferencias tr
              JOIN Areas a ON tr.CodigoArea = a.Codigo
              WHERE tr.Codigo = pd.Codigo
                AND tr.FechaHora <= pd.FechaHora
                AND (tr.FechaSalida IS NULL OR tr.FechaSalida >= pd.FechaHora)
              ORDER BY tr.FechaHora DESC LIMIT 1) AS Area,
             (SELECT tr.FechaHora FROM Transferencias tr
              WHERE tr.Codigo = pd.Codigo
                AND tr.FechaHora <= pd.FechaHora
                AND (tr.FechaSalida IS NULL OR tr.FechaSalida >= pd.FechaHora)
              ORDER BY tr.FechaHora DESC LIMIT 1) AS EntradaArea
      FROM PesajeDetalle pd
      JOIN Termos t ON pd.TermoId = t.TermoId
      JOIN TransaccionesProduccion tp ON pd.TransaccionId = tp.TransaccionId
      JOIN Clase cl ON tp.ClasePT = cl.Clase
      JOIN Tallas ta ON tp.Talla = ta.Codigo
      WHERE pd.Codigo = ${codigo}
        AND pd.FechaHora >= ${hoy} AND pd.FechaHora < DATE_ADD(${hoy}, INTERVAL 1 DAY)
      ORDER BY pd.FechaHora ASC
    `;

    // Puesto del día. Se resuelve aquí y no en el navegador a propósito: la pantalla está en planta
    // y solo debe recibir la posición de quien escaneó, nunca la tabla con la producción de los demás.
    // Basta con sumar Peso sin filtrar por área — solo se puede pesar estando en DS o DU (ver el POST).
    const ranking: any[] = await prisma.$queryRaw`
      SELECT Codigo, SUM(Peso) AS Kilos FROM PesajeDetalle
      WHERE FechaHora >= ${hoy} AND FechaHora < DATE_ADD(${hoy}, INTERVAL 1 DAY)
      GROUP BY Codigo ORDER BY Kilos DESC
    `;
    const indice = ranking.findIndex(r => r.Codigo === codigo);

    const ayer: any[] = await prisma.$queryRaw`
      SELECT COALESCE(SUM(Peso), 0) AS Kilos FROM PesajeDetalle
      WHERE Codigo = ${codigo}
        AND FechaHora >= DATE_SUB(${hoy}, INTERVAL 1 DAY) AND FechaHora < ${hoy}
    `;

    // Bandejas de Empanizado (24 nov 2026): se pesan en la báscula con el carnet de quien armó cada
    // una (Pesada, Modo EMPANIZADO). Mismo criterio que el reporte de pago de Empanizado
    // (lib/empanizado.ts reporteProduccion): no anuladas y por jornada (FechaProduccion), no por la
    // hora de la pesada — así lo que ve la persona aquí cuadra con lo que se le paga.
    const bandejas: any[] = await prisma.$queryRaw`
      SELECT DATE_FORMAT(p.CreadoEn, '%H:%i') AS Hora, p.ClaseSalida, cl.Descripcion AS Producto,
             p.Talla, ta.Descripcion AS DescripcionTalla, p.PesoNetoG, p.Resultado
        FROM Pesada p
        LEFT JOIN Clase cl ON cl.Clase = p.ClaseSalida
        LEFT JOIN Tallas ta ON ta.Codigo = p.Talla
       WHERE p.PersonaCodigo = ${codigo} AND p.Modo = 'EMPANIZADO' AND p.Anulada = 0 AND p.FechaProduccion = ${hoy}
       ORDER BY p.CreadoEn ASC, p.PesadaId ASC
    `;
    const [bandejasAyer]: any[] = await prisma.$queryRaw`
      SELECT COUNT(*) AS n FROM Pesada
       WHERE PersonaCodigo = ${codigo} AND Modo = 'EMPANIZADO' AND Anulada = 0
         AND FechaProduccion = DATE_SUB(${hoy}, INTERVAL 1 DAY)
    `;
    // Puesto del día en Empanizado, por número de bandejas (no por peso: es lo que la persona cuenta
    // y ve en la báscula). Con bandejas los empates son comunes, así que el puesto es 1 + cuántos
    // llevan MÁS: quienes empatan comparten puesto, en vez de que el orden lo decida la base.
    // Igual que en destajo, solo viaja la posición de quien escaneó, nunca la tabla de los demás.
    let puestoEmpanizado: { Puesto: number; DeCuantos: number } | null = null;
    if (bandejas.length) {
      const [r]: any[] = await prisma.$queryRaw`
        SELECT COUNT(*) AS DeCuantos, COALESCE(SUM(n > ${bandejas.length}), 0) AS Arriba
          FROM (SELECT PersonaCodigo, COUNT(*) AS n FROM Pesada
                 WHERE Modo = 'EMPANIZADO' AND Anulada = 0 AND FechaProduccion = ${hoy} AND PersonaCodigo IS NOT NULL
                 GROUP BY PersonaCodigo) t
      `;
      puestoEmpanizado = { Puesto: Number(r.Arriba) + 1, DeCuantos: Number(r.DeCuantos) };
    }

    // Mesa y posición de Empanizado vigentes hoy: dice que la persona es de Empanizado aunque todavía
    // no tenga bandejas (si no, la pantalla le diría "tu área no trabaja por destajo").
    const posicion = await posicionDe(prisma, codigo, hoy);

    const area = areaActual[0];
    res.json({
      fecha: hoy,
      empleado: {
        Codigo: empleados[0].Codigo,
        Nombre: empleados[0].Nombre,
        Area: area?.NombreArea ?? null,
        CodigoArea: area?.CodigoArea ?? null,
        EsAreaDestajo: area ? AREAS_DESTAJO.includes(area.CodigoArea) : false,
        // La entrada al área solo se muestra si es de hoy: Transferencias puede quedar abierta varios
        // días y una hora de anteayer confundiría más de lo que informa (mismo criterio que Lb/Hora).
        // La comparación se hace en SQL a propósito — DATE() vuelve como Date de JS y compararla
        // contra el texto "YYYY-MM-DD" en Node exige un formateo que es fácil equivocar.
        HoraEntradaArea: area && Number(area.EntradaEsDeHoy) === 1 ? area.HoraEntradaArea : null,
        EsEmpanizado: posicion != null || bandejas.length > 0,
        PosicionEmpanizado: posicion,
      },
      bandejas: bandejas.map(b => ({
        Hora: b.Hora, Producto: b.Producto ?? b.ClaseSalida, DescripcionTalla: b.DescripcionTalla,
        Kilos: Number(b.PesoNetoG) / 1000, Resultado: b.Resultado,
      })),
      // IdEmpleado/Nombre en cada fila porque utils/destajo.js agrupa por persona (viene del reporte,
      // donde las filas son de muchas personas a la vez).
      pesadas: pesadas.map(p => ({
        ...p,
        IdEmpleado: empleados[0].Codigo,
        Nombre: empleados[0].Nombre,
        Talla: Number(p.Talla),
        Kilos: Number(p.Kilos),
      })),
      puesto: indice >= 0 ? { Puesto: indice + 1, DeCuantos: ranking.length } : null,
      puestoEmpanizado,
      ayer: { Kilos: Number(ayer[0].Kilos), Bandejas: Number(bandejasAyer.n) },
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/pesaje  { TransaccionId, NumeroTermo, Codigo, Peso }
// El termo no se elige de una lista generada por el sistema: el operador escribe el número de termo
// que tiene físicamente enfrente. Si ese número no existe aún para esta transacción, se crea solo.
router.post("/", requireAuth, requirePerm("destajo", "crear"), async (req: Request, res: Response) => {
  try {
    const { TransaccionId, NumeroTermo, Codigo, Peso } = req.body;
    if (!TransaccionId || !NumeroTermo || !Codigo || Peso == null) {
      res.status(400).json({ error: "Transacción, Número de Termo, Código de empleado y Peso son requeridos" });
      return;
    }
    const termo = await normalizarTermo(NumeroTermo);
    if ("error" in termo) { res.status(400).json({ error: termo.error }); return; }
    const numeroTermo = termo.numero;

    const empleados: any[] = await prisma.$queryRaw`
      SELECT Codigo, CONCAT_WS(' ', PrimerNombre, SegundoNombre, PrimerApellido, SegundoApellido) AS NombreCompleto, Estado
      FROM Empleados WHERE Codigo = ${Codigo} LIMIT 1
    `;
    if (!empleados.length) { res.status(404).json({ error: "Empleado no encontrado" }); return; }
    if (empleados[0].Estado !== "Activo") { res.status(400).json({ error: "Empleado no está activo" }); return; }

    // Solo puede pesar si su transferencia abierta más reciente lo ubica en un área de destajo
    const areaActual: any[] = await prisma.$queryRaw`
      SELECT t.CodigoArea, a.Nombre AS NombreArea FROM Transferencias t
      JOIN Areas a ON t.CodigoArea = a.Codigo
      WHERE t.Codigo = ${Codigo} AND t.FechaSalida IS NULL
      ORDER BY t.FechaHora DESC LIMIT 1
    `;
    if (!areaActual.length || !AREAS_DESTAJO.includes(areaActual[0].CodigoArea)) {
      res.status(400).json({
        error: `Debe darse transferencia en un área de destajo (${AREAS_DESTAJO.join(", ")})`,
        areaActual: areaActual.length ? { Codigo: areaActual[0].CodigoArea, Nombre: areaActual[0].NombreArea } : null,
      });
      return;
    }

    const operador = getOperador(req);

    const resultado = await prisma.$transaction(async (tx) => {
      const bloqueo = await bloquearTransaccionAbierta(tx, Number(TransaccionId));
      if ("error" in bloqueo) return bloqueo;

      // La transacción debe ser del Producto que corresponde al área donde está físicamente la persona
      // (Descabezado no puede pesar Pelado y viceversa, aunque ambas sean áreas de destajo válidas).
      const familiasEsperadas = FAMILIAS_ESPERADAS_POR_AREA[areaActual[0].CodigoArea];
      if (familiasEsperadas) {
        const clase: any[] = await tx.$queryRaw`SELECT Familia, Descripcion FROM Clase WHERE Clase = ${bloqueo.trans.ClasePT} LIMIT 1`;
        const claseExtra = (CLASES_EXTRA_POR_AREA[areaActual[0].CodigoArea] ?? []).includes(String(bloqueo.trans.ClasePT));
        if (clase.length && !familiasEsperadas.includes(clase[0].Familia) && !claseExtra) {
          return {
            error: `Esta transacción es de ${clase[0].Descripcion} — no corresponde al área ${areaActual[0].NombreArea}`,
            status: 400,
          };
        }
      }

      const enTrat = await termoEnTratamiento(tx, Number(TransaccionId), numeroTermo);
      if (enTrat) return enTrat;

      const disponibilidad = await verificarDisponibilidad(tx, bloqueo.trans.Lote, bloqueo.trans.ClaseOrigen, Number(Peso));
      if (!disponibilidad.ok) return disponibilidad;

      const termoId = await resolverTermo(tx, Number(TransaccionId), numeroTermo);

      await tx.$executeRaw`
        INSERT INTO PesajeDetalle (TransaccionId, TermoId, Codigo, Peso, RegistradoPor)
        VALUES (${Number(TransaccionId)}, ${Number(termoId)}, ${Codigo}, ${Number(Peso)}, ${operador})
      `;
      return { ok: true };
    });

    if (!("ok" in resultado) || !resultado.ok) {
      res.status((resultado as any).status || 400).json({ error: (resultado as any).error });
      return;
    }
    res.status(201).json({ ok: true, empleado: { Codigo: empleados[0].Codigo, NombreCompleto: empleados[0].NombreCompleto } });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/pesaje/:id  { Peso, NumeroTermo }  (corrección de captura — solo peso y número de termo)
router.put("/:id", requireAuth, requirePerm("destajo", "editar"), async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    const { Peso, NumeroTermo } = req.body;
    if (!NumeroTermo || Peso == null) { res.status(400).json({ error: "Número de Termo y Peso son requeridos" }); return; }
    const termo = await normalizarTermo(NumeroTermo);
    if ("error" in termo) { res.status(400).json({ error: termo.error }); return; }
    const numeroTermo = termo.numero;

    const actual: any[] = await prisma.$queryRaw`
      SELECT pd.TransaccionId, pd.TermoId, t.NumeroTermo FROM PesajeDetalle pd JOIN Termos t ON t.TermoId = pd.TermoId
       WHERE pd.PesajeId = ${id} LIMIT 1`;
    if (!actual.length) { res.status(404).json({ error: "Pesaje no encontrado" }); return; }
    const transaccionId = Number(actual[0].TransaccionId);

    const resultado = await prisma.$transaction(async (tx) => {
      const bloqueo = await bloquearTransaccionAbierta(tx, transaccionId);
      if ("error" in bloqueo) return bloqueo;

      // Ni el termo en que estaba la pesada ni al que se quiere mover pueden estar en Tratamiento.
      for (const n of new Set([String(actual[0].NumeroTermo), numeroTermo])) {
        const enTrat = await termoEnTratamiento(tx, transaccionId, n);
        if (enTrat) return enTrat;
      }

      const disponibilidad = await verificarDisponibilidad(tx, bloqueo.trans.Lote, bloqueo.trans.ClaseOrigen, Number(Peso), id);
      if (!disponibilidad.ok) return disponibilidad;

      const termoId = await resolverTermo(tx, transaccionId, numeroTermo);

      await tx.$executeRaw`UPDATE PesajeDetalle SET TermoId = ${Number(termoId)}, Peso = ${Number(Peso)} WHERE PesajeId = ${id}`;
      // La pesada se fue a otro termo: el de antes puede haber quedado vacío.
      if (Number(termoId) !== Number(actual[0].TermoId)) await borrarTermoSiQuedoVacio(tx, Number(actual[0].TermoId));
      return { ok: true };
    });

    if (!("ok" in resultado) || !resultado.ok) {
      res.status((resultado as any).status || 400).json({ error: (resultado as any).error });
      return;
    }
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/pesaje/:id  (corrección de captura)
router.delete("/:id", requireAuth, requirePerm("destajo", "eliminar"), async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    const resultado: any = await prisma.$transaction(async (tx) => {
      const filas: any[] = await tx.$queryRaw`
        SELECT pd.TransaccionId, pd.TermoId, t.NumeroTermo FROM PesajeDetalle pd JOIN Termos t ON t.TermoId = pd.TermoId
         WHERE pd.PesajeId = ${id} LIMIT 1`;
      if (!filas.length) return { ok: true };
      const p = filas[0];
      await tx.$queryRaw`SELECT TransaccionId FROM TransaccionesProduccion WHERE TransaccionId = ${Number(p.TransaccionId)} FOR UPDATE`;
      const enTrat = await termoEnTratamiento(tx, Number(p.TransaccionId), String(p.NumeroTermo));
      if (enTrat) return enTrat;
      await tx.$executeRaw`DELETE FROM PesajeDetalle WHERE PesajeId = ${id}`;
      await borrarTermoSiQuedoVacio(tx, Number(p.TermoId));
      return { ok: true };
    });
    if (!resultado.ok) { res.status(resultado.status).json({ error: resultado.error }); return; }
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
