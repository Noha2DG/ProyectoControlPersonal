import { Router, Request, Response } from "express";
import jwt from "jsonwebtoken";
import prisma from "../lib/prisma.ts";
import { requirePerm } from "../middleware/auth.ts";
import { cerrarMesaPorBaja } from "../lib/mesaAsignacion.ts";
import { cerrarPosicionPorBaja } from "../lib/posicionEmpanizado.ts";
import { cerrarTransferenciasPorBaja, cerrarCicloKioscoPorBaja } from "../lib/transferenciasReglas.ts";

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

const router = Router();

// Verifica si un DPI (distinto de 0) ya está en uso por otro empleado
async function dpiEnUso(dpi: number, excluirCodigo?: string): Promise<boolean> {
  if (!dpi) return false;
  const rows: any[] = excluirCodigo
    ? await prisma.$queryRaw`SELECT Codigo FROM Empleados WHERE DPI = ${dpi} AND Codigo != ${excluirCodigo} LIMIT 1`
    : await prisma.$queryRaw`SELECT Codigo FROM Empleados WHERE DPI = ${dpi} LIMIT 1`;
  return rows.length > 0;
}

// Verifica si un Código Etalent (distinto de vacío/0, el valor por defecto) ya está en uso por otro empleado
async function codigoEtalentEnUso(codigoEtalent: string, excluirCodigo?: string): Promise<boolean> {
  if (!codigoEtalent || codigoEtalent === "0") return false;
  const rows: any[] = excluirCodigo
    ? await prisma.$queryRaw`SELECT Codigo FROM Empleados WHERE CodigoEtalent = ${codigoEtalent} AND Codigo != ${excluirCodigo} LIMIT 1`
    : await prisma.$queryRaw`SELECT Codigo FROM Empleados WHERE CodigoEtalent = ${codigoEtalent} LIMIT 1`;
  return rows.length > 0;
}

// Convierte fechas MySQL (incluyendo 0000-00-00) a string legible o null
function safeDate(val: any): string | null {
  if (!val) return null;
  const s = String(val);
  if (s.startsWith("0000") || s === "Invalid Date") return null;
  return s.split("T")[0];
}

const DETALLE_CAMPOS = [
  "PrimerNombre", "SegundoNombre", "TercerNombre", "PrimerApellido", "SegundoApellido", "ApellidoCasada",
  "PaisNacimiento", "FechaNacimiento", "DepartamentoNacimiento", "MunicipioNacimiento", "DireccionActual",
  "NIT", "SeguroSocial", "Celular",
  "NumeroHijos", "NivelAcademico", "Profesion",
] as const;

const SELECT_CAMPOS = `
  Codigo,
  CONCAT_WS(' ', PrimerNombre, SegundoNombre, PrimerApellido, SegundoApellido) AS NombreCompleto,
  CAST(FechaIngreso AS CHAR) AS FechaIngreso,
  CAST(FechaBaja AS CHAR) AS FechaBaja,
  Sexo, EstadoCivil, Estado, CodigoEtalent, DPI,
  PrimerNombre, SegundoNombre, TercerNombre, PrimerApellido, SegundoApellido, ApellidoCasada,
  PaisNacimiento, CAST(FechaNacimiento AS CHAR) AS FechaNacimiento,
  DepartamentoNacimiento, MunicipioNacimiento, DireccionActual,
  NIT, SeguroSocial, Celular,
  NumeroHijos, NivelAcademico, Profesion
`;

function mapRow(row: any) {
  return {
    ...row,
    FechaIngreso: safeDate(row.FechaIngreso),
    FechaBaja: safeDate(row.FechaBaja),
    FechaNacimiento: safeDate(row.FechaNacimiento),
    DPI: row.DPI !== null && row.DPI !== undefined ? Number(row.DPI) : 0,
    NumeroHijos: row.NumeroHijos !== null && row.NumeroHijos !== undefined ? Number(row.NumeroHijos) : 0,
  };
}

