// ========================================================
// ADMIN-PRODUCT-FORM.JS — Gestor de galería (hasta 6 fotos + portada)
// ========================================================
(function () {
  function init() {
    const gallery = document.getElementById('product-photo-gallery');
    const fileInput = document.getElementById('product-fotos-input');
    const previewBox = document.getElementById('product-fotos-preview');
    const countLabel = document.getElementById('product-fotos-count');
    const maxImages = 6;

    function updateCount() {
      if (!countLabel || !gallery) return;
      const existingCount = gallery.querySelectorAll('.photo-tile').length;
      const newCount = fileInput?.files?.length || 0;
      const total = existingCount + newCount;
      countLabel.textContent = `${total} / ${maxImages} foto(s) (se guardarán máximo ${maxImages}).`;
      countLabel.style.color = total > maxImages ? '#ff8a8a' : '';
    }

    if (gallery) {
      gallery.addEventListener('click', (e) => {
        const btn = e.target.closest('.btn-remove-photo');
        if (!btn) return;
        const tile = btn.closest('.photo-tile');
        if (!tile) return;
        const wasCover = tile.querySelector('input[name="coverImage"]')?.checked;
        tile.remove();
        if (wasCover) {
          const firstRadio = gallery.querySelector('input[name="coverImage"]');
          if (firstRadio) firstRadio.checked = true;
        }
        updateCount();
      });
    }

    if (fileInput && previewBox) {
      fileInput.addEventListener('change', () => {
        previewBox.innerHTML = '';
        const files = Array.from(fileInput.files || []).slice(0, maxImages);
        files.forEach((file) => {
          const img = document.createElement('img');
          img.className = 'thumb';
          img.style.width = '64px';
          img.style.height = '64px';
          img.alt = file.name;
          img.src = URL.createObjectURL(file);
          previewBox.appendChild(img);
        });
        updateCount();
      });
    }

    updateCount();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
