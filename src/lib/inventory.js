// ========================================================
// INVENTORY.JS — Stock transaccional en Firestore
// --------------------------------------------------------
// Modelo de datos (compatible con el sitio actual):
//   stock/{productoId}         -> { Cantidad: number }
//   reservations/{id}          -> { items, status, tokenHash, source,
//                                   createdAt, holdUntil, closedAt, reason }
//
// Flujo:
//   reservar  -> descuenta stock y crea la reserva (status "activa")
//   confirmar -> la reserva pasa a "confirmada" (pago recibido)
//   liberar   -> devuelve stock (cancelación o expiración)
//
// "holdUntil" solo es numérico mientras la reserva está activa; al cerrarla
// se pone en null. Así la consulta de expiración no necesita índices compuestos.
// ========================================================
import crypto from 'node:crypto';
import { getDb } from './firebase.js';
import { getCatalog, getProduct, getProductAsync, computeProductStock, expandItemsToStockUnits } from './catalog.js';
import { config } from '../config.js';
import { nowIso } from './util.js';

const STOCK = 'stock';
const RESERVATIONS = 'reservations';
const MOVEMENTS = 'stock_movements';
const MAX_LINES = 50;
const MAX_QTY_PER_LINE = 20;

export class InventoryError extends Error {
  constructor(message, status = 400, details = undefined) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/** Valida y agrupa los ítems recibidos del cliente: [{ id, qty }]. */
export function normalizeItems(items, byId = null) {
  if (!Array.isArray(items) || items.length === 0) throw new InventoryError('El carrito está vacío.');
  if (items.length > MAX_LINES) throw new InventoryError('Demasiados productos en una sola orden.');

  const merged = new Map();
  for (const it of items) {
    const id = typeof it?.id === 'string' ? it.id.trim() : '';
    const qty = Number(it?.qty);
    const prod = byId ? byId.get(id) : getProduct(id);
    if (!id || !prod) throw new InventoryError(`Producto inválido: ${id || '(vacío)'}`);
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY_PER_LINE) {
      throw new InventoryError(`Cantidad inválida para ${id}.`);
    }
    merged.set(id, (merged.get(id) || 0) + qty);
  }
  for (const [id, qty] of merged) {
    if (qty > MAX_QTY_PER_LINE) throw new InventoryError(`Cantidad inválida para ${id}.`);
  }
  return [...merged].map(([id, qty]) => ({ id, qty }));
}

/** Lee todo el stock vivo: { productoId: cantidad }. */
export async function getStockMap() {
  const snap = await getDb().collection(STOCK).get();
  const map = {};
  snap.forEach((doc) => {
    const n = doc.data().Cantidad;
    if (typeof n === 'number' && Number.isFinite(n)) map[doc.id] = Math.max(0, n);
  });
  return map;
}

/** Agrega al mapa de stock el stock efectivo calculado de cada combo según sus componentes. */
export function withComboStocks(stockMap, productos = []) {
  const out = { ...stockMap };
  for (const p of productos) {
    if (p?.isCombo) {
      out[p.id] = computeProductStock(p, stockMap);
    }
  }
  return out;
}

/**
 * Reserva stock de forma atómica. Si algún producto no alcanza, no se descuenta nada.
 * Los combos se expanden automáticamente a las unidades físicas de sus productos componentes.
 * Devuelve { reservationId, token, holdUntil, items }. El token solo se entrega una vez.
 */
