// Builds the app icons from build/icon-source.jpg (or .png):
//   build/icon.png                    512×512, transparent background — window, taskbar, installer (electron-builder makes the .ico)
//   src/renderer/src/assets/logo.png  128×128 — the logo inside the app
// The dark background around the badge is made transparent by flood-filling from the image edges over dark
// pixels only (the badge's glowing rim stops the fill), with a soft fade so the outer glow survives.
// Run with:  pnpm --filter @khalid-agent/desktop icon
const { app, BrowserWindow } = require('electron');
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const root = join(__dirname, '..');
const source = ['icon-source.png', 'icon-source.jpg', 'icon-source.jpeg'].map((f) => join(root, 'build', f)).find(existsSync);
if (!source) {
  console.error('Put the icon image at build/icon-source.png or build/icon-source.jpg');
  process.exit(1);
}
const mime = source.endsWith('.png') ? 'image/png' : 'image/jpeg';
const dataUrl = `data:${mime};base64,${readFileSync(source).toString('base64')}`;

// Runs inside the page: returns PNG data URLs for each requested size.
const process = `(async (src, sizes) => {
  const img = new Image();
  img.src = src;
  await img.decode();
  const W = img.naturalWidth, H = img.naturalHeight;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const g = canvas.getContext('2d');
  g.drawImage(img, 0, 0);
  const data = g.getImageData(0, 0, W, H);
  const p = data.data;
  const lum = (i) => 0.2126 * p[i] + 0.7152 * p[i + 1] + 0.0722 * p[i + 2];
  const LOW = 16, HIGH = 64; // fully transparent below LOW, fading to opaque at HIGH
  const seen = new Uint8Array(W * H);
  const queue = new Int32Array(W * H);
  let head = 0, tail = 0;
  const push = (x, y) => {
    const k = y * W + x;
    if (seen[k] || lum(k * 4) >= HIGH) return;
    seen[k] = 1;
    queue[tail++] = k;
  };
  for (let x = 0; x < W; x++) { push(x, 0); push(x, H - 1); }
  for (let y = 0; y < H; y++) { push(0, y); push(W - 1, y); }
  while (head < tail) {
    const k = queue[head++];
    const x = k % W, y = (k - x) / W;
    const l = lum(k * 4);
    p[k * 4 + 3] = l <= LOW ? 0 : Math.round(255 * Math.min(1, (l - LOW) / (HIGH - LOW)) ** 1.5);
    if (x > 0) push(x - 1, y);
    if (x < W - 1) push(x + 1, y);
    if (y > 0) push(x, y - 1);
    if (y < H - 1) push(x, y + 1);
  }
  g.putImageData(data, 0, 0);

  // Bounding box of what is visible, then a centred square around it.
  let minX = W, minY = H, maxX = 0, maxY = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (p[(y * W + x) * 4 + 3] > 24) { if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
  }
  const side = Math.round(Math.max(maxX - minX, maxY - minY) * 1.02);
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  const out = {};
  for (const size of sizes) {
    const c = document.createElement('canvas');
    c.width = size; c.height = size;
    const o = c.getContext('2d');
    o.imageSmoothingQuality = 'high';
    o.drawImage(canvas, cx - side / 2, cy - side / 2, side, side, 0, 0, size, size);
    out[size] = c.toDataURL('image/png');
  }
  return out;
})`;

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
  await win.loadURL('data:text/html,<html><body></body></html>');
  const out = await win.webContents.executeJavaScript(`${process}(${JSON.stringify(dataUrl)}, [512, 128])`);
  const save = (file, url) => {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, Buffer.from(url.split(',')[1], 'base64'));
    console.log(`Wrote ${file}`);
  };
  save(join(root, 'build', 'icon.png'), out[512]);
  save(join(root, 'src', 'renderer', 'src', 'assets', 'logo.png'), out[128]);
  app.exit(0);
});
