/* ========================================================
 * PRODUCT-MODAL.JS — Modal ampliado de producto con galería
 * Usado tanto en /catalogo como en la vitrina de Inicio (/).
 * ======================================================== */
import { obtenerStock } from "./data.js";
import { agregarProductoCatalogo } from "./carrito.js";

let _toastTimer = null;

export function mostrarToastTienda(texto, esError = false) {
  let toast = document.getElementById("su-catalog-toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "su-catalog-toast";
    toast.setAttribute("role", "status");
    toast.setAttribute("aria-live", "polite");
    toast.style.cssText =
      "position:fixed; top:18px; right:18px; z-index:4500; padding:12px 18px; border-radius:12px;" +
      "background:rgba(17,17,34,0.96); backdrop-filter:blur(10px); color:var(--color-text);" +
      "box-shadow:0 8px 24px rgba(0,0,0,0.45); font-size:0.92rem; max-width:340px;" +
      "transition:opacity 0.25s ease, transform 0.25s ease; opacity:0; transform:translateY(-8px);";
    document.body.appendChild(toast);
  }
  toast.style.border = esError ? "1px solid #ff4c4c" : "1px solid var(--color-accent)";
  toast.textContent = texto;
  toast.style.display = "block";
  requestAnimationFrame(() => {
    toast.style.opacity = "1";
    toast.style.transform = "translateY(0)";
  });

  if (_toastTimer) clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => {
    toast.style.opacity = "0";
    toast.style.transform = "translateY(-8px)";
    setTimeout(() => {
      if (toast.style.opacity === "0") toast.style.display = "none";
    }, 260);
  }, 2600);
}

function normalizeImgUrl(url) {
  const raw = String(url || "").trim();
  if (!raw) return "/assets/img/perfil/2.webp";
  if (/^https?:\/\//i.test(raw) || raw.startsWith("/")) return raw;
  return "/" + raw.replace(/^\.?\//, "");
}

function fmtPrecio(valor) {
  return (Number(valor) || 0).toLocaleString("es-CO");
}

function ensureModalElement() {
  let dialog = document.getElementById("su-product-modal");
  if (dialog) return dialog;

  dialog = document.createElement("dialog");
  dialog.id = "su-product-modal";
  dialog.className = "product-modal";
  dialog.setAttribute("closedby", "any");
  dialog.setAttribute("aria-labelledby", "pm-title");

  dialog.innerHTML = `
    <div class="pm-shell">
      <button type="button" class="pm-close" aria-label="Cerrar ventana">&times;</button>
      <div class="pm-gallery">
        <div class="pm-stage">
          <img id="pm-main-img" src="" alt="">
          <button type="button" class="pm-nav pm-nav--prev" aria-label="Foto anterior">&#8249;</button>
          <button type="button" class="pm-nav pm-nav--next" aria-label="Foto siguiente">&#8250;</button>
          <span class="pm-counter" id="pm-counter"></span>
        </div>
        <div class="pm-thumbs" id="pm-thumbs"></div>
      </div>

      <div class="pm-details">
        <div class="pm-meta">
          <span class="eyebrow" id="pm-category"></span>
          <div class="pm-badges" id="pm-badges"></div>
        </div>
        <h2 id="pm-title"></h2>
        <div class="pm-price" id="pm-price"></div>
        <p class="pm-stock" id="pm-stock"></p>
        <p class="pm-desc" id="pm-desc"></p>
        <div class="pm-combo-box" id="pm-combo-box" style="display:none;">
          <strong>¿Qué incluye este combo?</strong>
          <ul id="pm-combo-list"></ul>
        </div>
        <div class="pm-actions">
          <div class="cantidad-control">
            <button type="button" id="pm-menos" aria-label="Disminuir cantidad">−</button>
            <span id="pm-qty" class="cantidad">1</span>
            <button type="button" id="pm-mas" aria-label="Aumentar cantidad">+</button>
          </div>
          <button type="button" id="pm-add" class="pm-add-btn">Agregar al carrito</button>
        </div>
      </div>
    </div>
  `;

  // Light-dismiss al hacer clic fuera del contenido (respaldo para navegadores sin closedby="any")
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) {
      dialog.close();
    }
  });

  dialog.querySelector(".pm-close")?.addEventListener("click", () => dialog.close());
  document.body.appendChild(dialog);
  return dialog;
}

