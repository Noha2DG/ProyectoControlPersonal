// Resumen diario de Empanizado (2 dic 2026): lo que el "Análisis del día" necesita de cada día ya
// cerrado, calculado UNA vez y guardado, para comparar contra los últimos días sin volver a leer miles de
// bandejas (un mes eran ~50 mil bandejas, 3 s y ~30 MB de memoria del servidor por consulta).
//
//   ResumenEmpanizadoDia      un renglón por día × destino × persona × producto, con la Lb/hora ya
//                             calculada por calcularLbHora (utils/destajo.js, el mismo cálculo de
//                             Producción por persona). Producto '*' = la persona con todos los productos
//                             juntos (el total del día); los demás renglones = por producto (Coco, Plano…).
//   ResumenEmpanizadoControl  una fila por día: la "firma" de las bandejas y del marcaje con que se calculó.
//                             Si alguien corrige una bandeja o una transferencia de ese día, la firma ya no
//                             coincide y el día se recalcula solo (lib/resumenEmpanizado.ts).
//
// Son datos DERIVADOS de Pesada y Transferencias: borrarlas no pierde nada, se vuelven a llenar con
// scripts/llenarResumenEmpanizado.ts. Solo crea tablas nuevas; no toca ninguna existente. Idempotente.
// Uso: npx tsx scripts/createResumenEmpanizado.ts
//      npx tsx scripts/createResumenEmpanizado.ts --drop   (quita las dos tablas)
import "dotenv/config";
import prisma from "../src/lib/prisma.ts";

async function crear() {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS ResumenEmpanizadoDia (
      Fecha             DATE          NOT NULL,
      Destino           VARCHAR(12)   NOT NULL,
      PersonaCodigo     VARCHAR(50)   NOT NULL,
      Producto          VARCHAR(30)   NOT NULL,
      Bandejas          INT           NOT NULL,
      PesoG             BIGINT        NOT NULL,
      LbValida          DECIMAL(10,3) NOT NULL,
      Horas             DECIMAL(8,4)  NOT NULL,
      LbSinTiempo       DECIMAL(10,3) NOT NULL,
      BandejasSinTiempo INT           NOT NULL,
      MesaCodigo        VARCHAR(10)   NULL,
      Posicion          INT           NULL,
      Primera           TIME          NULL,
      Ultima            TIME          NULL,
      PRIMARY KEY (Fecha, Destino, PersonaCodigo, Producto),
      KEY ix_resemp_persona (PersonaCodigo, Fecha),
      CONSTRAINT chk_resemp_destino CHECK (Destino IN ('EXPORTACION', 'LOCAL'))
    )`);
  console.log("✓ ResumenEmpanizadoDia");
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS ResumenEmpanizadoControl (
      Fecha        DATE         NOT NULL,
      Firma        VARCHAR(100) NOT NULL,
      Renglones    INT          NOT NULL,
      CalculadoEn  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (Fecha)
    )`);
  console.log("✓ ResumenEmpanizadoControl");
}

async function quitar() {
  await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS ResumenEmpanizadoDia`);
  await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS ResumenEmpanizadoControl`);
  console.log("✓ quitadas ResumenEmpanizadoDia y ResumenEmpanizadoControl");
}

try {
  if (process.argv.includes("--drop")) await quitar(); else await crear();
} finally {
  await prisma.$disconnect();
}