export async function reserveStock(
  rawItems,
  { source = 'catalogo', holdMinutes = config.store.holdMinutes, reservationId = null, token: providedToken = null } = {},
) {
  const { byId } = await getCatalog({ includeInactive: false });
  const normalized = normalizeItems(rawItems, byId);
  const items = expandItemsToStockUnits(normalized, byId);
  const db = getDb();
  const token = providedToken || crypto.randomBytes(24).toString('base64url');
  const resRef = reservationId ? db.collection(RESERVATIONS).doc(String(reservationId)) : db.collection(RESERVATIONS).doc();
  const now = Date.now();
  const holdUntil = now + holdMinutes * 60_000;

  return db.runTransaction(async (tx) => {
    if (reservationId) {
      const existing = await tx.get(resRef);
      if (existing.exists) {
        const data = existing.data();
        if (data.status === 'activa' && safeEqual(sha256(token), data.tokenHash)) {
          return { reservationId: resRef.id, token, holdUntil: data.holdUntil, items: data.items, idempotent: true };
        }
        throw new InventoryError('Esta sesión de ruleta ya fue utilizada.', 409);
      }
    }

    const refs = items.map((it) => db.collection(STOCK).doc(it.id));
    const snaps = await Promise.all(refs.map((r) => tx.get(r)));

    const faltantes = [];
    snaps.forEach((snap, i) => {
      const disponible = snap.exists ? Number(snap.data().Cantidad) || 0 : 0;
      if (disponible < items[i].qty) faltantes.push({ id: items[i].id, disponible, solicitado: items[i].qty });
    });
    if (faltantes.length) throw new InventoryError('Stock insuficiente.', 409, faltantes);

    snaps.forEach((snap, i) => {
      tx.update(refs[i], { Cantidad: Number(snap.data().Cantidad) - items[i].qty });
    });
    tx.set(resRef, {
      items,
      status: 'activa',
      source,
      tokenHash: sha256(token),
      createdAt: now,
      holdUntil,
      closedAt: null,
      reason: null,
    });

    return { reservationId: resRef.id, token, holdUntil, items };
  });
}

/** Cierra una reserva activa. Si restock = true, devuelve las unidades al inventario. */
async function closeReservation(reservationId, { status, reason, restock, token = null }) {
  const db = getDb();
  const resRef = db.collection(RESERVATIONS).doc(String(reservationId));

  return db.runTransaction(async (tx) => {
    const resSnap = await tx.get(resRef);
    if (!resSnap.exists) throw new InventoryError('Reserva no encontrada.', 404);
    const data = resSnap.data();

    if (token !== null && !safeEqual(sha256(token), data.tokenHash)) {
      throw new InventoryError('Reserva no encontrada.', 404); // no revelamos si existe
    }
    if (data.status !== 'activa') return { changed: false, status: data.status };

    const refs = restock ? data.items.map((it) => db.collection(STOCK).doc(it.id)) : [];
    const snaps = await Promise.all(refs.map((r) => tx.get(r)));

    snaps.forEach((snap, i) => {
      const actual = snap.exists ? Number(snap.data().Cantidad) || 0 : 0;
      tx.set(refs[i], { Cantidad: actual + data.items[i].qty }, { merge: true });
    });
    tx.update(resRef, { status, reason: reason || null, holdUntil: null, closedAt: Date.now() });
    return { changed: true, status };
  });
}

/** El cliente cancela su propia reserva (requiere el token entregado al reservar). */
export function releaseReservation(reservationId, token, reason = 'cancelada_por_cliente') {
  if (typeof token !== 'string' || token.length < 10) throw new InventoryError('Reserva no encontrada.', 404);
  return closeReservation(reservationId, { status: 'liberada', reason, restock: true, token });
}

/** Uso interno (webhook de pago / admin): la venta queda firme y el stock no vuelve. */
export function confirmReservation(reservationId, reason = 'pago_confirmado') {
  return closeReservation(reservationId, { status: 'confirmada', reason, restock: false });
}

/** Uso interno (admin): cancela y devuelve el stock sin token. */
export function cancelReservationAsAdmin(reservationId, reason = 'cancelada_por_admin') {
  return closeReservation(reservationId, { status: 'liberada', reason, restock: true });
}

