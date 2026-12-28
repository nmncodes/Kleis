/**
 * Drives a real Chrome over its DevTools protocol, so the tests need no extra
 * packages. Everyone in a test gets an isolated browser context.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const CHROME = [
  process.env.CHROME_PATH,
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
].find((path) => path && existsSync(path));

export const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** A folder of its own for this run, removed by the returned cleanup(). */
export function tempFolder() {
  const path = mkdtempSync(join(tmpdir(), 'kleis-test-'));
  return {
    path,
    cleanup: () => {
      // Chrome can hold on to its files for a moment after closing
      try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* temp folder */ }
    },
  };
}

/** The real server on a free port, with its database in `cwd`. */
export async function startServer(cwd) {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const child = spawn(process.execPath, [join(ROOT, 'server.js')], {
    cwd,
    env: { ...process.env, PORT: port, RATE_LIMIT_MAX: 10_000, STUN_URL: 'stun:127.0.0.1:9', CLOUDFLARE_TURN_KEY_ID: '' },
  });
  await new Promise((resolve, reject) => {
    let log = '';
    child.stderr.on('data', (d) => { log += d; });
    child.stdout.on('data', (d) => { if (String(d).includes('running')) resolve(); });
    child.on('exit', () => reject(new Error(`The server stopped: ${log}`)));
  });
  return { url: `http://localhost:${port}`, stop: () => child.kill() };
}

export async function startChrome(folder) {
  if (!CHROME) throw new Error('Chrome not found; set CHROME_PATH');
  const child = spawn(CHROME, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${mkdtempSync(join(folder, 'profile-'))}`,
    '--no-first-run', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-features=WebRtcHideLocalIpsWithMdns', // CI machines can't look up .local names
    ...(process.env.CI ? ['--no-sandbox'] : []), 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const address = await new Promise((resolve, reject) => {
    let log = '';
    child.on('exit', () => reject(new Error(`Chrome stopped: ${log}`)));
    child.stderr.on('data', (d) => {
      log += d;
      const found = /ws:\/\/\S+/.exec(log);
      if (found) resolve(found[0]);
    });
  });
  const ws = new WebSocket(address);
  await new Promise((r) => { ws.once('open', r); });

  let lastId = 0;
  const pending = new Map();
  const listeners = new Set();
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw);
    if (!msg.id) { listeners.forEach((fn) => fn(msg)); return; }
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(msg.error.message));
    else resolve(msg.result);
  });
  const command = (method, params = {}, sessionId = undefined) => new Promise((resolve, reject) => {
    pending.set(++lastId, { resolve, reject });
    ws.send(JSON.stringify({ id: lastId, method, params, sessionId }));
  });

  /** Opens a page. `inject` runs before the page's own scripts. */
  async function open(url, inject = '') {
    const { browserContextId } = await command('Target.createBrowserContext');
    const downloads = mkdtempSync(join(folder, 'downloads-'));
    await command('Browser.setDownloadBehavior', { behavior: 'allow', browserContextId, downloadPath: downloads });
    const { targetId } = await command('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await command('Target.attachToTarget', { targetId, flatten: true });
    const page = (method, params) => command(method, params, sessionId);

    const errors = [];
    listeners.add((msg) => {
      if (msg.sessionId !== sessionId || msg.method !== 'Runtime.exceptionThrown') return;
      errors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
    });
    await Promise.all([page('Runtime.enable'), page('Page.enable'), page('DOM.enable')]);
    await page('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.connections = [];
        { const Original = RTCPeerConnection;
          window.RTCPeerConnection = class extends Original { constructor(...args) { super(...args); connections.push(this); } }; }
        ${inject}`,
    });

    const run = async (expression) => {
      const { result, exceptionDetails } = await page('Runtime.evaluate', {
        expression, awaitPromise: true, returnByValue: true, userGesture: true,
      });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description);
      return result.value;
    };
    const screen = () => run(`document.querySelector('.view.active')?.innerText.replace(/\\s+/g, ' ') ?? ''`);
    const until = async (expression, ms = 30_000) => {
      const end = Date.now() + ms;
      while (!await run(expression).catch(() => false)) {
        if (Date.now() > end) throw new Error(`Waited too long for ${expression}. On screen: ${await screen()}. Errors: ${errors}`);
        await sleep(50);
      }
    };

    await page('Page.navigate', { url });
    await until(`document.readyState === 'complete' && !!document.querySelector('.view.active')`);
    return {
      page, run, until, screen, errors, downloads,
      view: (id, ms) => until(`document.querySelector('.view.active').id === '${id}'`, ms),
      click: (selector) => run(`document.querySelector('${selector}').click()`),
      choose: async (files) => {
        const { root } = await page('DOM.getDocument');
        const { nodeId } = await page('DOM.querySelector', { nodeId: root.nodeId, selector: '#file-input' });
        await page('DOM.setFileInputFiles', { nodeId, files });
      },
      downloaded: async (count, ms = 15_000) => {
        for (const end = Date.now() + ms; ; await sleep(100)) {
          const names = readdirSync(downloads).filter((name) => !/\.(crdownload|tmp)$/.test(name) && !name.startsWith('.'));
          if (names.length >= count || Date.now() > end) return names;
        }
      },
      close: () => command('Target.disposeBrowserContext', { browserContextId }),
    };
  }

  return {
    open,
    stop: async () => {
      child.removeAllListeners('exit');
      const gone = new Promise((r) => { child.once('exit', r); });
      command('Browser.close').catch(() => {});
      await Promise.race([gone, sleep(3000)]);
      child.kill();
    },
  };
}
