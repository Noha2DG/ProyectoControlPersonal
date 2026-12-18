// Temperatura de la solución en Tratamiento (usuario, 18 dic 2026): al meter el termo (modal "Tratar")
// y al sacarlo (salida). Obligatoria en lo nuevo; los termos de antes quedan NULL.
//
// ADITIVO: dos columnas nulas en TratamientoTermo. El código desplegado hoy no las nombra, así que se
// puede correr con la planta trabajando, ANTES de desplegar el código que las usa.
//
//   npx tsx scripts/alterTratamientoTemperatura.ts          → agrega las columnas (idempotente)
//   npx tsx scripts/alterTratamientoTemperatura.ts --drop   → las quita (pierde lo capturado)
//
// OJO: backend/.env apunta a PRODUCCIÓN.
import "dotenv/config";
import prisma from "../src/lib/prisma.ts";

const COLUMNAS: [string, string][] = [
  ["TempInicio", "DECIMAL(4,1) NULL COMMENT '°C de la solución al meter el termo'"],
  ["TempSalida", "DECIMAL(4,1) NULL COMMENT '°C de la solución al sacar el termo'"],
];

try {
  const hay = new Set(((await prisma.$queryRawUnsafe(`SHOW COLUMNS FROM TratamientoTermo`)) as any[]).map(c => c.Field));
  if (process.argv.includes("--drop")) {
    for (const [c] of COLUMNAS) {
      if (hay.has(c)) { await prisma.$executeRawUnsafe(`ALTER TABLE TratamientoTermo DROP COLUMN ${c}`); console.log(`quitada ${c}`); }
    }
  } else {
    for (const [c, def] of COLUMNAS) {
      if (hay.has(c)) { console.log(`ya existe ${c}`); continue; }
      await prisma.$executeRawUnsafe(`ALTER TABLE TratamientoTermo ADD COLUMN ${c} ${def}`);
      console.log(`agregada ${c}`);
    }
  }
} finally {
  await prisma.$disconnect();
}
