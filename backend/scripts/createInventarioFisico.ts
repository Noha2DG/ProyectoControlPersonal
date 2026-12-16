// Inventario físico de bodega (16 dic 2026). Ver src/routes/inventarioFisico.ts para las reglas.
//   InventarioFisico   → uno abierto a la vez; dura semanas.
//   InventarioPolin    → el padrón: los polines Cerrado con producto al iniciar (en rack o sin
//                        posición), con su estado (SinContar / EnConteo / Contado / PorLocalizar).
//   InventarioLectura  → cada caja escaneada en la estación, guardada al instante (se retoma otro día).
//   InventarioFaltante → cajas que el sistema tenía en un polín y nadie leyó al terminar su conteo.
//   InventarioRack     → cuándo se marcó cada rack vacío.
// Además la bodega virtual AJUSTES (letra AJ): el polín AJ#### de cada inventario guarda los
// faltantes con Masters.Estatus = 'EnAjuste'.
//
//   npx tsx scripts/createInventarioFisico.ts          → crea (idempotente)
//   npx tsx scripts/createInventarioFisico.ts --drop   → borra, solo si están vacías
// OJO: backend/.env apunta a PRODUCCIÓN.
import "dotenv/config";
import prisma from "../src/lib/prisma.ts";

const TABLAS = ["InventarioRack", "InventarioFaltante", "InventarioLectura", "InventarioPolin", "InventarioFisico"];

