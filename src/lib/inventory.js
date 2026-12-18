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
import { getCatalog, getProduct, getProductAsync, ensureCatalogSeeded, invalidateCatalogCache, computeProductStock, expandItemsToStockUnits } from './catalog.js';
import { config } from '../config.js';
import { nowIso, round4 } from './util.js';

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
// "perezosa" en cada petición relevante, como máximo una vez cada 5 minutos por instancia.
let _lastSweep = 0;
export async function sweepExpiredIfDue() {
  if (Date.now() - _lastSweep < 5 * 60_000) return 0;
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

/** Registra un movimiento de inventario en la colección `stock_movements` (Kardex) con valoración CPP. */
export async function recordStockMovement({
  productId,
  productName = '',
  movementType = '',
  previousStock = 0,
  newStock = 0,
  delta = 0,
  previousAvgCost = 0,
  newAvgCost = 0,
  unitCost = 0,
  lastPurchaseCost = 0,
  inventoryValue = null,
  reason = 'ajuste_admin',
  note = '',
  actor = '',
}) {
  const id = `mov_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const prevQty = Number(previousStock) || 0;
  const nextQty = Number(newStock) || 0;
  const d = Number(delta) || 0;
  const resolvedType =
    movementType === 'entrada' || movementType === 'salida'
      ? movementType
      : d < 0
        ? 'salida'
        : 'entrada';
  const prevAvg = Math.max(0, round4(Number(previousAvgCost) || 0));
  const nextAvg = Math.max(0, round4(Number(newAvgCost !== undefined ? newAvgCost : prevAvg) || 0));
  const lastCost = Math.max(0, round4(Number(lastPurchaseCost !== undefined ? lastPurchaseCost : nextAvg) || 0));
  const computedValue =
    inventoryValue !== null && inventoryValue !== undefined && Number.isFinite(Number(inventoryValue))
      ? Math.max(0, round4(Number(inventoryValue)))
      : nextQty <= 0
        ? 0
        : round4(nextQty * nextAvg);

  const entry = {
    id,
    productId: String(productId || '').trim(),
    productName: String(productName || '').trim(),
    movementType: resolvedType,
    previousStock: prevQty,
    newStock: nextQty,
    delta: d,
    previousAvgCost: prevAvg,
    newAvgCost: nextAvg,
    unitCost: Math.max(0, round4(Number(unitCost !== undefined ? unitCost : nextAvg) || 0)),
    lastPurchaseCost: lastCost,
    inventoryValue: computedValue,
    reason: String(reason || 'ajuste_admin').trim(),
    note: String(note || '').trim().slice(0, 200),
    actor: String(actor || '').trim(),
    createdAt: nowIso(),
  };
  await getDb().collection(MOVEMENTS).doc(id).set(entry);
  return entry;
}

/**
 * Motor puro de cálculo de Costo Promedio Ponderado (CPP).
 * Mantiene al menos 4 decimales internos; el redondeo a 2 decimales se aplica solo al mostrar.
 */
export function calculateCppMovement({
  movementType,
  currentStock = 0,
  currentAvgCost = 0,
  currentLastPurchaseCost = null,
  units,
  unitCost = null,
}) {
  const type = String(movementType || '').trim().toLowerCase();
  if (type !== 'entrada' && type !== 'salida') {
    throw new InventoryError('El tipo de movimiento debe ser "entrada" o "salida".', 400);
  }

  const qty = Number(units);
  if (!Number.isInteger(qty) || qty < 1 || qty > 10000) {
    throw new InventoryError('Las unidades deben ser un número entero entre 1 y 10.000.', 400);
  }

  const previousStock = Math.max(0, Math.floor(Number(currentStock) || 0));
  const previousAvgCost = Math.max(0, round4(Number(currentAvgCost) || 0));
  const previousLastCost = Math.max(
    0,
    round4(
      currentLastPurchaseCost !== null && currentLastPurchaseCost !== undefined
        ? Number(currentLastPurchaseCost) || 0
        : previousAvgCost,
    ),
  );

  if (type === 'entrada') {
    const incomingUnitCost = Number(unitCost);
    if (unitCost === null || unitCost === undefined || unitCost === '' || !Number.isFinite(incomingUnitCost) || incomingUnitCost < 0) {
      throw new InventoryError('Debes indicar un costo unitario válido (mayor o igual a 0) para la entrada.', 400);
    }

    const cleanIncoming = round4(incomingUnitCost);
    const currentInventoryValue = previousStock === 0 ? 0 : round4(previousStock * previousAvgCost);
    const incomingValue = round4(qty * cleanIncoming);
    const newStock = previousStock + qty;
    const newAvgCost =
      previousStock === 0 ? cleanIncoming : round4((currentInventoryValue + incomingValue) / newStock);
    const lastPurchaseCost = cleanIncoming;
    const inventoryValue = round4(newStock * newAvgCost);
    const costIncreased = newAvgCost > 0 && lastPurchaseCost > newAvgCost;
    const diffPercent =
      newAvgCost > 0 ? round4(((lastPurchaseCost - newAvgCost) / newAvgCost) * 100) : 0;

    return {
      movementType: 'entrada',
      units: qty,
      delta: qty,
      previousStock,
      newStock,
      previousAvgCost,
      newAvgCost,
      unitCost: cleanIncoming,
      lastPurchaseCost,
      inventoryValue,
      costIncreased,
      diffPercent,
    };
  }

  // Salida: NO modifica el Costo Promedio Ponderado ni el Último Costo de Compra.
  if (qty > previousStock) {
    throw new InventoryError(
      `Stock insuficiente para registrar la salida (disponible: ${previousStock}, solicitado: ${qty}).`,
      409,
    );
  }

  const newStock = previousStock - qty;
  const newAvgCost = previousAvgCost;
  const lastPurchaseCost = previousLastCost;
  const inventoryValue = newStock === 0 ? 0 : round4(newStock * newAvgCost);
  const costIncreased = newAvgCost > 0 && lastPurchaseCost > newAvgCost;
  const diffPercent =
    newAvgCost > 0 ? round4(((lastPurchaseCost - newAvgCost) / newAvgCost) * 100) : 0;

  return {
    movementType: 'salida',
    units: qty,
    delta: -qty,
    previousStock,
    newStock,
    previousAvgCost,
    newAvgCost,
    unitCost: previousAvgCost,
    lastPurchaseCost,
    inventoryValue,
    costIncreased,
    diffPercent,
  };
}

/**
 * Registra atómicamente una Entrada (compra/reposición) o Salida (venta/baja)
 * aplicando el método de Costo Promedio Ponderado (CPP) y guardando el Kardex.
 */
export async function registerInventoryMovement(
  productId,
  { type, qty, unitCost = null, reason = '', note = '', actor = '' } = {},
) {
  const id = typeof productId === 'string' ? productId.trim() : '';
  if (!id) throw new InventoryError('Producto no encontrado.', 404);

  await ensureCatalogSeeded();

  const db = getDb();
  const prodRef = db.collection('products').doc(id);
  const stockRef = db.collection(STOCK).doc(id);
  const movId = `mov_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const movRef = db.collection(MOVEMENTS).doc(movId);

  const result = await db.runTransaction(async (tx) => {
    const [prodSnap, stockSnap] = await Promise.all([tx.get(prodRef), tx.get(stockRef)]);
    if (!prodSnap.exists) {
      throw new InventoryError('Producto no encontrado.', 404);
    }

    const prodData = prodSnap.data() || {};
    if (prodData.isCombo) {
      throw new InventoryError(
        'Los combos no tienen stock físico propio. Registra el movimiento en sus productos base.',
        400,
      );
    }

    const currentStock = stockSnap.exists ? Number(stockSnap.data().Cantidad) || 0 : 0;
    const currentAvgCost = Number(prodData.costo) || 0;
    const currentLastPurchaseCost =
      prodData.ultimo_costo_compra !== undefined && prodData.ultimo_costo_compra !== null
        ? Number(prodData.ultimo_costo_compra) || 0
        : currentAvgCost;

    const calc = calculateCppMovement({
      movementType: type,
      currentStock,
      currentAvgCost,
      currentLastPurchaseCost,
      units: qty,
      unitCost,
    });

    const stamp = nowIso();
    tx.set(stockRef, { Cantidad: calc.newStock }, { merge: true });

    if (calc.movementType === 'entrada') {
      tx.set(
        prodRef,
        {
          costo: calc.newAvgCost,
          ultimo_costo_compra: calc.lastPurchaseCost,
          updatedAt: stamp,
        },
        { merge: true },
      );
    }

    const resolvedReason =
      String(reason || '').trim() ||
      (calc.movementType === 'entrada' ? 'reposicion_compra' : 'salida_baja');

    const movement = {
      id: movId,
      productId: id,
      productName: String(prodData.nombre || id).trim(),
      movementType: calc.movementType,
      previousStock: calc.previousStock,
      newStock: calc.newStock,
      delta: calc.delta,
      previousAvgCost: calc.previousAvgCost,
      newAvgCost: calc.newAvgCost,
      unitCost: calc.unitCost,
      lastPurchaseCost: calc.lastPurchaseCost,
      inventoryValue: calc.inventoryValue,
      costIncreased: calc.costIncreased,
      diffPercent: calc.diffPercent,
      reason: resolvedReason,
      note: String(note || '').trim().slice(0, 200),
      actor: String(actor || '').trim(),
      createdAt: stamp,
    };

    tx.set(movRef, movement);
    return movement;
  });

  if (result.movementType === 'entrada') {
    invalidateCatalogCache();
  }

  return result;
}

/** Lista los últimos movimientos del Kardex ordenados del más reciente al más antiguo (máx. `limit` lecturas). */
export async function listStockMovements(limit = 30) {
  const max = Math.max(1, Math.min(200, Math.floor(Number(limit) || 30)));
  const snap = await getDb()
    .collection(MOVEMENTS)
    .orderBy('createdAt', 'desc')
    .limit(max)
    .get();
  const rows = [];
  snap.forEach((d) => rows.push(d.data()));
  return rows.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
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
