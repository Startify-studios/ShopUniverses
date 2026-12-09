// ========================================================
// ROUTES/API.JS — API pública de catálogo y stock
// ========================================================
import { Router } from 'express';
import { getCatalog, toPublicProduct, computeProductStock } from '../lib/catalog.js';
import {
  getStockMap,
  withComboStocks,
  reserveStock,
  releaseReservation,
  extendReservations,
  sweepExpiredIfDue,
} from '../lib/inventory.js';
import { rollSpinSession, acceptSpinSession } from '../lib/spin.js';
import { getStoreSettings, validateCoupon } from '../lib/promotions.js';
import { createOrder, handleWompiWebhook, createPqrsClaim } from '../lib/orders.js';
import { sendPqrsAutoReply } from '../lib/email.js';
import { isWompiConfigured, buildWompiCheckoutConfig } from '../lib/payments/wompi.js';
import { apiLimiter, stockLimiter, asyncHandler, apiErrorHandler } from '../lib/http.js';

const router = Router();

// Respuestas de la API nunca se cachean en el navegador/CDN (stock vivo)
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

/**
 * GET /api/payments/wompi/webhook — verificación de disponibilidad que realiza Wompi
 * al registrar o validar la URL de Eventos en su panel (no expone secretos ni estado).
 */
router.get('/payments/wompi/webhook', (req, res) => {
  res.status(200).json({ ok: true, service: 'wompi-webhook' });
});

/**
 * POST /api/payments/wompi/webhook — confirmación criptográfica de pagos Wompi.
 * Montado antes de apiLimiter para evitar falsos 429 desde servidores de Wompi
 * en picos de ventas (la ruta está protegida por firma SHA-256).
 */
router.post(
  '/payments/wompi/webhook',
  asyncHandler(async (req, res) => {
    const result = await handleWompiWebhook(req.body, req.get('x-event-checksum'));
    res.json(result);
  }),
);

router.use(apiLimiter);

/** GET /api/catalog — productos públicos con stock vivo (sin costos). */
router.get(
  '/catalog',
  asyncHandler(async (req, res) => {
    await sweepExpiredIfDue();
    const { config: cfg, productos, byId } = await getCatalog({ includeInactive: false });
    const [rawStock, settings] = await Promise.all([getStockMap(), getStoreSettings()]);
    const newArrivalsDays = Number(settings.newArrivalsDays) || 7;
    res.json({
      config: { spin: cfg.spin },
      flashSale: settings.flashSale,
      newArrivalsDays,
      shipping: { flat: settings.shippingFlat, freeMin: settings.freeShippingMin },
      productos: productos.map((p) =>
        toPublicProduct(p, computeProductStock(p, rawStock), settings.flashSale, {
          byId,
          newArrivalsDays,
        }),
      ),
    });
  }),
);

/** GET /api/stock — solo el mapa de stock { id: cantidad } (incluye stock efectivo de combos). */
router.get(
  '/stock',
  asyncHandler(async (req, res) => {
    await sweepExpiredIfDue();
    const [rawStock, { productos }] = await Promise.all([
      getStockMap(),
      getCatalog({ includeInactive: false }),
    ]);
    res.json({ stock: withComboStocks(rawStock, productos) });
  }),
);

/** POST /api/stock/reserve — body: { items: [{ id, qty }] } */
router.post(
  '/stock/reserve',
  stockLimiter,
  asyncHandler(async (req, res) => {
    await sweepExpiredIfDue();
    const result = await reserveStock(req.body?.items, { source: 'catalogo' });
    res.status(201).json(result);
  }),
);

/** POST /api/stock/release — body: { reservationId, token } */
router.post(
  '/stock/release',
  stockLimiter,
  asyncHandler(async (req, res) => {
    const { reservationId, token } = req.body || {};
    const result = await releaseReservation(reservationId, token);
    res.json(result);
  }),
);

/** POST /api/stock/hold — body: { reservations: [{ reservationId, token }] } */
router.post(
  '/stock/hold',
  stockLimiter,
  asyncHandler(async (req, res) => {
    const result = await extendReservations(req.body?.reservations);
    res.json(result);
  }),
);

/** POST /api/spin/roll — body: { mode: 'estandar' | 'premium' } */
router.post(
  '/spin/roll',
  stockLimiter,
  asyncHandler(async (req, res) => {
    await sweepExpiredIfDue();
    const result = await rollSpinSession(req.body?.mode);
    res.json(result);
  }),
);

/** POST /api/spin/accept — body: { spinToken } */
router.post(
  '/spin/accept',
  stockLimiter,
  asyncHandler(async (req, res) => {
    await sweepExpiredIfDue();
    const result = await acceptSpinSession(req.body?.spinToken);
    res.status(201).json(result);
  }),
);

/** POST /api/coupons/validate — body: { code, subtotal, items? } */
router.post(
  '/coupons/validate',
  asyncHandler(async (req, res) => {
    let enrichedItems = null;
    if (Array.isArray(req.body?.items) && req.body.items.length > 0) {
      const { byId } = await getCatalog({ includeInactive: true });
      enrichedItems = req.body.items.map((it) => {
        const id = String(it?.id || '').trim();
        const prod = byId.get(id);
        return {
          id,
          categoria: prod?.categoria || String(it?.categoria || '').trim(),
          lineTotal: Math.max(0, Number(it?.lineTotal) || 0),
        };
      });
    }
    const result = await validateCoupon(req.body?.code, req.body?.subtotal, enrichedItems);
    res.json(result);
  }),
);

function resolveRequestBaseUrl(req) {
  const host = String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
  if (!host) return '';
  const proto = String(req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
  return `${proto}://${host}`;
}

/** POST /api/orders — crea un pedido transaccional en Firestore */
router.post(
  '/orders',
  stockLimiter,
  asyncHandler(async (req, res) => {
    await sweepExpiredIfDue();
    const order = await createOrder({
      customer: req.body?.customer,
      paymentMethod: req.body?.paymentMethod || 'wompi',
      deliveryMethod: req.body?.deliveryMethod || 'envio',
      couponCode: req.body?.couponCode || null,
      items: req.body?.items || [],
      clientIp: req.ip,
    });
    const wompi =
      order.paymentMethod === 'wompi' && isWompiConfigured()
        ? buildWompiCheckoutConfig(order, { baseUrl: resolveRequestBaseUrl(req) })
        : null;
    res.status(201).json({ order, wompi });
  }),
);

/** POST /api/pqrs — radicación de retracto, reversión de pago o PQRS (Ley 1480 / Dec. 587) */
router.post(
  '/pqrs',
  stockLimiter,
  asyncHandler(async (req, res) => {
    const claim = await createPqrsClaim(req.body || {});
    const emailResult = await sendPqrsAutoReply(claim);
    res.status(201).json({ claim, emailSent: Boolean(emailResult?.sent) });
  }),
);

router.use((req, res) => res.status(404).json({ error: 'Ruta no encontrada.' }));
router.use(apiErrorHandler);

export default router;