/** Extiende la vigencia de reservas activas (ej. al enviar pedido por WhatsApp). */
export async function extendReservations(grants, holdMinutes = config.store.whatsappHoldHours * 60) {
  if (!Array.isArray(grants) || grants.length === 0) return { updated: 0, holdUntil: null };
  const list = grants.slice(0, MAX_LINES);
  const db = getDb();
  const targetHold = Date.now() + holdMinutes * 60_000;
  let updated = 0;
  let maxHoldUntil = null;

  for (const g of list) {
    const reservationId = typeof g?.reservationId === 'string' ? g.reservationId.trim() : '';
    const token = typeof g?.token === 'string' ? g.token : '';
    if (!reservationId || token.length < 10) continue;

    const resRef = db.collection(RESERVATIONS).doc(reservationId);
    const nextHold = await db.runTransaction(async (tx) => {
      const resSnap = await tx.get(resRef);
      if (!resSnap.exists) return null;
      const data = resSnap.data();
      if (data.status !== 'activa' || !safeEqual(sha256(token), data.tokenHash)) return null;
      const extended = Math.max(Number(data.holdUntil) || 0, targetHold);
      tx.update(resRef, { holdUntil: extended });
      return extended;
    });

    if (nextHold !== null) {
      updated++;
      if (maxHoldUntil === null || nextHold > maxHoldUntil) maxHoldUntil = nextHold;
    }
  }

  return { updated, holdUntil: maxHoldUntil };
}

/** Libera reservas vencidas. Devuelve cuántas se liberaron. */
export async function expireReservations(limit = 25) {
  const snap = await getDb()
    .collection(RESERVATIONS)
    .where('holdUntil', '<=', Date.now())
    .limit(limit)
    .get();

  let count = 0;
  for (const doc of snap.docs) {
    const r = await closeReservation(doc.id, { status: 'expirada', reason: 'tiempo_agotado', restock: true });
    if (r.changed) count++;
  }
  return count;
}

// En serverless no hay temporizadores confiables: la expiración se ejecuta de forma
// "perezosa" en cada petición relevante, como máximo una vez por minuto por instancia.
let _lastSweep = 0;
export async function sweepExpiredIfDue() {
  if (Date.now() - _lastSweep < 60_000) return 0;
  _lastSweep = Date.now();
  try {
    return await expireReservations();
  } catch (err) {
    console.error('[inventory] Error liberando reservas vencidas:', err.message);
    return 0;
  }
}

export function __resetSweepForTests() {
  _lastSweep = 0;
}

/** Registra un movimiento de inventario en la colección `stock_movements` (Kardex). */
export async function recordStockMovement({
  productId,
  productName = '',
  previousStock = 0,
  newStock = 0,
  delta = 0,
  reason = 'ajuste_admin',
  note = '',
  actor = '',
}) {
  const id = `mov_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const entry = {
    id,
    productId: String(productId || '').trim(),
    productName: String(productName || '').trim(),
    previousStock: Number(previousStock) || 0,
    newStock: Number(newStock) || 0,
    delta: Number(delta) || 0,
    reason: String(reason || 'ajuste_admin').trim(),
    note: String(note || '').trim().slice(0, 200),
    actor: String(actor || '').trim(),
    createdAt: nowIso(),
  };
  await getDb().collection(MOVEMENTS).doc(id).set(entry);
  return entry;
}

/** Lista los últimos movimientos del Kardex ordenados del más reciente al más antiguo. */
export async function listStockMovements(limit = 30) {
  const snap = await getDb().collection(MOVEMENTS).get();
  const rows = [];
  snap.forEach((d) => rows.push(d.data()));
  return rows
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .slice(0, limit);
}

/** Uso interno (admin): fija la cantidad disponible de un producto en Firestore y registra Kardex. */
export async function setProductStock(
  productId,
  rawQty,
  { reason = 'ajuste_admin', note = '', actor = '' } = {},
) {
  const id = typeof productId === 'string' ? productId.trim() : '';
  const prod = id ? await getProductAsync(id, { includeInactive: true }) : null;
  if (!prod) {
    throw new InventoryError('Producto no encontrado.', 404);
  }

  const qty = Number(rawQty);
  if (!Number.isInteger(qty) || qty < 0 || qty > 10000) {
    throw new InventoryError('Cantidad de stock inválida.', 400);
  }

  const stockRef = getDb().collection(STOCK).doc(id);
  const snap = await stockRef.get();
  const previousStock = snap.exists ? Number(snap.data().Cantidad) || 0 : 0;

  await stockRef.set({ Cantidad: qty }, { merge: true });

  if (qty !== previousStock) {
    await recordStockMovement({
      productId: id,
      productName: prod.nombre,
      previousStock,
      newStock: qty,
      delta: qty - previousStock,
      reason,
      note,
      actor,
    });
  }

  return { id, stock: qty, previousStock };
}
