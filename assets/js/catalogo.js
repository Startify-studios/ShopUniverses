/*
CATALOGO.JS
Render del catálogo con buscador, filtro de categorías, ofertas Flash, modal ampliado y stock seguro
*/
import {
    cargarInventario,
    getInventario,
    getProductosCatalogo,
    obtenerStock,
    onStockChange
} from "./data.js";

import {
    agregarProductoCatalogo,
    inicializarCarrito
} from "./carrito.js";

import {
    openProductModal,
    mostrarToastTienda
} from "./product-modal.js";

let categoriaActiva = "";
let textoBusqueda = "";
let ordenActivo = "relevancia";
let soloOfertas = false;

function normalizeImgSrc(url) {
    const raw = String(url || "").trim();
    if (!raw) return "/assets/img/perfil/2.webp";
    if (/^https?:\/\//i.test(raw) || raw.startsWith("/")) return raw;
    return "/" + raw.replace(/^\.?\//, "");
}

function formatearPrecio(valor) {
    return (Number(valor) || 0).toLocaleString("es-CO");
}

function syncOfferFilterChip() {
    const toolbar = document.getElementById("categoria-filtros");
    if (!toolbar) return;
    const inv = getInventario();
    const hasSale = Boolean(inv?.flashSale?.active && Number(inv?.flashSale?.percent) > 0);
    let btn = document.getElementById("filtro-ofertas-btn");

    if (!hasSale && !soloOfertas) {
        if (btn) btn.remove();
        return;
    }

    if (!btn) {
        btn = document.createElement("button");
        btn.type = "button";
        btn.id = "filtro-ofertas-btn";
        btn.className = "catalog-offer-chip";
        const counter = document.getElementById("catalogo-contador");
        if (counter) toolbar.insertBefore(btn, counter);
        else toolbar.appendChild(btn);

        btn.addEventListener("click", () => {
            soloOfertas = !soloOfertas;
            syncOfferFilterChip();
            renderCatalogo();
        });
    }

    btn.classList.toggle("is-active", soloOfertas);
    btn.setAttribute("aria-pressed", soloOfertas ? "true" : "false");
    btn.textContent = soloOfertas ? "✓ Solo ofertas Flash" : "⚡ Ver ofertas Flash";
}

async function initCatalogo() {
    if (!document.getElementById("catalogo")) return;

    const params = new URLSearchParams(window.location.search);
    if (params.get("oferta") === "1") {
        soloOfertas = true;
    }

    await cargarInventario();
    inicializarCarrito();

    const selCat = document.getElementById("filtro-categoria");
    const inpBusq = document.getElementById("filtro-busqueda");
    const selOrd = document.getElementById("filtro-orden");

    selCat?.addEventListener("change", () => {
        categoriaActiva = selCat.value || "";
        renderCatalogo();
    });

    inpBusq?.addEventListener("input", () => {
        textoBusqueda = (inpBusq.value || "").trim().toLowerCase();
        renderCatalogo();
    });

    selOrd?.addEventListener("change", () => {
        ordenActivo = selOrd.value || "relevancia";
        renderCatalogo();
    });

    syncOfferFilterChip();
    renderCatalogo();
    onStockChange(() => renderCatalogo());
}

if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initCatalogo);
} else {
    initCatalogo();
}

