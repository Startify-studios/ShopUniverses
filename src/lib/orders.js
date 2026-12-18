// ========================================================
// ORDERS.JS — Órdenes Transaccionales, Cupones y Webhooks
// ========================================================
import crypto from 'node:crypto';
import { config } from '../config.js';
import { getDb } from './firebase.js';
import { getCatalog, expandItemsToStockUnits } from './catalog.js';
import {
  InventoryError,
  confirmReservation,
  cancelReservationAsAdmin,
  recordStockMovement,
} from './inventory.js';
import {
  getStoreSettings,
  applyFlashSale,
  normalizeCouponCode,
  computeCouponDiscount,
} from './promotions.js';
import {
  verifyWompiWebhookSignature,
  fetchWompiTransaction,
  getWompiEnv,
} from './payments/wompi.js';
import { generateOrderCode, nowIso, round4 } from './util.js';

const ORDERS_COL = 'orders';
const STOCK_COL = 'stock';
const RESERVATIONS_COL = 'reservations';
const COUPONS_COL = 'coupons';

export const DEPARTMENTS = [
  'Amazonas',
  'Antioquia',
  'Arauca',
  'Atlántico',
  'Bogotá D.C.',
  'Bolívar',
  'Boyacá',
  'Caldas',
  'Caquetá',
  'Casanare',
  'Cauca',
  'Cesar',
  'Chocó',
  'Córdoba',
  'Cundinamarca',
  'Guainía',
  'Guaviare',
  'Huila',
  'La Guajira',
  'Magdalena',
  'Meta',
  'Nariño',
  'Norte de Santander',
  'Putumayo',
  'Quindío',
  'Risaralda',
  'San Andrés y Providencia',
  'Santander',
  'Sucre',
  'Tolima',
  'Valle del Cauca',
  'Vaupés',
  'Vichada',
];

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/** Valida los datos del comprador y el consentimiento legal colombiano (Ley 1581 / Ley 2300). */
export function validateCustomer(raw, { deliveryMethod = 'envio' } = {}) {
  if (!raw || typeof raw !== 'object') {
    throw new InventoryError('Datos del cliente inválidos.', 400);
  }

  const isPickup = deliveryMethod === 'entrega_personal';
  const name = String(raw.name || '').trim();
  const email = String(raw.email || '').trim().toLowerCase();
  const phone = String(raw.phone || '').trim();
  const phoneDigits = phone.replace(/\D/g, '');
  const document = String(raw.document || '').trim().slice(0, 30);
  const department = String(raw.department || '').trim();
  const city = String(raw.city || '').trim();
  const address = String(raw.address || '').trim();
  const notes = String(raw.notes || '').trim().slice(0, 300);

  if (name.length < 3) throw new InventoryError('Ingresa tu nombre completo (mínimo 3 caracteres).', 400);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new InventoryError('Ingresa un correo electrónico válido.', 400);
  }
  if (phoneDigits.length < 7) throw new InventoryError('Ingresa un número celular válido.', 400);
  if (!isPickup) {
    if (!department) throw new InventoryError('Selecciona un departamento.', 400);
    if (city.length < 2) throw new InventoryError('Ingresa tu ciudad o municipio.', 400);
    if (address.length < 5) throw new InventoryError('Ingresa la dirección completa de entrega.', 400);
  }

  // Regla SIC / Ley 1581 de 2012: consentimiento obligatorio explícito
  if (raw.acceptTerms !== true) {
    throw new InventoryError(
      'Debes aceptar la Política de Tratamiento de Información y los Términos y Condiciones.',
      400,
    );
  }

  return {
    customer: {
      name,
      email,
      phone,
      document,
      department: isPickup ? department || '' : department,
      city: isPickup ? city || '' : city,
      address: isPickup ? address || 'Entrega en persona' : address,
      notes,
    },
    consent: {
      acceptTerms: true,
      acceptMarketing: Boolean(raw.acceptMarketing),
      acceptedAt: nowIso(),
    },
  };
}

/**
 * Crea un pedido de forma transaccional en Firestore:
 * - Recalcula precios en servidor (incluyendo Evento Flash).
 * - Valida reservas activas y descuenta faltantes si es necesario.
 * - Valida y consume cupón promocional atómicamente.
 */
