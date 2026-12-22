// Clasificado Cola — rutas. La lógica vive en lib/clasificadoCola.ts.
// Permiso `clasificado_cola`: ver · editar (tomar y bajar al piso, termos, pesos, talla, mandar, descarte, unir) · cerrar (terminar y reabrir lotes).
import { Router, Response } from "express";
import prisma from "../lib/prisma.ts";
import { requireAuth, requirePerm, AuthRequest } from "../middleware/auth.ts";
import { hoyGT } from "../lib/dateGT.ts";
import * as C from "../lib/clasificadoCola.ts";

const router = Router();
const operador = (req: AuthRequest) => (req.user as any)?.nombre ?? (req.user as any)?.username ?? "Sistema";
const enTx = <R>(fn: (tx: any) => Promise<R>) => prisma.$transaction(fn, { maxWait: 10_000, timeout: 30_000 });
const ver = [requireAuth, requirePerm("clasificado_cola", "ver")];
const editar = [requireAuth, requirePerm("clasificado_cola", "editar")];
const cerrar = [requireAuth, requirePerm("clasificado_cola", "cerrar")];

function fallo(res: Response, err: any) {
  if (err instanceof C.ErrorClasificado) { res.status(err.status).json({ error: err.message, ...(err.extra ?? {}) }); return; }
  if (String(err?.message ?? "").includes("foreign key")) { res.status(400).json({ error: "Clase, talla o bodega no existen" }); return; }
  res.status(500).json({ error: err?.message ?? "Error" });
}

router.get("/catalogos", ...ver, async (_req, res) => {
  try { res.json(await C.catalogos(prisma)); } catch (e) { fallo(res, e); }
});

router.get("/tablero", ...ver, async (req, res) => {
  try { res.json(await C.tablero(prisma, String(req.query.fecha || hoyGT()))); } catch (e) { fallo(res, e); }
});

router.get("/reporte", ...ver, async (req, res) => {
  try { res.json(await C.reporte(prisma, String(req.query.fecha || hoyGT()))); } catch (e) { fallo(res, e); }
});

router.get("/lotes/:id/cuadre", ...ver, async (req, res) => {
  try { res.json(await C.cuadreLote(prisma, Number(req.params.id))); } catch (e) { fallo(res, e); }
});

// ── Termos y pesos ──
router.post("/termos", ...editar, async (req: AuthRequest, res) => {
  try { res.status(201).json(await enTx(tx => C.abrirTermo(tx, { ...(req.body ?? {}), operador: operador(req) }))); } catch (e) { fallo(res, e); }
});

router.put("/termos/:id", ...editar, async (req: AuthRequest, res) => {
  try { res.json(await enTx(tx => C.editarTermo(tx, Number(req.params.id), { ...(req.body ?? {}), operador: operador(req) }))); } catch (e) { fallo(res, e); }
});

router.delete("/termos/:id", ...editar, async (req, res) => {
  try { res.json(await enTx(tx => C.borrarTermo(tx, Number(req.params.id)))); } catch (e) { fallo(res, e); }
});

router.post("/termos/:id/pesos", ...editar, async (req: AuthRequest, res) => {
  try { res.status(201).json(await enTx(tx => C.agregarPeso(tx, Number(req.params.id), { Kg: req.body?.Kg, operador: operador(req) }))); } catch (e) { fallo(res, e); }
});

router.delete("/pesos/:id", ...editar, async (req, res) => {
  try { res.json(await enTx(tx => C.quitarPeso(tx, Number(req.params.id)))); } catch (e) { fallo(res, e); }
});

router.post("/termos/:id/mandar", ...editar, async (req: AuthRequest, res) => {
  try {
    res.json(await enTx(tx => C.mandar(tx, Number(req.params.id), { Destino: req.body?.Destino, fecha: hoyGT(), operador: operador(req) })));
  } catch (e) { fallo(res, e); }
});

router.post("/termos/:id/regresar", ...editar, async (req, res) => {
  try { res.json(await enTx(tx => C.regresar(tx, Number(req.params.id)))); } catch (e) { fallo(res, e); }
});

