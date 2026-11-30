import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { config } from '../src/config.js';
import { createFakeFirestore } from './helpers/fake-firestore.js';
import { __setDbForTests } from '../src/lib/firebase.js';
import { updateStoreSettings, saveCoupon } from '../src/lib/promotions.js';
import {
  cancelOrder,
  createOrder,
  handleWompiWebhook,
  reconcileWompiTransaction,
} from '../src/lib/orders.js';
import {
  computeWompiIntegritySignature,
  isWompiConfigured,
  buildWompiCheckoutConfig,
} from '../src/lib/payments/wompi.js';
import { app } from '../src/server.js';

let server;
let base;
let db;
let prevWompi;

const stockOf = (id) => db._data.get(`stock/${id}`)?.Cantidad;
const orderOf = (code) => db._data.get(`orders/${code}`);
const couponOf = (code) => db._data.get(`coupons/${code}`);

function validCustomer(overrides = {}) {
  return {
    name: 'Laura Gómez',
    email: 'laura@ejemplo.com',
    phone: '3001234567',
    document: '1010123456',
    department: 'Bogotá D.C.',
    city: 'Bogotá',
    address: 'Calle 100 # 15-20',
    notes: '',
    acceptTerms: true,
    acceptMarketing: false,
    ...overrides,
  };
}

function signWompiEvent(payload, secret) {
  const props = payload.signature.properties;
  let concat = '';
  for (const prop of props) {
    const parts = prop.split('.');
    let cur = payload.data;
    for (const k of parts) cur = cur[k];
    concat += String(cur);
  }
  concat += `${payload.timestamp}${secret}`;
  return crypto.createHash('sha256').update(concat).digest('hex');
}

before(async () => {
  prevWompi = { ...config.wompi };
  config.wompi.env = 'sandbox';
  config.wompi.publicKey = 'pub_test_shopuniverses';
  config.wompi.integritySecret = 'test_integrity_secret_123';
  config.wompi.eventsSecret = 'test_events_secret_456';

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  Object.assign(config.wompi, prevWompi);
  server.close();
});

beforeEach(() => {
  db = createFakeFirestore({
    stock: {
      '11-minas-bts': { Cantidad: 10 },
      'atari-sapito': { Cantidad: 5 },
    },
  });
  __setDbForTests(db);
});

const post = (path, body, headers = {}) =>
  fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

test('Evento Flash global aplica descuento en /api/catalog y muestra banner en /', async () => {
  await updateStoreSettings({
    flashSale: { active: true, percent: 20, title: 'Promo Universo' },
  });

  const catRes = await fetch(`${base}/api/catalog`);
  assert.equal(catRes.status, 200);
  const cat = await catRes.json();

  assert.equal(cat.flashSale.active, true);
  assert.equal(cat.flashSale.percent, 20);

  const bts = cat.productos.find((p) => p.id === '11-minas-bts');
  // Precio original en inventario.json: 3000 -> con 20% = 2400
  assert.equal(bts.precio_original, 3000);
  assert.equal(bts.precio, 2400);
  assert.equal(bts.descuento_porcentaje, 20);

  const homeRes = await fetch(`${base}/`);
  assert.equal(homeRes.status, 200);
  const html = await homeRes.text();
  assert.ok(html.includes('Promo Universo'));
  assert.ok(html.includes('20% DE DESCUENTO'));
});

test('Cupón con límite de usos (maxUses: 2) valida, restringe el tercer intento y libera uso al cancelar', async () => {
  await saveCoupon({
    code: 'PRIMEROS2',
    type: 'percent',
    value: 10,
    maxUses: 2,
    active: true,
  });

  const valRes = await post('/api/coupons/validate', { code: 'primeros2', subtotal: 10000 });
  assert.equal(valRes.status, 200);
  const valBody = await valRes.json();
  assert.equal(valBody.code, 'PRIMEROS2');
  assert.equal(valBody.discountAmount, 1000);
  assert.equal(valBody.remainingUses, 2);

  const orderBody = () => ({
    paymentMethod: 'manual',
    couponCode: 'PRIMEROS2',
    customer: validCustomer(),
    items: [{ tipo: 'producto', id: 'atari-sapito', qty: 1, origen: 'catalogo' }],
  });

  const o1Res = await post('/api/orders', orderBody());
  assert.equal(o1Res.status, 201);
  const o1 = await o1Res.json();
  assert.equal(o1.order.discount, 500); // 10% de 5000
  assert.equal(couponOf('PRIMEROS2').usedCount, 1);

  const o2Res = await post('/api/orders', orderBody());
  assert.equal(o2Res.status, 201);
  assert.equal(couponOf('PRIMEROS2').usedCount, 2);

  // Tercer intento debe ser rechazado con 409
  const o3Res = await post('/api/orders', orderBody());
  assert.equal(o3Res.status, 409);
  const o3Err = await o3Res.json();
  assert.ok(o3Err.error.includes('límite máximo'));
  assert.equal(stockOf('atari-sapito'), 3); // no descontó en el intento fallido

  // Al cancelar o1, se libera un uso del cupón y vuelve su stock
  await cancelOrder(o1.order.code, { reason: 'prueba' });
  assert.equal(couponOf('PRIMEROS2').usedCount, 1);
  assert.equal(stockOf('atari-sapito'), 4);

  const o4Res = await post('/api/orders', orderBody());
  assert.equal(o4Res.status, 201);
  assert.equal(couponOf('PRIMEROS2').usedCount, 2);
});