let _activeCleanup = null;

export function openProductModal(producto, { onAdded = null } = {}) {
  if (!producto) return;
  const dialog = ensureModalElement();

  if (typeof _activeCleanup === "function") {
    _activeCleanup();
    _activeCleanup = null;
  }

  const images =
    Array.isArray(producto.imagenes) && producto.imagenes.length > 0
      ? producto.imagenes.map(normalizeImgUrl)
      : [normalizeImgUrl(producto.imagen)];

  let currentIdx = 0;
  const liveStock = obtenerStock()[producto.id] ?? Number(producto.stock) ?? 0;
  let qty = liveStock > 0 ? 1 : 0;

  const mainImg = dialog.querySelector("#pm-main-img");
  const counterEl = dialog.querySelector("#pm-counter");
  const thumbsEl = dialog.querySelector("#pm-thumbs");
  const prevBtn = dialog.querySelector(".pm-nav--prev");
  const nextBtn = dialog.querySelector(".pm-nav--next");
  const stageEl = dialog.querySelector(".pm-stage");

  const catEl = dialog.querySelector("#pm-category");
  const badgesEl = dialog.querySelector("#pm-badges");
  const titleEl = dialog.querySelector("#pm-title");
  const priceEl = dialog.querySelector("#pm-price");
  const stockEl = dialog.querySelector("#pm-stock");
  const descEl = dialog.querySelector("#pm-desc");
  const comboBox = dialog.querySelector("#pm-combo-box");
  const comboList = dialog.querySelector("#pm-combo-list");

  const btnMenos = dialog.querySelector("#pm-menos");
  const btnMas = dialog.querySelector("#pm-mas");
  const qtyEl = dialog.querySelector("#pm-qty");
  const btnAdd = dialog.querySelector("#pm-add");

  function renderSlide() {
    mainImg.src = images[currentIdx];
    mainImg.alt = `${producto.nombre} — Foto ${currentIdx + 1} de ${images.length}`;
    const hasMultiple = images.length > 1;
    prevBtn.style.display = hasMultiple ? "inline-flex" : "none";
    nextBtn.style.display = hasMultiple ? "inline-flex" : "none";
    counterEl.style.display = hasMultiple ? "inline-flex" : "none";
    counterEl.textContent = `${currentIdx + 1} / ${images.length}`;

    thumbsEl.querySelectorAll(".pm-thumb").forEach((btn, idx) => {
      btn.classList.toggle("is-active", idx === currentIdx);
      btn.setAttribute("aria-current", idx === currentIdx ? "true" : "false");
    });
  }

  function stepSlide(delta) {
    if (images.length <= 1) return;
    currentIdx = (currentIdx + delta + images.length) % images.length;
    renderSlide();
  }

  // Miniaturas
  thumbsEl.innerHTML = "";
  if (images.length > 1) {
    thumbsEl.style.display = "flex";
    images.forEach((src, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pm-thumb" + (idx === 0 ? " is-active" : "");
      btn.setAttribute("aria-label", `Ver foto ${idx + 1}`);
      const img = document.createElement("img");
      img.src = src;
      img.alt = "";
      img.loading = "lazy";
      btn.appendChild(img);
      btn.addEventListener("click", () => {
        currentIdx = idx;
        renderSlide();
      });
      thumbsEl.appendChild(btn);
    });
  } else {
    thumbsEl.style.display = "none";
  }

  renderSlide();

  // Metadatos y badges
  catEl.textContent = producto.categoria || "Catálogo";
  badgesEl.innerHTML = "";
  if (producto.isCombo) {
    badgesEl.innerHTML += '<span class="su-pill su-pill--combo">Combo</span>';
  }
  if (producto.isNew) {
    badgesEl.innerHTML += '<span class="su-pill su-pill--new">Nuevo</span>';
  }
  if (producto.descuento_porcentaje > 0) {
    badgesEl.innerHTML += `<span class="su-pill su-pill--sale">-${producto.descuento_porcentaje}%</span>`;
  }

  titleEl.textContent = producto.nombre;

  const precioVenta = producto.precio_referencia ?? producto.precio ?? 0;
  if (producto.precio_original && producto.precio_original > precioVenta) {
    priceEl.innerHTML = `<del>$${fmtPrecio(producto.precio_original)}</del><strong>$${fmtPrecio(precioVenta)} COP</strong>`;
  } else {
    priceEl.innerHTML = `<strong>$${fmtPrecio(precioVenta)} COP</strong>`;
  }

  if (producto.descripcion) {
    descEl.textContent = producto.descripcion;
    descEl.style.display = "block";
  } else {
    descEl.textContent = "";
    descEl.style.display = "none";
  }

  // Lista de componentes si es combo
  if (producto.isCombo && Array.isArray(producto.comboItems) && producto.comboItems.length > 0) {
    comboList.innerHTML = "";
    producto.comboItems.forEach((ci) => {
      const li = document.createElement("li");
      li.textContent = `${ci.qty}× ${ci.nombre}`;
      comboList.appendChild(li);
    });
    comboBox.style.display = "block";
  } else {
    comboBox.style.display = "none";
  }

  function syncQtyUi() {
    qtyEl.textContent = String(qty);
    stockEl.textContent =
      liveStock > 0
        ? `Stock disponible: ${Math.max(0, liveStock - qty)} ${liveStock === 1 ? "unidad" : "unidades"}`
        : "Agotado temporalmente";
    btnMenos.disabled = qty <= (liveStock > 0 ? 1 : 0);
    btnMas.disabled = qty >= liveStock;
    btnAdd.disabled = liveStock <= 0 || qty <= 0;
    btnAdd.textContent = liveStock > 0 ? "Agregar al carrito" : "Agotado";
  }
  syncQtyUi();

  const onPrev = () => stepSlide(-1);
  const onNext = () => stepSlide(1);
  const onKeyDown = (e) => {
    if (!dialog.open) return;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      stepSlide(-1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      stepSlide(1);
    }
  };

  let touchStartX = null;
  const onTouchStart = (e) => {
    touchStartX = e.changedTouches?.[0]?.clientX ?? null;
  };
  const onTouchEnd = (e) => {
    if (touchStartX === null) return;
    const endX = e.changedTouches?.[0]?.clientX ?? touchStartX;
    const dx = endX - touchStartX;
    touchStartX = null;
    if (Math.abs(dx) >= 40) {
      stepSlide(dx < 0 ? 1 : -1);
    }
  };

  const onMenos = () => {
    if (qty > 1) {
      qty--;
      syncQtyUi();
    }
  };
  const onMas = () => {
    if (qty < liveStock) {
      qty++;
      syncQtyUi();
    }
  };
  const onAddClick = async () => {
    if (qty <= 0) return;
    btnAdd.disabled = true;
    btnAdd.textContent = "Agregando...";
    try {
      for (let i = 0; i < qty; i++) {
        await agregarProductoCatalogo(producto);
      }
      mostrarToastTienda(`Agregaste ${qty} unidad(es) de ${producto.nombre} al carrito.`);
      dialog.close();
      if (typeof onAdded === "function") onAdded();
    } catch (err) {
      mostrarToastTienda(err?.message || "No se pudo agregar al carrito.", true);
      syncQtyUi();
    }
  };

  prevBtn.addEventListener("click", onPrev);
  nextBtn.addEventListener("click", onNext);
  document.addEventListener("keydown", onKeyDown);
  stageEl.addEventListener("touchstart", onTouchStart, { passive: true });
  stageEl.addEventListener("touchend", onTouchEnd, { passive: true });
  btnMenos.addEventListener("click", onMenos);
  btnMas.addEventListener("click", onMas);
  btnAdd.addEventListener("click", onAddClick);

  _activeCleanup = () => {
    prevBtn.removeEventListener("click", onPrev);
    nextBtn.removeEventListener("click", onNext);
    document.removeEventListener("keydown", onKeyDown);
    stageEl.removeEventListener("touchstart", onTouchStart);
    stageEl.removeEventListener("touchend", onTouchEnd);
    btnMenos.removeEventListener("click", onMenos);
    btnMas.removeEventListener("click", onMas);
    btnAdd.removeEventListener("click", onAddClick);
  };

  if (typeof dialog.showModal === "function") {
    dialog.showModal();
  } else {
    dialog.setAttribute("open", "");
  }
}
