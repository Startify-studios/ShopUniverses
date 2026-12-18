import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { createFakeFirestore } from './helpers/fake-firestore.js';
import { __setDbForTests } from '../src/lib/firebase.js';
import { ensureCatalogSeeded, invalidateCatalogCache, upsertProduct, getProductAsync } from '../src/lib/catalog.js';
import { calculateCppMovement, registerInventoryMovement, listStockMovements } from '../src/lib/inventory.js';
import { createOrder, markOrderPaid } from '../src/lib/orders.js';
import { createAdmin } from '../src/lib/auth.js';
import { app } from '../src/server.js';

let server;
let base;
let db;
let prevAdmin;

before(async () => {
  prevAdmin = { email: config.adminEmail, password: config.adminPassword };
  config.adminEmail = 'dueno-cpp@shopuniverses.test';
  config.adminPassword = 'ClaveAdminPrueba2026!';
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  config.adminEmail = prevAdmin.email;
  config.adminPassword = prevAdmin.password;
  server.close();
});

beforeEach(async () => {
  db = createFakeFirestore({
    stock: {
      '11-minas-bts': { Cantidad: 10 },
      'atari-sapito': { Cantidad: 5 },
    },
  });
  __setDbForTests(db);
  invalidateCatalogCache();
  await ensureCatalogSeeded();
  await db.collection('products').doc('11-minas-bts').set(
    { costo: 10000, ultimo_costo_compra: 10000 },
    { merge: true },
  );
  await db.collection('products').doc('atari-sapito').set(
    { costo: 20000, ultimo_costo_compra: 20000 },
    { merge: true },
  );
  invalidateCatalogCache();
});

const postForm = (path, params, cookie = '') =>
  fetch(base + path, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(cookie ? { cookie } : {}),
    },
    body: new URLSearchParams(params).toString(),
  });

