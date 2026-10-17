#!/usr/bin/env node
// Dev helper: inspect the running app over the DevTools protocol.
// Start the app with:  electron . --remote-debugging-port=9333
// Then:                node scripts/inspect.mjs [expression]
const port = process.env.KA_DEBUG_PORT ?? 9333;
const expression = process.argv[2] ?? 'document.getElementById("root")?.innerHTML.slice(0, 300)';

const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = targets.find((t) => t.type === 'page');
if (!page) throw new Error('No page target');

const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
const logs = [];
ws.onmessage = (msg) => {
  const data = JSON.parse(msg.data);
  if (data.id && pending.has(data.id)) {
    pending.get(data.id)(data);
    pending.delete(data.id);
  } else if (data.method === 'Runtime.exceptionThrown') {
    const d = data.params.exceptionDetails;
    logs.push(`EXCEPTION: ${d.exception?.description ?? d.text} @ ${d.url}:${d.lineNumber}`);
  } else if (data.method === 'Runtime.consoleAPICalled') {
    logs.push(`console.${data.params.type}: ${data.params.args.map((a) => a.value ?? a.description).join(' ')}`);
  } else if (data.method === 'Log.entryAdded') {
    logs.push(`log.${data.params.entry.level}: ${data.params.entry.text}`);
  }
};
await new Promise((r) => (ws.onopen = r));
const send = (method, params = {}) =>
  new Promise((resolve) => {
    const n = ++id;
    pending.set(n, resolve);
    ws.send(JSON.stringify({ id: n, method, params }));
  });

await send('Runtime.enable');
await send('Log.enable');
// --send "text": type into the composer (layout-independent) and press Enter.
const sendIndex = process.argv.indexOf('--send');
if (sendIndex > 0) {
  await send('Runtime.evaluate', { expression: 'document.querySelector("textarea")?.focus()' });
  await send('Input.insertText', { text: process.argv[sendIndex + 1] });
  for (const type of ['keyDown', 'keyUp']) {
    await send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  }
  await new Promise((r) => setTimeout(r, Number(process.env.KA_WAIT_MS ?? 2500)));
}
if (process.argv.includes('--reload')) {
  await send('Page.reload');
  await new Promise((r) => setTimeout(r, 3000));
}
const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
console.log('RESULT:', JSON.stringify(result.result?.result?.value ?? result.result, null, 2));
// --shot file.png: screenshot of the page itself (works while the window is in the background).
const shotIndex = process.argv.indexOf('--shot');
if (shotIndex > 0) {
  const { writeFileSync } = await import('node:fs');
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(process.argv[shotIndex + 1], Buffer.from(shot.result.data, 'base64'));
  console.log(`Saved ${process.argv[shotIndex + 1]}`);
}
for (const l of logs) console.log(l);
ws.close();
