import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { config } from '../src/config.js';
import { createFakeFirestore } from './helpers/fake-firestore.js';
import { __setDbForTests } from '../src/lib/firebase.js';
import { ensureCatalogSeeded, invalidateCatalogCache, upsertProduct } from '../src/lib/catalog.js';
import { invalidateShowcaseCache, getHomeShowcase } from '../src/lib/showcase.js';
import { updateStoreSettings, saveCoupon } from '../src/lib/promotions.js';
import { app } from '../src/server.js';

let server;
let base;
let db;
let prevAdmin;

before(async () => {
  prevAdmin = { email: config.adminEmail, password: config.adminPassword };
  config.adminEmail = 'jaidimportando@gmail.com';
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
      '11-minas-bts': { Cantidad: 6 },
      'borrador-aguacate': { Cantidad: 4 },
      'capybara-post-it': { Cantidad: 5 },
    },
  });
  __setDbForTests(db);
  invalidateCatalogCache();
  invalidateShowcaseCache();
  await ensureCatalogSeeded();
});

const postForm = (path, params, cookie = '') => {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (Array.isArray(v)) v.forEach((item) => body.append(k, String(item)));
    else body.append(k, String(v));
  }
  return fetch(base + path, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(cookie ? { cookie } : {}),
    },
    body: body.toString(),
  });
};

async function loginAsAdmin() {
  const res = await postForm('/admin/login', {
    email: config.adminEmail,
    password: config.adminPassword,
  });
  assert.equal(res.status, 302);
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
  const page = await fetch(`${base}/admin/campanas`, { headers: { cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  const match = html.match(/name="_csrf"\s+value="([^"]+)"/);
  assert.ok(match && match[1]);
  return { cookie, csrf: match[1] };
}

test('Evento Flash selectivo descuenta solo productos elegidos y protege combos en modo global', async () => {
  // Crear un combo
  await upsertProduct(
    {
      id: 'combo-bts-aguacate',
      nombre: 'Combo BTS + Aguacate',
      precio_referencia: 4500,
      isCombo: true,
      comboItems: [
        { productId: '11-minas-bts', qty: 1 },
        { productId: 'borrador-aguacate', qty: 1 },
      ],
      showOnHome: true,
      flags: { catalogo: true },
    },
    { isNew: true },
  );

  // 1. Modo selectivo: solo '11-minas-bts'
  await updateStoreSettings({
    flashSale: {
      active: true,
      percent: 20,
      title: 'Flash Selectivo',
      scope: 'selected',
      productIds: ['11-minas-bts'],
      categories: [],
    },
  });

  const catSel = await fetch(`${base}/api/catalog`).then((r) => r.json());
  const bts = catSel.productos.find((p) => p.id === '11-minas-bts');
  const aguacate = catSel.productos.find((p) => p.id === 'borrador-aguacate');
  const combo = catSel.productos.find((p) => p.id === 'combo-bts-aguacate');

  assert.equal(bts.descuento_porcentaje, 20);
  assert.equal(bts.precio, 2400);
  assert.equal(aguacate.descuento_porcentaje, undefined);
  assert.equal(aguacate.precio, 2500);
  assert.equal(combo.descuento_porcentaje, undefined);

  // 2. Modo global: aplica a productos normales pero NO descuenta doble al combo
  await updateStoreSettings({
    flashSale: {
      active: true,
      percent: 10,
      title: 'Flash Global',
      scope: 'all',
      productIds: [],
      categories: [],
    },
  });

  const catAll = await fetch(`${base}/api/catalog`).then((r) => r.json());
  const aguacateAll = catAll.productos.find((p) => p.id === 'borrador-aguacate');
  const comboAll = catAll.productos.find((p) => p.id === 'combo-bts-aguacate');
  assert.equal(aguacateAll.descuento_porcentaje, 10);
  assert.equal(comboAll.descuento_porcentaje, undefined);
  assert.equal(comboAll.precio, 4500);
});

test('Cupón selectivo solo descuenta sobre los productos elegibles y rechaza si no hay coincidencias', async () => {
  await saveCoupon({
    code: 'SOLOBTS20',
    type: 'percent',
    value: 20,
    maxUses: 5,
    scope: 'selected',
    productIds: ['11-minas-bts'],
    categories: [],
  });

  // Carrito mixto: 11-minas-bts (3000) + borrador-aguacate (2500) = 5500 -> 20% solo sobre 3000 = 600
  const okRes = await fetch(`${base}/api/coupons/validate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: 'SOLOBTS20',
      subtotal: 5500,
      items: [
        { id: '11-minas-bts', lineTotal: 3000 },
        { id: 'borrador-aguacate', lineTotal: 2500 },
      ],
    }),
  });
  assert.equal(okRes.status, 200);
  const okData = await okRes.json();
  assert.equal(okData.discountAmount, 600);
  assert.equal(okData.eligibleSubtotal, 3000);

  // Carrito sin productos elegibles -> 400
  const badRes = await fetch(`${base}/api/coupons/validate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: 'SOLOBTS20',
      subtotal: 2500,
      items: [{ id: 'borrador-aguacate', lineTotal: 2500 }],
    }),
  });
  assert.equal(badRes.status, 400);
});

