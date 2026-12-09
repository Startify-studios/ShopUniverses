// ========================================================
// ADMIN-CAMPAIGNS.JS — Selectores de alcance (Flash/Cupones) y Combos
// ========================================================
(function () {
  function initScopeToggle(scopeSelectId, boxId) {
    const sel = document.getElementById(scopeSelectId);
    const box = document.getElementById(boxId);
    if (!sel || !box) return;

    const sync = () => {
      box.style.display = sel.value === 'selected' ? 'block' : 'none';
    };
    sel.addEventListener('change', sync);
    sync();
  }

  function initPickerFilter(inputId, listId) {
    const inp = document.getElementById(inputId);
    const list = document.getElementById(listId);
    if (!inp || !list) return;

    inp.addEventListener('input', () => {
      const q = (inp.value || '').trim().toLowerCase();
      list.querySelectorAll('[data-search]').forEach((row) => {
        const hay = (row.getAttribute('data-search') || '').toLowerCase();
        row.style.display = !q || hay.includes(q) ? 'flex' : 'none';
      });
    });
  }

  function initComboBuilder() {
    const list = document.getElementById('combo-components-list');
    const addBtn = document.getElementById('btn-add-combo-row');
    const tpl = document.getElementById('combo-row-template');
    if (!list || !addBtn || !tpl) return;

    const bindRemove = (row) => {
      const btn = row.querySelector('.btn-remove-combo-row');
      if (!btn) return;
      btn.addEventListener('click', () => {
        if (list.querySelectorAll('.combo-comp-row').length > 1) {
          row.remove();
        }
      });
    };

    list.querySelectorAll('.combo-comp-row').forEach(bindRemove);

    addBtn.addEventListener('click', () => {
      const clone = tpl.content.cloneNode(true);
      const row = clone.querySelector('.combo-comp-row');
      list.appendChild(clone);
      if (row) bindRemove(row);
    });
  }

  function initPhotoGalleryManager(containerId) {
    const container = document.getElementById(containerId);
    if (!container) return;

    container.addEventListener('click', (e) => {
      const btn = e.target.closest('.btn-remove-photo');
      if (!btn) return;
      const tile = btn.closest('.photo-tile');
      if (!tile) return;
      const wasCover = tile.querySelector('input[name="coverImage"]')?.checked;
      tile.remove();
      if (wasCover) {
        const firstRadio = container.querySelector('input[name="coverImage"]');
        if (firstRadio) firstRadio.checked = true;
      }
    });
  }

  function init() {
    initScopeToggle('flash-scope', 'flash-selector-box');
    initScopeToggle('coupon-scope', 'coupon-selector-box');
    initPickerFilter('flash-product-search', 'flash-product-list');
    initPickerFilter('coupon-product-search', 'coupon-product-list');
    initComboBuilder();
    initPhotoGalleryManager('combo-photo-gallery');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
