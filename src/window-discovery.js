/**
 *
 * Strip rules applied:
 *   - TS type aliases (Geometry, WindowInfo, FindNewWindowOpts, FindByTitleOpts) dropped.
 *   - All `: Type` annotations and `as Type` casts removed.
 *   - X11_ENV no longer reads the upstream env-override knobs (those were for
 *     multi-seat Linux hosts; we run as root inside the container with our
 *     own Xvfb on :99 launched by entrypoint.sh, no host display server).
 *
 * Load-bearing patterns kept verbatim:
 *   - wmctrl regex on line marked "load-bearing".
 *   - 60% timeout fallback for "Chrome window title doesn't contain hostname" hotfix.
 *   - Last-resort "any new top-level window" fallback.
 *   - 5000ms default timeout, 100ms default poll.
 */

import { execFile } from 'node:child_process';

const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_FIND_TIMEOUT_MS = 5000;
const DEFAULT_POLL_INTERVAL_MS = 100;

/**
 * X11 env defaults injected into every binary spawn from this module.
 * We run as root inside the container with Xvfb on :99 (entrypoint.sh).
 * No sudo dance, no GDM Xauthority. Just inherit DISPLAY from the parent process.
 */
export const WEBAPPS_X11_ENV = {
  DISPLAY: process.env.DISPLAY ?? ':99',
};

/**
 * Promise wrapper around `execFile`. Always merges WEBAPPS_X11_ENV into the
 * spawn env so wmctrl/xdotool/xprop reach the X server.
 */
function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { ...opts, env: { ...process.env, ...WEBAPPS_X11_ENV } }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = String(stdout || '');
        err.stderr = String(stderr || '');
        reject(err);
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/**
 * List all visible top-level X11 windows. Uses `wmctrl -lG` which emits
 * `<wid_hex> <desktop> <x> <y> <w> <h> <hostname> <title...>` per line.
 * Returns array of { wid, title, geometry: {x, y, w, h} }.
 */
export async function listAllWindows() {
  let stdout;
  try {
    const result = await execFileAsync('wmctrl', ['-lG'], { timeout: DEFAULT_TIMEOUT_MS });
    stdout = result.stdout;
  } catch (err) {
    // wmctrl missing or X server unreachable — return empty list, callers
    // see "no windows" not an exception.
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }

  const out = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // load-bearing wmctrl regex — do NOT alter
    // 0x05000003  0 100 200 800 600 hostname Title with spaces
    const match = trimmed.match(/^(0x[0-9a-fA-F]+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (!match) continue;
    const wid = parseInt(match[1], 16);
    const x = parseInt(match[3], 10);
    const y = parseInt(match[4], 10);
    const w = parseInt(match[5], 10);
    const h = parseInt(match[6], 10);
    const title = match[8];
    out.push({ wid, title, geometry: { x, y, w, h } });
  }
  return out;
}

/**
 * Snapshot of currently-visible top-level window IDs. Used to construct
 * the baseline set passed to `findNewWindowMatching`.
 */
export async function snapshotWindowIds() {
  const windows = await listAllWindows();
  return new Set(windows.map((w) => w.wid));
}

/**
 * Find a window by title substring. opts: { hint, caseInsensitive?, excludeWids? }.
 */
export async function findWindowByTitle(opts) {
  const windows = await listAllWindows();
  const needle = opts.caseInsensitive !== false ? opts.hint.toLowerCase() : opts.hint;
  for (const w of windows) {
    if (opts.excludeWids?.has(w.wid)) continue;
    const hay = opts.caseInsensitive !== false ? w.title.toLowerCase() : w.title;
    if (hay.includes(needle)) return w;
  }
  return null;
}

/**
 * Two-pass title match: try each titleHint in order, return the first new
 * window (excluding baselineWids) whose title contains the hint. Polls every
 * pollIntervalMs until timeoutMs elapses.
 *
 * opts: { titleHints: string[], baselineWids: Set<number>, timeoutMs?, pollIntervalMs? }.
 *
 * Returns null on timeout (caller throws WINDOW_NOT_FOUND).
 */
export async function findNewWindowMatching(opts) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_FIND_TIMEOUT_MS;
  const pollMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const windows = await listAllWindows();
    const newWindows = windows.filter((w) => !opts.baselineWids.has(w.wid));
    for (const hint of opts.titleHints) {
      if (!hint) continue;
      const needle = hint.toLowerCase();
      for (const w of newWindows) {
        if (w.title.toLowerCase().includes(needle)) return w;
      }
    }
    // Hotfix: title hints (URL hostname / page title) often don't appear
    // verbatim in actual Chrome window titles (e.g.
    // "Inbox (123) - user@gmail.com - Gmail - Google Chrome" doesn't
    // contain "mail.google.com"). After 60% of the timeout has elapsed
    // without a title match, fall back to "any new window with Chrome
    // or Firefox in the title" — `--new-window` reliably produces such
    // a window so this is a safe last-resort match.
    const elapsed = timeoutMs - (deadline - Date.now());
    if (elapsed > timeoutMs * 0.6) {
      for (const w of newWindows) {
        const lower = w.title.toLowerCase();
        if (lower.includes('chrome') || lower.includes('chromium') || lower.includes('firefox')) {
          return w;
        }
      }
      // Still no match? Last resort — any new top-level window. Better
      // to return a wrong wid (caller can verify) than fail outright.
      if (newWindows.length > 0) return newWindows[0];
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(pollMs, remaining));
  }
  return null;
}