export async function createOrder({
  customer: rawCustomer,
  paymentMethod = 'wompi',
  deliveryMethod = 'envio',
  couponCode = null,
  items: rawCartItems = [],
  clientIp = '',
}) {
  if (!['wompi', 'manual', 'whatsapp'].includes(paymentMethod)) {
    throw new InventoryError('Método de pago inválido.', 400);
  }
  if (!['envio', 'entrega_personal'].includes(deliveryMethod)) {
    throw new InventoryError('Modalidad de entrega inválida.', 400);
  }
  if (paymentMethod === 'whatsapp' && deliveryMethod !== 'entrega_personal') {
    throw new InventoryError(
      'Acordar por WhatsApp está disponible únicamente para entrega en persona en Medellín.',
      400,
    );
  }
  if (!Array.isArray(rawCartItems) || rawCartItems.length === 0) {
    throw new InventoryError('El carrito está vacío.', 400);
  }
  if (rawCartItems.length > 60) {
    throw new InventoryError('Demasiados ítems en el pedido.', 400);
  }

  const { customer, consent } = validateCustomer(rawCustomer, { deliveryMethod });
  const { config: catalogCfg, byId: productMap } = await getCatalog({ includeInactive: true });
  const settings = await getStoreSettings();

  const orderItems = [];
  const requiredQty = new Map();
  const uniqueReservations = new Map();
  let subtotal = 0;

  for (const rawItem of rawCartItems) {
    const tipo = rawItem?.tipo || 'producto';
    const origen = rawItem?.origen || 'catalogo';
    const qty = rawItem?.qty !== undefined ? Number(rawItem.qty) : 1;

    if (!Number.isInteger(qty) || qty < 1 || qty > 20) {
      throw new InventoryError('Cantidad inválida en el carrito.', 400);
    }

    if (rawItem?.reservationId && rawItem?.reservationToken) {
      const rId = String(rawItem.reservationId).trim();
      const rTok = String(rawItem.reservationToken);
      if (rId && rTok.length >= 10 && !uniqueReservations.has(rId)) {
        uniqueReservations.set(rId, rTok);
      }
    }

    if (tipo === 'producto') {
      const id = typeof rawItem?.id === 'string' ? rawItem.id.trim() : '';
      const prod = productMap.get(id) || null;
      if (!prod) throw new InventoryError(`Producto inválido: ${id || '(vacío)'}`, 400);

      const unitPrice =
        origen === 'spin'
          ? 0
          : applyFlashSale(prod.precio_referencia, settings.flashSale, prod).precio;

      orderItems.push({
        tipo,
        id: prod.id,
        nombre: prod.nombre,
        imagen: prod.imagen,
        categoria: prod.categoria || '',
        isCombo: Boolean(prod.isCombo),
        origen,
        qty,
        unitPrice,
        lineTotal: unitPrice * qty,
      });

      const expanded = expandItemsToStockUnits([{ id: prod.id, qty }], productMap);
      for (const unit of expanded) {
        requiredQty.set(unit.id, (requiredQty.get(unit.id) || 0) + unit.qty);
      }
      subtotal += unitPrice * qty;
    } else if (tipo === 'spin_base' || tipo === 'spin_premium') {
      const basePrice =
        tipo === 'spin_base'
          ? Number(catalogCfg.spin.precio_base)
          : Number(catalogCfg.spin.premium_precio);
      const unitPrice = applyFlashSale(basePrice, settings.flashSale).precio;

      orderItems.push({
        tipo,
        id: tipo,
        nombre:
          tipo === 'spin_base'
            ? 'Spin ShopUniverses (Paquete Estándar)'
            : 'Spin Premium',
        imagen: '',
        origen: 'spin',
        qty,
        unitPrice,
        lineTotal: unitPrice * qty,
      });

      subtotal += unitPrice * qty;
    } else {
      throw new InventoryError(`Tipo de ítem inválido: ${tipo}`, 400);
    }
  }

  const normCoupon = couponCode ? normalizeCouponCode(couponCode) : '';
  if (couponCode && !normCoupon) {
    throw new InventoryError('El cupón no es válido.', 400);
  }

  const db = getDb();
  const code = generateOrderCode();
  const holdMinutes =
    paymentMethod === 'wompi'
      ? config.store.holdMinutes
      : config.store.whatsappHoldHours * 60;
  const nowMs = Date.now();
  const holdUntil = nowMs + holdMinutes * 60_000;

  return db.runTransaction(async (tx) => {
    // 1. Todas las lecturas primero (requisito de transacciones Firestore)
    const resEntries = [...uniqueReservations.entries()];
    const resRefs = resEntries.map(([id]) => db.collection(RESERVATIONS_COL).doc(id));
    const resSnaps = await Promise.all(resRefs.map((r) => tx.get(r)));

    const prodIds = [...requiredQty.keys()];
    const stockRefs = prodIds.map((id) => db.collection(STOCK_COL).doc(id));
    const stockSnaps = await Promise.all(stockRefs.map((r) => tx.get(r)));

    const couponRef = normCoupon ? db.collection(COUPONS_COL).doc(normCoupon) : null;
    const couponSnap = couponRef ? await tx.get(couponRef) : null;

    // 2. Validar reservas activas del carrito
    const coveredQty = new Map();
    const validResIds = [];
    const validResRefs = [];

    resSnaps.forEach((snap, idx) => {
      if (!snap.exists) return;
      const data = snap.data();
      const [, token] = resEntries[idx];
      if (data.status !== 'activa' || !safeEqual(sha256(token), data.tokenHash)) return;

      validResIds.push(snap.id);
      validResRefs.push(resRefs[idx]);
      for (const it of data.items || []) {
        coveredQty.set(it.id, (coveredQty.get(it.id) || 0) + (Number(it.qty) || 0));
      }
    });

    // 3. Verificar o descontar unidades no cubiertas por reserva previa
    const missingItems = [];
    const missingUpdates = [];
    prodIds.forEach((id, i) => {
      const needed = requiredQty.get(id) || 0;
      const covered = coveredQty.get(id) || 0;
      const missing = Math.max(0, needed - covered);
      if (missing > 0) {
        const snap = stockSnaps[i];
        const disponible = snap.exists ? Number(snap.data().Cantidad) || 0 : 0;
        if (disponible < missing) {
          throw new InventoryError('Stock insuficiente.', 409, [
            { id, disponible, solicitado: missing },
          ]);
        }
        missingItems.push({ id, qty: missing });
        missingUpdates.push({ ref: stockRefs[i], nextQty: disponible - missing });
      }
    });

    // 4. Validar cupón promocional atómicamente
    let appliedCoupon = null;
    let discountAmount = 0;
    let couponData = null;

    if (couponRef) {
      couponData = couponSnap.exists ? couponSnap.data() : null;
      const discount = computeCouponDiscount(couponData, subtotal, orderItems);
      appliedCoupon = {
        code: discount.code,
        type: discount.type,
        value: discount.value,
        scope: discount.scope,
        discountAmount: discount.discountAmount,
      };
      discountAmount = discount.discountAmount;
    }

    // 5. Calcular envío y total
    const netSubtotal = Math.max(0, subtotal - discountAmount);
    const freeMin = Number(settings.freeShippingMin) || 0;
    const flatShip = Number(settings.shippingFlat) || 0;
    const shipping =
      deliveryMethod === 'entrega_personal' || netSubtotal <= 0
        ? 0
        : freeMin > 0 && netSubtotal >= freeMin
          ? 0
          : flatShip;
    const total = netSubtotal + shipping;

    const wompiMin = Number(config.wompi.minOrderCop) || 0;
    if (paymentMethod === 'wompi' && wompiMin > 0 && total < wompiMin) {
      throw new InventoryError(
        `El pago con Wompi está disponible para pedidos desde $ ${wompiMin.toLocaleString('es-CO')} COP. Para montos menores elige Transferencia Nequi / Bancolombia directa.`,
        400,
      );
    }

    // 6. Todas las escrituras al final de la transacción
    for (const upd of missingUpdates) {
      tx.update(upd.ref, { Cantidad: upd.nextQty });
    }

    const reservationIds = [...validResIds];
    for (const ref of validResRefs) {
      tx.update(ref, { holdUntil });
    }

    if (missingItems.length > 0) {
      const orderResId = `ord_${code}`;
      const orderResToken = crypto.randomBytes(24).toString('base64url');
      tx.set(db.collection(RESERVATIONS_COL).doc(orderResId), {
        items: missingItems,
        status: 'activa',
        source: `order_${paymentMethod}`,
        tokenHash: sha256(orderResToken),
        createdAt: nowMs,
        holdUntil,
        closedAt: null,
        reason: null,
      });
      reservationIds.push(orderResId);
    }

    if (couponRef && couponData) {
      tx.update(couponRef, { usedCount: (Number(couponData.usedCount) || 0) + 1 });
    }

    const orderDoc = {
      code,
      status: 'pendiente',
      paymentMethod,
      deliveryMethod,
      paymentEnv: paymentMethod === 'wompi' ? getWompiEnv() : null,
      paymentRef: '',
      customer,
      consent,
      clientIp: String(clientIp || '').slice(0, 64),
      items: orderItems,
      reservationIds,
      flashSale: settings.flashSale?.active ? settings.flashSale : null,
      couponCode: appliedCoupon?.code || null,
      coupon: appliedCoupon,
      subtotal,
      discount: discountAmount,
      shipping,
      total,
      createdAt: nowIso(),
      expiresAt: new Date(holdUntil).toISOString(),
      holdUntil,
      paidAt: null,
      cancelReason: null,
      closedAt: null,
    };

    tx.set(db.collection(ORDERS_COL).doc(code), orderDoc);
    return orderDoc;
  });
}

