// Piezas del inventario físico que también usa el escaneo normal de polines (pallets.ts).
// Las reglas completas están en routes/inventarioFisico.ts.

// Un polín Cerrado al que no le queda ni una caja en bodega se da por terminado: suelta su casilla
// del rack y deja de ser "Cerrado" (si no, se queda para siempre en "Sin posición"; el 16 dic 2026
// había 195 así).
//   - Si alguna de sus cajas salió en una remisión → 'Despachado', como lo deja la remisión. Así una
//     reversa de esa remisión lo puede volver a abrir.
//   - Si nunca despachó nada → 'Cancelado': vacío y fuera de todas las colas.
// Un polín Abierto se queda como está: se está armando. Devuelve el estado nuevo, o null si no cambió.
// El conteo va en la misma consulta (NOT EXISTS) para no depender de haber contado bien en JS.
export async function cerrarPolinSiVacio(tx: any, palletId: number): Promise<string | null> {
  const afectadas = Number(await tx.$executeRaw`
    UPDATE Pallets
    SET Estatus = IF(EXISTS (SELECT 1 FROM Masters s WHERE s.PalletId = ${palletId} AND s.Estatus = 'Salido'),
                     'Despachado', 'Cancelado'),
        PosicionId = NULL
    WHERE PalletId = ${palletId} AND Estatus = 'Cerrado'
      AND NOT EXISTS (SELECT 1 FROM Masters m WHERE m.PalletId = ${palletId} AND m.Estatus = 'EnBodega')
  `);
  if (!afectadas) return null;
  const r: any[] = await tx.$queryRaw`SELECT Estatus FROM Pallets WHERE PalletId = ${palletId}`;
  return r[0]?.Estatus ?? null;
}

// Una caja que el inventario dio por faltante (EnAjuste) o de baja apareció: vuelve a bodega en el
// polín donde se escaneó. Lo usan la estación de conteo y el escaneo normal de Bodega — Pallets, para
// que "regrese sola" sin que nadie tenga que buscarla en Ajustes.
export async function regresarDeAjuste(tx: any, p: {
  masterId: number; palletOrigenId: number; palletDestinoId: number; operador: string; motivo: string;
}) {
  await tx.$executeRaw`UPDATE Masters SET Estatus = 'EnBodega', PalletId = ${p.palletDestinoId} WHERE MasterId = ${p.masterId}`;
  await tx.$executeRaw`
    INSERT INTO MovimientosBodega (PalletId, PalletOrigenId, MasterId, Tipo, PosicionOrigenId, PosicionDestinoId, Usuario, Motivo)
    VALUES (${p.palletDestinoId}, ${p.palletOrigenId}, ${p.masterId}, 'AJUSTE_REGRESO', NULL, NULL, ${p.operador}, ${p.motivo.slice(0, 200)})
  `;
  await marcarEncontrado(tx, p.masterId, p.palletDestinoId, p.operador);
}

// El faltante de esa caja (en cualquier inventario) queda como encontrado.
export async function marcarEncontrado(tx: any, masterId: number, palletId: number, operador: string) {
  await tx.$executeRaw`
    UPDATE InventarioFaltante
    SET Estatus = 'Encontrado', EncontradoEn = NOW(), EncontradoPor = ${operador}, PalletEncontradoId = ${palletId}
    WHERE MasterId = ${masterId} AND Estatus IN ('Pendiente', 'EnAjuste', 'Baja')
  `;
}
