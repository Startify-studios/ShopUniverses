import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { createFakeFirestore } from './helpers/fake-firestore.js';
import { __setDbForTests } from '../src/lib/firebase.js';
import { createOrder } from '../src/lib/orders.js';
import { ensureAdminFromEnv, changeAdminPassword, verifyAdminCredentials } from '../src/lib/auth.js';
import { app } from '../src/server.js';

let server;
let base;
let db;
let prevAdmin;

const stockOf = (id) => db._data.get(`stock/${id}`)?.Cantidad;
const orderOf = (code) => db._data.get(`orders/${code}`);
const couponOf = (code) => db._data.get(`coupons/${code}`);
const settingsOf = () => db._data.get('settings/store');
const pqrsOf = (radicado) => db._data.get(`pqrs/${radicado}`);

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

beforeEach(() => {
  db = createFakeFirestore({
    stock: {
      '11-minas-bts': { Cantidad: 5 },
      'atari-sapito': { Cantidad: 4 },
    },
  });
  __setDbForTests(db);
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

async function loginAsAdmin() {
  const res = await postForm('/admin/login', {
    email: config.adminEmail,
    password: config.adminPassword,
  });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/admin');

  const setCookie = res.headers.get('set-cookie') || '';
  assert.ok(setCookie.includes('su_admin='));
  assert.ok(setCookie.includes('HttpOnly'));

  const cookie = setCookie.split(';')[0];
  const dash = await fetch(`${base}/admin`, { headers: { cookie } });
  assert.equal(dash.status, 200);
  const html = await dash.text();
  const match = html.match(/name="_csrf"\s+value="([^"]+)"/);
  assert.ok(match && match[1], 'Debe incluir token CSRF en el HTML del panel');

  return { cookie, csrf: match[1], dashHtml: html };
}

test('Footer y rutas legales cumplen con SIC, Ley 1480/2439, Ley 1581/2300 y Decreto 587/2016', async () => {
  const homeRes = await fetch(`${base}/`);
  assert.equal(homeRes.status, 200);
  const homeHtml = await homeRes.text();
  assert.ok(homeHtml.includes('/terminos-y-condiciones'));
  assert.ok(homeHtml.includes('/politica-de-privacidad'));
  assert.ok(homeHtml.includes('/reversion-de-pago'));
  assert.ok(homeHtml.includes('https://www.sic.gov.co'));
  assert.ok(homeHtml.includes('id="btn-admin-secret"'));
  assert.ok(homeHtml.includes('id="admin-secret-modal"'));
  assert.ok(homeHtml.includes('id="cookie-banner"'));
  assert.ok(homeHtml.includes('jaidimportando@gmail.com'));
  assert.ok(homeHtml.includes('/assets/img/perfil/2.webp'));

  const termsRes = await fetch(`${base}/terminos-y-condiciones`);
  assert.equal(termsRes.status, 200);
  const termsHtml = await termsRes.text();
  assert.ok(termsHtml.includes('Ley 1480 de 2011'));
  assert.ok(termsHtml.includes('Ley 2439 de 2024'));
  assert.ok(termsHtml.includes('quince (15) días calendario'));

  const privRes = await fetch(`${base}/politica-de-privacidad`);
  assert.equal(privRes.status, 200);
  const privHtml = await privRes.text();
  assert.ok(privHtml.includes('Ley Estatutaria 1581 de 2012'));
  assert.ok(privHtml.includes('Ley 2300 de 2023'));

  const revRes = await fetch(`${base}/reversion-de-pago`);
  assert.equal(revRes.status, 200);
  const revHtml = await revRes.text();
  assert.ok(revHtml.includes('Decreto 587 de 2016'));

  const pqrsRes = await fetch(`${base}/api/pqrs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'reversion',
      orderCode: 'SU-12345',
      name: 'Carlos Ruiz',
      email: 'carlos@ejemplo.com',
      phone: '3101234567',
      document: '1020304050',
      reason: 'Producto defectuoso',
      details: 'Llegó roto en el envío.',
    }),
  });
  assert.equal(pqrsRes.status, 201);
  const pqrsBody = await pqrsRes.json();
  assert.ok(pqrsBody.claim.radicado.startsWith('PQRS-'));
  assert.equal(pqrsOf(pqrsBody.claim.radicado).status, 'radicado');
});

test('Autenticación admin, protección CSRF, barra flotante y campañas/cupones/stock', async () => {
  // Sin sesión redirige a /admin/login
  const anon = await fetch(`${base}/admin`, { redirect: 'manual' });
  assert.equal(anon.status, 302);
  assert.equal(anon.headers.get('location'), '/admin/login');

  // Contraseña incorrecta devuelve 401
  const badLogin = await postForm('/admin/login', {
    email: config.adminEmail,
    password: 'clave-incorrecta',
  });
  assert.equal(badLogin.status, 401);

  // Login válido con espacios accidentales en la contraseña entrega cookie y sesión
  const paddedLogin = await postForm('/admin/login', {
    email: 'jaidimportando@gmail.com',
    password: `  ${config.adminPassword}  `,
  });
  assert.equal(paddedLogin.status, 302);
  assert.equal(paddedLogin.headers.get('location'), '/admin');

  // Login válido entrega cookie y sesión
  const { cookie, csrf, dashHtml } = await loginAsAdmin();
  assert.ok(dashHtml.includes('Resumen del Negocio'));

  // En la tienda pública aparece la barra flotante exclusiva del admin
  const publicWithAdmin = await fetch(`${base}/`, { headers: { cookie } });
  const publicHtml = await publicWithAdmin.text();
  assert.ok(publicHtml.includes('id="admin-floating-bar"'));

  // Sin CSRF -> 403
  const noCsrf = await postForm(
    '/admin/campanas/flash',
    { active: 'on', percent: '15', title: 'Sin CSRF' },
    cookie,
  );
  assert.equal(noCsrf.status, 403);

  // Activar Evento Flash con CSRF válido
  const flashRes = await postForm(
    '/admin/campanas/flash',
    { _csrf: csrf, active: 'on', percent: '15', title: 'Flash Galáctico' },
    cookie,
  );
  assert.equal(flashRes.status, 302);
  assert.equal(settingsOf().flashSale.active, true);
  assert.equal(settingsOf().flashSale.percent, 15);
  assert.equal(settingsOf().flashSale.title, 'Flash Galáctico');

  // Crear cupón limitado PRIMEROS15 con CSRF válido
  const cupRes = await postForm(
    '/admin/campanas/cupones',
    {
      _csrf: csrf,
      code: 'PRIMEROS15',
      type: 'percent',
      value: '15',
      maxUses: '15',
      minSubtotal: '0',
    },
    cookie,
  );
  assert.equal(cupRes.status, 302);
  assert.equal(couponOf('PRIMEROS15').maxUses, 15);
  assert.equal(couponOf('PRIMEROS15').active, true);

  // Actualizar stock de un producto desde inventario admin
  const stockRes = await postForm(
    '/admin/inventario/11-minas-bts/stock',
    { _csrf: csrf, stock: '25' },
    cookie,
  );
  assert.equal(stockRes.status, 302);
  assert.equal(stockOf('11-minas-bts'), 25);
});

test('Ciclo logístico completo de pedido desde admin: pagado -> enviado con guía -> entregado', async () => {
  const { cookie, csrf } = await loginAsAdmin();

  const order = await createOrder({
    paymentMethod: 'manual',
    customer: {
      name: 'Sofía Martínez',
      email: 'sofia@ejemplo.com',
      phone: '3019876543',
      document: '1030405060',
      department: 'Antioquia',
      city: 'Medellín',
      address: 'Carrera 43A # 10-50',
      acceptTerms: true,
    },
    items: [{ tipo: 'producto', id: 'atari-sapito', qty: 1, origen: 'catalogo' }],
  });
  assert.equal(order.status, 'pendiente');

  const paidRes = await postForm(
    `/admin/pedidos/${order.code}/pagado`,
    { _csrf: csrf, paymentRef: 'NEQUI-4455' },
    cookie,
  );
  assert.equal(paidRes.status, 302);
  assert.equal(orderOf(order.code).status, 'pagado');
  assert.equal(orderOf(order.code).paymentRef, 'NEQUI-4455');

  const shipRes = await postForm(
    `/admin/pedidos/${order.code}/enviar`,
    { _csrf: csrf, tracking: 'SERVI-998877' },
    cookie,
  );
  assert.equal(shipRes.status, 302);
  assert.equal(orderOf(order.code).status, 'enviado');
  assert.equal(orderOf(order.code).tracking, 'SERVI-998877');

  const delivRes = await postForm(
    `/admin/pedidos/${order.code}/entregado`,
    { _csrf: csrf },
    cookie,
  );
  assert.equal(delivRes.status, 302);
  assert.equal(orderOf(order.code).status, 'entregado');
});

test('ensureAdminFromEnv crea el admin en Firestore y changeAdminPassword invalida la clave anterior', async () => {
  const created = await ensureAdminFromEnv();
  assert.equal(created, true);
  assert.ok(db._data.get(`admins/${config.adminEmail}`)?.passwordHash);

  // Segunda ejecución no sobrescribe ni duplica
  const second = await ensureAdminFromEnv();
  assert.equal(second, false);

  const okBefore = await verifyAdminCredentials(config.adminEmail, config.adminPassword);
  assert.equal(okBefore?.email, config.adminEmail);

  await changeAdminPassword(config.adminEmail, config.adminPassword, 'NuevaClaveSegura2026!');

  // La clave vieja ya no debe funcionar cuando Firestore tiene el nuevo hash
  const oldRejected = await verifyAdminCredentials(config.adminEmail, config.adminPassword);
  assert.equal(oldRejected, null);

  const okAfter = await verifyAdminCredentials(config.adminEmail, 'NuevaClaveSegura2026!');
  assert.equal(okAfter?.email, config.adminEmail);
});

test('Roles y gestión de equipo: Vendedora gestiona pedidos pero no ve costos ni modifica inventario/ajustes', async () => {
  const { cookie: ownerCookie, csrf: ownerCsrf } = await loginAsAdmin();

  // Owner crea a Valentina como vendedora con usuario personalizado desde /admin/ajustes/equipo
  const createRes = await postForm(
    '/admin/ajustes/equipo',
    {
      _csrf: ownerCsrf,
      name: 'Valentina Galindo Peña',
      email: 'valentina.galindo',
      password: 'ClaveValentina2026!',
      role: 'seller',
    },
    ownerCookie,
  );
  assert.equal(createRes.status, 302);

  // Login como Valentina usando su usuario personalizado
  const loginRes = await postForm('/admin/login', {
    email: 'valentina.galindo',
    password: 'ClaveValentina2026!',
  });
  assert.equal(loginRes.status, 302);
  const sellerCookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(sellerCookie.startsWith('su_admin='));

  // Obtiene CSRF de su sesión desde /admin
  const dashRes = await fetch(`${base}/admin`, { headers: { Cookie: sellerCookie } });
  assert.equal(dashRes.status, 200);
  const dashHtml = await dashRes.text();
  const csrfMatch = dashHtml.match(/name="_csrf" value="([^"]+)"/);
  assert.ok(csrfMatch);
  const sellerCsrf = csrfMatch[1];
  assert.ok(!dashHtml.includes('/admin/ajustes'));
  assert.ok(!dashHtml.includes('/admin/pedidos/exportar.csv'));

  // Puede ver productos SIN costos ni botón de editar
  const prodRes = await fetch(`${base}/admin/productos`, { headers: { Cookie: sellerCookie } });
  assert.equal(prodRes.status, 200);
  const prodHtml = await prodRes.text();
  assert.ok(!prodHtml.includes('Costo:'));
  assert.ok(!prodHtml.includes('+ Nuevo producto'));

  // Puede ver inventario en modo solo lectura, pero NO modificar stock (403)
  const invRes = await fetch(`${base}/admin/inventario`, { headers: { Cookie: sellerCookie } });
  assert.equal(invRes.status, 200);
  const invPost = await postForm(
    '/admin/inventario/11-minas-bts/stock',
    { _csrf: sellerCsrf, stock: '99' },
    sellerCookie,
  );
  assert.equal(invPost.status, 403);

  // Bloqueada (403) en ajustes, exportación CSV y mutaciones de campañas/productos
  assert.equal(
    (await fetch(`${base}/admin/ajustes`, { headers: { Cookie: sellerCookie } })).status,
    403,
  );
  assert.equal(
    (await fetch(`${base}/admin/pedidos/exportar.csv`, { headers: { Cookie: sellerCookie } })).status,
    403,
  );
  assert.equal(
    (await fetch(`${base}/admin/productos/nuevo`, { headers: { Cookie: sellerCookie } })).status,
    403,
  );
  const cupPost = await postForm(
    '/admin/campanas/cupones',
    { _csrf: sellerCsrf, code: 'VALE10', type: 'percent', value: '10', maxUses: '5' },
    sellerCookie,
  );
  assert.equal(cupPost.status, 403);

  // Sí puede gestionar pedidos (ej. marcar pagado)
  const ord = await createOrder({
    paymentMethod: 'manual',
    deliveryMethod: 'entrega_personal',
    customer: {
      name: 'Cliente Medellín',
      email: 'cliente@medellin.co',
      phone: '3001112233',
      acceptTerms: true,
    },
    items: [{ tipo: 'producto', id: 'atari-sapito', qty: 1, origen: 'catalogo' }],
  });
  const paidRes = await postForm(
    `/admin/pedidos/${ord.code}/pagado`,
    { _csrf: sellerCsrf, paymentRef: 'VAL-01' },
    sellerCookie,
  );
  assert.equal(paidRes.status, 302);
  assert.equal(orderOf(ord.code).status, 'pagado');

  // Owner pausa a Valentina y su login queda bloqueado
  const pauseRes = await postForm(
    '/admin/ajustes/equipo/toggle',
    { _csrf: ownerCsrf, email: 'valentina.galindo', active: '0' },
    ownerCookie,
  );
  assert.equal(pauseRes.status, 302);
  const blockedLogin = await postForm('/admin/login', {
    email: 'valentina.galindo',
    password: 'ClaveValentina2026!',
  });
  assert.equal(blockedLogin.status, 401);
});

test('Exportación CSV de ventas, archivado/limpieza de pedidos y limpieza de cupones/Flash', async () => {
  const { cookie, csrf } = await loginAsAdmin();

  // Crear 2 pedidos: uno entregado y uno cancelado
  const o1 = await createOrder({
    paymentMethod: 'manual',
    deliveryMethod: 'entrega_personal',
    customer: {
      name: 'Laura Gómez',
      email: 'laura@ejemplo.com',
      phone: '3005556677',
      acceptTerms: true,
    },
    items: [{ tipo: 'producto', id: 'atari-sapito', qty: 1, origen: 'catalogo' }],
  });
  await postForm(`/admin/pedidos/${o1.code}/pagado`, { _csrf: csrf }, cookie);
  await postForm(`/admin/pedidos/${o1.code}/enviar`, { _csrf: csrf, tracking: 'GUIA-1' }, cookie);
  await postForm(`/admin/pedidos/${o1.code}/entregado`, { _csrf: csrf }, cookie);

  const o2 = await createOrder({
    paymentMethod: 'manual',
    deliveryMethod: 'entrega_personal',
    customer: {
      name: 'Pedido Prueba',
      email: 'prueba@ejemplo.com',
      phone: '3009998877',
      acceptTerms: true,
    },
    items: [{ tipo: 'producto', id: '11-minas-bts', qty: 1, origen: 'catalogo' }],
  });
  await postForm(`/admin/pedidos/${o2.code}/cancelar`, { _csrf: csrf, reason: 'prueba' }, cookie);

  // Descargar CSV de ventas (con BOM UTF-8 para Excel y separador ';')
  const csvRes = await fetch(`${base}/admin/pedidos/exportar.csv`, { headers: { Cookie: cookie } });
  assert.equal(csvRes.status, 200);
  const csvBuf = Buffer.from(await csvRes.arrayBuffer());
  assert.equal(csvBuf[0], 0xef);
  assert.equal(csvBuf[1], 0xbb);
  assert.equal(csvBuf[2], 0xbf);
  const csvText = csvBuf.slice(3).toString('utf8');
  assert.ok(csvText.startsWith('Codigo;Fecha;Estado;'));
  assert.ok(csvText.includes(o1.code));
  assert.ok(csvText.includes('Laura Gómez'));

  // Archivar pedidos entregados: o1 pasa a archived=true y ya no aparece en activos
  const archRes = await postForm('/admin/pedidos/archivar', { _csrf: csrf }, cookie);
  assert.equal(archRes.status, 302);
  assert.equal(orderOf(o1.code).archived, true);

  const activeListHtml = await (
    await fetch(`${base}/admin/pedidos`, { headers: { Cookie: cookie } })
  ).text();
  assert.ok(!activeListHtml.includes(o1.code));
  const archivedListHtml = await (
    await fetch(`${base}/admin/pedidos?archivados=1`, { headers: { Cookie: cookie } })
  ).text();
  assert.ok(archivedListHtml.includes(o1.code));

  // Eliminar pedidos cancelados: o2 se elimina de Firestore
  const purgeRes = await postForm('/admin/pedidos/limpiar-cancelados', { _csrf: csrf }, cookie);
  assert.equal(purgeRes.status, 302);
  assert.equal(orderOf(o2.code), undefined);

  // Cupones y Flash: crear 2 cupones, desactivar uno, limpiar inactivos y eliminar el otro
  await postForm(
    '/admin/campanas/cupones',
    { _csrf: csrf, code: 'TEMP1', type: 'percent', value: '10', maxUses: '5' },
    cookie,
  );
  await postForm(
    '/admin/campanas/cupones',
    { _csrf: csrf, code: 'TEMP2', type: 'percent', value: '10', maxUses: '5' },
    cookie,
  );
  await postForm('/admin/campanas/cupones/TEMP1/toggle', { _csrf: csrf }, cookie);
  await postForm('/admin/campanas/cupones/limpiar', { _csrf: csrf }, cookie);
  assert.equal(couponOf('TEMP1'), undefined);
  assert.ok(couponOf('TEMP2'));

  await postForm('/admin/campanas/cupones/TEMP2/eliminar', { _csrf: csrf }, cookie);
  assert.equal(couponOf('TEMP2'), undefined);

  // Limpiar Evento Flash
  await postForm(
    '/admin/campanas/flash',
    { _csrf: csrf, active: 'on', title: 'Flash Test', percent: '20' },
    cookie,
  );
  assert.equal(settingsOf().flashSale.active, true);
  await postForm('/admin/campanas/flash/limpiar', { _csrf: csrf }, cookie);
  assert.equal(settingsOf().flashSale.active, false);
  assert.equal(settingsOf().flashSale.percent, 0);
  assert.equal(settingsOf().flashSale.title, '');
});

test('Datos legales dinámicos desde /admin/ajustes se reflejan en T&C, Privacidad y Footer (Medellín)', async () => {
  const { cookie, csrf } = await loginAsAdmin();

  const defaultTerms = await (await fetch(`${base}/terminos-y-condiciones`)).text();
  assert.ok(defaultTerms.includes('Medellín, Antioquia'));
  assert.ok(defaultTerms.includes('15.000 COP'));
  assert.ok(defaultTerms.includes('garantía legal'));

  const saveRes = await postForm(
    '/admin/ajustes',
    {
      _csrf: csrf,
      legalName: 'Juan David Ejemplo',
      nit: '1000123456',
      city: 'Medellín, Antioquia',
      email: 'soporte@shopuniverses.co',
      shippingFlat: '12000',
      freeShippingMin: '100000',
      whatsapp: '573207096148',
      manualPaymentInfo: 'Nequi 3207096148',
    },
    cookie,
  );
  assert.equal(saveRes.status, 302);

  const termsHtml = await (await fetch(`${base}/terminos-y-condiciones`)).text();
  assert.ok(termsHtml.includes('Juan David Ejemplo'));
  assert.ok(termsHtml.includes('1000123456'));
  assert.ok(termsHtml.includes('Medellín, Antioquia'));
  assert.ok(termsHtml.includes('soporte@shopuniverses.co'));

  const privacyHtml = await (await fetch(`${base}/politica-de-privacidad`)).text();
  assert.ok(privacyHtml.includes('Juan David Ejemplo'));
  assert.ok(privacyHtml.includes('1000123456'));
  assert.ok(privacyHtml.includes('Medellín, Antioquia'));
});

test('Ventas externas: Vendedora registra venta con descuento, descuenta stock, deja Kardex y aparece en CSV', async () => {
  const { cookie: ownerCookie, csrf: ownerCsrf } = await loginAsAdmin();

  // Crear vendedora activa para la prueba
  await postForm(
    '/admin/ajustes/equipo',
    {
      _csrf: ownerCsrf,
      name: 'Valentina Galindo Peña',
      email: 'valentina.ventas',
      password: 'ClaveValentina2026!',
      role: 'seller',
    },
    ownerCookie,
  );
  const loginRes = await postForm('/admin/login', {
    email: 'valentina.ventas',
    password: 'ClaveValentina2026!',
  });
  const sellerCookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  const formRes = await fetch(`${base}/admin/pedidos/nueva-venta`, {
    headers: { Cookie: sellerCookie },
  });
  assert.equal(formRes.status, 200);
  const formHtml = await formRes.text();
  const sellerCsrf = formHtml.match(/name="_csrf" value="([^"]+)"/)?.[1];
  assert.ok(sellerCsrf);

  const stockBefore = stockOf('11-minas-bts');
  const saleRes = await postForm(
    '/admin/pedidos/nueva-venta',
    {
      _csrf: sellerCsrf,
      productId: '11-minas-bts',
      qty: '2',
      customerName: 'Andrés Mejía',
      customerPhone: '3004445566',
      customerCity: 'Medellín',
      channel: 'presencial',
      paymentMethod: 'efectivo',
      discount: '1000',
      shipping: '0',
      status: 'entregado',
      notes: 'Entregado en Laureles',
    },
    sellerCookie,
  );
  assert.equal(saleRes.status, 302);
  const loc = saleRes.headers.get('location') || '';
  const code = loc.split('/').pop();
  assert.ok(code && code.startsWith('SU-'));

  // Stock descontado exactamente en 2 y orden guardada con trazabilidad de Valentina
  assert.equal(stockOf('11-minas-bts'), stockBefore - 2);
  const saved = orderOf(code);
  assert.equal(saved.source, 'venta_externa');
  assert.equal(saved.channel, 'presencial');
  assert.equal(saved.createdBy, 'valentina.ventas');
  assert.equal(saved.discount, 1000);
  assert.equal(saved.total, 2 * 3000 - 1000);
  assert.equal(saved.status, 'entregado');

  // Kardex registrado con actor valentina.ventas
  const movs = [...db._data.entries()]
    .filter(([k]) => k.startsWith('stock_movements/'))
    .map(([, v]) => v);
  assert.ok(
    movs.some((m) => m.reason === 'venta_externa' && m.actor === 'valentina.ventas' && m.delta === -2),
  );

  // Aparece en el CSV del Owner con canal y vendedor
  const csvBuf = Buffer.from(
    await (await fetch(`${base}/admin/pedidos/exportar.csv`, { headers: { Cookie: ownerCookie } })).arrayBuffer(),
  );
  const csvText = csvBuf.slice(3).toString('utf8');
  assert.ok(csvText.includes(code));
  assert.ok(csvText.includes('Externa (presencial)'));
  assert.ok(csvText.includes('Valentina Galindo Peña'));

  // Si supera el stock disponible responde 409 sin tocar inventario
  const afterStock = stockOf('11-minas-bts');
  const overRes = await postForm(
    '/admin/pedidos/nueva-venta',
    {
      _csrf: sellerCsrf,
      productId: '11-minas-bts',
      qty: '50',
      customerName: 'Sin Stock',
      channel: 'instagram',
      paymentMethod: 'transferencia',
    },
    sellerCookie,
  );
  assert.equal(overRes.status, 409);
  assert.equal(stockOf('11-minas-bts'), afterStock);
});