test('Combo calcula stock en vivo, descuenta stock individual al reservar y restaura al liberar', async () => {
  const { cookie, csrf } = await loginAsAdmin();

  const fd = new FormData();
  fd.append('_csrf', csrf);
  fd.append('nombre', 'Combo Estudio Pro');
  fd.append('precio_referencia', '7500');
  fd.append('descripcion', 'Dos productos geniales juntos.');
  fd.append('comboProductId', '11-minas-bts');
  fd.append('comboQty', '2');
  fd.append('comboProductId', 'borrador-aguacate');
  fd.append('comboQty', '1');
  fd.append('showOnHome', 'on');
  fd.append('activo', 'on');

  const createRes = await fetch(`${base}/admin/campanas/combos`, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie },
    body: fd,
  });
  assert.equal(createRes.status, 302);

  // 11-minas-bts tiene 6 (6/2 = 3), borrador-aguacate tiene 4 (4/1 = 4) => combo stock = 3
  const cat = await fetch(`${base}/api/catalog`).then((r) => r.json());
  const combo = cat.productos.find((p) => p.id === 'combo-estudio-pro');
  assert.ok(combo);
  assert.equal(combo.isCombo, true);
  assert.equal(combo.stock, 3);
  assert.equal(combo.comboItems.length, 2);

  // Reservar 2 combos => descuenta 4 de 11-minas-bts (queda 2) y 2 de borrador-aguacate (queda 2)
  const resReserve = await fetch(`${base}/api/stock/reserve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ items: [{ id: 'combo-estudio-pro', qty: 2 }] }),
  });
  assert.equal(resReserve.status, 201);
  const reserveData = await resReserve.json();

  const stockAfter = await fetch(`${base}/api/stock`).then((r) => r.json());
  assert.equal(stockAfter.stock['11-minas-bts'], 2);
  assert.equal(stockAfter.stock['borrador-aguacate'], 2);
  assert.equal(stockAfter.stock['combo-estudio-pro'], 1);

  // Liberar reserva => vuelve a 6 y 4 (combo = 3)
  const resRel = await fetch(`${base}/api/stock/release`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reservationId: reserveData.reservationId, token: reserveData.token }),
  });
  assert.equal(resRel.status, 200);

  const stockRestored = await fetch(`${base}/api/stock`).then((r) => r.json());
  assert.equal(stockRestored.stock['11-minas-bts'], 6);
  assert.equal(stockRestored.stock['borrador-aguacate'], 4);
  assert.equal(stockRestored.stock['combo-estudio-pro'], 3);
});

test('Producto soporta múltiples fotos (hasta 6) y descripción comercial en /api/catalog', async () => {
  const { cookie, csrf } = await loginAsAdmin();
  const img1 = await sharp({
    create: { width: 40, height: 40, channels: 3, background: { r: 100, g: 50, b: 200 } },
  })
    .png()
    .toBuffer();
  const img2 = await sharp({
    create: { width: 40, height: 40, channels: 3, background: { r: 50, g: 200, b: 180 } },
  })
    .png()
    .toBuffer();

  const fd = new FormData();
  fd.append('_csrf', csrf);
  fd.append('nombre', 'Libreta Galaxia Multi');
  fd.append('categoria', 'Otros');
  fd.append('precio_referencia', '18000');
  fd.append('costo', '9000');
  fd.append('stock', '5');
  fd.append('descripcion', 'Libreta con portada cósmica brillante.');
  fd.append('catalogo', 'on');
  fd.append('activo', 'on');
  fd.append('existingImagesManaged', '1');
  fd.append('fotos', new Blob([img1], { type: 'image/png' }), 'foto1.png');
  fd.append('fotos', new Blob([img2], { type: 'image/png' }), 'foto2.png');

  const res = await fetch(`${base}/admin/productos/nuevo`, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie },
    body: fd,
  });
  assert.equal(res.status, 302);

  const cat = await fetch(`${base}/api/catalog`).then((r) => r.json());
  const prod = cat.productos.find((p) => p.id === 'libreta-galaxia-multi');
  assert.ok(prod);
  assert.equal(prod.descripcion, 'Libreta con portada cósmica brillante.');
  assert.equal(prod.imagenes.length, 2);
  assert.equal(prod.imagen, prod.imagenes[0]);
});

test('Vitrina de Inicio muestra Recién llegados dentro de la ventana y cambia a Más vendidos después', async () => {
  // Al sembrar hoy, hay productos dentro de 7 días => modo 'new'
  const fresh = await getHomeShowcase();
  assert.equal(fresh.mode, 'new');
  assert.equal(fresh.title, 'Recién llegados');
  assert.ok(fresh.items.length > 0);

  // Simulando 10 días en el futuro (pasó la ventana de 7 días) => cambia a 'bestsellers'
  const tenDaysLater = Date.now() + 10 * 24 * 60 * 60_000;
  const later = await getHomeShowcase({ nowMs: tenDaysLater });
  assert.equal(later.mode, 'bestsellers');
  assert.equal(later.title, 'Los más vendidos');
  assert.ok(later.items.length > 0);

  // Render SSR de GET / incluye la vitrina
  const homeHtml = await fetch(`${base}/`).then((r) => r.text());
  assert.ok(homeHtml.includes('home-showcase'));
  assert.ok(homeHtml.includes('Recién llegados'));
});