/** Obtiene una orden por su código (ej. SU-12345). */
export async function getOrderByCode(rawCode) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) return null;
  const snap = await getDb().collection(ORDERS_COL).doc(code).get();
  return snap.exists ? snap.data() : null;
}

/** Marca una orden como pagada y confirma sus reservas de inventario (idempotente). */
export async function markOrderPaid(rawCode, { paymentRef = '', method = null } = {}) {
  const code = String(rawCode || '').trim().toUpperCase();
  const orderRef = getDb().collection(ORDERS_COL).doc(code);
  const snap = await orderRef.get();
  if (!snap.exists) throw new InventoryError('Pedido no encontrado.', 404);

  const order = snap.data();
  if (['pagado', 'enviado', 'entregado'].includes(order.status)) {
    return order;
  }

  for (const resId of order.reservationIds || []) {
    try {
      await confirmReservation(resId, 'pago_confirmado');
    } catch (err) {
      if (err?.status !== 404) throw err;
    }
  }

  const patch = {
    status: 'pagado',
    paidAt: nowIso(),
    holdUntil: null,
    ...(paymentRef ? { paymentRef: String(paymentRef) } : {}),
    ...(method ? { paymentMethod: method } : {}),
  };
  await orderRef.update(patch);

  // Registrar salidas en Kardex descargando al Costo Promedio Ponderado vigente (sin alterarlo).
  try {
    const productItems = (order.items || []).filter((it) => it?.tipo === 'producto' && it?.id);
    if (productItems.length > 0) {
      const { byId: productMap } = await getCatalog({ includeInactive: true });
      const stockUnits = expandItemsToStockUnits(
        productItems.map((it) => ({ id: it.id, qty: Number(it.qty) || 0 })),
        productMap,
      );
      const db = getDb();
      const payLabel = method || order.paymentMethod || 'web';
      for (const unit of stockUnits) {
        const snap = await db.collection(STOCK_COL).doc(unit.id).get();
        const currentStock = snap.exists ? Math.max(0, Number(snap.data().Cantidad) || 0) : 0;
        const prod = productMap.get(unit.id);
        const avgCost = Math.max(0, round4(Number(prod?.costo) || 0));
        const lastCost = Math.max(
          0,
          round4(
            prod?.ultimo_costo_compra !== undefined && prod?.ultimo_costo_compra !== null
              ? Number(prod.ultimo_costo_compra) || 0
              : avgCost,
          ),
        );
        await recordStockMovement({
          productId: unit.id,
          productName: prod?.nombre || unit.id,
          movementType: 'salida',
          previousStock: currentStock + unit.qty,
          newStock: currentStock,
          delta: -unit.qty,
          previousAvgCost: avgCost,
          newAvgCost: avgCost,
          unitCost: avgCost,
          lastPurchaseCost: lastCost,
          inventoryValue: currentStock === 0 ? 0 : round4(currentStock * avgCost),
          reason: 'venta_web',
          note: `Pedido ${code} (${payLabel})`,
          actor: payLabel,
        });
      }
    }
  } catch (err) {
    console.warn('[orders] No se pudo registrar Kardex de venta web:', err?.message || err);
  }

  return { ...order, ...patch };
}

