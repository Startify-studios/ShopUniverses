// ========================================================
// PROMOTIONS.JS — Evento Flash Global, Ajustes y Cupones
// ========================================================
import { config } from '../config.js';
import { getDb, isFirebaseConfigured } from './firebase.js';
import { InventoryError } from './inventory.js';
import { nowIso } from './util.js';

const SETTINGS_COL = 'settings';
const SETTINGS_DOC = 'store';
const COUPONS_COL = 'coupons';

let _settingsCache = null;
let _settingsCacheDb = null;
let _settingsCacheAt = 0;

function normalizeStringList(raw) {
  const arr = Array.isArray(raw) ? raw : typeof raw === 'string' && raw.trim() ? [raw] : [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const val = String(item || '').trim();
    if (val && !seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

function defaultSettings() {
  return {
    flashSale: {
      active: false,
      percent: 0,
      title: '',
      scope: 'all',
      productIds: [],
      categories: [],
    },
    newArrivalsDays: 7,
    shippingFlat: config.store.shippingFlat,
    freeShippingMin: config.store.freeShippingMin,
    manualPaymentInfo:
      'Transferencia Nequi o Bancolombia. Envía tu comprobante por WhatsApp indicando el código de tu pedido.',
    whatsapp: config.store.whatsapp,
    legalName: config.store.legalName,
    nit: config.store.nit,
    city: config.store.city,
    email: config.store.email,
    taxNotice: 'No responsable de IVA',
  };
}

/** Lee los ajustes dinámicos de la tienda (settings/store) con caché en memoria (60s) para ahorrar lecturas Firestore. */
export async function getStoreSettings() {
  const defaults = defaultSettings();
  if (!isFirebaseConfigured()) return defaults;

  const db = getDb();
  const ttlMs = process.env.NODE_TEST_CONTEXT ? 0 : 60_000;
  if (_settingsCache && _settingsCacheDb === db && Date.now() - _settingsCacheAt < ttlMs) {
    return _settingsCache;
  }

  try {
    const snap = await db.collection(SETTINGS_COL).doc(SETTINGS_DOC).get();
    if (!snap.exists) {
      _settingsCache = defaults;
      _settingsCacheDb = db;
      _settingsCacheAt = Date.now();
      return defaults;
    }
    const data = snap.data() || {};
    const rawFlash = data.flashSale || {};
    const resolved = {
      ...defaults,
      ...data,
      taxNotice:
        typeof data.taxNotice === 'string' && data.taxNotice.trim()
          ? data.taxNotice.trim().slice(0, 120)
          : defaults.taxNotice,
      newArrivalsDays: Math.min(
        90,
        Math.max(1, Math.floor(Number(data.newArrivalsDays) || defaults.newArrivalsDays)),
      ),
      flashSale: {
        ...defaults.flashSale,
        ...rawFlash,
        scope: rawFlash.scope === 'selected' ? 'selected' : 'all',
        productIds: normalizeStringList(rawFlash.productIds),
        categories: normalizeStringList(rawFlash.categories),
      },
    };
    _settingsCache = resolved;
    _settingsCacheDb = db;
    _settingsCacheAt = Date.now();
    return resolved;
  } catch (err) {
    console.warn('[promotions] No se pudieron leer ajustes desde Firestore:', err.message);
    return defaults;
  }
}

/** Actualiza parcialmente los ajustes de la tienda en settings/store. */
export async function updateStoreSettings(patch = {}) {
  const current = await getStoreSettings();
  const next = {
    ...current,
    ...patch,
    ...(patch.taxNotice !== undefined
      ? {
          taxNotice:
            String(patch.taxNotice || '').trim().slice(0, 120) || 'No responsable de IVA',
        }
      : {}),
    newArrivalsDays:
      patch.newArrivalsDays !== undefined
        ? Math.min(90, Math.max(1, Math.floor(Number(patch.newArrivalsDays) || 7)))
        : current.newArrivalsDays,
    flashSale: patch.flashSale
      ? {
          active: Boolean(patch.flashSale.active),
          percent: Math.min(90, Math.max(0, Number(patch.flashSale.percent) || 0)),
          title: String(patch.flashSale.title || '').trim(),
          scope: patch.flashSale.scope === 'selected' ? 'selected' : 'all',
          productIds: normalizeStringList(patch.flashSale.productIds),
          categories: normalizeStringList(patch.flashSale.categories),
        }
      : current.flashSale,
    updatedAt: nowIso(),
  };

  await getDb().collection(SETTINGS_COL).doc(SETTINGS_DOC).set(next, { merge: true });
  _settingsCache = next;
  _settingsCacheDb = getDb();
  _settingsCacheAt = Date.now();
  return next;
}

/** Determina si el Evento Flash aplica a un producto específico (o globalmente si product es null). */
export function doesFlashSaleApply(flashSale, product = null) {
  const pct = Number(flashSale?.percent) || 0;
  if (!flashSale?.active || pct <= 0 || pct > 90) return false;

  const scope = flashSale.scope === 'selected' ? 'selected' : 'all';
  const productIds = Array.isArray(flashSale.productIds) ? flashSale.productIds : [];
  const categories = Array.isArray(flashSale.categories) ? flashSale.categories : [];

  if (!product) {
    return scope === 'all';
  }

  if (scope === 'selected') {
    if (product.id && productIds.includes(product.id)) return true;
    if (product.categoria && categories.includes(product.categoria)) return true;
    return false;
  }

  // En modo "toda la tienda", los combos no se descuentan doble a menos que se marquen explícitamente
  if (product.isCombo && !productIds.includes(product.id)) {
    return false;
  }
  return true;
}

/** Aplica el descuento del Evento Flash si está activo y corresponde al producto. */
export function applyFlashSale(price, flashSale, product = null) {
  const base = Math.round(Number(price) || 0);
  const pct = Number(flashSale?.percent) || 0;
  if (doesFlashSaleApply(flashSale, product)) {
    return {
      precio: Math.round((base * (100 - pct)) / 100),
      precioOriginal: base,
      descuentoPorcentaje: pct,
    };
  }
  return {
    precio: base,
    precioOriginal: null,
    descuentoPorcentaje: 0,
  };
}

/** Normaliza códigos promocionales a mayúsculas sin caracteres extraños. */
export function normalizeCouponCode(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '');
}

/** Crea o actualiza un cupón promocional en Firestore. */
export async function saveCoupon({
  code,
  type,
  value,
  maxUses,
  minSubtotal = 0,
  active = true,
  scope = 'all',
  productIds = [],
  categories = [],
}) {
  const norm = normalizeCouponCode(code);
  if (norm.length < 3) throw new InventoryError('El código del cupón debe tener al menos 3 caracteres.');
  if (type !== 'percent' && type !== 'fixed') throw new InventoryError('Tipo de cupón inválido.');

  const numValue = Number(value);
  if (!Number.isFinite(numValue) || numValue <= 0) {
    throw new InventoryError('El valor del cupón debe ser mayor a 0.');
  }
  if (type === 'percent' && numValue > 90) {
    throw new InventoryError('El descuento porcentual máximo permitido es 90%.');
  }

  const numMaxUses = Math.floor(Number(maxUses));
  if (!Number.isFinite(numMaxUses) || numMaxUses < 1) {
    throw new InventoryError('El límite de usos debe ser al menos 1.');
  }

  const cleanScope = scope === 'selected' ? 'selected' : 'all';
  const cleanProductIds = cleanScope === 'selected' ? normalizeStringList(productIds) : [];
  const cleanCategories = cleanScope === 'selected' ? normalizeStringList(categories) : [];
  if (cleanScope === 'selected' && cleanProductIds.length === 0 && cleanCategories.length === 0) {
    throw new InventoryError('Selecciona al menos un producto o categoría para este cupón selectivo.', 400);
  }

  const ref = getDb().collection(COUPONS_COL).doc(norm);
  const existing = await ref.get();
  const prev = existing.exists ? existing.data() : null;

  const doc = {
    code: norm,
    type,
    value: Math.round(numValue),
    maxUses: numMaxUses,
    minSubtotal: Math.max(0, Math.round(Number(minSubtotal) || 0)),
    scope: cleanScope,
    productIds: cleanProductIds,
    categories: cleanCategories,
    active: Boolean(active),
    usedCount: prev ? Number(prev.usedCount) || 0 : 0,
    createdAt: prev?.createdAt || nowIso(),
    updatedAt: nowIso(),
  };

  await ref.set(doc);
  return doc;
}

/** Obtiene un cupón por su código o null si no existe. */
export async function getCoupon(rawCode) {
  const code = normalizeCouponCode(rawCode);
  if (!code) return null;
  const snap = await getDb().collection(COUPONS_COL).doc(code).get();
  return snap.exists ? snap.data() : null;
}

/** Lista todos los cupones configurados. */
export async function listCoupons() {
  const snap = await getDb().collection(COUPONS_COL).get();
  const list = [];
  snap.forEach((doc) => list.push(doc.data()));
  return list;
}

/** Evalúa validez y monto de descuento de un cupón sobre un subtotal y (opcionalmente) lista de ítems. */
export function computeCouponDiscount(coupon, subtotal, items = null) {
  if (!coupon || !coupon.active) {
    throw new InventoryError('El cupón no es válido o está inactivo.', 404);
  }

  const maxUses = Number(coupon.maxUses) || 0;
  const usedCount = Number(coupon.usedCount) || 0;
  if (maxUses > 0 && usedCount >= maxUses) {
    throw new InventoryError('Lo sentimos, este cupón ya alcanzó el límite máximo de usos.', 409);
  }

  const totalBase = Math.max(0, Number(subtotal) || 0);
  const minSubtotal = Number(coupon.minSubtotal) || 0;
  if (totalBase < minSubtotal) {
    throw new InventoryError('El subtotal no alcanza el monto mínimo para este cupón.', 400);
  }

  const isSelective = coupon.scope === 'selected';
  const prodIds = Array.isArray(coupon.productIds) ? coupon.productIds : [];
  const cats = Array.isArray(coupon.categories) ? coupon.categories : [];

  let eligibleBase = totalBase;
  if (isSelective && Array.isArray(items) && items.length > 0) {
    eligibleBase = 0;
    for (const it of items) {
      const id = String(it?.id || '').trim();
      const cat = String(it?.categoria || '').trim();
      const lineTotal = Math.max(0, Number(it?.lineTotal) || 0);
      if ((id && prodIds.includes(id)) || (cat && cats.includes(cat))) {
        eligibleBase += lineTotal;
      }
    }
    if (eligibleBase <= 0) {
      throw new InventoryError(
        'Este cupón solo aplica a productos o categorías seleccionadas que no están en tu carrito.',
        400,
      );
    }
  }

  const val = Number(coupon.value) || 0;
  const discountAmount =
    coupon.type === 'percent'
      ? Math.min(eligibleBase, Math.round((eligibleBase * val) / 100))
      : Math.min(eligibleBase, Math.round(val));

  return {
    code: coupon.code,
    type: coupon.type,
    value: val,
    scope: isSelective ? 'selected' : 'all',
    eligibleSubtotal: eligibleBase,
    discountAmount,
    remainingUses: Math.max(0, maxUses - usedCount),
  };
}

/** Valida un cupón en Firestore contra un subtotal (y opcionalmente ítems) específico. */
export async function validateCoupon(rawCode, subtotal, items = null) {
  const coupon = await getCoupon(rawCode);
  return computeCouponDiscount(coupon, Math.max(0, Number(subtotal) || 0), items);
}

/** Activa o desactiva un cupón existente en Firestore. */
export async function toggleCouponActive(rawCode) {
  const coupon = await getCoupon(rawCode);
  if (!coupon) {
    throw new InventoryError('Cupón no encontrado.', 404);
  }

  const nextActive = !coupon.active;
  const updatedAt = nowIso();
  await getDb().collection(COUPONS_COL).doc(coupon.code).update({
    active: nextActive,
    updatedAt,
  });

  return { ...coupon, active: nextActive, updatedAt };
}

/** Elimina un cupón específico de Firestore. */
export async function deleteCoupon(rawCode) {
  const code = normalizeCouponCode(rawCode);
  if (!code) throw new InventoryError('Código de cupón inválido.', 400);
  const ref = getDb().collection(COUPONS_COL).doc(code);
  const snap = await ref.get();
  if (!snap.exists) throw new InventoryError('Cupón no encontrado.', 404);
  await ref.delete();
  return { code };
}

/** Elimina todos los cupones inactivos o que ya alcanzaron su límite de usos. */
export async function cleanupCoupons() {
  const col = getDb().collection(COUPONS_COL);
  const snap = await col.get();
  const deletes = [];
  snap.forEach((doc) => {
    const c = doc.data() || {};
    const maxUses = Number(c.maxUses) || 0;
    const usedCount = Number(c.usedCount || 0);
    if (!c.active || (maxUses > 0 && usedCount >= maxUses)) {
      deletes.push(col.doc(doc.id).delete());
    }
  });
  await Promise.all(deletes);
  return { deletedCount: deletes.length };
}

/** Apaga y limpia el título/porcentaje y selección del Evento Flash. */
export async function resetFlashSale() {
  return updateStoreSettings({
    flashSale: {
      active: false,
      percent: 0,
      title: '',
      scope: 'all',
      productIds: [],
      categories: [],
    },
  });
}