// ── Tomar del piso y bajar al piso ──
// { LoteId } de un lote que ya se clasifica o { Lote, Clase } del piso; sin Lineas toma todo lo del lote.
router.post("/tomar", ...editar, async (req: AuthRequest, res) => {
  try {
    const b = req.body ?? {};
    res.status(201).json(await enTx(tx => C.tomar(tx, {
      LoteId: b.LoteId, Lote: b.Lote, Clase: b.Clase, Lineas: Array.isArray(b.Lineas) ? b.Lineas : null,
      ClienteCodigo: b.ClienteCodigo, fecha: hoyGT(), operador: operador(req) })));
  } catch (e) { fallo(res, e); }
});

// Mandar a otra área, sin clasificar, un termo del piso (completo): { Linea, Destino, Nota? }
router.post("/piso/mandar", ...editar, async (req: AuthRequest, res) => {
  try {
    const b = req.body ?? {};
    res.status(201).json(await enTx(tx => C.mandarDelPiso(tx, {
      Linea: b.Linea && typeof b.Linea === "object" ? b.Linea : null, Destino: b.Destino, Nota: b.Nota, fecha: hoyGT(), operador: operador(req) })));
  } catch (e) { fallo(res, e); }
});

router.delete("/piso/mandados/:id", ...editar, async (req, res) => {
  try { res.json(await enTx(tx => C.quitarMandadoDelPiso(tx, Number(req.params.id)))); } catch (e) { fallo(res, e); }
});

router.delete("/tomas/:grupo", ...editar, async (req, res) => {
  try { res.json(await enTx(tx => C.quitarToma(tx, Number(req.params.grupo)))); } catch (e) { fallo(res, e); }
});

router.post("/lotes/:id/bajar", ...editar, async (req: AuthRequest, res) => {
  try {
    res.status(201).json(await enTx(tx => C.bajar(tx, Number(req.params.id), {
      Kg: req.body?.Kg, Termo: req.body?.Termo, fecha: hoyGT(), operador: operador(req) })));
  } catch (e) { fallo(res, e); }
});

router.delete("/bajados/:grupo", ...editar, async (req, res) => {
  try { res.json(await enTx(tx => C.quitarBajado(tx, Number(req.params.grupo)))); } catch (e) { fallo(res, e); }
});

// ── Lotes ──
// Cambiar el cliente del lote: { ClienteCodigo }. Lo ya mandado conserva el suyo.
router.put("/lotes/:id/cliente", ...editar, async (req, res) => {
  try { res.json(await enTx(tx => C.cambiarCliente(tx, Number(req.params.id), req.body?.ClienteCodigo))); } catch (e) { fallo(res, e); }
});

router.post("/lotes/unir", ...editar, async (req: AuthRequest, res) => {
  try { res.json(await enTx(tx => C.unir(tx, { Lotes: req.body?.Lotes ?? [], Base: req.body?.Base, fecha: hoyGT(), operador: operador(req) }))); } catch (e) { fallo(res, e); }
});

router.post("/lotes/:id/separar", ...editar, async (req, res) => {
  try { res.json(await enTx(tx => C.separar(tx, Number(req.params.id), String(req.body?.LoteOrigen ?? "")))); } catch (e) { fallo(res, e); }
});

// { LoteId } de un lote que ya se clasifica, o { Lote, Clase } de uno del piso que todavía no empieza.
router.post("/descartes", ...editar, async (req: AuthRequest, res) => {
  try {
    const b = req.body ?? {};
    res.status(201).json(await enTx(tx => C.descartar(tx, {
      LoteId: b.LoteId, Lote: b.Lote, Clase: b.Clase, Kg: b.Kg, Motivo: b.Motivo, fecha: hoyGT(), operador: operador(req) })));
  } catch (e) { fallo(res, e); }
});

router.delete("/descartes/:grupo", ...editar, async (req, res) => {
  try { res.json(await enTx(tx => C.quitarDescarte(tx, Number(req.params.grupo)))); } catch (e) { fallo(res, e); }
});

router.post("/lotes/:id/terminar", ...cerrar, async (req: AuthRequest, res) => {
  try {
    res.json(await enTx(tx => C.terminar(tx, Number(req.params.id), { Confirmar: req.body?.Confirmar === true, fecha: hoyGT(), operador: operador(req) })));
  } catch (e) { fallo(res, e); }
});

router.post("/lotes/:id/reabrir", ...cerrar, async (req, res) => {
  try { res.json(await enTx(tx => C.reabrir(tx, Number(req.params.id)))); } catch (e) { fallo(res, e); }
});

export default router;