/** Cancela una orden, libera sus reservas de stock y restituye el uso del cupón (idempotente). */
export async function cancelOrder(rawCode, { reason = 'cancelado' } = {}) {
  const code = String(rawCode || '').trim().toUpperCase();
  const db = getDb();
  const orderRef = db.collection(ORDERS_COL).doc(code);
  const snap = await orderRef.get();
  if (!snap.exists) throw new InventoryError('Pedido no encontrado.', 404);

  const order = snap.data();
  if (order.status === 'cancelado') {
    return order;
  }
  if (['enviado', 'entregado'].includes(order.status)) {
    throw new InventoryError('No se puede cancelar un pedido enviado o entregado.', 409);
  }

  for (const resId of order.reservationIds || []) {
    try {
      await cancelReservationAsAdmin(resId, reason);
    } catch (err) {
      if (err?.status !== 404) throw err;
    }
  }

  if (order.couponCode && order.status === 'pendiente') {
    const couponRef = db.collection(COUPONS_COL).doc(order.couponCode);
    await db.runTransaction(async (tx) => {
      const cSnap = await tx.get(couponRef);
      if (!cSnap.exists) return;
      const used = Number(cSnap.data().usedCount) || 0;
      tx.update(couponRef, { usedCount: Math.max(0, used - 1) });
    });
  }

  const patch = {
    status: 'cancelado',
    cancelReason: String(reason || 'cancelado'),
    holdUntil: null,
    closedAt: nowIso(),
  };
  await orderRef.update(patch);
  return { ...order, ...patch };
}

