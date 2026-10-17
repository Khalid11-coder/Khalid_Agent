// Renders the app icon (build/icon.png, 512×512) from the SVG below using Electron itself — no image tools needed.
// Run with:  pnpm --filter @khalid-agent/desktop icon
const { app, BrowserWindow } = require('electron');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const SIZE = 512;
const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#7b96ff"/>
      <stop offset="1" stop-color="#4c5fe0"/>
    </linearGradient>
  </defs>
  <rect x="24" y="24" width="464" height="464" rx="112" fill="url(#bg)"/>
  <path d="M176 136 v240 M176 262 L318 136 M216 228 L328 376" stroke="#fff" stroke-width="46" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
  <circle cx="356" cy="160" r="22" fill="#fff" opacity="0.9"/>
</svg>`;

app.disableHardwareAcceleration();
app.whenReady().then(() => {
  // Offscreen rendering hands us frames through the "paint" event.
  const win = new BrowserWindow({ width: SIZE, height: SIZE, show: false, frame: false, transparent: true, webPreferences: { offscreen: true } });
  const fail = setTimeout(() => {
    console.error('Timed out rendering the icon');
    app.exit(1);
  }, 20_000);
  let loaded = false;
  win.webContents.on('did-finish-load', () => (loaded = true));
  win.webContents.on('paint', (_event, _dirty, image) => {
    if (!loaded || image.isEmpty()) return;
    const size = image.getSize();
    if (size.width < SIZE || size.height < SIZE) return; // wait for a full frame
    const out = join(__dirname, '..', 'build');
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'icon.png'), image.resize({ width: SIZE, height: SIZE }).toPNG());
    console.log(`Wrote ${join(out, 'icon.png')}`);
    clearTimeout(fail);
    app.exit(0);
  });
  win.webContents.setFrameRate(10);
  const html = `<html><body style="margin:0;background:transparent;overflow:hidden">${svg}</body></html>`;
  void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
});
