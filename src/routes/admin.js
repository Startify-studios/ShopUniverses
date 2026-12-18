// ========================================================
// ROUTES/ADMIN.JS — Panel Administrativo Seguro (/admin)
// ========================================================
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import {
  getCatalog,
  getProductAsync,
  listCategoriesAsync,
  ensureCatalogSeeded,
  upsertProduct,
  deleteProduct,
  toggleProductActive,
  computeProductStock,
  normalizeImagesList,
  MAX_PRODUCT_IMAGES,
} from '../lib/catalog.js';
import { getStockMap, setProductStock, registerInventoryMovement, listStockMovements } from '../lib/inventory.js';
import { round4 } from '../lib/util.js';
import { saveMediaToFirestore } from '../lib/images.js';
import { parseBulkCatalogFile, importCatalogItems, exportCatalogCsv } from '../lib/import-products.js';
import {
  getStoreSettings,
  updateStoreSettings,
  applyFlashSale,
  saveCoupon,
  listCoupons,
  toggleCouponActive,
  deleteCoupon,
  cleanupCoupons,
  resetFlashSale,
} from '../lib/promotions.js';
import {
  listOrders,
  ordersToCsv,
  archiveClosedOrders,
  purgeCancelledOrders,
  createExternalSale,
  getOrderByCode,
  markOrderPaid,
  markOrderShipped,
  markOrderDelivered,
  cancelOrder,
  listPqrsClaims,
  updatePqrsStatus,
  PQRS_STATUSES,
} from '../lib/orders.js';
import {
  loadAdmin,
  requireAdmin,
  requireOwner,
  checkCsrf,
  verifyAdminCredentials,
  createAdmin,
  listAdmins,
  setAdminActive,
  resetAdminPassword,
  changeAdminPassword,
  startAdminSession,
  clearAdminSession,
} from '../lib/auth.js';
import { config } from '../config.js';
import { asyncHandler } from '../lib/http.js';

const router = Router();

const uploadImage = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file && file.mimetype && file.mimetype.startsWith('image/')) {
      return cb(null, true);
    }
    const err = new Error('El archivo debe ser una imagen válida (PNG, JPG o WebP).');
    err.status = 400;
    return cb(err);
  },
});

const uploadImportFile = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
});

function parseCheckbox(val) {
  return val === 'on' || val === 'true' || val === '1' || val === true;
}

const uploadProductImages = uploadImage.fields([
  { name: 'foto', maxCount: 1 },
  { name: 'fotos', maxCount: MAX_PRODUCT_IMAGES },
]);

function toArray(val) {
  if (Array.isArray(val)) return val;
  if (val === undefined || val === null || val === '') return [];
  return [val];
}

async function resolveUploadedImages(req, { fallbackExisting = [] } = {}) {
  const hasExplicitExisting = req.body?.existingImagesManaged === '1';
  const baseList = hasExplicitExisting
    ? toArray(req.body?.existingImages)
    : toArray(req.body?.existingImages).length
      ? toArray(req.body?.existingImages)
      : fallbackExisting;

  const extraUrls = [
    ...toArray(req.body?.imagen),
    ...toArray(req.body?.extraImageUrls).flatMap((s) => String(s || '').split(/[\r\n,]+/)),
  ]
    .map((u) => String(u || '').trim())
    .filter(Boolean);

  const files = [
    ...(Array.isArray(req.files?.foto) ? req.files.foto : []),
    ...(Array.isArray(req.files?.fotos) ? req.files.fotos : []),
    ...(req.file ? [req.file] : []),
  ].filter((f) => f && f.buffer?.length);

  const uploadedUrls = [];
  for (const file of files.slice(0, MAX_PRODUCT_IMAGES)) {
    const uploaded = await saveMediaToFirestore(file.buffer);
    uploadedUrls.push(uploaded.url);
  }

  // Si se subió solo `foto` (campo simple) sin galería explícita, ponerla como portada
  let combined;
  if (uploadedUrls.length > 0 && !hasExplicitExisting) {
    combined = [...uploadedUrls, ...extraUrls, ...baseList];
  } else {
    combined = [...baseList, ...extraUrls, ...uploadedUrls];
  }

  let list = normalizeImagesList(combined);
  const cover = String(req.body?.coverImage || '').trim();
  if (cover && list.includes(cover)) {
    list = [cover, ...list.filter((u) => u !== cover)];
  }
  return list.slice(0, MAX_PRODUCT_IMAGES);
}

const MULTIPART_POST_PATHS = [
  /^\/productos\/nuevo$/,
  /^\/productos\/importar$/,
  /^\/productos\/(?!semilla$)[^/]+$/,
  /^\/campanas\/combos$/,
];

const loginLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: (req, res) =>
    res.status(429).render('admin/login', {
      title: 'Acceso Administrativo',
      error: 'Demasiados intentos fallidos. Espera unos minutos antes de volver a intentar.',
    }),
});

router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
router.use(loadAdmin);

// ---------------- Autenticación ----------------
router.get('/login', (req, res) => {
  if (req.admin) return res.redirect('/admin');
  res.render('admin/login', { title: 'Acceso Administrativo', error: null });
});

