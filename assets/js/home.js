/* ========================================================
 * HOME.JS — Interacción de la Vitrina del Inicio + Modal de Producto
 * ======================================================== */
import { cargarInventario, getInventario } from "./data.js";
import { inicializarCarrito } from "./carrito.js";
import { openProductModal } from "./product-modal.js";

async function initHomeShowcase() {
  const cards = document.querySelectorAll(".showcase-card[data-product-id]");
  if (!cards.length) return;

  inicializarCarrito();

  // Controles de desplazamiento horizontal en escritorio
  document.querySelectorAll("[data-showcase-scroll]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = btn.getAttribute("data-target");
      const dir = Number(btn.getAttribute("data-showcase-scroll")) || 1;
      const track = targetId ? document.getElementById(targetId) : null;
      if (!track) return;
      track.scrollBy({ left: dir * 320, behavior: "smooth" });
    });
  });

  // Cargar inventario vivo en segundo plano para abrir el modal con stock actualizado
  const invPromise = cargarInventario().catch(() => null);

  cards.forEach((card) => {
    const prodId = card.getAttribute("data-product-id");
    if (!prodId) return;

    const handleOpen = async () => {
      await invPromise;
      const inv = getInventario();
      const prod = inv?.productos?.find((p) => p.id === prodId);
      if (prod) {
        openProductModal(prod);
      } else {
        window.location.href = "/catalogo";
      }
    };

    card.addEventListener("click", handleOpen);
    card.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        handleOpen();
      }
    });
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initHomeShowcase);
} else {
  initHomeShowcase();
}
