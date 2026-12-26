/**
 * Minimal QR code generator.
 * Uses the external qrcode-generator library loaded from CDN.
 * Lazy-loads so it doesn't block initial render.
 */

let qrLib = null;

async function loadQRLib() {
  if (qrLib) return qrLib;
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdnjs.cloudflare.com/ajax/libs/qrcode-generator/1.4.4/qrcode.min.js';
    script.onload = () => { qrLib = window.qrcode; resolve(qrLib); };
    script.onerror = reject;
    document.head.appendChild(script);
  });
}

/**
 * Draw a QR code onto a <canvas>.
 */
export async function drawQR(canvas, text) {
  try {
    const lib = await loadQRLib();
    const qr = lib(0, 'M');
    qr.addData(text);
    qr.make();

    const ctx = canvas.getContext('2d');
    const size = canvas.width;
    const modules = qr.getModuleCount();
    const cellSize = size / modules;

    ctx.clearRect(0, 0, size, size);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, size, size);

    ctx.fillStyle = '#000000';
    for (let r = 0; r < modules; r++) {
      for (let c = 0; c < modules; c++) {
        if (qr.isDark(r, c)) {
          ctx.fillRect(c * cellSize, r * cellSize, cellSize + 0.5, cellSize + 0.5);
        }
      }
    }
  } catch {
    canvas.style.display = 'none';
  }
}

/**
 * Generate a QR code inside a container element (div).
 * Creates a canvas inside it.
 */
export async function generateQR(text, container) {
  container.innerHTML = '';
  const canvas = document.createElement('canvas');
  canvas.width = 160;
  canvas.height = 160;
  canvas.style.imageRendering = 'pixelated';
  container.appendChild(canvas);
  await drawQR(canvas, text);
}