async function login(email, password) {
  const res = await postForm('/admin/login', { email, password });
  assert.equal(res.status, 302);
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
  const page = await fetch(`${base}/admin/inventario`, { headers: { cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  const match = html.match(/name="_csrf"\s+value="([^"]+)"/);
  return { cookie, csrf: match ? match[1] : '', html };
}

test('calculateCppMovement aplica fórmulas CPP con 4 decimales, salidas y reinicio en 0', () => {
  // 1. Entrada sobre stock existente con costo mayor -> alerta de subida
  const entry = calculateCppMovement({
    movementType: 'entrada',
    currentStock: 10,
    currentAvgCost: 10000,
    currentLastPurchaseCost: 10000,
    units: 5,
    unitCost: 12000,
  });
  assert.equal(entry.newStock, 15);
  assert.equal(entry.newAvgCost, 10666.6667);
  assert.equal(entry.lastPurchaseCost, 12000);
  assert.equal(entry.costIncreased, true);
  assert.equal(entry.diffPercent, 12.5);
  assert.equal(entry.inventoryValue, 160000.0005);

  // 2. Salida no modifica CPP ni último costo
  const exit = calculateCppMovement({
    movementType: 'salida',
    currentStock: entry.newStock,
    currentAvgCost: entry.newAvgCost,
    currentLastPurchaseCost: entry.lastPurchaseCost,
    units: 6,
  });
  assert.equal(exit.newStock, 9);
  assert.equal(exit.newAvgCost, 10666.6667);
  assert.equal(exit.lastPurchaseCost, 12000);
  assert.equal(exit.unitCost, 10666.6667);

  // 3. Salida hasta 0 deja valor inventario en 0
  const toZero = calculateCppMovement({
    movementType: 'salida',
    currentStock: 9,
    currentAvgCost: 10666.6667,
    currentLastPurchaseCost: 12000,
    units: 9,
  });
  assert.equal(toZero.newStock, 0);
  assert.equal(toZero.inventoryValue, 0);

  // 4. Nueva entrada desde 0 redefine CPP desde cero
  const restart = calculateCppMovement({
    movementType: 'entrada',
    currentStock: 0,
    currentAvgCost: 10666.6667,
    currentLastPurchaseCost: 12000,
    units: 4,
    unitCost: 8500,
  });
  assert.equal(restart.newStock, 4);
  assert.equal(restart.newAvgCost, 8500);
  assert.equal(restart.lastPurchaseCost, 8500);
  assert.equal(restart.costIncreased, false);
  assert.equal(restart.inventoryValue, 34000);

  // 5. Validaciones
  assert.throws(
    () => calculateCppMovement({ movementType: 'salida', currentStock: 2, currentAvgCost: 5000, units: 3 }),
    /Stock insuficiente/,
  );
  assert.throws(
    () => calculateCppMovement({ movementType: 'entrada', currentStock: 2, currentAvgCost: 5000, units: 3, unitCost: '' }),
    /costo unitario/,
  );
});

test('registerInventoryMovement actualiza stock, CPP, ultimo_costo_compra, Kardex y bloquea combos', async () => {
  const mov = await registerInventoryMovement('11-minas-bts', {
    type: 'entrada',
    qty: 5,
    unitCost: 12000,
    note: 'Proveedor X',
    actor: config.adminEmail,
  });
  assert.equal(mov.movementType, 'entrada');
  assert.equal(mov.previousStock, 10);
  assert.equal(mov.newStock, 15);
  assert.equal(mov.newAvgCost, 10666.6667);
  assert.equal(mov.lastPurchaseCost, 12000);

  const prod = await getProductAsync('11-minas-bts', { includeInactive: true });
  assert.equal(prod.costo, 10666.6667);
  assert.equal(prod.ultimo_costo_compra, 12000);

  // El API público nunca expone costo ni ultimo_costo_compra
  const apiRes = await fetch(`${base}/api/catalog`);
  const apiJson = await apiRes.json();
  assert.ok(apiJson.productos.every((p) => !('costo' in p) && !('ultimo_costo_compra' in p)));

  // Combos no aceptan movimientos directos
  await upsertProduct(
    {
      id: 'combo-test-cpp',
      nombre: 'Combo Test CPP',
      precio_referencia: 40000,
      isCombo: true,
      comboItems: [
        { productId: '11-minas-bts', qty: 1 },
        { productId: 'atari-sapito', qty: 1 },
      ],
      activo: true,
    },
    { isNew: true },
  );
  await assert.rejects(
    () => registerInventoryMovement('combo-test-cpp', { type: 'entrada', qty: 2, unitCost: 20000 }),
    /combos/i,
  );
});

test('venta web pagada registra salida en Kardex descargando al CPP vigente sin alterarlo', async () => {
  const order = await createOrder({
    customer: {
      name: 'Cliente Prueba CPP',
      email: 'cliente@prueba.co',
      phone: '3001234567',
      department: 'Antioquia',
      city: 'Medellín',
      address: 'Calle 10 # 20-30',
      acceptTerms: true,
    },
    paymentMethod: 'manual',
    deliveryMethod: 'envio',
    items: [{ tipo: 'producto', id: '11-minas-bts', qty: 3, origen: 'catalogo' }],
  });

  // Antes de pagar, no debe haber salida en Kardex
  assert.equal((await listStockMovements(20)).length, 0);

  await markOrderPaid(order.code, { paymentRef: 'NEQUI-123' });

  const movements = await listStockMovements(20);
  assert.equal(movements.length, 1);
  assert.equal(movements[0].productId, '11-minas-bts');
  assert.equal(movements[0].movementType, 'salida');
  assert.equal(movements[0].previousStock, 10);
  assert.equal(movements[0].newStock, 7);
  assert.equal(movements[0].delta, -3);
  assert.equal(movements[0].previousAvgCost, 10000);
  assert.equal(movements[0].newAvgCost, 10000);
  assert.equal(movements[0].inventoryValue, 70000);
  assert.equal(movements[0].reason, 'venta_web');

  // El comprobante cliente redirige si está pendiente y responde 200 cuando está pagado
  const pubReceipt = await fetch(`${base}/pedido/${order.code}/comprobante`);
  assert.equal(pubReceipt.status, 200);
  const receiptHtml = await pubReceipt.text();
  assert.ok(receiptHtml.includes('/assets/img/perfil/2.webp'));
  assert.ok(receiptHtml.includes('No responsable de IVA'));
  assert.ok(receiptHtml.includes('No constituye factura electrónica de venta validada ante la DIAN'));
  assert.ok(receiptHtml.includes('Ley 2439 de 2024'));
  assert.ok(receiptHtml.includes('www.sic.gov.co'));
  assert.ok(!receiptHtml.includes('10.000,00'), 'No debe exponer CPP en el comprobante');
});

test('panel /admin/inventario: flujo Entrada/Salida, resumen CPP, privacidad de vendedora y comprobante admin', async () => {
  const { cookie, csrf } = await login(config.adminEmail, config.adminPassword);

  const postMov = await postForm(
    '/admin/inventario/11-minas-bts/movimiento',
    { _csrf: csrf, type: 'entrada', qty: '5', unitCost: '12000', note: 'Lote nuevo' },
    cookie,
  );
  assert.equal(postMov.status, 302);
  const loc = postMov.headers.get('location') || '';
  assert.match(loc, /\/admin\/inventario\?mov=mov_/);

  const invHtml = await (await fetch(base + loc, { headers: { cookie } })).text();
  assert.ok(invHtml.includes('Resumen del movimiento registrado'));
  assert.ok(invHtml.includes('10.666,67'));
  assert.ok(invHtml.includes('12.000,00'));
  assert.ok(invHtml.includes('Subió +12.50%'));

  // Comprobante pendiente: cliente es redirigido, admin sí puede verlo
  const pending = await createOrder({
    customer: {
      name: 'Ana Compradora',
      email: 'ana@prueba.co',
      phone: '3007654321',
      deliveryMethod: 'entrega_personal',
      acceptTerms: true,
    },
    paymentMethod: 'whatsapp',
    deliveryMethod: 'entrega_personal',
    items: [{ tipo: 'producto', id: 'atari-sapito', qty: 1, origen: 'catalogo' }],
  });
  const custPending = await fetch(`${base}/pedido/${pending.code}/comprobante`, { redirect: 'manual' });
  assert.equal(custPending.status, 302);
  const adminPending = await fetch(`${base}/admin/pedidos/${pending.code}/comprobante`, { headers: { cookie } });
  assert.equal(adminPending.status, 200);
  const adminReceiptHtml = await adminPending.text();
  assert.ok(adminReceiptHtml.includes('No responsable de IVA'));

  // Vendedora no ve costos ni formulario de movimiento
  await createAdmin('vendedora-cpp@shopuniverses.test', 'ClaveVendedora2026!', 'Vendedora CPP', {
    role: 'seller',
    active: true,
  });
  const sellerLogin = await login('vendedora-cpp@shopuniverses.test', 'ClaveVendedora2026!');
  assert.ok(!sellerLogin.html.includes('10.666,67'));
  assert.ok(!sellerLogin.html.includes('Valor inv.'));
  assert.ok(!sellerLogin.html.includes('id="cpp-movement-form"'));

  // El formulario unificado /admin/inventario/movimiento también funciona por productId
  const postUnified = await postForm(
    '/admin/inventario/movimiento',
    { _csrf: csrf, productId: '11-minas-bts', type: 'salida', qty: '2', note: 'Merma' },
    cookie,
  );
  assert.equal(postUnified.status, 302);
  const unifiedLoc = postUnified.headers.get('location') || '';
  assert.match(unifiedLoc, /\/admin\/inventario\?mov=mov_/);
  const unifiedHtml = await (await fetch(base + unifiedLoc, { headers: { cookie } })).text();
  assert.ok(unifiedHtml.includes('15 → <strong>13</strong>'));
});