/* ===============================
RENDER DEL CATÁLOGO
=============================== */
function renderCatalogo() {
    const contenedor = document.getElementById("catalogo");
    const contadorEl = document.getElementById("catalogo-contador");
    if (!contenedor) return;

    contenedor.innerHTML = "";

    let productos = getProductosCatalogo().slice();

    if (soloOfertas) {
        productos = productos.filter(p => Number(p.descuento_porcentaje) > 0);
    }

    if (categoriaActiva) {
        productos = productos.filter(p => (p.categoria || "").trim() === categoriaActiva);
    }

    if (textoBusqueda) {
        productos = productos.filter(p =>
            (p.nombre || "").toLowerCase().includes(textoBusqueda) ||
            (p.categoria || "").toLowerCase().includes(textoBusqueda) ||
            (p.descripcion || "").toLowerCase().includes(textoBusqueda)
        );
    }

    if (ordenActivo === "precio-asc") {
        productos.sort((a, b) => (a.precio_referencia || 0) - (b.precio_referencia || 0));
    } else if (ordenActivo === "precio-desc") {
        productos.sort((a, b) => (b.precio_referencia || 0) - (a.precio_referencia || 0));
    } else if (ordenActivo === "nombre-asc") {
        productos.sort((a, b) => (a.nombre || "").localeCompare(b.nombre || "", "es"));
    }

    if (contadorEl) {
        contadorEl.textContent = `${productos.length} producto${productos.length === 1 ? "" : "s"}`;
    }

    if (productos.length === 0) {
        contenedor.innerHTML = "<p>No hay productos disponibles con esos filtros.</p>";
        return;
    }

    productos.forEach(producto => {
        const stockActual = obtenerStock()[producto.id] ?? 0;

        const card = document.createElement("div");
        card.className = "card producto-card";

        const imgSrc = normalizeImgSrc(producto.imagen);
        const photoCount = Array.isArray(producto.imagenes) && producto.imagenes.length > 0
            ? producto.imagenes.length
            : 1;

        const badges = [];
        if (producto.isCombo) badges.push('<span class="su-pill su-pill--combo">Combo</span>');
        if (producto.isNew) badges.push('<span class="su-pill su-pill--new">Nuevo</span>');
        if (Number(producto.descuento_porcentaje) > 0) {
            badges.push(`<span class="su-pill su-pill--sale">-${producto.descuento_porcentaje}%</span>`);
        }

        const precioHtml = producto.precio_original && producto.precio_original > producto.precio_referencia
            ? `<p><del style="color:var(--color-text-muted); margin-right:6px;">$${formatearPrecio(producto.precio_original)}</del><strong style="color:var(--color-accent);">$${formatearPrecio(producto.precio_referencia)}</strong></p>`
            : `<p><strong>$${formatearPrecio(producto.precio_referencia)}</strong></p>`;

        card.innerHTML = `
        <div class="producto-imagen producto-imagen--clickable" role="button" tabindex="0" aria-label="Ampliar fotos y detalles de ${producto.nombre}">
            <img src="${imgSrc}" alt="${producto.nombre}" loading="lazy">
            ${badges.length ? `<div class="producto-badges">${badges.join("")}</div>` : ""}
            ${photoCount > 1 ? `<span class="producto-photo-count">1/${photoCount}</span>` : ""}
        </div>

        <div class="producto-info">
            <h3 class="producto-title--clickable" role="button" tabindex="0">${producto.nombre}</h3>
            ${precioHtml}
            <small>Stock disponible: ${stockActual}</small>
        </div>

        <div class="producto-accion">
            <div class="cantidad-control">
            <button class="menos">−</button>
            <span class="cantidad">0</span>
            <button class="mas">+</button>
            </div>
            <button class="agregar" disabled>Agregar al carrito</button>
        </div>
        `;

        const triggerModal = () => {
            openProductModal(producto, { onAdded: () => renderCatalogo() });
        };

        const imgWrap = card.querySelector(".producto-imagen--clickable");
        const titleEl = card.querySelector(".producto-title--clickable");
        [imgWrap, titleEl].forEach((el) => {
            if (!el) return;
            el.addEventListener("click", triggerModal);
            el.addEventListener("keydown", (e) => {
                if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    triggerModal();
                }
            });
        });

        let cantidad = 0;

        const spanCantidad = card.querySelector(".cantidad");
        const btnMenos = card.querySelector(".menos");
        const btnMas = card.querySelector(".mas");
        const btnAgregar = card.querySelector(".agregar");
        const stockLabel = card.querySelector("small");

        const actualizarBoton = () => {
            btnAgregar.disabled = cantidad === 0 || stockActual === 0;
            btnMas.disabled = cantidad >= stockActual;
            btnMenos.disabled = cantidad === 0;
        };

        const actualizarStockVisual = () => {
            const restante = stockActual - cantidad;
            stockLabel.textContent = `Stock disponible: ${restante}`;
        };

        btnMenos.onclick = () => {
            if (cantidad > 0) {
                cantidad--;
                spanCantidad.textContent = cantidad;
                actualizarBoton();
                actualizarStockVisual();
            }
        };

        btnMas.onclick = () => {
            if (cantidad < stockActual) {
                cantidad++;
                spanCantidad.textContent = cantidad;
                actualizarBoton();
                actualizarStockVisual();
            }
        };

        btnAgregar.onclick = async () => {
            if (cantidad === 0) return;

            btnAgregar.disabled = true;
            btnAgregar.textContent = "Agregando...";

            try {
                for (let i = 0; i < cantidad; i++) {
                    await agregarProductoCatalogo(producto);
                }
                mostrarToastTienda(`Agregaste ${cantidad} unidad(es) de ${producto.nombre} al carrito.`);
            } catch (err) {
                mostrarToastTienda(err?.message || "No se pudo agregar al carrito.", true);
            }
            renderCatalogo();
        };

        contenedor.appendChild(card);
        actualizarStockVisual();
        actualizarBoton();
    });
}
