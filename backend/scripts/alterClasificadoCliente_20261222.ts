// Cliente del lote en Clasificado Cola (usuario, 22 dic 2026: "el cliente se elige por lote"; obligatorio,
// solo cliente —sin pedido—, y "lo mandado queda con el anterior").
//   ClasificadoLote.ClienteCodigo  = para quién se clasifica AHORA (se escoge al tomar el primer termo; se cambia).
//   ClasificadoTermo.ClienteCodigo = el del lote AL MANDAR el termo: si después se cambia el del lote, lo
//                                    ya mandado conserva el suyo. NULL mientras el termo está abierto.
// Columnas nulas: los lotes y termos de antes quedan sin cliente. Sin migraciones de Prisma (a mano).
//
// Uso: npx tsx scripts/alterClasificadoCliente_20261222.ts             → solo muestra
//      npx tsx scripts/alterClasificadoCliente_20261222.ts --aplicar   → agrega las columnas
//      npx tsx scripts/alterClasificadoCliente_20261222.ts --revertir  → las quita
import "dotenv/config";
import prisma from "../src/lib/prisma.ts";

const aplicar = process.argv.includes("--aplicar"), revertir = process.argv.includes("--revertir");
const TABLAS = [["ClasificadoLote", "fk_clasiflote_cliente"], ["ClasificadoTermo", "fk_clasiftermo_cliente"]] as const;

const tiene = async (tabla: string) => {
  const [r]: any[] = await prisma.$queryRawUnsafe(`SELECT COUNT(*) n FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'ClienteCodigo'`, tabla);
  return Number(r.n) > 0;
};

try {
  for (const [tabla, fk] of TABLAS) {
    const ya = await tiene(tabla);
    if (revertir) {
      if (!ya) { console.log(`${tabla}: no tiene ClienteCodigo`); continue; }
      await prisma.$executeRawUnsafe(`ALTER TABLE ${tabla} DROP FOREIGN KEY ${fk}`);
      await prisma.$executeRawUnsafe(`ALTER TABLE ${tabla} DROP COLUMN ClienteCodigo`);
      console.log(`${tabla}: ClienteCodigo quitada`);
    } else if (ya) console.log(`${tabla}: ya tiene ClienteCodigo`);
    else if (!aplicar) console.log(`${tabla}: agregaría ClienteCodigo INT NULL → Clientes(Codigo)`);
    else {
      await prisma.$executeRawUnsafe(`ALTER TABLE ${tabla} ADD COLUMN ClienteCodigo INT NULL,
        ADD CONSTRAINT ${fk} FOREIGN KEY (ClienteCodigo) REFERENCES Clientes(Codigo)`);
      console.log(`${tabla}: ClienteCodigo agregada`);
    }
  }
  if (!aplicar && !revertir) console.log("(solo muestra; para escribir: --aplicar)");
} catch (e: any) {
  console.error("ERROR:", e.message); process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
