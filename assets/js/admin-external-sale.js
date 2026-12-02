// ========================================================
// ADMIN-EXTERNAL-SALE.JS — Filas dinámicas y cálculo en vivo
// ========================================================
function fmtCOP(n) {
  return '$ ' + (Number(n) || 0).toLocaleString('es-CO');
}

function initExternalSaleForm() {
  const rowsWrap = document.getElementById('sale-items-rows');
  const addBtn = document.getElementById('btn-add-sale-row');
  const template = document.getElementById('sale-row-template');
  const discountInput = document.getElementById('sale-discount');
  const shippingInput = document.getElementById('sale-shipping');
  const subtotalEl = document.getElementById('sale-preview-subtotal');
  const totalEl = document.getElementById('sale-preview-total');
  if (!rowsWrap || !template) return;

  const recalc = () => {
    let subtotal = 0;
    rowsWrap.querySelectorAll('.sale-item-row').forEach((row) => {
      const sel = row.querySelector('select[name="productId"]');
      const qtyInput = row.querySelector('input[name="qty"]');
      const opt = sel?.selectedOptions?.[0];
      const price = Number(opt?.dataset?.price) || 0;
      const qty = Math.max(0, Number(qtyInput?.value) || 0);
      subtotal += price * qty;
    });
    const discount = Math.min(subtotal, Math.max(0, Number(discountInput?.value) || 0));
    const shipping = Math.max(0, Number(shippingInput?.value) || 0);
    const total = Math.max(0, subtotal - discount) + shipping;
    if (subtotalEl) subtotalEl.textContent = fmtCOP(subtotal);
    if (totalEl) totalEl.textContent = fmtCOP(total);
  };

  const bindRow = (row) => {
    row.querySelector('select[name="productId"]')?.addEventListener('change', recalc);
    row.querySelector('input[name="qty"]')?.addEventListener('input', recalc);
    row.querySelector('.btn-remove-sale-row')?.addEventListener('click', () => {
      if (rowsWrap.querySelectorAll('.sale-item-row').length > 1) {
        row.remove();
        recalc();
      }
    });
  };

  rowsWrap.querySelectorAll('.sale-item-row').forEach(bindRow);

  addBtn?.addEventListener('click', () => {
    const clone = template.content.firstElementChild.cloneNode(true);
    rowsWrap.appendChild(clone);
    bindRow(clone);
    recalc();
  });

  discountInput?.addEventListener('input', recalc);
  shippingInput?.addEventListener('input', recalc);
  recalc();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initExternalSaleForm);
} else {
  initExternalSaleForm();
}
