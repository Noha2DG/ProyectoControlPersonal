import { Router, Request, Response } from "express";
import jwt from "jsonwebtoken";
import prisma from "../lib/prisma.ts";
import { nowGT, hoyInicioGT, diaSemanaDe } from "../lib/dateGT.ts";
import { requireAuth, requirePerm } from "../middleware/auth.ts";
import { aplicarCorteMedianoche, LIMITE_HORAS_JORNADA } from "../lib/corteMedianoche.ts";
import { leerMarcaje, registrarBitacora, listarBitacora } from "../lib/bitacoraMarcaje.ts";

const router = Router();

const TIPOS_VALIDOS = ["Entrada", "Salida"];
const OPERADOR_SISTEMA = "Sistema";
// Minutos tras un marcaje del kiosco en que la misma tarjeta no vuelve a marcar (18 nov 2026): había
// gente que pasaba el gafete dos veces seguidas y la segunda pasada le daba Salida al instante.
// No cuenta la Entrada que pone el corte de medianoche (Operador Sistema), que nadie escaneó.
export const MINUTOS_ENTRE_MARCAJES = 5;

function esDuplicado(err: any): boolean {
  return err?.code === "P2010" || /Duplicate entry/i.test(err?.message ?? "");
}

function getOperador(req: Request): string {
  try {
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer ")) return "Kiosco";
    const payload: any = jwt.verify(header.slice(7), process.env.JWT_SECRET!);
    return payload.nombre ?? payload.username ?? "Kiosco";
  } catch {
    return "Kiosco";
  }
}

// Una Salida corregida a mano cierra el área abierta igual que la del kiosco: sin esto la transferencia
// seguía "En curso" y la cerraba el primer escaneo del día siguiente, con horas de más (30 oct 2026).
// La que empezó después de la Salida no se toca, quedaría con duración negativa. Solo se avisa si esa
// Salida es lo último que marcó la persona; con una Entrada posterior, el área abierta es de otro turno.
export async function cerrarTransferenciaAbierta(
  codigo: string, salida: string, db: Pick<typeof prisma, "$executeRaw" | "$queryRaw"> = prisma,
): Promise<string | null> {
  await db.$executeRaw`
    UPDATE Transferencias SET FechaSalida = ${salida}
    WHERE Codigo = ${codigo} AND FechaSalida IS NULL AND FechaHora <= ${salida}
  `;
  const posterior = await db.$queryRaw`
    SELECT t.CodigoArea, DATE_FORMAT(t.FechaHora, '%d/%m/%Y %H:%i') AS Inicio
    FROM Transferencias t
    WHERE t.Codigo = ${codigo} AND t.FechaSalida IS NULL AND t.FechaHora > ${salida}
      AND NOT EXISTS (SELECT 1 FROM Movimientos m WHERE m.Codigo = ${codigo} AND m.FechaHora > ${salida})
    ORDER BY t.FechaHora DESC
    LIMIT 1
  ` as any[];
  return posterior.length
    ? `La salida quedó guardada, pero sigue abierta el área ${posterior[0].CodigoArea}, que empezó el ${posterior[0].Inicio}, después de esa salida. Corrígela en Transferencias.`
    : null;
}