/** Aplica de forma idempotente y segura una actualización de transacción Wompi sobre una orden. */
async function applyWompiTransactionUpdate(order, tx) {
  const status = String(tx?.status || '').trim().toUpperCase();
  const txId = String(tx?.id || '').trim();
  const amountInCents = Number(tx?.amount_in_cents);
  const currency = tx?.currency !== undefined && tx?.currency !== null
    ? String(tx.currency).trim().toUpperCase()
    : 'COP';

  if (currency !== 'COP') {
    throw new InventoryError('La moneda de la transacción no coincide con la orden.', 400);
  }

  const expectedCents = Math.round(Number(order.total) * 100);
  if (amountInCents !== expectedCents) {
    throw new InventoryError('El monto de la transacción no coincide con la orden.', 400);
  }

  const finalizedPaid = ['pagado', 'enviado', 'entregado'].includes(order.status);

  if (status === 'APPROVED') {
    const updated = await markOrderPaid(order.code, { paymentRef: txId, method: 'wompi' });
    return { ok: true, code: order.code, status, order: updated };
  }

  if (['DECLINED', 'VOIDED', 'ERROR'].includes(status)) {
    if (finalizedPaid) {
      return { ok: true, code: order.code, status, ignored: 'already_paid', order };
    }
    const updated = await cancelOrder(order.code, { reason: `wompi_${status.toLowerCase()}` });
    return { ok: true, code: order.code, status, order: updated };
  }

  return { ok: true, code: order.code, status, order };
}

/** Procesa eventos Webhook firmados desde Wompi de forma idempotente. */
export async function handleWompiWebhook(payload, headerChecksum) {
  verifyWompiWebhookSignature(payload, headerChecksum);

  if (payload?.event !== 'transaction.updated') {
    return { ok: true, ignored: 'event_type' };
  }

  const tx = payload?.data?.transaction || {};
  const reference = String(tx.reference || '').trim().toUpperCase();

  const order = await getOrderByCode(reference);
  if (!order) {
    return { ok: true, ignored: 'order_not_found' };
  }

  const result = await applyWompiTransactionUpdate(order, tx);
  return {
    ok: result.ok,
    code: result.code,
    status: result.status,
    ...(result.ignored ? { ignored: result.ignored } : {}),
  };
}

/** Reconcilia una orden pendiente consultando la transacción directamente en la API de Wompi. */
export async function reconcileWompiTransaction(rawCode, txId, { fetchImpl } = {}) {
  const order = await getOrderByCode(rawCode);
  if (!order) return null;
  if (order.paymentMethod !== 'wompi' || order.status !== 'pendiente') {
    return order;
  }

  const tx = await fetchWompiTransaction(txId, { fetchImpl });
  if (!tx) return order;

  const txRef = String(tx.reference || '').trim().toUpperCase();
  if (txRef !== order.code) {
    return order;
  }

  try {
    const result = await applyWompiTransactionUpdate(order, tx);
    return result.order || order;
  } catch (err) {
    console.warn('[wompi] Reconciliación descartada:', err?.message || err);
    return order;
  }
}

