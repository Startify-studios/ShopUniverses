// Control del formulario Entrada / Salida en /admin/inventario (sin scripts inline por CSP)
document.addEventListener('DOMContentLoaded', () => {
  const form = document.getElementById('cpp-movement-form');
  if (!form) return;

  const productSelect = document.getElementById('cpp-product-select');
  const typeSelect = document.getElementById('cpp-type-select');
  const qtyInput = document.getElementById('cpp-qty-input');
  const costInput = document.getElementById('cpp-cost-input');
  const costLabel = document.getElementById('cpp-cost-label');
  const hint = document.getElementById('cpp-product-hint');

  const syncType = () => {
    if (!typeSelect || !costInput) return;
    const isEntry = typeSelect.value === 'entrada';
    costInput.disabled = !isEntry;
    costInput.required = isEntry;
    if (costLabel) costLabel.style.opacity = isEntry ? '1' : '0.55';
    if (!isEntry) {
      costInput.value = '';
      costInput.placeholder = 'No aplica en salida';
    } else {
      costInput.placeholder = 'Ej. 12000';
    }
  };

  const syncProduct = () => {
    if (!productSelect) return;
    const opt = productSelect.options[productSelect.selectedIndex];
    if (!opt || !opt.value) {
      if (hint) hint.textContent = '';
      return;
    }
    const stock = opt.getAttribute('data-stock') || '0';
    const cpp = opt.getAttribute('data-cpp') || '$ 0,00';
    const last = opt.getAttribute('data-last') || '$ 0,00';
    if (hint) {
      hint.textContent = `Stock actual: ${stock} uds · CPP vigente: ${cpp} · Último costo: ${last}`;
    }
  };

  if (typeSelect) typeSelect.addEventListener('change', syncType);
  if (productSelect) productSelect.addEventListener('change', syncProduct);

  document.querySelectorAll('[data-pick-product]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-pick-product') || '';
      if (!productSelect || !id) return;
      productSelect.value = id;
      syncProduct();
      form.scrollIntoView({ behavior: 'smooth', block: 'center' });
      if (qtyInput) {
        setTimeout(() => qtyInput.focus(), 180);
      }
    });
  });

  syncType();
  syncProduct();
});
