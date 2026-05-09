// src/webapp-manager.js
// addWebApp(url) → snapshot wmctrl → spawn chromium-browser → findNewWindow
//                → createVncSession → return {webappId, streamId, wid, rfbPort}.
//
// Implements:
//   - WEBAPP-01 — URL validation (http/https only).
//   - WEBAPP-02 — Chrome spawn with --no-sandbox / --user-data-dir / --window-size / --app=.
//   - WEBAPP-03 — wmctrl baseline-and-poll discovery (5s timeout).
//   - WEBAPP-04 — concurrent WebApps with distinct profile dirs and rfbPorts.
//   - WEBAPP-05 — close = kill chrome + stop x11vnc + drop registry entry.
//   - WEBAPP-06 — offline detection on Chrome process exit OR x11vnc crash.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { snapshotWindowIds, findNewWindowMatching } from './window-discovery.js';
import { createVncSession, stopVncSession } from './stream-manager.js';

const webapps = new Map(); // webappId -> WebAppRecord
let profileCounter = 0;

const URL_RE = /^https?:\/\/[^\s]+$/i;

export function validateUrl(url) {
  if (typeof url !== 'string') return false;
  return URL_RE.test(url.trim());
}

function extractHostname(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

const logger = {
  info: (...a) => console.log('[webapp]', ...a),
  warn: (...a) => console.warn('[webapp]', ...a),
  error: (...a) => console.error('[webapp]', ...a),
};

export async function addWebApp(url) {
  if (!validateUrl(url)) {
    const err = new Error(`invalid_url: ${url}`);
    err.code = 'invalid_url';
    throw err;
  }

  // 1. Baseline current windows so we can identify the new Chrome window post-spawn.
  const baselineWids = await snapshotWindowIds();

  // 2. Spawn chromium-browser with a per-WebApp profile dir.
  const profileIdx = ++profileCounter;
  const profileDir = `/tmp/chrome-prof-${profileIdx}`;
  const chromeArgs = [
    '--no-sandbox',
    `--user-data-dir=${profileDir}`,
    '--window-size=1280,720',
    '--disable-features=ChromeWhatsNewUI,TranslateUI,InfoBars',
    '--disable-infobars',
    '--test-type',                  // suppresses the "unsupported command-line flag" infobar
    '--no-first-run',
    '--no-default-browser-check',
    `--app=${url}`,
  ];
  logger.info(`spawning chromium-browser ${chromeArgs.join(' ')}`);
  const chromeProc = spawn('chromium-browser', chromeArgs, {
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: false,
    env: { ...process.env, DISPLAY: process.env.DISPLAY ?? ':99' },
  });

  // Capture stderr tail for crash diagnosis.
  const stderrTail = [];
  chromeProc.stderr?.on('data', (chunk) => {
    const line = chunk.toString('utf-8').trim();
    if (!line) return;
    stderrTail.push(line);
    if (stderrTail.length > 30) stderrTail.shift();
  });

  // 3. Poll wmctrl for a new window. 5s timeout per WEBAPP-03.
  let win;
  try {
    const hostname = extractHostname(url);
    win = await findNewWindowMatching({
      titleHints: [hostname, hostname.replace(/^www\./, '')].filter(Boolean),
      baselineWids,
      timeoutMs: 5000,
      pollIntervalMs: 100,
    });
  } catch (e) {
    try { chromeProc.kill('SIGKILL'); } catch { /* noop */ }
    throw e;
  }
  if (!win) {
    try { chromeProc.kill('SIGKILL'); } catch { /* noop */ }
    const tail = stderrTail.length ? `\n--- chromium stderr (last ${stderrTail.length}) ---\n${stderrTail.join('\n')}` : '';
    const err = new Error(`window_timeout: chromium did not produce a window in 5s${tail}`);
    err.code = 'window_timeout';
    throw err;
  }

  // 4. Spawn x11vnc for that wid.
  const webappId = randomUUID().slice(0, 8);
  const record = {
    webappId, url, wid: win.wid, profileDir, chromeProc,
    state: 'online',
    createdAt: new Date().toISOString(),
    streamId: null, rfbPort: null,
  };
  webapps.set(webappId, record);

  const onCrash = () => {
    record.state = 'offline';
    logger.warn(`webapp ${webappId}: stream crashed, marking offline`);
  };
  const { streamId, rfbPort } = createVncSession({ wid: win.wid, onCrash });
  record.streamId = streamId;
  record.rfbPort = rfbPort;

  chromeProc.on('exit', (code, signal) => {
    logger.info(`webapp ${webappId}: chromium exited (code=${code} signal=${signal})`);
    record.state = 'offline';
    if (record.streamId) {
      try { stopVncSession(record.streamId); } catch { /* noop */ }
    }
  });

  logger.info(`webapp ${webappId} online (wid=${win.wid} streamId=${streamId} rfbPort=${rfbPort} url=${url})`);
  return { webappId, streamId, wid: win.wid, rfbPort, url, state: 'online' };
}

export function listWebApps() {
  return Array.from(webapps.values()).map((r) => ({
    webappId: r.webappId,
    streamId: r.streamId,
    wid: r.wid,
    rfbPort: r.rfbPort,
    url: r.url,
    state: r.state,
    createdAt: r.createdAt,
  }));
}

export function getWebApp(webappId) {
  return webapps.get(webappId) ?? null;
}

export function closeWebApp(webappId) {
  const record = webapps.get(webappId);
  if (!record) return false;
  if (record.streamId) {
    try { stopVncSession(record.streamId); } catch (e) { logger.warn('stopVncSession threw', e); }
  }
  try { record.chromeProc.kill('SIGTERM'); } catch (e) { logger.warn('chrome kill threw', e); }
  // Hard kill after 2s if still alive
  setTimeout(() => {
    try { record.chromeProc.kill('SIGKILL'); } catch { /* noop */ }
  }, 2000).unref();
  record.state = 'offline';
  webapps.delete(webappId);
  return true;
}