router.post(
  '/login',
  loginLimiter,
  asyncHandler(async (req, res) => {
    const admin = await verifyAdminCredentials(req.body?.email, req.body?.password);
    if (!admin) {
      return res.status(401).render('admin/login', {
        title: 'Acceso Administrativo',
        error: 'Credenciales inválidas.',
      });
    }
    startAdminSession(res, admin);
    res.redirect('/admin');
  }),
);

router.post('/salir', (req, res) => {
  clearAdminSession(res);
  res.redirect('/');
});

// Todo lo que sigue requiere sesión de administrador y token CSRF en POST
router.use(requireAdmin);
router.use((req, res, next) => {
  if (req.method !== 'POST') return next();
  const deferredForMulter =
    req.is('multipart/form-data') && MULTIPART_POST_PATHS.some((re) => re.test(req.path));
  if (deferredForMulter) return next();
  return checkCsrf(req, res, next);
});

// ---------------- Dashboard ----------------
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const [orders, stockMap, settings, catalog] = await Promise.all([
      listOrders(),
      getStockMap(),
      getStoreSettings(),
      getCatalog({ includeInactive: true }),
    ]);

    const paidStatuses = new Set(['pagado', 'enviado', 'entregado']);
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayMs = todayStart.getTime();
    const thirtyDaysMs = Date.now() - 30 * 24 * 60 * 60_000;

    const today = { total: 0, n: 0 };
    const sales30d = { total: 0, n: 0 };
    const counts = { pendiente: 0, pagado: 0, enviado: 0, entregado: 0, cancelado: 0 };

    for (const o of orders) {
      if (o.status in counts) counts[o.status]++;
      if (paidStatuses.has(o.status)) {
        const ts = Date.parse(o.paidAt || o.createdAt || '') || 0;
        const val = Number(o.total) || 0;
        if (ts >= todayMs) {
          today.total += val;
          today.n++;
        }
        if (ts >= thirtyDaysMs) {
          sales30d.total += val;
          sales30d.n++;
        }
      }
    }

    const lowStock = catalog.productos
      .map((p) => ({
        id: p.id,
        nombre: p.nombre,
        categoria: p.categoria,
        stock: Number.isFinite(stockMap[p.id]) ? stockMap[p.id] : 0,
      }))
      .filter((p) => p.stock <= 2)
      .sort((a, b) => a.stock - b.stock);

    res.render('admin/dashboard', {
      title: 'Resumen',
      today,
      sales30d,
      counts,
      lowStock,
      recent: orders.slice(0, 8),
      settings,
    });
  }),
);

// ---------------- Pedidos ----------------
router.get(
  '/pedidos',
  asyncHandler(async (req, res) => {
    const status = String(req.query.estado || '').trim().toLowerCase();
    const showArchived = req.query.archivados === '1';
    const orders = await listOrders({
      status,
      onlyArchived: showArchived,
    });
    res.render('admin/orders', {
      title: 'Pedidos',
      orders,
      activeStatus: status,
      showArchived,
      ok: String(req.query.ok || ''),
    });
  }),
);

