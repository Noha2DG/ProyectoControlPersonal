// 11 dic 2026: personas de BAJA que quedaron con el ciclo de kiosco abierto (última marca = Entrada),
// porque la baja manual no lo cerraba (ya corregido en routes/empleados.ts). Les pone la Salida a las
// 23:59:59 del día de la Entrada con la misma función que ahora usan las bajas, y deja bitácora.
//   npx tsx scripts/cerrarCiclosDeBaja20261211.ts            → solo muestra
//   npx tsx scripts/cerrarCiclosDeBaja20261211.ts --aplicar  → cierra
//   npx tsx scripts/cerrarCiclosDeBaja20261211.ts --revertir → borra las Salidas que puso este script
import prisma from "../src/lib/prisma.ts";
import { cerrarCicloKioscoPorBaja } from "../src/lib/transferenciasReglas.ts";

const USUARIO = "Sistema (cierre de bajas 11 dic)";
const modo = process.argv.includes("--aplicar") ? "aplicar" : process.argv.includes("--revertir") ? "revertir" : "ver";

if (modo === "revertir") {
  const filas: any[] = await prisma.$queryRawUnsafe(`SELECT id, Codigo, FechaHora FROM Movimientos WHERE Operador = ?`, USUARIO);
  console.table(filas);
  if (filas.length) await prisma.$executeRawUnsafe(`DELETE FROM Movimientos WHERE Operador = ?`, USUARIO);
  console.log(`Borradas ${filas.length} salida(s).`);
} else {
  const filas: any[] = await prisma.$queryRawUnsafe(`
    SELECT e.Codigo, DATE_FORMAT(e.FechaBaja, '%Y-%m-%d') AS FechaBaja, DATE_FORMAT(m.FechaHora, '%Y-%m-%d %H:%i') AS Entrada
      FROM Empleados e
      JOIN Movimientos m ON m.id = (SELECT x.id FROM Movimientos x WHERE x.Codigo = e.Codigo ORDER BY x.FechaHora DESC, x.id DESC LIMIT 1)
     WHERE e.Estado = 'Baja' AND m.Tipo = 'Entrada'
     ORDER BY m.FechaHora`);
  console.table(filas);
  if (modo === "aplicar") {
    for (const f of filas) await prisma.$transaction(tx => cerrarCicloKioscoPorBaja(tx, f.Codigo, USUARIO));
    console.log(`Cerrados ${filas.length} ciclo(s).`);
  } else console.log(`${filas.length} ciclo(s) por cerrar. Correr con --aplicar.`);
}
await prisma.$disconnect();
