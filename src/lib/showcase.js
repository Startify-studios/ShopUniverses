// ========================================================
// SHOWCASE.JS — Vitrina inteligente de Inicio (Recién llegados / Más vendidos / Combos)
// ========================================================
import { getDb, isFirebaseConfigured } from './firebase.js';
import { getCatalog, computeProductStock, isProductNew, toPublicProduct } from './catalog.js';
import { getStockMap } from './inventory.js';
import { getStoreSettings } from './promotions.js';

const ORDERS_COL = 'orders';
const PAID_STATUSES = new Set(['pagado', 'enviado', 'entregado']);
const MAX_SHOWCASE_ITEMS = 6;

let _salesCache = null;
let _salesCacheAt = 0;

/** Cuenta unidades vendidas por producto en pedidos pagados/enviados/entregados (caché 60s). */
async function getSoldCountsMap() {
  if (!isFirebaseConfigured()) return new Map();

  const ttlMs = process.env.NODE_TEST_CONTEXT ? 0 : 60_000;
  if (_salesCache && Date.now() - _salesCacheAt < ttlMs) {
    return _salesCache;
  }

  const counts = new Map();
  try {
    const snap = await getDb().collection(ORDERS_COL).get();
    snap.forEach((doc) => {
      const order = doc.data();
      if (!order || !PAID_STATUSES.has(order.status)) return;
      for (const it of order.items || []) {
        if (!it || it.tipo !== 'producto' || !it.id) continue;
        const qty = Math.max(0, Number(it.qty) || 0);
        if (qty > 0) {
          counts.set(it.id, (counts.get(it.id) || 0) + qty);
        }
      }
    });
  } catch (err) {
    console.warn('[showcase] No se pudo calcular historial de ventas:', err.message);
  }

  _salesCache = counts;
  _salesCacheAt = Date.now();
  return counts;
}

export function invalidateShowcaseCache() {
  _salesCache = null;
  _salesCacheAt = 0;
}

/**
 * Construye los datos de la vitrina del Home:
 * - mode: 'new' si hay productos recién agregados dentro de `newArrivalsDays` con stock > 0;
 *         de lo contrario 'bestsellers' (ordenados por ventas reales con respaldo a destacados).
 * - items: hasta 6 productos públicos listos para renderizar.
 * - combos: hasta 6 combos activos marcados con `showOnHome` y con stock > 0.
 */
export async function getHomeShowcase({ nowMs = Date.now() } = {}) {
  const [{ productos, byId }, rawStockMap, settings, soldMap] = await Promise.all([
    getCatalog({ includeInactive: false }),
    isFirebaseConfigured() ? getStockMap().catch(() => ({})) : Promise.resolve({}),
    getStoreSettings(),
    getSoldCountsMap(),
  ]);

  const newArrivalsDays = Number(settings.newArrivalsDays) || 7;
  const flashSale = settings.flashSale;

  const catalogPublic = productos
    .filter((p) => p.flags?.catalogo && p.activo !== false)
    .map((p) => {
      const stock = isFirebaseConfigured()
        ? computeProductStock(p, rawStockMap)
        : Number.isFinite(p.stock)
          ? p.stock
          : 1;
      return {
        raw: p,
        pub: toPublicProduct(p, stock, flashSale, { byId, newArrivalsDays }),
        stock,
        sold: soldMap.get(p.id) || 0,
      };
    });

  // 1. Combos especiales para Home
  const combos = catalogPublic
    .filter((x) => x.raw.isCombo && x.raw.showOnHome && x.stock > 0)
    .sort((a, b) => Date.parse(b.raw.createdAt || '') - Date.parse(a.raw.createdAt || ''))
    .slice(0, MAX_SHOWCASE_ITEMS)
    .map((x) => x.pub);

  // 2. Recién llegados (no combos, dentro de la ventana de días, con stock > 0)
  const newArrivals = catalogPublic
    .filter((x) => !x.raw.isCombo && x.stock > 0 && isProductNew(x.raw, newArrivalsDays, nowMs))
    .sort((a, b) => (Date.parse(b.raw.createdAt || '') || 0) - (Date.parse(a.raw.createdAt || '') || 0))
    .slice(0, MAX_SHOWCASE_ITEMS)
    .map((x) => x.pub);

  if (newArrivals.length > 0) {
    return {
      mode: 'new',
      title: 'Recién llegados',
      eyebrow: `Novedades · Últimos ${newArrivalsDays} días`,
      subtitle: 'Lo más nuevo que acaba de aterrizar en el universo ShopUniverses.',
      newArrivalsDays,
      items: newArrivals,
      combos,
    };
  }

  // 3. Más vendidos (con respaldo a destacados en stock si aún hay pocas ventas)
  const bestSellers = catalogPublic
    .filter((x) => !x.raw.isCombo && x.stock > 0)
    .sort((a, b) => b.sold - a.sold || a.raw.position - b.raw.position)
    .slice(0, MAX_SHOWCASE_ITEMS)
    .map((x) => x.pub);

  return {
    mode: 'bestsellers',
    title: 'Los más vendidos',
    eyebrow: 'Favoritos de la comunidad',
    subtitle: 'Las piezas que más eligen nuestros compradores en toda Colombia.',
    newArrivalsDays,
    items: bestSellers,
    combos,
  };
}
