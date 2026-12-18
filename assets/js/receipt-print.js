// Impresión / descarga en PDF del comprobante de venta (compatible con CSP)
document.addEventListener('DOMContentLoaded', () => {
  const btn = document.getElementById('btn-print-receipt');
  if (btn) {
    btn.addEventListener('click', () => window.print());
  }
});
