// ========================================================
// CATALOG.JS — Catálogo Dinámico (Firestore + Semilla JSON)
// --------------------------------------------------------
// `data/inventario.json` actúa como semilla inicial y respaldo offline.
// Una vez inicializada, la colección `products` en Firestore es la
// autoridad del catálogo editable desde el panel `/admin/productos`.
// El campo "costo" es interno y NUNCA se expone al navegador.
// ========================================================
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { getDb, isFirebaseConfigured } from './firebase.js';
import { applyFlashSale } from './promotions.js';
import { slugify, nowIso, round4 } from './util.js';

const CATALOG_FILE = path.join(config.dataDir, 'inventario.json');
const PRODUCTS_COL = 'products';
const STOCK_COL = 'stock';

let _seedCache = null;
let _seedMtime = 0;

let _fsCache = null;
let _fsCacheDb = null;
let _fsCacheAt = 0;

function catalogError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

const DEFAULT_IMAGE = '/assets/img/perfil/2.webp';
export const MAX_PRODUCT_IMAGES = 6;

export function normalizeImagesList(rawImages, fallbackImagen = '') {
  const list = [];
  const seen = new Set();
  const push = (val) => {
    const clean = String(val || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    list.push(clean);
  };

  if (Array.isArray(rawImages)) {
    for (const img of rawImages) push(img);
  } else if (typeof rawImages === 'string' && rawImages.trim()) {
    for (const img of rawImages.split(/[\r\n,]+/)) push(img);
  }

  if (fallbackImagen) {
    const cleanFallback = String(fallbackImagen).trim();
    if (cleanFallback && !seen.has(cleanFallback)) {
      list.unshift(cleanFallback);
      seen.add(cleanFallback);
    }
  }

  if (list.length === 0) {
    list.push(DEFAULT_IMAGE);
  }
  return list.slice(0, MAX_PRODUCT_IMAGES);
}

export function normalizeComboItems(rawItems) {
  if (!Array.isArray(rawItems)) return [];
  const merged = new Map();
  for (const row of rawItems) {
    const productId = String(row?.productId || row?.id || '').trim();
    const qty = Math.floor(Number(row?.qty) || 0);
    if (!productId || !Number.isFinite(qty) || qty < 1) continue;
    merged.set(productId, Math.min(20, (merged.get(productId) || 0) + qty));
  }
  return [...merged.entries()].map(([productId, qty]) => ({ productId, qty }));
}

function normalizeProductDoc(id, data = {}) {
  const imagenes = normalizeImagesList(data.imagenes, data.imagen);
  const comboItems = normalizeComboItems(data.comboItems);
  const isCombo = Boolean(data.isCombo) && comboItems.length > 0;
  return {
    id: data.id || id,
    nombre: String(data.nombre || '').trim(),
    imagen: imagenes[0],
    imagenes,
    descripcion: String(data.descripcion || '').trim().slice(0, 600),
    precio_referencia: Math.max(0, Math.round(Number(data.precio_referencia) || 0)),
    costo: Math.max(0, round4(Number(data.costo) || 0)),
    ultimo_costo_compra: Math.max(
      0,
      round4(
        data.ultimo_costo_compra !== undefined && data.ultimo_costo_compra !== null
          ? Number(data.ultimo_costo_compra) || 0
          : Number(data.costo) || 0,
      ),
    ),
    categoria: String(data.categoria || (isCombo ? 'Combos' : 'Otros')).trim() || 'Otros',
    flags: {
      catalogo: Boolean(data.flags?.catalogo),
      spin_estandar: isCombo ? false : Boolean(data.flags?.spin_estandar),
      spin_premium: isCombo ? false : Boolean(data.flags?.spin_premium),
    },
    peso_spin: Math.max(1, Math.floor(Number(data.peso_spin) || 1)),
    isCombo,
    comboItems,
    showOnHome: Boolean(data.showOnHome),
    activo: data.activo !== false,
    position: Number.isFinite(Number(data.position)) ? Number(data.position) : 9999,
    createdAt: data.createdAt || '',
    updatedAt: data.updatedAt || '',
  };
}

/** Calcula el stock efectivo de un producto o combo a partir del mapa de stock real en Firestore. */
export function computeProductStock(product, stockMap = {}) {
  if (!product) return 0;
  if (product.isCombo && Array.isArray(product.comboItems) && product.comboItems.length > 0) {
    let minUnits = Infinity;
    for (const comp of product.comboItems) {
      const avail = Number.isFinite(stockMap[comp.productId]) ? Math.max(0, stockMap[comp.productId]) : 0;
      const units = Math.floor(avail / Math.max(1, Number(comp.qty) || 1));
      if (units < minUnits) minUnits = units;
    }
    return Number.isFinite(minUnits) ? Math.max(0, minUnits) : 0;
  }
  return Number.isFinite(stockMap[product.id]) ? Math.max(0, stockMap[product.id]) : 0;
}

/** Expande una lista de [{ id, qty }] a unidades de stock físico (desglosando combos en sus componentes). */
export function expandItemsToStockUnits(items, byId) {
  const merged = new Map();
  for (const it of items || []) {
    const id = String(it?.id || '').trim();
    const qty = Number(it?.qty) || 0;
    if (!id || qty <= 0) continue;
    const prod = byId?.get ? byId.get(id) : null;
    if (prod?.isCombo && Array.isArray(prod.comboItems) && prod.comboItems.length > 0) {
      for (const comp of prod.comboItems) {
        const compQty = (Number(comp.qty) || 1) * qty;
        merged.set(comp.productId, (merged.get(comp.productId) || 0) + compQty);
      }
    } else {
      merged.set(id, (merged.get(id) || 0) + qty);
    }
  }
  return [...merged.entries()].map(([id, qty]) => ({ id, qty }));
}

/** Determina si un producto fue agregado dentro de la ventana de días de "Recién llegados". */
export function isProductNew(product, days = 7, nowMs = Date.now()) {
  if (!product || product.isCombo) return false;
  const createdMs = Date.parse(product.createdAt || '');
  if (!Number.isFinite(createdMs) || createdMs <= 0) return false;
  const windowMs = Math.max(1, Number(days) || 7) * 24 * 60 * 60_000;
  return nowMs - createdMs <= windowMs && createdMs <= nowMs + 60_000;
}

/** Lee el archivo semilla `data/inventario.json` de forma síncrona. */
export function loadCatalog() {
  const stat = fs.statSync(CATALOG_FILE);
  if (_seedCache && stat.mtimeMs === _seedMtime) return _seedCache;

  const raw = JSON.parse(fs.readFileSync(CATALOG_FILE, 'utf8').replace(/^\uFEFF/, ''));
  const byId = new Map(raw.productos.map((p) => [p.id, p]));
  _seedCache = { config: raw.config, productos: raw.productos, byId };
  _seedMtime = stat.mtimeMs;
  return _seedCache;
}

/** Devuelve un producto de la semilla síncrona por id o null. */
export function getProduct(id) {
  return loadCatalog().byId.get(id) || null;
}

/** Invalida la caché en memoria del catálogo en Firestore. */
export function invalidateCatalogCache() {
  _fsCache = null;
  _fsCacheDb = null;
  _fsCacheAt = 0;
}

/** Lee el catálogo vivo desde Firestore (con respaldo a `inventario.json` si está vacío). */
export async function getCatalog({ includeInactive = false } = {}) {
  const seed = loadCatalog();
  if (!isFirebaseConfigured()) {
    const productos = seed.productos
      .map((p, idx) => normalizeProductDoc(p.id, { ...p, position: idx, activo: true }))
      .filter((p) => includeInactive || p.activo !== false);
    return {
      config: seed.config,
      productos,
      byId: new Map(productos.map((p) => [p.id, p])),
      source: 'seed',
    };
  }

  const db = getDb();
  const ttlMs = process.env.NODE_TEST_CONTEXT ? 0 : 60_000;
  let allProducts = null;
  let fromFirestore = false;

  if (_fsCache && _fsCacheDb === db && Date.now() - _fsCacheAt < ttlMs) {
    allProducts = _fsCache.allProducts;
    fromFirestore = _fsCache.fromFirestore;
  } else {
    try {
      const snap = await db.collection(PRODUCTS_COL).get();
      if (snap.size > 0) {
        allProducts = snap.docs
          .map((d) => {
            const raw = d.data() || {};
            const seedProd = seed.byId.get(d.id);
            const merged =
              !raw.descripcion && seedProd?.descripcion
                ? { ...raw, descripcion: seedProd.descripcion }
                : raw;
            return normalizeProductDoc(d.id, merged);
          })
          .sort((a, b) => a.position - b.position || a.nombre.localeCompare(b.nombre, 'es'));
        fromFirestore = true;
      } else {
        allProducts = seed.productos.map((p, idx) =>
          normalizeProductDoc(p.id, { ...p, position: idx, activo: true }),
        );
        fromFirestore = false;
      }
      _fsCache = { allProducts, fromFirestore };
      _fsCacheDb = db;
      _fsCacheAt = Date.now();
    } catch (err) {
      console.warn('[catalog] Error leyendo products desde Firestore, usando semilla:', err.message);
      allProducts = seed.productos.map((p, idx) =>
        normalizeProductDoc(p.id, { ...p, position: idx, activo: true }),
      );
      fromFirestore = false;
    }
  }

  const productos = includeInactive
    ? allProducts
    : allProducts.filter((p) => p.activo !== false);

  return {
    config: seed.config,
    productos,
    byId: new Map(productos.map((p) => [p.id, p])),
    source: fromFirestore ? 'firestore' : 'seed',
  };
}

/** Devuelve un producto vivo desde Firestore (o semilla) por id o null. */
export async function getProductAsync(id, { includeInactive = true } = {}) {
  const cleanId = typeof id === 'string' ? id.trim() : '';
  if (!cleanId) return null;
  const cat = await getCatalog({ includeInactive });
  return cat.byId.get(cleanId) || null;
}

/** Siembra `products` en Firestore desde `data/inventario.json` si la colección está vacía. */
export async function ensureCatalogSeeded() {
  if (!isFirebaseConfigured()) return { seeded: 0, alreadySeeded: false };

  const db = getDb();
  const existing = await db.collection(PRODUCTS_COL).limit(1).get();
  if (existing.size > 0) return { seeded: 0, alreadySeeded: true };

  const seed = loadCatalog();
  const stockSnap = await db.collection(STOCK_COL).get();
  const existingStockIds = new Set(stockSnap.docs.map((d) => d.id));
  const now = nowIso();

  const batch = db.batch();
  seed.productos.forEach((p, idx) => {
    const doc = normalizeProductDoc(p.id, {
      ...p,
      position: idx,
      activo: true,
      createdAt: now,
      updatedAt: now,
    });
    batch.set(db.collection(PRODUCTS_COL).doc(doc.id), doc);

    if (!existingStockIds.has(doc.id)) {
      batch.set(db.collection(STOCK_COL).doc(doc.id), {
        Cantidad: Math.max(0, Math.floor(Number(p.stock) || 0)),
      });
    }
  });

  await batch.commit();
  invalidateCatalogCache();
  return { seeded: seed.productos.length, alreadySeeded: false };
}

/** Crea o actualiza un producto en Firestore `products/{id}`. */
export async function upsertProduct(raw, { isNew = false } = {}) {
  await ensureCatalogSeeded();

  const nombre = String(raw?.nombre || '').trim();
  if (nombre.length < 2) {
    throw catalogError('El nombre del producto debe tener al menos 2 caracteres.', 400);
  }

  const id = isNew ? slugify(raw?.id || nombre) : String(raw?.id || '').trim();
  if (!id) {
    throw catalogError('El identificador (slug) del producto no es válido.', 400);
  }

  const precio = Math.round(Number(raw?.precio_referencia ?? raw?.precio));
  if (!Number.isFinite(precio) || precio < 0) {
    throw catalogError('El precio de venta debe ser un número mayor o igual a 0.', 400);
  }

  const costo = round4(Number(raw?.costo || 0));
  if (!Number.isFinite(costo) || costo < 0) {
    throw catalogError('El costo del producto debe ser mayor o igual a 0.', 400);
  }

  const pesoSpin = Math.max(1, Math.floor(Number(raw?.peso_spin) || 1));
  const categoria = String(raw?.categoria || 'Otros').trim() || 'Otros';

  const db = getDb();
  const ref = db.collection(PRODUCTS_COL).doc(id);
  const existingSnap = await ref.get();
  if (isNew && existingSnap.exists) {
    throw catalogError(`Ya existe un producto con el identificador "${id}".`, 409);
  }

  const prev = existingSnap.exists ? existingSnap.data() : null;
  const ultimoCostoCompra = Math.max(
    0,
    round4(
      raw?.ultimo_costo_compra !== undefined && raw?.ultimo_costo_compra !== null
        ? Number(raw.ultimo_costo_compra) || 0
        : prev?.ultimo_costo_compra !== undefined && prev?.ultimo_costo_compra !== null
          ? Number(prev.ultimo_costo_compra) || 0
          : costo,
    ),
  );
  const rawImagenes =
    raw?.imagenes !== undefined ? raw.imagenes : prev?.imagenes || (prev?.imagen ? [prev.imagen] : []);
  const imagenes = normalizeImagesList(
    rawImagenes,
    String(raw?.imagen || '').trim() || (raw?.imagenes === undefined ? prev?.imagen : ''),
  );
  const imagen = imagenes[0];

  const isCombo = Boolean(raw?.isCombo);
  const comboItems = isCombo ? normalizeComboItems(raw?.comboItems) : [];
  if (isCombo) {
    if (comboItems.length === 0) {
      throw catalogError('Un combo debe incluir al menos un producto componente.', 400);
    }
    const { byId } = await getCatalog({ includeInactive: true });
    for (const comp of comboItems) {
      if (comp.productId === id) {
        throw catalogError('Un combo no puede incluirse a sí mismo.', 400);
      }
      const target = byId.get(comp.productId);
      if (!target) {
        throw catalogError(`Producto componente no encontrado: ${comp.productId}`, 400);
      }
      if (target.isCombo) {
        throw catalogError('Un combo no puede incluir otro combo como componente.', 400);
      }
    }
  }

  const descripcion =
    raw?.descripcion !== undefined
      ? String(raw.descripcion || '').trim().slice(0, 600)
      : String(prev?.descripcion || '').trim().slice(0, 600);

  const now = nowIso();
  const doc = {
    id,
    nombre,
    imagen,
    imagenes,
    descripcion,
    precio_referencia: precio,
    costo,
    ultimo_costo_compra: ultimoCostoCompra,
    categoria: isCombo ? String(raw?.categoria || 'Combos').trim() || 'Combos' : categoria,
    flags: {
      catalogo: isCombo ? (raw?.flags?.catalogo !== undefined ? Boolean(raw.flags.catalogo) : true) : Boolean(raw?.flags?.catalogo),
      spin_estandar: isCombo ? false : Boolean(raw?.flags?.spin_estandar),
      spin_premium: isCombo ? false : Boolean(raw?.flags?.spin_premium),
    },
    peso_spin: pesoSpin,
    isCombo,
    comboItems,
    showOnHome:
      raw?.showOnHome !== undefined ? Boolean(raw.showOnHome) : Boolean(prev?.showOnHome),
    activo: raw?.activo === undefined ? (prev ? prev.activo !== false : true) : Boolean(raw.activo),
    position: Number.isFinite(Number(raw?.position))
      ? Number(raw.position)
      : prev?.position ?? Date.now(),
    createdAt: prev?.createdAt || now,
    updatedAt: now,
  };

  await ref.set(doc, { merge: true });
  invalidateCatalogCache();
  return doc;
}

/** Elimina un producto o combo de Firestore `products/{id}`. */
export async function deleteProduct(id) {
  await ensureCatalogSeeded();
  const cleanId = String(id || '').trim();
  if (!cleanId) throw catalogError('Producto no encontrado.', 404);
  const ref = getDb().collection(PRODUCTS_COL).doc(cleanId);
  const snap = await ref.get();
  if (!snap.exists) throw catalogError('Producto no encontrado.', 404);
  await ref.delete();
  invalidateCatalogCache();
  return { id: cleanId, nombre: snap.data()?.nombre || cleanId };
}

/** Activa o desactiva la visibilidad pública de un producto en Firestore. */
export async function toggleProductActive(id) {
  await ensureCatalogSeeded();
  const cleanId = String(id || '').trim();
  if (!cleanId) throw catalogError('Producto no encontrado.', 404);
  const ref = getDb().collection(PRODUCTS_COL).doc(cleanId);
  const snap = await ref.get();
  if (!snap.exists) throw catalogError('Producto no encontrado.', 404);

  const nextActive = snap.data().activo === false;
  const updatedAt = nowIso();
  await ref.update({ activo: nextActive, updatedAt });
  invalidateCatalogCache();
  return normalizeProductDoc(cleanId, { ...snap.data(), activo: nextActive, updatedAt });
}

/** Elimina campos internos (costo) antes de enviar al navegador. */
export function toPublicProduct(p, stock, flashSale = null, { byId = null, newArrivalsDays = 7 } = {}) {
  const sale = applyFlashSale(p.precio_referencia, flashSale, p);
  const imagenes = normalizeImagesList(p.imagenes, p.imagen);
  const comboItems =
    p.isCombo && Array.isArray(p.comboItems)
      ? p.comboItems.map((c) => {
          const comp = byId?.get ? byId.get(c.productId) : null;
          return {
            productId: c.productId,
            qty: c.qty,
            nombre: comp?.nombre || c.productId,
            imagen: comp?.imagen || DEFAULT_IMAGE,
          };
        })
      : [];

  return {
    id: p.id,
    nombre: p.nombre,
    imagen: imagenes[0],
    imagenes,
    descripcion: p.descripcion || '',
    precio: sale.precio,
    ...(sale.precioOriginal !== null
      ? { precio_original: sale.precioOriginal, descuento_porcentaje: sale.descuentoPorcentaje }
      : {}),
    categoria: p.categoria,
    flags: p.flags,
    peso_spin: p.peso_spin,
    isCombo: Boolean(p.isCombo),
    ...(comboItems.length ? { comboItems } : {}),
    showOnHome: Boolean(p.showOnHome),
    isNew: isProductNew(p, newArrivalsDays),
    createdAt: p.createdAt || '',
    stock: Number.isFinite(stock) ? stock : 0,
  };
}

/** Devuelve la lista ordenada de categorías de la semilla síncrona. */
export function listCategories() {
  const cats = new Set();
  for (const p of loadCatalog().productos) {
    const c = typeof p.categoria === 'string' ? p.categoria.trim() : '';
    if (c) cats.add(c);
  }
  return [...cats].sort((a, b) => a.localeCompare(b, 'es'));
}

/** Devuelve la lista ordenada de categorías únicas de los productos activos en Firestore. */
export async function listCategoriesAsync() {
  const cats = new Set();
  const { productos } = await getCatalog({ includeInactive: false });
  for (const p of productos) {
    const c = typeof p.categoria === 'string' ? p.categoria.trim() : '';
    if (c) cats.add(c);
  }
  return [...cats].sort((a, b) => a.localeCompare(b, 'es'));
}

/** Versión saneada del JSON para el frontend legado (sin costos). */
export function legacyPublicCatalog() {
  const { config: cfg, productos } = loadCatalog();
  return {
    config: cfg,
    productos: productos.map(({ costo, ultimo_costo_compra, ...rest }) => rest),
  };
}