/** Lista los pedidos ordenados del más reciente al más antiguo. */
export async function listOrders({
  status = '',
  includeArchived = false,
  onlyArchived = false,
  from = '',
  to = '',
} = {}) {
  const filter = String(status || '').trim().toLowerCase();
  const fromDate = /^\d{4}-\d{2}-\d{2}$/.test(String(from || '').trim()) ? String(from).trim() : '';
  const toDate = /^\d{4}-\d{2}-\d{2}$/.test(String(to || '').trim()) ? String(to).trim() : '';
  const snap = await getDb().collection(ORDERS_COL).get();
  const items = [];
  snap.forEach((doc) => {
    const data = doc.data();
    const isArchived = Boolean(data.archived);
    if (onlyArchived && !isArchived) return;
    if (!onlyArchived && !includeArchived && isArchived) return;
    if (filter && data.status !== filter) return;
    const day = String(data.createdAt || '').slice(0, 10);
    if (fromDate && (!day || day < fromDate)) return;
    if (toDate && (!day || day > toDate)) return;
    items.push(data);
  });
  return items.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

function escapeCsvCell(val) {
  let s = String(val ?? '').replace(/\r?\n/g, ' ').trim();
  if (/^[=+\-@]/.test(s)) s = `'${s}`;
  if (/[;"]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export const EXTERNAL_CHANNELS = ['presencial', 'whatsapp', 'instagram', 'otro'];
export const EXTERNAL_PAYMENT_METHODS = ['efectivo', 'transferencia', 'datafono', 'otro'];

/**
 * Registra una venta externa (presencial, WhatsApp, Instagram, etc.) desde el panel admin.
 * Descuenta stock atómicamente en Firestore y registra cada salida en el Kardex.
 */
export async function createExternalSale({
  items: rawItems = [],
  customer: rawCustomer = {},
  channel = 'presencial',
  paymentMethod = 'efectivo',
  paymentRef = '',
  discount = 0,
  shipping = 0,
  status = 'entregado',
  actor = {},
}) {
  const normChannel = EXTERNAL_CHANNELS.includes(String(channel || '').trim().toLowerCase())
    ? String(channel).trim().toLowerCase()
    : 'presencial';
  const normPay = EXTERNAL_PAYMENT_METHODS.includes(String(paymentMethod || '').trim().toLowerCase())
    ? String(paymentMethod).trim().toLowerCase()
    : 'efectivo';
  const normStatus = String(status || '').trim().toLowerCase() === 'pagado' ? 'pagado' : 'entregado';

  const customerName = String(rawCustomer?.name || '').trim();
  if (customerName.length < 2) {
    throw new InventoryError('Ingresa el nombre del cliente (mínimo 2 caracteres).', 400);
  }
  const customerPhone = String(rawCustomer?.phone || '').trim().slice(0, 30);
  const customerEmail = String(rawCustomer?.email || '').trim().toLowerCase().slice(0, 120);
  const customerCity = String(rawCustomer?.city || '').trim().slice(0, 80) || 'Medellín';
  const customerNotes = String(rawCustomer?.notes || '').trim().slice(0, 300);

  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new InventoryError('Agrega al menos un producto a la venta externa.', 400);
  }
  if (rawItems.length > 40) {
    throw new InventoryError('Demasiados productos en una sola venta.', 400);
  }

  const mergedQty = new Map();
  for (const row of rawItems) {
    const id = String(row?.id || '').trim();
    const qty = Number(row?.qty);
    if (!id) continue;
    if (!Number.isInteger(qty) || qty < 1 || qty > 50) {
      throw new InventoryError('Las cantidades deben ser números enteros entre 1 y 50.', 400);
    }
    mergedQty.set(id, (mergedQty.get(id) || 0) + qty);
  }
  if (mergedQty.size === 0) {
    throw new InventoryError('Agrega al menos un producto válido a la venta.', 400);
  }

  const { byId: productMap } = await getCatalog({ includeInactive: true });
  const settings = await getStoreSettings();
  const orderItems = [];
  let subtotal = 0;

  const stockUnits = new Map();
  for (const [id, qty] of mergedQty.entries()) {
    const prod = productMap.get(id);
    if (!prod) throw new InventoryError(`Producto no encontrado: ${id}`, 400);
    const unitPrice = applyFlashSale(prod.precio_referencia, settings.flashSale, prod).precio;
    const lineTotal = unitPrice * qty;
    orderItems.push({
      tipo: 'producto',
      id: prod.id,
      nombre: prod.nombre,
      imagen: prod.imagen,
      categoria: prod.categoria || '',
      isCombo: Boolean(prod.isCombo),
      origen: 'venta_externa',
      qty,
      unitPrice,
      lineTotal,
    });
    subtotal += lineTotal;
    for (const unit of expandItemsToStockUnits([{ id: prod.id, qty }], productMap)) {
      stockUnits.set(unit.id, (stockUnits.get(unit.id) || 0) + unit.qty);
    }
  }

  const cleanDiscount = Math.min(subtotal, Math.max(0, Math.round(Number(discount) || 0)));
  const cleanShipping = Math.max(0, Math.round(Number(shipping) || 0));
  const total = Math.max(0, subtotal - cleanDiscount) + cleanShipping;

  const db = getDb();
  const code = generateOrderCode();
  const stamp = nowIso();
  const prodIds = [...stockUnits.keys()];
  const actorEmail = String(actor?.email || 'admin').trim().toLowerCase();
  const actorName = String(actor?.name || actorEmail).trim();

  const { orderDoc, stockChanges } = await db.runTransaction(async (tx) => {
    const stockRefs = prodIds.map((id) => db.collection(STOCK_COL).doc(id));
    const stockSnaps = await Promise.all(stockRefs.map((ref) => tx.get(ref)));

    const changes = [];
    prodIds.forEach((id, idx) => {
      const qty = stockUnits.get(id);
      const snap = stockSnaps[idx];
      const previousStock = snap.exists ? Number(snap.data().Cantidad) || 0 : 0;
      if (previousStock < qty) {
        const prodName = productMap.get(id)?.nombre || id;
        throw new InventoryError(
          `Stock insuficiente para "${prodName}" (disponible: ${previousStock}, solicitado: ${qty}).`,
          409,
        );
      }
      const nextStock = previousStock - qty;
      const prod = productMap.get(id);
      const avgCost = Math.max(0, round4(Number(prod?.costo) || 0));
      const lastPurchaseCost = Math.max(
        0,
        round4(
          prod?.ultimo_costo_compra !== undefined && prod?.ultimo_costo_compra !== null
            ? Number(prod.ultimo_costo_compra) || 0
            : avgCost,
        ),
      );
      changes.push({
        ref: stockRefs[idx],
        productId: id,
        productName: prod?.nombre || id,
        previousStock,
        newStock: nextStock,
        delta: -qty,
        avgCost,
        lastPurchaseCost,
        inventoryValue: nextStock === 0 ? 0 : round4(nextStock * avgCost),
      });
    });

    for (const ch of changes) {
      tx.set(ch.ref, { Cantidad: ch.newStock }, { merge: true });
    }

    const doc = {
      code,
      status: normStatus,
      source: 'venta_externa',
      channel: normChannel,
      createdBy: actorEmail,
      createdByName: actorName,
      paymentMethod: normPay,
      paymentRef: String(paymentRef || '').trim().slice(0, 80) || null,
      deliveryMethod: cleanShipping > 0 ? 'envio' : 'entrega_personal',
      customer: {
        name: customerName,
        email: customerEmail,
        phone: customerPhone,
        document: '',
        department: '',
        city: customerCity,
        address: cleanShipping > 0 ? customerCity : 'Entrega en persona',
        notes: customerNotes,
      },
      items: orderItems,
      subtotal,
      discount: cleanDiscount,
      couponCode: null,
      shipping: cleanShipping,
      total,
      reservationIds: [],
      createdAt: stamp,
      paidAt: stamp,
      deliveredAt: normStatus === 'entregado' ? stamp : null,
      expiresAt: stamp,
      archived: false,
    };

    tx.set(db.collection(ORDERS_COL).doc(code), doc);
    return { orderDoc: doc, stockChanges: changes };
  });

  // Registrar salidas en Kardex (no bloquea la venta si falla el log)
  for (const ch of stockChanges) {
    try {
      await recordStockMovement({
        productId: ch.productId,
        productName: ch.productName,
        movementType: 'salida',
        previousStock: ch.previousStock,
        newStock: ch.newStock,
        delta: ch.delta,
        previousAvgCost: ch.avgCost,
        newAvgCost: ch.avgCost,
        unitCost: ch.avgCost,
        lastPurchaseCost: ch.lastPurchaseCost,
        inventoryValue: ch.inventoryValue,
        reason: 'venta_externa',
        note: `Venta ${code} (${normChannel})`,
        actor: actorEmail,
      });
    } catch (err) {
      console.warn('[orders] No se pudo registrar Kardex de venta externa:', err?.message || err);
    }
  }

  return orderDoc;
}

/** Genera un CSV compatible con Excel en español (BOM UTF-8 y separador ';') de los pedidos. */
export function ordersToCsv(orders = []) {
  const header = [
    'Codigo',
    'Fecha',
    'Estado',
    'Archivado',
    'Canal',
    'RegistradoPor',
    'Cliente',
    'Email',
    'Telefono',
    'Modalidad',
    'Ciudad',
    'Departamento',
    'MetodoPago',
    'Cupon',
    'Productos',
    'Subtotal',
    'Descuento',
    'Envio',
    'Total',
    'Guia',
  ];
  const rows = [header.join(';')];
  for (const o of orders) {
    const itemsText = (o.items || [])
      .map((it) => `${it.qty || 1}x ${it.nombre || it.id || ''}`)
      .join(' | ');
    const cols = [
      o.code || '',
      o.createdAt || '',
      o.status || '',
      o.archived ? 'Si' : 'No',
      o.source === 'venta_externa' ? `Externa (${o.channel || 'presencial'})` : 'Tienda web',
      o.createdByName || o.createdBy || 'Cliente web',
      o.customer?.name || '',
      o.customer?.email || '',
      o.customer?.phone || '',
      o.deliveryMethod === 'entrega_personal' ? 'Entrega en persona' : 'Envio nacional',
      o.customer?.city || '',
      o.customer?.department || '',
      o.paymentMethod || '',
      o.couponCode || '',
      itemsText,
      Number(o.subtotal) || 0,
      Number(o.discount) || 0,
      Number(o.shipping) || 0,
      Number(o.total) || 0,
      o.tracking || '',
    ];
    rows.push(cols.map(escapeCsvCell).join(';'));
  }
  return `\uFEFF${rows.join('\r\n')}\r\n`;
}

/** Archiva pedidos entregados (y opcionalmente pagados) para reiniciar el resumen sin perder respaldo. */
export async function archiveClosedOrders({ includePaid = false } = {}) {
  const allowed = new Set(includePaid ? ['entregado', 'pagado'] : ['entregado']);
  const col = getDb().collection(ORDERS_COL);
  const snap = await col.get();
  const stamp = nowIso();
  const updates = [];
  snap.forEach((doc) => {
    const data = doc.data();
    if (!data.archived && allowed.has(data.status)) {
      updates.push(col.doc(doc.id).update({ archived: true, archivedAt: stamp }));
    }
  });
  await Promise.all(updates);
  return { archivedCount: updates.length };
}

/** Elimina físicamente pedidos cancelados (pruebas o abandonados) de Firestore. */
export async function purgeCancelledOrders() {
  const col = getDb().collection(ORDERS_COL);
  const snap = await col.get();
  const deletes = [];
  snap.forEach((doc) => {
    const data = doc.data();
    if (data.status === 'cancelado') {
      deletes.push(col.doc(doc.id).delete());
    }
  });
  await Promise.all(deletes);
  return { deletedCount: deletes.length };
}

/** Marca un pedido pagado como enviado y registra la guía de transporte. */
export async function markOrderShipped(rawCode, { tracking = '' } = {}) {
  const code = String(rawCode || '').trim().toUpperCase();
  const orderRef = getDb().collection(ORDERS_COL).doc(code);
  const snap = await orderRef.get();
  if (!snap.exists) throw new InventoryError('Pedido no encontrado.', 404);

  const order = snap.data();
  if (order.status !== 'pagado') {
    throw new InventoryError('Solo se pueden marcar como enviados los pedidos pagados.', 409);
  }

  const patch = {
    status: 'enviado',
    tracking: String(tracking || '').trim().slice(0, 80),
    shippedAt: nowIso(),
  };
  await orderRef.update(patch);
  return { ...order, ...patch };
}

/** Marca un pedido enviado como entregado. */
export async function markOrderDelivered(rawCode) {
  const code = String(rawCode || '').trim().toUpperCase();
  const orderRef = getDb().collection(ORDERS_COL).doc(code);
  const snap = await orderRef.get();
  if (!snap.exists) throw new InventoryError('Pedido no encontrado.', 404);

  const order = snap.data();
  if (order.status !== 'enviado') {
    throw new InventoryError('Solo se pueden marcar como entregados los pedidos enviados.', 409);
  }

  const patch = {
    status: 'entregado',
    deliveredAt: nowIso(),
  };
  await orderRef.update(patch);
  return { ...order, ...patch };
}

/** Radica una solicitud de Retracto, Reversión de Pago (Dec. 587/2016) o PQRS. */
export async function createPqrsClaim({
  type,
  orderCode = '',
  name,
  email,
  phone,
  document = '',
  reason,
  details = '',
}) {
  const normType = String(type || '').trim().toLowerCase();
  if (!['retracto', 'reversion', 'pqrs'].includes(normType)) {
    throw new InventoryError('Tipo de solicitud inválido.', 400);
  }

  const cleanName = String(name || '').trim();
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanPhone = String(phone || '').trim();
  const phoneDigits = cleanPhone.replace(/\D/g, '');
  const cleanReason = String(reason || '').trim();

  if (cleanName.length < 3) {
    throw new InventoryError('Ingresa tu nombre completo (mínimo 3 caracteres).', 400);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw new InventoryError('Ingresa un correo electrónico válido.', 400);
  }
  if (phoneDigits.length < 7) {
    throw new InventoryError('Ingresa un número celular válido.', 400);
  }
  if (!cleanReason) {
    throw new InventoryError('Selecciona o describe el motivo de la solicitud.', 400);
  }

  const radicado = `PQRS-${crypto.randomInt(10000, 100000)}`;
  const claim = {
    radicado,
    type: normType,
    orderCode: String(orderCode || '').trim().toUpperCase().slice(0, 30),
    name: cleanName.slice(0, 120),
    email: cleanEmail.slice(0, 120),
    phone: cleanPhone.slice(0, 30),
    document: String(document || '').trim().slice(0, 30),
    reason: cleanReason.slice(0, 200),
    details: String(details || '').trim().slice(0, 1000),
    status: 'radicado',
    createdAt: nowIso(),
  };

  await getDb().collection('pqrs').doc(radicado).set(claim);
  return claim;
}

export const PQRS_STATUSES = ['radicado', 'en_proceso', 'resuelto', 'cerrado'];

/** Lista las solicitudes PQRS ordenadas de la más reciente a la más antigua. */
export async function listPqrsClaims({ status = '' } = {}) {
  const filter = String(status || '').trim().toLowerCase();
  const snap = await getDb().collection('pqrs').get();
  const items = [];
  snap.forEach((doc) => {
    const data = doc.data();
    if (!filter || data.status === filter) items.push(data);
  });
  return items.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

/** Obtiene una solicitud PQRS por su número de radicado. */
export async function getPqrsByRadicado(rawRadicado) {
  const radicado = String(rawRadicado || '').trim().toUpperCase();
  if (!radicado) return null;
  const snap = await getDb().collection('pqrs').doc(radicado).get();
  return snap.exists ? snap.data() : null;
}

/** Actualiza el estado y nota de resolución de una solicitud PQRS desde el panel admin. */
export async function updatePqrsStatus(rawRadicado, { status, resolutionNote = '' } = {}) {
  const radicado = String(rawRadicado || '').trim().toUpperCase();
  const nextStatus = String(status || '').trim().toLowerCase();
  if (!PQRS_STATUSES.includes(nextStatus)) {
    throw new InventoryError('Estado de PQRS inválido.', 400);
  }

  const ref = getDb().collection('pqrs').doc(radicado);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new InventoryError('Solicitud PQRS no encontrada.', 404);
  }

  const current = snap.data();
  const patch = {
    status: nextStatus,
    resolutionNote: String(resolutionNote || '').trim().slice(0, 600),
    updatedAt: nowIso(),
  };
  await ref.update(patch);
  return { ...current, ...patch };
}