async function crear() {
  await prisma.$executeRawUnsafe(`
    INSERT IGNORE INTO BodegaVirtual (Codigo, Nombre, Letra, UltimoSecuencial, Activo, Orden, LlevaPiso)
    VALUES ('AJUSTES', 'Ajustes de inventario', 'AJ', 0, 0, 24, 0)`);

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS InventarioFisico (
      InventarioId   INT          NOT NULL AUTO_INCREMENT PRIMARY KEY,
      Estatus        VARCHAR(20)  NOT NULL DEFAULT 'Abierto',
      IniciadoPor    VARCHAR(100) NULL,
      IniciadoEn     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CerradoPor     VARCHAR(100) NULL,
      CerradoEn      DATETIME     NULL,
      PalletAjusteId INT          NULL,
      CONSTRAINT fk_invfisico_ajuste FOREIGN KEY (PalletAjusteId) REFERENCES Pallets(PalletId)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`);

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS InventarioPolin (
      InventarioId      INT          NOT NULL,
      PalletId          INT          NOT NULL,
      RackId            INT          NULL,
      PosicionInicialId INT          NULL,
      MastersInicio     INT          NOT NULL,
      Estatus           VARCHAR(20)  NOT NULL DEFAULT 'SinContar',
      ConteoIniciadoEn  DATETIME     NULL,
      ConteoIniciadoPor VARCHAR(100) NULL,
      ContadoEn         DATETIME     NULL,
      ContadoPor        VARCHAR(100) NULL,
      Metodo            VARCHAR(20)  NULL,
      MastersSistema    INT          NULL,
      MastersLeidos     INT          NULL,
      Faltantes         INT          NULL,
      Trasladados       INT          NULL,
      Revisar           TINYINT(1)   NOT NULL DEFAULT 0,
      NotaRevisar       VARCHAR(300) NULL,
      PorLocalizarEn    DATETIME     NULL,
      PorLocalizarPor   VARCHAR(100) NULL,
      PRIMARY KEY (InventarioId, PalletId),
      INDEX idx_invpolin_estatus (InventarioId, Estatus),
      INDEX idx_invpolin_pallet (PalletId),
      CONSTRAINT fk_invpolin_inv    FOREIGN KEY (InventarioId)      REFERENCES InventarioFisico(InventarioId),
      CONSTRAINT fk_invpolin_pallet FOREIGN KEY (PalletId)          REFERENCES Pallets(PalletId),
      CONSTRAINT fk_invpolin_rack   FOREIGN KEY (RackId)            REFERENCES Racks(RackId),
      CONSTRAINT fk_invpolin_pos    FOREIGN KEY (PosicionInicialId) REFERENCES Posiciones(PosicionId)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`);

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS InventarioLectura (
      LecturaId    INT          NOT NULL AUTO_INCREMENT PRIMARY KEY,
      InventarioId INT          NOT NULL,
      PalletId     INT          NOT NULL,
      MasterId     INT          NOT NULL,
      LeidoPor     VARCHAR(100) NULL,
      LeidoEn      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_invlectura (InventarioId, PalletId, MasterId),
      INDEX idx_invlectura_master (InventarioId, MasterId),
      CONSTRAINT fk_invlectura_inv    FOREIGN KEY (InventarioId) REFERENCES InventarioFisico(InventarioId),
      CONSTRAINT fk_invlectura_pallet FOREIGN KEY (PalletId)     REFERENCES Pallets(PalletId),
      CONSTRAINT fk_invlectura_master FOREIGN KEY (MasterId)     REFERENCES Masters(MasterId)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`);

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS InventarioFaltante (
      InventarioId       INT          NOT NULL,
      MasterId           INT          NOT NULL,
      PalletId           INT          NOT NULL,
      Estatus            VARCHAR(20)  NOT NULL DEFAULT 'Pendiente',
      DetectadoEn        DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      DetectadoPor       VARCHAR(100) NULL,
      AjustadoEn         DATETIME     NULL,
      AjustadoPor        VARCHAR(100) NULL,
      EncontradoEn       DATETIME     NULL,
      EncontradoPor      VARCHAR(100) NULL,
      PalletEncontradoId INT          NULL,
      BajaEn             DATETIME     NULL,
      BajaPor            VARCHAR(100) NULL,
      Nota               VARCHAR(200) NULL,
      PRIMARY KEY (InventarioId, MasterId),
      INDEX idx_invfaltante_estatus (InventarioId, Estatus),
      INDEX idx_invfaltante_master (MasterId),
      CONSTRAINT fk_invfaltante_inv    FOREIGN KEY (InventarioId)       REFERENCES InventarioFisico(InventarioId),
      CONSTRAINT fk_invfaltante_master FOREIGN KEY (MasterId)           REFERENCES Masters(MasterId),
      CONSTRAINT fk_invfaltante_pallet FOREIGN KEY (PalletId)           REFERENCES Pallets(PalletId),
      CONSTRAINT fk_invfaltante_encontrado FOREIGN KEY (PalletEncontradoId) REFERENCES Pallets(PalletId)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`);

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS InventarioRack (
      InventarioId        INT          NOT NULL,
      RackId              INT          NOT NULL,
      VaciadoEn           DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      VaciadoPor          VARCHAR(100) NULL,
      PolinesPorLocalizar INT          NOT NULL DEFAULT 0,
      PRIMARY KEY (InventarioId, RackId),
      CONSTRAINT fk_invrack_inv  FOREIGN KEY (InventarioId) REFERENCES InventarioFisico(InventarioId),
      CONSTRAINT fk_invrack_rack FOREIGN KEY (RackId)       REFERENCES Racks(RackId)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`);

  for (const t of TABLAS) {
    const [n]: any[] = await prisma.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM ${t}`);
    console.log(`OK - ${t}: ${n.n} filas.`);
  }
  const bv: any[] = await prisma.$queryRawUnsafe(`SELECT Codigo, Letra, Activo FROM BodegaVirtual WHERE Codigo = 'AJUSTES'`);
  console.log("BodegaVirtual:", bv);
}

async function deshacer() {
  for (const t of TABLAS) {
    const [n]: any[] = await prisma.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM ${t}`).catch(() => [{ n: 0 }]);
    if (Number(n.n) > 0) throw new Error(`${t} tiene ${n.n} filas: no se borra.`);
  }
  const [aj]: any[] = await prisma.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM Pallets WHERE BodegaVirtualCodigo = 'AJUSTES'`);
  if (Number(aj.n) > 0) throw new Error(`Hay ${aj.n} polines AJ: no se borra la bodega AJUSTES.`);
  for (const t of TABLAS) await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS ${t}`);
  await prisma.$executeRawUnsafe(`DELETE FROM BodegaVirtual WHERE Codigo = 'AJUSTES'`);
  console.log("Tablas del inventario físico y bodega AJUSTES borradas.");
}

(process.argv.includes("--drop") ? deshacer() : crear())
  .catch(e => { console.error("ERROR:", e.message); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