// POST /api/movimientos/registrar  { Codigo }  (terminal de kiosco — sin sesión, dispositivo físico fijo)
router.post("/registrar", async (req: Request, res: Response) => {
  const { Codigo } = req.body;
  if (!Codigo) { res.status(400).json({ error: "Código requerido" }); return; }

  try {
    const empleados: any[] = await prisma.$queryRaw`
      SELECT Codigo, CONCAT_WS(' ', PrimerNombre, SegundoNombre, PrimerApellido, SegundoApellido) AS NombreCompleto, Estado
      FROM Empleados WHERE Codigo = ${Codigo} LIMIT 1
    `;
    if (!empleados.length) { res.status(404).json({ error: "Empleado no encontrado" }); return; }
    const emp = empleados[0];
    // La baja automática por faltas (lib/bajaAutomatica.ts) deja fuera a gente que sigue llegando:
    // que el kiosco le diga a dónde ir en vez de un "no está activo" que parece falla del carnet.
    if (emp.Estado !== "Activo") { res.status(400).json({ error: "Está dado de baja. Pase a Recursos Humanos." }); return; }

    // Si venía de una Entrada de un día calendario anterior (turno que cruzó
    // medianoche), primero la cierra y reabre en el día de hoy antes de decidir
    // si este marcaje es Entrada o Salida.
    await aplicarCorteMedianoche(Codigo);

    const hoyInicio = hoyInicioGT();
    const ahora     = nowGT();
    const diaSemana = diaSemanaDe(ahora);
    const operador  = getOperador(req);

    // Todo en una transacción con el renglón del empleado bloqueado (FOR UPDATE): dos pasadas casi
    // al mismo tiempo se atienden una detrás de otra, y la segunda ya ve el marcaje de la primera.
    // Sin el candado las dos leían "sin marcaje reciente" y entraban Entrada y Salida juntas.
    const r = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT Codigo FROM Empleados WHERE Codigo = ${Codigo} FOR UPDATE`;

      const recientes: any[] = await tx.$queryRaw`
        SELECT Tipo, DATE_FORMAT(FechaHora, '%H:%i') AS Hora, TIMESTAMPDIFF(SECOND, FechaHora, ${ahora}) AS Segundos
        FROM Movimientos
        WHERE Codigo = ${Codigo} AND Operador <> ${OPERADOR_SISTEMA}
          AND FechaHora > ${ahora} - INTERVAL ${MINUTOS_ENTRE_MARCAJES} MINUTE
        ORDER BY FechaHora DESC LIMIT 1
      `;
      if (recientes.length) {
        const faltan = Math.max(1, Math.ceil((MINUTOS_ENTRE_MARCAJES * 60 - Number(recientes[0].Segundos)) / 60));
        return { espera: {
          error: `Ya se escaneó a las ${recientes[0].Hora} (${recientes[0].Tipo}). Espere ${faltan} minuto${faltan === 1 ? "" : "s"} para volver a escanear.`,
          espera: true, tipoAnterior: recientes[0].Tipo, minutos: faltan,
        } };
      }

      const movimientosHoy: any[] = await tx.$queryRaw`
        SELECT Tipo, Operador FROM Movimientos
        WHERE Codigo = ${Codigo} AND FechaHora >= ${hoyInicio}
        ORDER BY FechaHora ASC
      `;

    // Si el turno venía de ayer (corte de medianoche), el primer movimiento de
    // hoy es la Entrada sintética del corte y el siguiente es la Salida real
    // que la cierra: ese par cierra el turno de ayer, no cuenta como
    // asistencia del día de hoy para el límite de 2 marcajes.
      const marcajesDeHoy =
        movimientosHoy[0]?.Operador === OPERADOR_SISTEMA && movimientosHoy[0]?.Tipo === "Entrada"
          ? movimientosHoy.slice(2)
          : movimientosHoy;

      if (marcajesDeHoy.length >= 2) return { error: "Ya tiene 2 marcajes registrados hoy" };

      const tipo: "Entrada" | "Salida" =
        movimientosHoy.length === 0 || movimientosHoy[movimientosHoy.length - 1].Tipo === "Salida"
          ? "Entrada"
          : "Salida";

      await tx.$executeRaw`
        INSERT INTO Movimientos (Codigo, NombreEmpleado, Tipo, FechaHora, DiaSemana, Operador)
        VALUES (${Codigo}, ${emp.NombreCompleto}, ${tipo}, ${ahora}, ${diaSemana}, ${operador})
      `;

      // Al marcar Salida del día, cerrar la última área abierta en Transferencias
      if (tipo === "Salida") {
        await tx.$executeRaw`
          UPDATE Transferencias SET FechaSalida = ${ahora}
          WHERE Codigo = ${Codigo} AND FechaSalida IS NULL
        `;
      }
      return { tipo };
    });

    if (r.espera) { res.status(429).json(r.espera); return; }
    if (r.error) { res.status(400).json({ error: r.error }); return; }
    const tipo = r.tipo;

    res.json({
      empleado: { Codigo: emp.Codigo, NombreCompleto: emp.NombreCompleto },
      tipo,
      diaSemana,
      hora: ahora,
      operador,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/movimientos/hoy  (terminal de kiosco — requiere sesión)
router.get("/hoy", requireAuth, async (_req: Request, res: Response) => {
  try {
    const hoyInicio = hoyInicioGT();
    const rows: any[] = await prisma.$queryRaw`
      SELECT m.id, m.Codigo,
             COALESCE(NULLIF(m.NombreEmpleado,''), NULLIF(CONCAT_WS(' ', e.PrimerNombre, e.SegundoNombre, e.PrimerApellido, e.SegundoApellido), ''), m.Codigo) AS NombreEmpleado,
             m.Tipo,
             DATE_FORMAT(m.FechaHora, '%H:%i:%s') AS Hora,
             DATE_FORMAT(m.FechaHora, '%Y-%m-%d') AS Fecha,
             m.DiaSemana, m.Operador
      FROM Movimientos m
      LEFT JOIN Empleados e ON m.Codigo = e.Codigo
      WHERE m.FechaHora >= ${hoyInicio}
      ORDER BY m.FechaHora DESC
    `;
    res.json(rows);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/movimientos/ciclos-abiertos → empleados cuyo último movimiento es Entrada y lleva
// LIMITE_HORAS_JORNADA horas o más sin Salida. El corte de medianoche los deja así a propósito
// (ver corteMedianoche.ts) para que un supervisor los revise — este endpoint es la lista de esa revisión.
router.get("/ciclos-abiertos", requireAuth, requirePerm("movimientos", "ver"), async (_req: Request, res: Response) => {
  try {
    const abiertos: any[] = await prisma.$queryRaw`
      SELECT m1.Codigo,
             COALESCE(NULLIF(m1.NombreEmpleado,''), NULLIF(CONCAT_WS(' ', e.PrimerNombre, e.SegundoNombre, e.PrimerApellido, e.SegundoApellido), ''), m1.Codigo) AS NombreEmpleado,
             DATE_FORMAT(m1.FechaHora, '%Y-%m-%d %H:%i:%s') AS FechaHora
      FROM Movimientos m1
      INNER JOIN (
        SELECT Codigo, MAX(FechaHora) AS UltimaFecha FROM Movimientos GROUP BY Codigo
      ) m2 ON m1.Codigo = m2.Codigo AND m1.FechaHora = m2.UltimaFecha
      LEFT JOIN Empleados e ON m1.Codigo = e.Codigo
      WHERE m1.Tipo = 'Entrada'
    `;
    const ahora = Date.parse(nowGT().replace(" ", "T"));
    const resultado = abiertos
      .map(r => ({
        Codigo: r.Codigo,
        NombreEmpleado: r.NombreEmpleado,
        FechaHora: r.FechaHora,
        HorasAbierto: (ahora - Date.parse(r.FechaHora.replace(" ", "T"))) / 3600000,
      }))
      .filter(r => r.HorasAbierto >= LIMITE_HORAS_JORNADA)
      .sort((a, b) => b.HorasAbierto - a.HorasAbierto);
    res.json(resultado);
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// GET /api/movimientos?fecha=YYYY-MM-DD → registros desde esa fecha en adelante
router.get("/", requireAuth, requirePerm("movimientos", "ver"), async (req: Request, res: Response) => {
  try {
    const fecha = (req.query.fecha as string) ||
      new Date().toLocaleDateString("sv-SE", { timeZone: "America/Guatemala" });
    const inicio = `${fecha} 00:00:00`;
    const rows: any[] = await prisma.$queryRaw`
      SELECT m.id, m.Codigo,
             COALESCE(NULLIF(m.NombreEmpleado,''), NULLIF(CONCAT_WS(' ', e.PrimerNombre, e.SegundoNombre, e.PrimerApellido, e.SegundoApellido), ''), m.Codigo) AS NombreEmpleado,
             m.Tipo,
             DATE_FORMAT(m.FechaHora, '%Y-%m-%dT%H:%i') AS FechaHoraInput,
             DATE_FORMAT(m.FechaHora, '%Y-%m-%d')        AS Fecha,
             DATE_FORMAT(m.FechaHora, '%H:%i:%s')        AS Hora,
             m.DiaSemana, m.Operador
      FROM Movimientos m
      LEFT JOIN Empleados e ON m.Codigo = e.Codigo
      WHERE m.FechaHora >= ${inicio}
      ORDER BY m.FechaHora ASC
    `;
    res.json(rows);
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// GET /api/movimientos/bitacora?codigo= — quién creó a mano, corrigió o borró entradas/salidas.
router.get("/bitacora", requireAuth, requirePerm("movimientos", "ver"), async (req: Request, res: Response) => {
  try {
    const codigo = req.query.codigo ? String(req.query.codigo).trim().toUpperCase() : undefined;
    res.json(await listarBitacora(prisma, "Movimientos", codigo));
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// POST /api/movimientos  { Codigo, Tipo, FechaHora }  (alta manual de admin — corrección por falta de gafete)
router.post("/", requireAuth, requirePerm("movimientos", "editar"), async (req: Request, res: Response) => {
  try {
    const { Codigo, Tipo, FechaHora } = req.body;
    if (!Codigo || !FechaHora) { res.status(400).json({ error: "Código y Fecha/Hora son requeridos" }); return; }
    if (!TIPOS_VALIDOS.includes(Tipo)) { res.status(400).json({ error: "Tipo inválido" }); return; }

    const empleados: any[] = await prisma.$queryRaw`
      SELECT Codigo, CONCAT_WS(' ', PrimerNombre, SegundoNombre, PrimerApellido, SegundoApellido) AS NombreCompleto
      FROM Empleados WHERE Codigo = ${Codigo} LIMIT 1
    `;
    if (!empleados.length) { res.status(404).json({ error: "Empleado no encontrado" }); return; }

    const fh = FechaHora.replace("T", " ") + (FechaHora.length === 16 ? ":00" : "");
    const diaSemana = diaSemanaDe(fh);
    const operador  = getOperador(req);

    // El alta y su renglón de bitácora van juntos (lib/bitacoraMarcaje.ts).
    try {
      await prisma.$transaction(async tx => {
        await tx.$executeRaw`
          INSERT INTO Movimientos (Codigo, NombreEmpleado, Tipo, FechaHora, DiaSemana, Operador)
          VALUES (${Codigo}, ${empleados[0].NombreCompleto}, ${Tipo}, ${fh}, ${diaSemana}, ${operador})
        `;
        const [{ id }]: any[] = await tx.$queryRawUnsafe(`SELECT LAST_INSERT_ID() AS id`);
        await registrarBitacora(tx, { tabla: "Movimientos", id: Number(id), accion: "CREAR", antes: null,
          despues: await leerMarcaje(tx, "Movimientos", Number(id)), usuario: operador });
      });
    } catch (err: any) {
      if (esDuplicado(err)) { res.status(400).json({ error: "Ya existe un registro idéntico para ese empleado, fecha/hora y tipo" }); return; }
      throw err;
    }
    const aviso = Tipo === "Salida" ? await cerrarTransferenciaAbierta(Codigo, fh) : null;
    res.status(201).json({ ok: true, aviso });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// PUT /api/movimientos/:id  { Codigo, FechaHora, Tipo }
router.put("/:id", requireAuth, requirePerm("movimientos", "editar"), async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    const { Codigo, FechaHora, Tipo } = req.body;
    if (!Codigo || !FechaHora) { res.status(400).json({ error: "Código y Fecha/Hora son requeridos" }); return; }
    if (!TIPOS_VALIDOS.includes(Tipo)) { res.status(400).json({ error: "Tipo inválido" }); return; }

    const empleados: any[] = await prisma.$queryRaw`
      SELECT Codigo, CONCAT_WS(' ', PrimerNombre, SegundoNombre, PrimerApellido, SegundoApellido) AS NombreCompleto
      FROM Empleados WHERE Codigo = ${Codigo} LIMIT 1
    `;
    if (!empleados.length) { res.status(404).json({ error: "Empleado no encontrado" }); return; }

    // FechaHora viene como "2026-06-17T12:08" del input datetime-local → normalizar
    const fh = FechaHora.replace("T", " ") + (FechaHora.length === 16 ? ":00" : "");
    const diaSemana = diaSemanaDe(fh);

    // La corrección conserva el Operador original (quién marcó); quién corrigió va a la bitácora,
    // con lo que había antes, en la misma transacción.
    try {
      const existe = await prisma.$transaction(async tx => {
        const antes = await leerMarcaje(tx, "Movimientos", id);
        if (!antes) return false;
        await tx.$executeRaw`
          UPDATE Movimientos
          SET Codigo = ${Codigo}, NombreEmpleado = ${empleados[0].NombreCompleto},
              Tipo = ${Tipo}, FechaHora = ${fh}, DiaSemana = ${diaSemana}
          WHERE id = ${id}
        `;
        const despues = await leerMarcaje(tx, "Movimientos", id);
        if (JSON.stringify(antes) !== JSON.stringify(despues))
          await registrarBitacora(tx, { tabla: "Movimientos", id, accion: "EDITAR", antes, despues, usuario: getOperador(req) });
        return true;
      });
      if (!existe) { res.status(404).json({ error: "El marcaje ya no existe" }); return; }
    } catch (err: any) {
      if (esDuplicado(err)) { res.status(400).json({ error: "Ya existe un registro idéntico para ese empleado, fecha/hora y tipo" }); return; }
      throw err;
    }
    const aviso = Tipo === "Salida" ? await cerrarTransferenciaAbierta(Codigo, fh) : null;
    res.json({ ok: true, aviso });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/movimientos/:id
router.delete("/:id", requireAuth, requirePerm("movimientos", "eliminar"), async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    await prisma.$transaction(async tx => {
      const antes = await leerMarcaje(tx, "Movimientos", id);
      if (!antes) return;
      await tx.$executeRaw`DELETE FROM Movimientos WHERE id = ${id}`;
      await registrarBitacora(tx, { tabla: "Movimientos", id, accion: "BORRAR", antes, despues: null, usuario: getOperador(req) });
    });
    res.json({ ok: true });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

export default router;