test('Cumplimiento Ley 1581: POST /api/orders sin acceptTerms=true devuelve 400', async () => {
  const res = await post('/api/orders', {
    paymentMethod: 'manual',
    customer: validCustomer({ acceptTerms: false }),
    items: [{ tipo: 'producto', id: '11-minas-bts', qty: 1, origen: 'catalogo' }],
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.ok(body.error.includes('Política de Tratamiento de Información'));
  assert.equal(stockOf('11-minas-bts'), 10);
});

test('Flujo Wompi: firma de integridad SHA-256, webhook firmado, idempotencia y reversión por DECLINED', async () => {
  // 1. Crear orden con Wompi
  const createRes = await post('/api/orders', {
    paymentMethod: 'wompi',
    customer: validCustomer(),
    items: [{ tipo: 'producto', id: '11-minas-bts', qty: 2, origen: 'catalogo' }],
  });
  assert.equal(createRes.status, 201);
  const { order, wompi } = await createRes.json();

  assert.equal(order.status, 'pendiente');
  assert.equal(order.paymentEnv, 'sandbox');
  assert.equal(stockOf('11-minas-bts'), 8);
  assert.ok(wompi && wompi.checkoutUrl.includes('https://checkout.wompi.co/p/'));
  assert.ok(wompi.expirationTime && wompi.checkoutUrl.includes('expiration-time='));
  assert.ok(wompi.checkoutUrl.includes('customer-data%3Aphone-number-prefix=%2B57'));

  const expectedIntegrity = computeWompiIntegritySignature({
    reference: order.code,
    amountInCents: order.total * 100,
    currency: 'COP',
    expirationTime: wompi.expirationTime,
    integritySecret: config.wompi.integritySecret,
  });
  assert.equal(wompi.signatureIntegrity, expectedIntegrity);

  // Vista /pedido/:code renderiza correctamente
  const pageRes = await fetch(`${base}/pedido/${order.code}`);
  assert.equal(pageRes.status, 200);
  const pageHtml = await pageRes.text();
  assert.ok(pageHtml.includes(order.code));

  // Verificación GET de disponibilidad que realiza Wompi al guardar la URL de Eventos
  const pingHook = await fetch(`${base}/api/payments/wompi/webhook`);
  assert.equal(pingHook.status, 200);
  const pingBody = await pingHook.json();
  assert.equal(pingBody.ok, true);

  // 2. Webhook con firma inválida -> 401
  const approvedPayload = {
    event: 'transaction.updated',
    timestamp: 1731770000,
    data: {
      transaction: {
        id: 'wompi-tx-001',
        status: 'APPROVED',
        reference: order.code,
        amount_in_cents: order.total * 100,
      },
    },
    signature: {
      properties: ['transaction.id', 'transaction.status', 'transaction.amount_in_cents'],
    },
  };

  const badHook = await post('/api/payments/wompi/webhook', approvedPayload, {
    'x-event-checksum': '0'.repeat(64),
  });
  assert.equal(badHook.status, 401);
  assert.equal(orderOf(order.code).status, 'pendiente');

  // 3. Webhook APPROVED con firma SHA-256 válida -> pagado (idempotente)
  const validChecksum = signWompiEvent(approvedPayload, config.wompi.eventsSecret);
  const okHook1 = await post('/api/payments/wompi/webhook', approvedPayload, {
    'x-event-checksum': validChecksum,
  });
  assert.equal(okHook1.status, 200);
  assert.equal(orderOf(order.code).status, 'pagado');
  assert.equal(orderOf(order.code).paymentRef, 'wompi-tx-001');
  assert.equal(stockOf('11-minas-bts'), 8);

  const okHook2 = await post('/api/payments/wompi/webhook', approvedPayload, {
    'x-event-checksum': validChecksum,
  });
  assert.equal(okHook2.status, 200);
  assert.equal(orderOf(order.code).status, 'pagado');
  assert.equal(stockOf('11-minas-bts'), 8);

  // 4. Segunda orden rechazada (DECLINED) -> cancela y devuelve stock a Firestore
  const res2 = await post('/api/orders', {
    paymentMethod: 'wompi',
    customer: validCustomer(),
    items: [{ tipo: 'producto', id: 'atari-sapito', qty: 3, origen: 'catalogo' }],
  });
  assert.equal(res2.status, 201);
  const { order: order2 } = await res2.json();
  assert.equal(stockOf('atari-sapito'), 2);

  const declinedPayload = {
    event: 'transaction.updated',
    timestamp: 1731770100,
    data: {
      transaction: {
        id: 'wompi-tx-002',
        status: 'DECLINED',
        reference: order2.code,
        amount_in_cents: order2.total * 100,
      },
    },
    signature: {
      properties: ['transaction.id', 'transaction.status', 'transaction.amount_in_cents'],
    },
  };
  const declinedChecksum = signWompiEvent(declinedPayload, config.wompi.eventsSecret);
  const declHook = await post('/api/payments/wompi/webhook', declinedPayload, {
    'x-event-checksum': declinedChecksum,
  });
  assert.equal(declHook.status, 200);
  assert.equal(orderOf(order2.code).status, 'cancelado');
  assert.equal(stockOf('atari-sapito'), 5);
});

test('Blindaje Wompi: coherencia de entorno, moneda, teléfono y protección contra cancelación tardía', async () => {
  // 1. Validación estricta de llaves por entorno y presencia de eventsSecret
  const snapshot = { ...config.wompi };
  try {
    config.wompi.env = 'sandbox';
    config.wompi.publicKey = 'pub_prod_invalida_en_sandbox';
    assert.equal(isWompiConfigured(), false);

    config.wompi.env = 'production';
    config.wompi.publicKey = 'pub_test_invalida_en_prod';
    assert.equal(isWompiConfigured(), false);

    config.wompi.env = 'sandbox';
    config.wompi.publicKey = 'pub_test_valida';
    config.wompi.eventsSecret = '';
    assert.equal(isWompiConfigured(), false);
  } finally {
    Object.assign(config.wompi, snapshot);
  }
  assert.equal(isWompiConfigured(), true);

  // 2. Normalización de teléfono colombiano (+57) y expiration-time en Web Checkout
  const order = await createOrder({
    paymentMethod: 'wompi',
    customer: validCustomer({ phone: '+57 300 123 4567' }),
    items: [{ tipo: 'producto', id: '11-minas-bts', qty: 1, origen: 'catalogo' }],
  });
  assert.equal(order.paymentEnv, 'sandbox');
  const checkout = buildWompiCheckoutConfig(order);
  const url = new URL(checkout.checkoutUrl);
  assert.equal(url.searchParams.get('customer-data:phone-number'), '3001234567');
  assert.equal(url.searchParams.get('customer-data:phone-number-prefix'), '+57');
  assert.equal(url.searchParams.get('expiration-time'), checkout.expirationTime);

  // 3. Webhook con entorno cruzado (prod en sandbox) -> 400
  const wrongEnvPayload = {
    event: 'transaction.updated',
    environment: 'prod',
    timestamp: 1731770200,
    data: {
      transaction: {
        id: 'wompi-tx-env',
        status: 'APPROVED',
        reference: order.code,
        currency: 'COP',
        amount_in_cents: order.total * 100,
      },
    },
    signature: {
      properties: ['transaction.id', 'transaction.status', 'transaction.amount_in_cents'],
    },
  };
  await assert.rejects(
    () =>
      handleWompiWebhook(
        wrongEnvPayload,
        signWompiEvent(wrongEnvPayload, config.wompi.eventsSecret),
      ),
    (err) => err.status === 400 && err.message.includes('Entorno'),
  );

  // 4. Webhook con moneda distinta a COP -> 400
  const wrongCurrPayload = {
    ...wrongEnvPayload,
    environment: 'test',
    data: {
      transaction: { ...wrongEnvPayload.data.transaction, currency: 'USD' },
    },
  };
  await assert.rejects(
    () =>
      handleWompiWebhook(
        wrongCurrPayload,
        signWompiEvent(wrongCurrPayload, config.wompi.eventsSecret),
      ),
    (err) => err.status === 400 && err.message.includes('moneda'),
  );

  // 5. Reconciliación activa al retorno (?id=txId) con fetch simulado
  const fakeFetchApproved = async (reqUrl) => {
    assert.ok(reqUrl.startsWith('https://sandbox.wompi.co/v1/transactions/tx-sandbox-123'));
    return {
      ok: true,
      async json() {
        return {
          data: {
            id: 'tx-sandbox-123',
            status: 'APPROVED',
            reference: order.code,
            currency: 'COP',
            amount_in_cents: order.total * 100,
          },
        };
      },
    };
  };
  const reconciled = await reconcileWompiTransaction(order.code, 'tx-sandbox-123', {
    fetchImpl: fakeFetchApproved,
  });
  assert.equal(reconciled.status, 'pagado');
  assert.equal(orderOf(order.code).status, 'pagado');
  assert.equal(orderOf(order.code).paymentRef, 'tx-sandbox-123');

  // 6. Webhook DECLINED tardío sobre orden ya pagada NO cancela ni devuelve stock
  const stockBefore = stockOf('11-minas-bts');
  const lateDeclined = {
    event: 'transaction.updated',
    environment: 'test',
    timestamp: 1731770300,
    data: {
      transaction: {
        id: 'wompi-tx-late-declined',
        status: 'DECLINED',
        reference: order.code,
        currency: 'COP',
        amount_in_cents: order.total * 100,
      },
    },
    signature: {
      properties: ['transaction.id', 'transaction.status', 'transaction.amount_in_cents'],
    },
  };
  const lateRes = await handleWompiWebhook(
    lateDeclined,
    signWompiEvent(lateDeclined, config.wompi.eventsSecret),
  );
  assert.equal(lateRes.ok, true);
  assert.equal(lateRes.ignored, 'already_paid');
  assert.equal(orderOf(order.code).status, 'pagado');
  assert.equal(stockOf('11-minas-bts'), stockBefore);
});

test('Modalidad entrega en persona: mínimo $15.000 en Wompi, envío $0 y WhatsApp solo en entrega personal', async () => {
  const pickupCustomer = {
    name: 'Camila Torres',
    email: 'camila@ejemplo.com',
    phone: '3001234567',
    acceptTerms: true,
  };

  // Wompi debajo de $15.000 se rechaza con 400
  const lowWompi = await post('/api/orders', {
    paymentMethod: 'wompi',
    deliveryMethod: 'entrega_personal',
    customer: pickupCustomer,
    items: [{ tipo: 'producto', id: '11-minas-bts', qty: 1, origen: 'catalogo' }],
  });
  assert.equal(lowWompi.status, 400);

  // Debajo de $15.000 sí permite WhatsApp en entrega personal (Medellín) con envío $0
  const waPickup = await post('/api/orders', {
    paymentMethod: 'whatsapp',
    deliveryMethod: 'entrega_personal',
    customer: pickupCustomer,
    items: [{ tipo: 'producto', id: '11-minas-bts', qty: 1, origen: 'catalogo' }],
  });
  assert.equal(waPickup.status, 201);
  const waData = await waPickup.json();
  assert.equal(waData.order.deliveryMethod, 'entrega_personal');
  assert.equal(waData.order.shipping, 0);
  assert.equal(waData.order.total, 3000);

  // WhatsApp con envío nacional se rechaza con 400
  const waShip = await post('/api/orders', {
    paymentMethod: 'whatsapp',
    deliveryMethod: 'envio',
    customer: validCustomer(),
    items: [{ tipo: 'producto', id: '11-minas-bts', qty: 1, origen: 'catalogo' }],
  });
  assert.equal(waShip.status, 400);

  // Wompi desde $15.000 con entrega personal funciona con envío $0 y firma exacta
  const res = await post('/api/orders', {
    paymentMethod: 'wompi',
    deliveryMethod: 'entrega_personal',
    customer: pickupCustomer,
    items: [{ tipo: 'producto', id: '11-minas-bts', qty: 5, origen: 'catalogo' }],
  });
  assert.equal(res.status, 201);
  const { order, wompi } = await res.json();
  assert.equal(order.deliveryMethod, 'entrega_personal');
  assert.equal(order.shipping, 0);
  assert.equal(order.total, 15000);
  assert.equal(wompi.amountInCents, 1500000);

  const badDelivery = await post('/api/orders', {
    paymentMethod: 'wompi',
    deliveryMethod: 'dron',
    customer: validCustomer(),
    items: [{ tipo: 'producto', id: '11-minas-bts', qty: 5, origen: 'catalogo' }],
  });
  assert.equal(badDelivery.status, 400);
});