router.get(
  '/pedidos/exportar.csv',
  requireOwner,
  asyncHandler(async (req, res) => {
    const status = String(req.query.estado || '').trim().toLowerCase();
    const from = String(req.query.from || '').trim();
    const to = String(req.query.to || '').trim();
    const includeArchived = req.query.incluirArchivados === '1';
    const orders = await listOrders({ status, from, to, includeArchived });
    const csv = ordersToCsv(orders);
    const stamp = new Date().toISOString().slice(0, 10);
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="shopuniverses-ventas-${stamp}.csv"`);
    res.send(csv);
  }),
);

router.post(
  '/pedidos/archivar',
  requireOwner,
  asyncHandler(async (req, res) => {
    const includePaid = parseCheckbox(req.body?.includePaid);
    const { archivedCount } = await archiveClosedOrders({ includePaid });
    const msg =
      archivedCount > 0
        ? `Se archivaron ${archivedCount} pedido(s). El resumen quedó limpio y el respaldo se conserva en Archivados.`
        : 'No había pedidos cerrados pendientes por archivar.';
    res.redirect(`/admin/pedidos?ok=${encodeURIComponent(msg)}`);
  }),
);

router.post(
  '/pedidos/limpiar-cancelados',
  requireOwner,
  asyncHandler(async (req, res) => {
    const { deletedCount } = await purgeCancelledOrders();
    const msg =
      deletedCount > 0
        ? `Se eliminaron ${deletedCount} pedido(s) cancelado(s).`
        : 'No había pedidos cancelados para eliminar.';
    res.redirect(`/admin/pedidos?ok=${encodeURIComponent(msg)}`);
  }),
);

async function loadExternalSaleProducts() {
  const [{ productos }, stockMap, settings] = await Promise.all([
    getCatalog({ includeInactive: false }),
    getStockMap(),
    getStoreSettings(),
  ]);
  return productos
    .map((p) => ({
      id: p.id,
      nombre: p.nombre,
      categoria: p.categoria,
      precioVenta: applyFlashSale(p.precio_referencia, settings.flashSale, p).precio,
      stockActual: computeProductStock(p, stockMap),
    }))
    .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
}

router.get(
  '/pedidos/nueva-venta',
  asyncHandler(async (req, res) => {
    const products = await loadExternalSaleProducts();
    res.render('admin/external-sale', {
      title: 'Registrar Venta Externa',
      products,
      draft: {},
      error: null,
    });
  }),
);

router.post(
  '/pedidos/nueva-venta',
  asyncHandler(async (req, res) => {
    const rawIds = Array.isArray(req.body?.productId)
      ? req.body.productId
      : req.body?.productId
        ? [req.body.productId]
        : [];
    const rawQtys = Array.isArray(req.body?.qty)
      ? req.body.qty
      : req.body?.qty
        ? [req.body.qty]
        : [];
    const items = rawIds
      .map((id, i) => ({ id: String(id || '').trim(), qty: Number(rawQtys[i] || 1) }))
      .filter((it) => it.id);

    const draft = {
      customerName: String(req.body?.customerName || '').trim(),
      customerPhone: String(req.body?.customerPhone || '').trim(),
      customerEmail: String(req.body?.customerEmail || '').trim(),
      customerCity: String(req.body?.customerCity || '').trim(),
      notes: String(req.body?.notes || '').trim(),
      channel: String(req.body?.channel || 'presencial').trim(),
      paymentMethod: String(req.body?.paymentMethod || 'efectivo').trim(),
      paymentRef: String(req.body?.paymentRef || '').trim(),
      discount: Number(req.body?.discount) || 0,
      shipping: Number(req.body?.shipping) || 0,
      status: String(req.body?.status || 'entregado').trim(),
    };

    try {
      const order = await createExternalSale({
        items,
        customer: {
          name: draft.customerName,
          phone: draft.customerPhone,
          email: draft.customerEmail,
          city: draft.customerCity,
          notes: draft.notes,
        },
        channel: draft.channel,
        paymentMethod: draft.paymentMethod,
        paymentRef: draft.paymentRef,
        discount: draft.discount,
        shipping: draft.shipping,
        status: draft.status,
        actor: req.admin,
      });
      res.redirect(`/admin/pedidos/${encodeURIComponent(order.code)}`);
    } catch (err) {
      const status = Number.isInteger(err?.status) && err.status < 500 ? err.status : 400;
      const products = await loadExternalSaleProducts();
      res.status(status).render('admin/external-sale', {
        title: 'Registrar Venta Externa',
        products,
        draft,
        error: err?.message || 'No se pudo registrar la venta externa.',
      });
    }
  }),
);

router.get(
  '/pedidos/:code/comprobante',
  asyncHandler(async (req, res, next) => {
    const [order, settings] = await Promise.all([
      getOrderByCode(req.params.code),
      getStoreSettings(),
    ]);
    if (!order) return next();
    res.set('X-Robots-Tag', 'noindex, nofollow');
    res.render('receipt', {
      order,
      settings,
      store: {
        ...config.store,
        legalName: String(settings.legalName || config.store.legalName || '').trim(),
        nit: String(settings.nit || config.store.nit || '').trim(),
        city: String(settings.city || config.store.city || 'Medellín, Antioquia').trim(),
        email: String(settings.email || config.store.email || '').trim(),
        whatsapp: String(settings.whatsapp || config.store.whatsapp || '').trim(),
      },
      siteUrl: config.siteUrl,
      backUrl: `/admin/pedidos/${encodeURIComponent(order.code)}`,
    });
  }),
);

router.get(
  '/pedidos/:code',
  asyncHandler(async (req, res, next) => {
    const order = await getOrderByCode(req.params.code);
    if (!order) return next();
    res.render('admin/order', { title: `Pedido ${order.code}`, order });
  }),
);

router.post(
  '/pedidos/:code/pagado',
  asyncHandler(async (req, res) => {
    const order = await markOrderPaid(req.params.code, { paymentRef: req.body?.paymentRef });
    res.redirect(`/admin/pedidos/${encodeURIComponent(order.code)}`);
  }),
);

router.post(
  '/pedidos/:code/enviar',
  asyncHandler(async (req, res) => {
    const order = await markOrderShipped(req.params.code, { tracking: req.body?.tracking });
    res.redirect(`/admin/pedidos/${encodeURIComponent(order.code)}`);
  }),
);

router.post(
  '/pedidos/:code/entregado',
  asyncHandler(async (req, res) => {
    const order = await markOrderDelivered(req.params.code);
    res.redirect(`/admin/pedidos/${encodeURIComponent(order.code)}`);
  }),
);

router.post(
  '/pedidos/:code/cancelar',
  asyncHandler(async (req, res) => {
    const order = await cancelOrder(req.params.code, {
      reason: req.body?.reason || 'cancelado_por_admin',
    });
    res.redirect(`/admin/pedidos/${encodeURIComponent(order.code)}`);
  }),
);

// ---------------- PQRS, Retracto y Reversión ----------------
router.get(
  '/pqrs',
  asyncHandler(async (req, res) => {
    const status = String(req.query.estado || '').trim().toLowerCase();
    const claims = await listPqrsClaims({ status });
    res.render('admin/pqrs', {
      title: 'Solicitudes PQRS',
      claims,
      activeStatus: status,
      statuses: PQRS_STATUSES,
      ok: String(req.query.ok || ''),
    });
  }),
);

router.post(
  '/pqrs/:radicado/estado',
  asyncHandler(async (req, res) => {
    await updatePqrsStatus(req.params.radicado, {
      status: req.body?.status,
      resolutionNote: req.body?.resolutionNote || '',
    });
    res.redirect('/admin/pqrs?ok=estado_actualizado');
  }),
);

// ---------------- Campañas, Cupones & Combos ----------------
router.get(
  '/campanas',
  asyncHandler(async (req, res) => {
    const [settings, coupons, { productos, byId }, rawStockMap, categories] = await Promise.all([
      getStoreSettings(),
      listCoupons(),
      getCatalog({ includeInactive: true }),
      getStockMap(),
      listCategoriesAsync(),
    ]);

    const simpleProducts = productos
      .filter((p) => !p.isCombo)
      .map((p) => ({
        ...p,
        stockActual: computeProductStock(p, rawStockMap),
      }))
      .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));

    const allSelectableProducts = productos
      .map((p) => ({
        id: p.id,
        nombre: p.nombre,
        categoria: p.categoria,
        isCombo: Boolean(p.isCombo),
        activo: p.activo !== false,
      }))
      .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));

    const combos = productos
      .filter((p) => p.isCombo)
      .map((c) => ({
        ...c,
        stockActual: computeProductStock(c, rawStockMap),
        componentsResolved: (c.comboItems || []).map((ci) => ({
          productId: ci.productId,
          qty: ci.qty,
          nombre: byId.get(ci.productId)?.nombre || ci.productId,
          stock: Number.isFinite(rawStockMap[ci.productId]) ? rawStockMap[ci.productId] : 0,
        })),
      }))
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

    const editComboId = String(req.query.editarCombo || '').trim();
    const editingCombo = editComboId ? combos.find((c) => c.id === editComboId) || null : null;

    res.render('admin/campaigns', {
      title: 'Campañas, Combos y Cupones',
      settings,
      coupons,
      simpleProducts,
      allSelectableProducts,
      categories,
      combos,
      editingCombo,
      ok: String(req.query.ok || ''),
      err: String(req.query.err || ''),
    });
  }),
);

router.post(
  '/campanas/flash',
  requireOwner,
  asyncHandler(async (req, res) => {
    const active = req.body?.active === 'on' || req.body?.active === 'true';
    const scope = req.body?.scope === 'selected' ? 'selected' : 'all';
    const productIds = scope === 'selected' ? toArray(req.body?.productIds) : [];
    const categories = scope === 'selected' ? toArray(req.body?.categories) : [];
    await updateStoreSettings({
      flashSale: {
        active,
        percent: Number(req.body?.percent) || 0,
        title: String(req.body?.title || '').trim(),
        scope,
        productIds,
        categories,
      },
    });
    res.redirect('/admin/campanas?ok=' + encodeURIComponent('Evento Flash actualizado.'));
  }),
);

router.post(
  '/campanas/flash/limpiar',
  requireOwner,
  asyncHandler(async (req, res) => {
    await resetFlashSale();
    res.redirect('/admin/campanas?ok=' + encodeURIComponent('Evento Flash desactivado y reiniciado.'));
  }),
);

router.post(
  '/campanas/cupones',
  requireOwner,
  asyncHandler(async (req, res) => {
    const scope = req.body?.scope === 'selected' ? 'selected' : 'all';
    await saveCoupon({
      code: req.body?.code,
      type: req.body?.type || 'percent',
      value: req.body?.value,
      maxUses: req.body?.maxUses,
      minSubtotal: req.body?.minSubtotal || 0,
      scope,
      productIds: scope === 'selected' ? toArray(req.body?.productIds) : [],
      categories: scope === 'selected' ? toArray(req.body?.categories) : [],
      active: true,
    });
    res.redirect('/admin/campanas?ok=' + encodeURIComponent('Cupón guardado.'));
  }),
);

router.post(
  '/campanas/combos',
  requireOwner,
  uploadProductImages,
  checkCsrf,
  asyncHandler(async (req, res) => {
    const editId = String(req.body?.comboId || '').trim();
    const isNew = !editId;
    const existing = editId ? await getProductAsync(editId, { includeInactive: true }) : null;

    const compIds = toArray(req.body?.comboProductId);
    const compQtys = toArray(req.body?.comboQty);
    const comboItems = compIds
      .map((productId, i) => ({
        productId: String(productId || '').trim(),
        qty: Math.max(1, Math.floor(Number(compQtys[i]) || 1)),
      }))
      .filter((c) => c.productId);

    try {
      const imagenes = await resolveUploadedImages(req, {
        fallbackExisting: existing?.imagenes || [],
      });

      const saved = await upsertProduct(
        {
          id: editId || String(req.body?.slug || '').trim(),
          nombre: String(req.body?.nombre || '').trim(),
          descripcion: String(req.body?.descripcion || '').trim(),
          precio_referencia: req.body?.precio_referencia,
          costo: 0,
          categoria: 'Combos',
          imagen: imagenes[0],
          imagenes,
          isCombo: true,
          comboItems,
          showOnHome: parseCheckbox(req.body?.showOnHome),
          activo: parseCheckbox(req.body?.activo),
          flags: {
            catalogo: true,
            spin_estandar: false,
            spin_premium: false,
          },
        },
        { isNew },
      );

      res.redirect(
        '/admin/campanas?ok=' +
          encodeURIComponent(`Combo "${saved.nombre}" ${isNew ? 'creado' : 'actualizado'}.`),
      );
    } catch (err) {
      res.redirect(
        '/admin/campanas?err=' +
          encodeURIComponent(err?.message || 'No se pudo guardar el combo.') +
          (editId ? `&editarCombo=${encodeURIComponent(editId)}` : ''),
      );
    }
  }),
);

router.post(
  '/campanas/combos/:id/toggle',
  requireOwner,
  asyncHandler(async (req, res) => {
    const updated = await toggleProductActive(req.params.id);
    const label = updated.activo === false ? 'pausado' : 'activado';
    res.redirect('/admin/campanas?ok=' + encodeURIComponent(`Combo "${updated.nombre}" ${label}.`));
  }),
);

router.post(
  '/campanas/combos/:id/eliminar',
  requireOwner,
  asyncHandler(async (req, res) => {
    const removed = await deleteProduct(req.params.id);
    res.redirect('/admin/campanas?ok=' + encodeURIComponent(`Combo "${removed.nombre}" eliminado.`));
  }),
);

router.post(
  '/campanas/cupones/limpiar',
  requireOwner,
  asyncHandler(async (req, res) => {
    const { deletedCount } = await cleanupCoupons();
    const msg =
      deletedCount > 0
        ? `Se eliminaron ${deletedCount} cupón(es) inactivo(s) o agotado(s).`
        : 'No había cupones inactivos ni agotados para limpiar.';
    res.redirect('/admin/campanas?ok=' + encodeURIComponent(msg));
  }),
);

router.post(
  '/campanas/cupones/:code/toggle',
  requireOwner,
  asyncHandler(async (req, res) => {
    await toggleCouponActive(req.params.code);
    res.redirect('/admin/campanas');
  }),
);

router.post(
  '/campanas/cupones/:code/eliminar',
  requireOwner,
  asyncHandler(async (req, res) => {
    const { code } = await deleteCoupon(req.params.code);
    res.redirect('/admin/campanas?ok=' + encodeURIComponent(`Cupón ${code} eliminado.`));
  }),
);

// ---------------- Productos ----------------
async function buildProductsViewData(req, extra = {}) {
  const [{ productos, source }, stockMap, categories] = await Promise.all([
    getCatalog({ includeInactive: true }),
    getStockMap(),
    listCategoriesAsync(),
  ]);

  const queryText = String(req.query?.q || '').trim().toLowerCase();
  const activeCategory = String(req.query?.categoria || '').trim();

  const isOwner = Boolean(req.admin?.isOwner);
  const allItems = productos.map((p) => {
    const base = {
      ...p,
      stockActual: computeProductStock(p, stockMap),
    };
    if (!isOwner) {
      delete base.costo;
      delete base.ultimo_costo_compra;
    }
    return base;
  });

  const items = allItems.filter((p) => {
    if (activeCategory && p.categoria !== activeCategory) return false;
    if (queryText) {
      const hay = `${p.nombre} ${p.id} ${p.categoria}`.toLowerCase();
      if (!hay.includes(queryText)) return false;
    }
    return true;
  });

  return {
    title: 'Productos',
    items,
    totalCount: allItems.length,
    categories,
    catalogSource: source,
    queryText: String(req.query?.q || '').trim(),
    activeCategory,
    flashOk: req.query?.ok ? String(req.query.ok) : null,
    importSummary: null,
    ...extra,
  };
}

router.get(
  '/productos',
  asyncHandler(async (req, res) => {
    res.render('admin/products', await buildProductsViewData(req));
  }),
);

router.get(
  '/productos/nuevo',
  requireOwner,
  asyncHandler(async (req, res) => {
    const categories = await listCategoriesAsync();
    res.render('admin/product-form', {
      title: 'Nuevo producto',
      isNew: true,
      product: {
        id: '',
        nombre: '',
        descripcion: '',
        categoria: categories[0] || 'Llaveros',
        precio_referencia: 0,
        costo: 0,
        imagen: '/assets/img/perfil/2.webp',
        imagenes: [],
        peso_spin: 10,
        activo: true,
        flags: { catalogo: true, spin_estandar: false, spin_premium: false },
      },
      stockActual: 0,
      categories,
      error: null,
    });
  }),
);

router.post(
  '/productos/nuevo',
  requireOwner,
  uploadProductImages,
  checkCsrf,
  asyncHandler(async (req, res) => {
    const categories = await listCategoriesAsync();
    const draft = {
      id: String(req.body?.id || '').trim(),
      nombre: String(req.body?.nombre || '').trim(),
      descripcion: String(req.body?.descripcion || '').trim(),
      categoria: String(req.body?.categoria || '').trim() || 'Otros',
      precio_referencia: req.body?.precio_referencia,
      costo: req.body?.costo || 0,
      imagen: String(req.body?.imagen || '').trim() || '/assets/img/perfil/2.webp',
      imagenes: toArray(req.body?.existingImages),
      peso_spin: req.body?.peso_spin || 10,
      activo: parseCheckbox(req.body?.activo),
      flags: {
        catalogo: parseCheckbox(req.body?.catalogo),
        spin_estandar: parseCheckbox(req.body?.spin_estandar),
        spin_premium: parseCheckbox(req.body?.spin_premium),
      },
    };
    const initialStock = req.body?.stock !== undefined && req.body.stock !== '' ? req.body.stock : 0;

    try {
      const imagenes = await resolveUploadedImages(req, { fallbackExisting: [] });
      draft.imagenes = imagenes;
      draft.imagen = imagenes[0];

      const saved = await upsertProduct(
        {
          ...draft,
          imagen: imagenes[0],
          imagenes,
        },
        { isNew: true },
      );

      await setProductStock(saved.id, initialStock, {
        reason: 'creacion_admin',
        note: 'Producto creado desde el panel',
        actor: req.admin.email,
      });

      res.redirect(`/admin/productos?ok=${encodeURIComponent(`Producto "${saved.nombre}" creado.`)}`);
    } catch (err) {
      const status = Number.isInteger(err?.status) && err.status < 500 ? err.status : 400;
      res.status(status).render('admin/product-form', {
        title: 'Nuevo producto',
        isNew: true,
        product: draft,
        stockActual: initialStock,
        categories,
        error: err?.message || 'No fue posible crear el producto.',
      });
    }
  }),
);

router.get(
  '/productos/plantilla.csv',
  requireOwner,
  asyncHandler(async (req, res) => {
    const csv = await exportCatalogCsv();
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="shopuniverses-catalogo.csv"');
    res.send(csv);
  }),
);

router.get(
  '/productos/exportar.json',
  requireOwner,
  asyncHandler(async (req, res) => {
    const [{ config: cfg, productos }, stockMap] = await Promise.all([
      getCatalog({ includeInactive: true }),
      getStockMap(),
    ]);
    const payload = {
      config: cfg,
      exportedAt: new Date().toISOString(),
      productos: productos.map((p) => ({
        ...p,
        stock: Number.isFinite(stockMap[p.id]) ? stockMap[p.id] : 0,
      })),
    };
    res.set('Content-Type', 'application/json; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="shopuniverses-catalogo.json"');
    res.send(JSON.stringify(payload, null, 2));
  }),
);

router.post(
  '/productos/semilla',
  requireOwner,
  asyncHandler(async (req, res) => {
    const result = await ensureCatalogSeeded();
    const msg = result.alreadySeeded
      ? 'El catálogo ya está sincronizado en Firestore.'
      : `Se migraron ${result.seeded} productos iniciales a Firestore.`;
    res.redirect(`/admin/productos?ok=${encodeURIComponent(msg)}`);
  }),
);

router.post(
  '/productos/importar',
  requireOwner,
  uploadImportFile.single('archivo'),
  checkCsrf,
  asyncHandler(async (req, res) => {
    try {
      const items = parseBulkCatalogFile({
        buffer: req.file?.buffer,
        filename: req.file?.originalname,
        mimetype: req.file?.mimetype,
      });
      const overwrite = parseCheckbox(req.body?.overwrite);
      const updateStock = parseCheckbox(req.body?.updateStock);
      const summary = await importCatalogItems(items, {
        overwrite,
        updateStock,
        actor: req.admin.email,
        note: `Importación (${req.file?.originalname || 'archivo'})`,
      });
      res.render('admin/products', await buildProductsViewData(req, { importSummary: summary }));
    } catch (err) {
      const status = Number.isInteger(err?.status) && err.status < 500 ? err.status : 400;
      res.status(status).render(
        'admin/products',
        await buildProductsViewData(req, {
          importError: err?.message || 'Error procesando el archivo.',
        }),
      );
    }
  }),
);

router.get(
  '/productos/:id',
  requireOwner,
  asyncHandler(async (req, res, next) => {
    const [product, stockMap, categories] = await Promise.all([
      getProductAsync(req.params.id, { includeInactive: true }),
      getStockMap(),
      listCategoriesAsync(),
    ]);
    if (!product) return next();
    const stockActual = Number.isFinite(stockMap[product.id]) ? stockMap[product.id] : 0;
    res.render('admin/product-form', {
      title: `Editar: ${product.nombre}`,
      isNew: false,
      product,
      stockActual,
      categories,
      error: null,
    });
  }),
);

router.post(
  '/productos/:id',
  requireOwner,
  uploadProductImages,
  checkCsrf,
  asyncHandler(async (req, res, next) => {
    const [existing, categories] = await Promise.all([
      getProductAsync(req.params.id, { includeInactive: true }),
      listCategoriesAsync(),
    ]);
    if (!existing) return next();

    const draft = {
      id: existing.id,
      nombre: String(req.body?.nombre || '').trim(),
      descripcion: String(req.body?.descripcion || '').trim(),
      categoria: String(req.body?.categoria || '').trim() || existing.categoria,
      precio_referencia: req.body?.precio_referencia,
      costo: req.body?.costo ?? existing.costo,
      imagen: existing.imagen,
      imagenes: existing.imagenes || [existing.imagen],
      peso_spin: req.body?.peso_spin ?? existing.peso_spin,
      activo: parseCheckbox(req.body?.activo),
      flags: {
        catalogo: parseCheckbox(req.body?.catalogo),
        spin_estandar: parseCheckbox(req.body?.spin_estandar),
        spin_premium: parseCheckbox(req.body?.spin_premium),
      },
    };
    const nextStockRaw = req.body?.stock;

    try {
      const imagenes = await resolveUploadedImages(req, {
        fallbackExisting: existing.imagenes || [existing.imagen],
      });
      draft.imagenes = imagenes;
      draft.imagen = imagenes[0];

      const saved = await upsertProduct(
        {
          ...draft,
          imagen: imagenes[0],
          imagenes,
          isCombo: existing.isCombo,
          comboItems: existing.comboItems,
          showOnHome: existing.showOnHome,
        },
        { isNew: false },
      );

      if (!existing.isCombo && nextStockRaw !== undefined && String(nextStockRaw).trim() !== '') {
        await setProductStock(saved.id, nextStockRaw, {
          reason: 'edicion_producto',
          note: 'Actualizado al editar producto',
          actor: req.admin.email,
        });
      }

      res.redirect(`/admin/productos?ok=${encodeURIComponent(`Producto "${saved.nombre}" actualizado.`)}`);
    } catch (err) {
      const status = Number.isInteger(err?.status) && err.status < 500 ? err.status : 400;
      res.status(status).render('admin/product-form', {
        title: `Editar: ${existing.nombre}`,
        isNew: false,
        product: draft,
        stockActual: nextStockRaw ?? 0,
        categories,
        error: err?.message || 'No fue posible actualizar el producto.',
      });
    }
  }),
);

router.post(
  '/productos/:id/toggle',
  requireOwner,
  asyncHandler(async (req, res) => {
    const updated = await toggleProductActive(req.params.id);
    const label = updated.activo === false ? 'ocultado' : 'activado';
    res.redirect(`/admin/productos?ok=${encodeURIComponent(`Producto "${updated.nombre}" ${label}.`)}`);
  }),
);

// ---------------- Inventario (CPP: Entrada / Salida) ----------------
router.get(
  '/inventario',
  asyncHandler(async (req, res) => {
    const [{ productos, byId }, stockMap, rawMovements] = await Promise.all([
      getCatalog({ includeInactive: true }),
      getStockMap(),
      listStockMovements(40),
    ]);
    const isOwner = Boolean(req.admin?.isOwner);
    const items = productos.map((p) => {
      const stockActual = computeProductStock(p, stockMap);
      if (p.isCombo) {
        const refCost = isOwner
          ? round4(
              (p.comboItems || []).reduce((acc, ci) => {
                const comp = byId.get(ci.productId);
                return acc + (Number(ci.qty) || 1) * (Number(comp?.costo) || 0);
              }, 0),
            )
          : undefined;
        const base = {
          ...p,
          stockActual,
          ...(isOwner
            ? {
                avgCost: refCost,
                lastPurchaseCost: refCost,
                inventoryValue: stockActual === 0 ? 0 : round4(stockActual * refCost),
                costIncreased: false,
                diffPercent: 0,
              }
            : {}),
        };
        if (!isOwner) {
          delete base.costo;
          delete base.ultimo_costo_compra;
        }
        return base;
      }

      const avgCost = round4(Number(p.costo) || 0);
      const lastPurchaseCost = round4(
        p.ultimo_costo_compra !== undefined && p.ultimo_costo_compra !== null
          ? Number(p.ultimo_costo_compra) || 0
          : avgCost,
      );
      const inventoryValue = stockActual === 0 ? 0 : round4(stockActual * avgCost);
      const costIncreased = avgCost > 0 && lastPurchaseCost > avgCost;
      const diffPercent =
        avgCost > 0 ? round4(((lastPurchaseCost - avgCost) / avgCost) * 100) : 0;

      const base = {
        ...p,
        stockActual,
        ...(isOwner
          ? {
              avgCost,
              lastPurchaseCost,
              inventoryValue,
              costIncreased,
              diffPercent,
            }
          : {}),
      };
      if (!isOwner) {
        delete base.costo;
        delete base.ultimo_costo_compra;
      }
      return base;
    });

    const movements = isOwner
      ? rawMovements
      : rawMovements.map((m) => ({
          id: m.id,
          productId: m.productId,
          productName: m.productName,
          movementType: m.movementType || (Number(m.delta) < 0 ? 'salida' : 'entrada'),
          previousStock: m.previousStock,
          newStock: m.newStock,
          delta: m.delta,
          reason: m.reason,
          note: m.note,
          actor: m.actor,
          createdAt: m.createdAt,
        }));

    const lastMovId = String(req.query.mov || '').trim();
    const lastMovement = isOwner && lastMovId ? movements.find((m) => m.id === lastMovId) || null : null;
    const totalInventoryValue = isOwner
      ? round4(
          items
            .filter((it) => !it.isCombo)
            .reduce((acc, it) => acc + (Number(it.inventoryValue) || 0), 0),
        )
      : 0;

    res.render('admin/inventory', {
      title: 'Inventario',
      items,
      movements,
      lastMovement,
      totalInventoryValue,
      err: String(req.query.err || ''),
    });
  }),
);

async function handleInventoryMovement(req, res, productId) {
  try {
    const type = String(req.body?.type || '').trim().toLowerCase();
    const qty = req.body?.qty;
    const unitCost = type === 'entrada' ? req.body?.unitCost : null;
    const note = String(req.body?.note || '').trim();
    const movement = await registerInventoryMovement(productId, {
      type,
      qty,
      unitCost,
      note,
      actor: req.admin.email,
    });
    res.redirect(`/admin/inventario?mov=${encodeURIComponent(movement.id)}`);
  } catch (err) {
    res.redirect(
      `/admin/inventario?err=${encodeURIComponent(err?.message || 'No se pudo registrar el movimiento.')}`,
    );
  }
}

router.post(
  '/inventario/movimiento',
  requireOwner,
  asyncHandler(async (req, res) => {
    await handleInventoryMovement(req, res, req.body?.productId);
  }),
);

router.post(
  '/inventario/:id/movimiento',
  requireOwner,
  asyncHandler(async (req, res) => {
    await handleInventoryMovement(req, res, req.params.id);
  }),
);

router.post(
  '/inventario/:id/stock',
  requireOwner,
  asyncHandler(async (req, res) => {
    await setProductStock(req.params.id, req.body?.stock, {
      reason: 'ajuste_admin',
      note: String(req.body?.note || '').trim(),
      actor: req.admin.email,
    });
    res.redirect('/admin/inventario');
  }),
);

// ---------------- Ajustes y Equipo (solo Owner) ----------------
router.get(
  '/ajustes',
  requireOwner,
  asyncHandler(async (req, res) => {
    const [settings, team] = await Promise.all([getStoreSettings(), listAdmins()]);
    res.render('admin/settings', {
      title: 'Ajustes',
      settings,
      team,
      ok: String(req.query.ok || ''),
      err: String(req.query.err || ''),
    });
  }),
);

router.post(
  '/ajustes',
  requireOwner,
  asyncHandler(async (req, res) => {
    await updateStoreSettings({
      shippingFlat: Math.max(0, Number(req.body?.shippingFlat) || 0),
      freeShippingMin: Math.max(0, Number(req.body?.freeShippingMin) || 0),
      newArrivalsDays: Math.min(90, Math.max(1, Math.floor(Number(req.body?.newArrivalsDays) || 7))),
      whatsapp: String(req.body?.whatsapp || '').trim(),
      manualPaymentInfo: String(req.body?.manualPaymentInfo || '').trim(),
      legalName: String(req.body?.legalName || '').trim().slice(0, 140),
      nit: String(req.body?.nit || '').trim().slice(0, 40),
      city: String(req.body?.city || '').trim().slice(0, 80) || 'Medellín, Antioquia',
      email: String(req.body?.email || '').trim().slice(0, 120),
      taxNotice:
        String(req.body?.taxNotice || '').trim().slice(0, 120) || 'No responsable de IVA',
    });
    res.redirect('/admin/ajustes?ok=' + encodeURIComponent('Ajustes guardados.'));
  }),
);

router.post(
  '/ajustes/password',
  requireOwner,
  asyncHandler(async (req, res) => {
    await changeAdminPassword(
      req.admin.email,
      req.body?.currentPassword,
      req.body?.newPassword,
    );
    res.redirect('/admin/ajustes?ok=' + encodeURIComponent('Contraseña actualizada.'));
  }),
);

router.post(
  '/ajustes/equipo',
  requireOwner,
  asyncHandler(async (req, res) => {
    const saved = await createAdmin(req.body?.email, req.body?.password, req.body?.name, {
      role: req.body?.role || 'seller',
      active: true,
    });
    res.redirect(
      '/admin/ajustes?ok=' +
        encodeURIComponent(`Usuario ${saved.name} (${saved.email}) creado con rol ${saved.role === 'owner' ? 'Dueño' : 'Vendedora'}.`),
    );
  }),
);

router.post(
  '/ajustes/equipo/toggle',
  requireOwner,
  asyncHandler(async (req, res) => {
    const nextActive = parseCheckbox(req.body?.active);
    const updated = await setAdminActive(req.body?.email, nextActive, {
      actorEmail: req.admin.email,
    });
    res.redirect(
      '/admin/ajustes?ok=' +
        encodeURIComponent(`Acceso de ${updated.email} ${updated.active ? 'activado' : 'pausado'}.`),
    );
  }),
);

router.post(
  '/ajustes/equipo/password',
  requireOwner,
  asyncHandler(async (req, res) => {
    const updated = await resetAdminPassword(req.body?.email, req.body?.newPassword);
    res.redirect(
      '/admin/ajustes?ok=' +
        encodeURIComponent(`Contraseña restablecida para ${updated.email}.`),
    );
  }),
);

// Manejo de errores dentro del panel
router.use((err, req, res, _next) => {
  const isSizeErr = err?.code === 'LIMIT_FILE_SIZE';
  const status = isSizeErr ? 400 : Number.isInteger(err?.status) ? err.status : 500;
  const message = isSizeErr
    ? 'El archivo excede el tamaño máximo permitido.'
    : err?.message || 'Error en el panel administrativo.';
  if (status >= 500) console.error('[admin]', err);
  res.status(status).type('text/plain').send(message);
});

export default router;
