// Pedidos: fecha próxima de entrega y quién/cuándo lo creó (usuario, 23 dic 2026), para la campana de
// notificaciones (pedido nuevo; días que faltan para entregar y avance atrasado).
// Columnas NULL: los pedidos de antes quedan sin fecha de creación (no salen como "nuevos") y sin
// entrega (no generan alerta). El código anterior no las lee, así que se pueden crear antes de desplegar.
//
//   npx tsx scripts/alterPedidosEntrega_20261223.ts          → agrega las columnas (si faltan)
//   npx tsx scripts/alterPedidosEntrega_20261223.ts --drop   → las quita
import "dotenv/config";
import prisma from "../src/lib/prisma.ts";

const COLUMNAS: [string, string][] = [
  ["FechaEntrega", "DATE NULL"],
  ["CreadoEn", "DATETIME NULL"],
  ["CreadoPor", "VARCHAR(100) NULL"],
];
const drop = process.argv.includes("--drop");

try {
  const hay: any[] = await prisma.$queryRawUnsafe(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Pedidos'`);
  const existe = new Set(hay.map(c => String(c.COLUMN_NAME)));
  for (const [col, ddl] of COLUMNAS) {
    if (drop && existe.has(col)) { await prisma.$executeRawUnsafe(`ALTER TABLE Pedidos DROP COLUMN ${col}`); console.log(`Quitada ${col}.`); }
    if (!drop && !existe.has(col)) { await prisma.$executeRawUnsafe(`ALTER TABLE Pedidos ADD COLUMN ${col} ${ddl}`); console.log(`Agregada ${col}.`); }
  }
  console.log("Listo.");
} finally {
  await prisma.$disconnect();
}
