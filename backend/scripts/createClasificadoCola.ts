// Clasificado Cola: las tablas del módulo (ver src/lib/clasificadoCola.ts). El kardex (MovimientoPiso)
// no cambia: aquí va lo que el kardex no tiene —el lote que se trabaja (y los que se le unieron), los
// termos que se llenan con su talla de QC, los pesos de cada canasta— y qué renglones del kardex escribió
// cada operación, para deshacerla completa.
//
//   npx tsx scripts/createClasificadoCola.ts          → crea (idempotente)
//   npx tsx scripts/createClasificadoCola.ts --drop   → borra, solo si están vacías
// OJO: backend/.env apunta a PRODUCCIÓN. Las tablas son nuevas y no tocan nada existente.
import "dotenv/config";
import prisma from "../src/lib/prisma.ts";

const OPC = "ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci";
const TABLAS = ["ClasificadoMovimiento", "ClasificadoPeso", "ClasificadoTermo", "ClasificadoLoteOrigen", "ClasificadoLote"];

async function crear() {
  // El lote que se clasifica. Lote = el código con que sale (si se unieron varios, el que escogió el
  // encargado). Uno abierto por (Lote, Clase) a la vez; al terminarlo se guarda la foto del cuadre.
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS ClasificadoLote (
      LoteId        INT AUTO_INCREMENT PRIMARY KEY,
      Lote          VARCHAR(30)   NOT NULL,
      Clase         VARCHAR(10)   NOT NULL,
      Estado        VARCHAR(12)   NOT NULL DEFAULT 'Abierto',
      CreadoPor     VARCHAR(100)  NULL,
      CreadoEn      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
      TerminadoPor  VARCHAR(100)  NULL,
      TerminadoEn   DATETIME      NULL,
      Entro         DECIMAL(10,2) NULL,
      Mandado       DECIMAL(10,2) NULL,
      Descarte      DECIMAL(10,2) NULL,
      Merma         DECIMAL(10,2) NULL,
      Ganancia      DECIMAL(10,2) NULL,
      FueraDeRango  TINYINT(1)    NULL,
      INDEX idx_clasiflote_estado (Estado),
      INDEX idx_clasiflote_lote (Lote, Clase),
      CONSTRAINT fk_clasiflote_clase FOREIGN KEY (Clase) REFERENCES Clase(Clase)
    ) ${OPC}`);
  // Los lotes del piso que alimentan al lote que se clasifica: el propio y los que se le unieron.
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS ClasificadoLoteOrigen (
      LoteId      INT          NOT NULL,
      LoteOrigen  VARCHAR(30)  NOT NULL,
      UnidoPor    VARCHAR(100) NULL,
      UnidoEn     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (LoteId, LoteOrigen),
      INDEX idx_clasiforigen_lote (LoteOrigen),
      CONSTRAINT fk_clasiforigen_lote FOREIGN KEY (LoteId) REFERENCES ClasificadoLote(LoteId) ON DELETE CASCADE
    ) ${OPC}`);
  // El termo que se llena: número pintado (se reúsa), una sola talla (la da QC) y un solo lote. Abierto
  // puede quedar de un día para otro; al mandarlo pasa al piso del destino con su total.
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS ClasificadoTermo (
      TermoId        INT AUTO_INCREMENT PRIMARY KEY,
      LoteId         INT           NOT NULL,
      NumeroTermo    VARCHAR(20)   NOT NULL,
      Talla          INT           NULL,
      Estado         VARCHAR(12)   NOT NULL DEFAULT 'Abierto',
      BodegaDestino  VARCHAR(30)   NULL,
      Kg             DECIMAL(10,2) NULL,
      AbiertoPor     VARCHAR(100)  NULL,
      AbiertoEn      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
      TallaPor       VARCHAR(100)  NULL,
      TallaEn        DATETIME      NULL,
      MandadoPor     VARCHAR(100)  NULL,
      MandadoEn      DATETIME      NULL,
      INDEX idx_clasiftermo_estado (Estado),
      CONSTRAINT fk_clasiftermo_lote    FOREIGN KEY (LoteId)        REFERENCES ClasificadoLote(LoteId),
      CONSTRAINT fk_clasiftermo_talla   FOREIGN KEY (Talla)         REFERENCES Tallas(Codigo),
      CONSTRAINT fk_clasiftermo_destino FOREIGN KEY (BodegaDestino) REFERENCES BodegaVirtual(Codigo)
    ) ${OPC}`);
  // Cada canasta que se pesa: solo el peso (usuario, 16 dic 2026: "el número de canastas no es
  // necesario, son solo los pesos"; sin tara).
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS ClasificadoPeso (
      PesoId         INT AUTO_INCREMENT PRIMARY KEY,
      TermoId        INT           NOT NULL,
      Kg             DECIMAL(8,2)  NOT NULL,
      FechaHora      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
      RegistradoPor  VARCHAR(100)  NULL,
      INDEX idx_clasifpeso_termo (TermoId),
      CONSTRAINT fk_clasifpeso_termo FOREIGN KEY (TermoId) REFERENCES ClasificadoTermo(TermoId) ON DELETE CASCADE
    ) ${OPC}`);
  // Qué renglones del kardex escribió cada operación (MANDAR un termo, un DESCARTE, TERMINAR el lote),
  // para el cuadre del lote y para deshacerla completa. Grupo = TermoId, el primer MovimientoId del
  // descarte o el LoteId, según la operación. Si alguien borra el renglón del kardex, el enlace se va con él.
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS ClasificadoMovimiento (
      MovimientoId  INT          NOT NULL PRIMARY KEY,
      LoteId        INT          NOT NULL,
      TermoId       INT          NULL,
      Operacion     VARCHAR(12)  NOT NULL,
      Grupo         INT          NOT NULL,
      INDEX idx_clasifmov_lote (LoteId, Operacion),
      INDEX idx_clasifmov_termo (TermoId),
      CONSTRAINT fk_clasifmov_mov   FOREIGN KEY (MovimientoId) REFERENCES MovimientoPiso(MovimientoId) ON DELETE CASCADE,
      CONSTRAINT fk_clasifmov_lote  FOREIGN KEY (LoteId)       REFERENCES ClasificadoLote(LoteId),
      CONSTRAINT fk_clasifmov_termo FOREIGN KEY (TermoId)      REFERENCES ClasificadoTermo(TermoId)
    ) ${OPC}`);
  for (const t of [...TABLAS].reverse()) {
    const [n]: any[] = await prisma.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM ${t}`);
    console.log(`OK - ${t}: ${n.n} filas.`);
  }
}

async function deshacer() {
  for (const t of TABLAS) {
    const [n]: any[] = await prisma.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM ${t}`).catch(() => [{ n: 0 }]);
    if (Number(n.n) > 0) throw new Error(`${t} tiene ${n.n} filas: no se borra.`);
  }
  for (const t of TABLAS) await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS ${t}`);
  console.log("Tablas de Clasificado Cola borradas.");
}

try {
  if (process.argv.includes("--drop")) await deshacer(); else await crear();
} catch (e: any) {
  console.error("ERROR:", e.message); process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
