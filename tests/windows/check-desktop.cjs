const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');

const [mode, version] = process.argv.slice(2);
const origin = 'http://127.0.0.1:38596';
const storageKey = 'utaloop-upgrade-test';

async function until(check, label) {
  for (let i = 0; i < 90; i++) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      if (i === 89) throw error;
    }
    await sleep(500);
  }
  throw Error('Timed out waiting for ' + label);
}

async function main() {
  const target = await until(async () => {
    const response = await fetch('http://127.0.0.1:38597/json/list', { signal: AbortSignal.timeout(1500) });
    const pages = await response.json();
    return pages.find(page => page.type === 'page' && page.url.startsWith(origin + '/'));
  }, 'the installed WebView2');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  const pending = new Map();
  let id = 0;
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    const fn = pending.get(message.id);
    if (fn) fn(message);
  });
  function send(method, params) {
    const request = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(request);
        reject(Error('WebView2 request timed out: ' + method));
      }, 8000);
      pending.set(request, message => {
        clearTimeout(timer);
        pending.delete(request);
        if (message.error) reject(Error(message.error.message));
        else resolve(message.result);
      });
      socket.send(JSON.stringify({ id: request, method, params }));
    });
  }
  async function evaluate(expression) {
    const value = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (value.exceptionDetails) throw Error(value.exceptionDetails.exception?.description || value.exceptionDetails.text);
    return value.result.value;
  }

  try {
    await until(() => evaluate('document.readyState === "complete" && !!document.querySelector("[data-go=viewSet]")'), 'the settings view');
    if (mode === 'seed') {
      await evaluate(`(async () => {
        localStorage.setItem('${storageKey}', 'kept');
        const { put } = await import('/js/store.js');
        await put('kv', '${storageKey}', { position: 12 });
      })()`);
      console.log('Wrote synthetic WebView2 profile data before upgrading.');
      return;
    }
    assert.equal(await evaluate(`localStorage.getItem('${storageKey}')`), 'kept');
    assert.equal(await evaluate(`(async () => (await (await import('/js/store.js')).get('kv', '${storageKey}')).position)()`), 12);
    assert.equal(await evaluate('window.UtaLoopWindows?.version'), version);
    await evaluate('document.querySelector("[data-go=viewSet]").click()');
    const row = await evaluate(`[...document.querySelectorAll('#viewSet .row')].find(
      row => row.querySelector('.row-label b')?.textContent === 'Windows 应用版本')?.querySelector('.row-v')?.textContent`);
    assert.equal(row, version);
    const point = await evaluate(`(() => {
      const link = document.querySelector('#viewSet a[href="/desktop/check-for-updates"]');
      link.scrollIntoView({ block: 'center', behavior: 'instant' });
      link.addEventListener('click', event => { window.utaloopTestUpdateClick = event.isTrusted; }, { once: true });
      const rect = link.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    })()`);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
    assert.equal(await evaluate('window.utaloopTestUpdateClick'), true, 'the user click reached the installed settings link');
    console.log('Installed settings display the Windows version and dispatched the update click.');
  } finally {
    socket.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