export async function isWindowAlive(wid) {
  if (!Number.isInteger(wid) || wid <= 0) return false;
  try {
    await execFileAsync('xdotool', ['getwindowname', String(wid)], { timeout: DEFAULT_TIMEOUT_MS });
    return true;
  } catch {
    return false;
  }
}

/**
 * Read window geometry via `xdotool getwindowgeometry --shell <wid>`.
 * Returns {x, y, w, h} or null.
 */
export async function getWindowGeometry(wid) {
  if (!Number.isInteger(wid) || wid <= 0) return null;
  let stdout;
  try {
    const result = await execFileAsync(
      'xdotool',
      ['getwindowgeometry', '--shell', String(wid)],
      { timeout: DEFAULT_TIMEOUT_MS },
    );
    stdout = result.stdout;
  } catch {
    return null;
  }
  const map = {};
  for (const line of stdout.split(/\r?\n/)) {
    const m = line.match(/^([A-Z]+)=(.*)$/);
    if (m) map[m[1]] = m[2];
  }
  if (!('X' in map) || !('Y' in map) || !('WIDTH' in map) || !('HEIGHT' in map)) {
    return null;
  }
  return {
    x: parseInt(map.X, 10),
    y: parseInt(map.Y, 10),
    w: parseInt(map.WIDTH, 10),
    h: parseInt(map.HEIGHT, 10),
  };
}

/**
 * Read root display dimensions via `xdpyinfo | grep dimensions`.
 * Returns {w, h} or null.
 */
export async function getScreenSize() {
  try {
    const result = await execFileAsync('xdpyinfo', [], { timeout: DEFAULT_TIMEOUT_MS });
    // dimensions:    1920x1080 pixels (508x286 millimeters)
    const m = result.stdout.match(/dimensions:\s+(\d+)x(\d+)\s+pixels/);
    if (!m) return null;
    return { w: parseInt(m[1], 10), h: parseInt(m[2], 10) };
  } catch {
    return null;
  }
}

/**
 * Clamp a window geometry to fit inside the given screen bounds.
 */
export function clampGeometryToScreen(geom, screen) {
  const x = Math.max(0, Math.min(geom.x, Math.max(0, screen.w - 1)));
  const y = Math.max(0, Math.min(geom.y, Math.max(0, screen.h - 1)));
  const w = Math.max(1, Math.min(geom.w, screen.w - x));
  const h = Math.max(1, Math.min(geom.h, screen.h - y));
  return { x, y, w, h };
}

export async function activateWindow(wid) {
  if (!Number.isInteger(wid) || wid <= 0) return false;
  try {
    await execFileAsync('xdotool', ['windowactivate', '--sync', String(wid)], {
      timeout: DEFAULT_TIMEOUT_MS,
    });
    return true;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