// GET /api/empleados
router.get("/", async (_req: Request, res: Response) => {
  try {
    // Quién dio la baja y por qué (8 dic 2026, para la pestaña Baja): de su ÚLTIMA baja, y solo si
    // hoy está de baja — un recontratado conserva sus bajas viejas en la tabla. Un solo JOIN contra la
    // última baja de cada código, no una subconsulta por empleado. Las columnas del derivado no
    // repiten nombres de Empleados (BajaCodigo), porque SELECT_CAMPOS va sin prefijo de tabla.
    const rows: any[] = await prisma.$queryRawUnsafe(`
      SELECT ${SELECT_CAMPOS},
        CASE WHEN Estado = 'Baja' THEN ub.BajaRegistradaPor END AS BajaRegistradaPor,
        CASE WHEN Estado = 'Baja' THEN ub.BajaMotivo END AS BajaMotivo
      FROM Empleados
      LEFT JOIN (
        SELECT b.Codigo AS BajaCodigo, b.RegistradoPor AS BajaRegistradaPor, b.Motivo AS BajaMotivo
          FROM Bajas b JOIN (SELECT Codigo, MAX(id) AS id FROM Bajas GROUP BY Codigo) u ON u.id = b.id
      ) ub ON ub.BajaCodigo = Empleados.Codigo
      ORDER BY NombreCompleto ASC
    `);
    res.json(rows.map(mapRow));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/empleados/siguiente-codigo?apellido=XXX
// Sugiere código = 3 primeras letras del apellido + correlativo de 4 dígitos sin repetir
router.get("/siguiente-codigo", requirePerm("empleados", "crear"), async (req: Request, res: Response) => {
  try {
    const apellido = String(req.query.apellido || "").trim().toUpperCase();
    if (!apellido) { res.status(400).json({ error: "Apellido requerido" }); return; }
    const prefijo = apellido.slice(0, 3);
    const rows: any[] = await prisma.$queryRaw`
      SELECT Codigo FROM Empleados WHERE Codigo LIKE ${prefijo + "%"}
    `;
    const re = new RegExp(`^${prefijo}(\\d+)$`, "i");
    let max = 0;
    for (const r of rows) {
      const m = re.exec(r.Codigo);
      if (m) max = Math.max(max, parseInt(m[1], 10));
    }
    const codigo = `${prefijo}${String(max + 1).padStart(4, "0")}`;
    res.json({ codigo });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/empleados
router.post("/", requirePerm("empleados", "crear"), async (req: Request, res: Response) => {
  try {
    const { Codigo, FechaIngreso, Sexo, EstadoCivil, CodigoEtalent, DPI } = req.body;
    const body = req.body as Record<string, any>;
    const dpiNum = Number(DPI) || 0;
    if (await dpiEnUso(dpiNum)) {
      res.status(400).json({ error: "El número de DPI ya está registrado para otro empleado" });
      return;
    }
    if (await codigoEtalentEnUso(CodigoEtalent)) {
      res.status(400).json({ error: "El Código Etalent ya está registrado para otro empleado" });
      return;
    }
    const fi = FechaIngreso || new Date().toISOString().split("T")[0];
    const operador = getOperador(req);
    const cols = ["Codigo", "FechaIngreso", "FechaBaja", "Sexo", "EstadoCivil", "Estado", "CodigoEtalent", "DPI", ...DETALLE_CAMPOS];
    const vals = [Codigo, fi, "1970-01-01", Sexo || "", EstadoCivil || "", "Activo", CodigoEtalent || null, dpiNum,
      ...DETALLE_CAMPOS.map(c => body[c] === "" || body[c] === undefined ? null : body[c])];
    await prisma.$executeRawUnsafe(
      `INSERT INTO Empleados (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
      ...vals
    );
    await prisma.$executeRaw`
      INSERT INTO Altas (Codigo, FechaAlta, Tipo, RegistradoPor)
      VALUES (${Codigo}, ${fi}, 'Nuevo', ${operador})
    `;
    const rows: any[] = await prisma.$queryRawUnsafe(`
      SELECT ${SELECT_CAMPOS} FROM Empleados WHERE Codigo = ?
    `, Codigo);
    res.status(201).json(mapRow(rows[0]));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/empleados/:codigo
// Si body incluye Estado='Activo' → recontratación; si no → edición normal
router.put("/:codigo", requirePerm("empleados", "editar"), async (req: Request, res: Response) => {
  try {
    const codigo = req.params.codigo;
    const { FechaIngreso, Sexo, EstadoCivil, CodigoEtalent, DPI, Estado } = req.body;
    const body = req.body as Record<string, any>;

    if (Estado === "Activo") {
      const ultimaBaja: any[] = await prisma.$queryRaw`
        SELECT Recontratable FROM Bajas WHERE Codigo = ${codigo} ORDER BY FechaBaja DESC, id DESC LIMIT 1
      `;
      if (ultimaBaja.length && Number(ultimaBaja[0].Recontratable) === 0) {
        res.status(403).json({ error: "Empleado marcado como no recontratable, no se puede reactivar" });
        return;
      }

      const hoy = new Date().toISOString().split("T")[0];
      const fechaReset = "1970-01-01";
      const operador = getOperador(req);
      // Solo actualizar Estado y FechaBaja — FechaIngreso original se preserva
      await prisma.$executeRaw`
        UPDATE Empleados
        SET Estado = 'Activo', FechaBaja = ${fechaReset}
        WHERE Codigo = ${codigo}
      `;
      await prisma.$executeRaw`
        INSERT INTO Altas (Codigo, FechaAlta, Tipo, RegistradoPor)
        VALUES (${codigo}, ${hoy}, 'Reingreso', ${operador})
      `;
    } else {
      const dpiNum = Number(DPI) || 0;
      if (await dpiEnUso(dpiNum, codigo)) {
        res.status(400).json({ error: "El número de DPI ya está registrado para otro empleado" });
        return;
      }
      if (await codigoEtalentEnUso(CodigoEtalent, codigo)) {
        res.status(400).json({ error: "El Código Etalent ya está registrado para otro empleado" });
        return;
      }
      const fi = FechaIngreso || "1970-01-01";
      const setSql = ["FechaIngreso = ?", "Sexo = ?", "EstadoCivil = ?", "CodigoEtalent = ?", "DPI = ?",
        ...DETALLE_CAMPOS.map(c => `${c} = ?`)].join(", ");
      const vals = [fi, Sexo || "", EstadoCivil || "", CodigoEtalent || null, dpiNum,
        ...DETALLE_CAMPOS.map(c => body[c] === "" || body[c] === undefined ? null : body[c])];
      await prisma.$executeRawUnsafe(
        `UPDATE Empleados SET ${setSql} WHERE Codigo = ?`,
        ...vals, codigo
      );
    }

    const rows: any[] = await prisma.$queryRawUnsafe(`
      SELECT ${SELECT_CAMPOS} FROM Empleados WHERE Codigo = ?
    `, codigo);
    res.json(mapRow(rows[0]));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/empleados/:codigo → baja lógica + registro en tabla Bajas
router.delete("/:codigo", requirePerm("empleados", "baja"), async (req: Request, res: Response) => {
  try {
    const codigo = req.params.codigo;
    const { Motivo, Recontratable, Observaciones, FechaBaja } = req.body;
    const fechaBaja = FechaBaja || new Date().toISOString().split("T")[0];
    const operador = getOperador(req);
    const recontratable = Recontratable === false || Recontratable === 0 ? 0 : 1;

    // Baja con fecha atrasada (12 nov 2026): el kiosco y la báscula solo rechazan a quien YA está de
    // baja, así que lo marcado o pesado entre la fecha de baja y hoy quedó registrado. Si hay algo, se
    // avisa antes de guardar: o la fecha está mal, o es la persona equivocada, u otra persona usa su
    // código. Con Confirmar = true se guarda igual. No cuenta lo del Sistema (corte de medianoche).
    if (!req.body.Confirmar) {
      const [act]: any[] = await prisma.$queryRaw`
        SELECT
          (SELECT COUNT(*) FROM Movimientos WHERE Codigo = ${codigo} AND Operador <> 'Sistema'
              AND FechaHora >= DATE_ADD(${fechaBaja}, INTERVAL 1 DAY)) AS Marcajes,
          (SELECT DATE_FORMAT(MAX(FechaHora), '%d/%m/%Y %H:%i') FROM Movimientos WHERE Codigo = ${codigo}
              AND Operador <> 'Sistema' AND FechaHora >= DATE_ADD(${fechaBaja}, INTERVAL 1 DAY)) AS UltimoMarcaje,
          (SELECT COUNT(*) FROM PesajeDetalle WHERE Codigo = ${codigo}
              AND FechaHora >= DATE_ADD(${fechaBaja}, INTERVAL 1 DAY)) AS Pesadas,
          (SELECT DATE_FORMAT(MAX(FechaHora), '%d/%m/%Y %H:%i') FROM PesajeDetalle WHERE Codigo = ${codigo}
              AND FechaHora >= DATE_ADD(${fechaBaja}, INTERVAL 1 DAY)) AS UltimaPesada
      `;
      const marcajes = Number(act.Marcajes), pesadas = Number(act.Pesadas);
      if (marcajes || pesadas) {
        res.status(409).json({
          error: "Tiene actividad después de la fecha de baja",
          aviso: { Marcajes: marcajes, UltimoMarcaje: act.UltimoMarcaje, Pesadas: pesadas, UltimaPesada: act.UltimaPesada },
        });
        return;
      }
    }

    // Todo en una transacción: la baja y lo que se le cierra van juntos (y cerrarCicloKioscoPorBaja
    // necesita la misma conexión para LAST_INSERT_ID).
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`
        UPDATE Empleados
        SET Estado = 'Baja', FechaBaja = ${fechaBaja}
        WHERE Codigo = ${codigo}
      `;
      await tx.$executeRaw`
        INSERT INTO Bajas (Codigo, FechaBaja, Motivo, Recontratable, Observaciones, RegistradoPor)
        VALUES (${codigo}, ${fechaBaja}, ${Motivo || "Sin especificar"}, ${recontratable}, ${Observaciones || null}, ${operador})
      `;
      // Si estaba en una mesa de pelado, la fecha de baja es su último día ahí. Al recontratarla no
      // vuelve sola a ninguna mesa: la supervisora la asigna de nuevo.
      await cerrarMesaPorBaja(tx, codigo, fechaBaja);
      await cerrarPosicionPorBaja(tx, codigo, fechaBaja); // y su posición en Empanizado
      await cerrarTransferenciasPorBaja(tx, codigo);      // y su área abierta, si quedó alguna
      await cerrarCicloKioscoPorBaja(tx, codigo, operador); // y su ciclo de kiosco (Entrada sin Salida)
    }, { timeout: 30_000 });
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/empleados/:codigo/bajas → historial de bajas
router.get("/:codigo/bajas", async (req: Request, res: Response) => {
  try {
    const codigo = req.params.codigo;
    const rows: any[] = await prisma.$queryRaw`
      SELECT id, Codigo, DATE_FORMAT(FechaBaja, '%Y-%m-%d') AS FechaBaja,
             Motivo, Recontratable, Observaciones, RegistradoPor,
             DATE_FORMAT(CreadoEn, '%Y-%m-%d %H:%i') AS CreadoEn
      FROM Bajas WHERE Codigo = ${codigo}
      ORDER BY CreadoEn DESC
    `;
    res.json(rows.map(r => ({ ...r, Recontratable: Number(r.Recontratable) === 1 })));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});


export default router;
