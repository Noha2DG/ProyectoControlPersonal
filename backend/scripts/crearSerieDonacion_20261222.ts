// Serie de remisión "Donación" (folios DN-####) para producto donado al personal (usuario, 22 dic 2026).
// Destino 'Personal': sin cliente, sin pedido y sin piso de destino; el producto solo sale de bodega.
// Correr DESPUÉS de desplegar el código que conoce el destino 'Personal' (routes/remisiones.ts),
// o el código viejo la trataría como remisión a cliente.
//
// Uso: npx tsx scripts/crearSerieDonacion_20261222.ts             → solo muestra qué haría
//      npx tsx scripts/crearSerieDonacion_20261222.ts --aplicar   → crea la serie
//      npx tsx scripts/crearSerieDonacion_20261222.ts --deshacer  → la borra (si no tiene remisiones)
import "dotenv/config";
import prisma from "../src/lib/prisma.ts";

const S = { Tipo: "Donacion", Prefijo: "DN", Nombre: "Donación", Destino: "Personal", Orden: 9 };
const aplicar = process.argv.includes("--aplicar"), deshacer = process.argv.includes("--deshacer");

try {
  if (deshacer) {
    const [r]: any[] = await prisma.$queryRawUnsafe(`SELECT COUNT(*) n FROM Remisiones WHERE Tipo = ?`, S.Tipo);
    if (Number(r.n)) throw new Error(`Ya hay ${r.n} remisiones de ${S.Nombre}: no se borra la serie (desactívela con Activo = 0)`);
    console.log(`Borradas ${await prisma.$executeRawUnsafe(`DELETE FROM SerieRemision WHERE Tipo = ?`, S.Tipo)} series.`);
  } else {
    const ya: any[] = await prisma.$queryRawUnsafe(`SELECT Tipo FROM SerieRemision WHERE Tipo = ? OR Prefijo = ?`, S.Tipo, S.Prefijo);
    if (ya.length) throw new Error(`Ya existe una serie ${ya[0].Tipo} con ese tipo o prefijo`);
    console.log(`Serie ${S.Tipo} (${S.Prefijo}-####) "${S.Nombre}", destino ${S.Destino}, orden ${S.Orden}`);
    if (!aplicar) { console.log("(prueba: nada escrito; usa --aplicar)"); process.exit(0); }
    await prisma.$executeRawUnsafe(`
      INSERT INTO SerieRemision (Tipo, Prefijo, Nombre, Destino, TipoCliente, Orden, PideEmbarque, PidePedido, PideLinea, UltimoSecuencial, Activo)
      VALUES (?, ?, ?, ?, NULL, ?, 0, 0, 0, 0, 1)`, S.Tipo, S.Prefijo, S.Nombre, S.Destino, S.Orden);
    console.log("Serie creada.");
  }
} finally {
  await prisma.$disconnect();
}
