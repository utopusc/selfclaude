/**
 *
 * Bypasses x11vnc input forwarding (which dispatches XTestFakeKey/MotionEvent
 * against the X11 display, defaulting to the focused window — wrong wid for
 * multi-stream). Instead, every click / move / key event lands here and is
 * routed through xdotool with the chained activate→focus→mousemove→click
 * pattern that ALWAYS targets the captured Chrome window for that WebApp,
 * independent of X11 focus.
 *
 * Strip rules applied:
 *   - TS type aliases (MouseButton, ClickKind) dropped. Valid values documented
 *     in JSDoc on dispatchPointer.
 *   - All `: Type` annotations and `as Type` casts removed.
 *
 * Load-bearing patterns kept verbatim — the chained-args pattern is the
 * Phase 100-07.1 fix for Chrome's synthetic-event filtering. Rewriting it
 * will silently break input. Do NOT alter:
 *   - dispatchPointer chain: windowactivate --sync wid → windowfocus --sync wid →
 *     mousemove --window wid --sync x y → click --clearmodifiers btn (NO --window
 *     on click).
 *   - dispatchKey chain: windowactivate --sync wid → windowfocus --sync wid →
 *     key --clearmodifiers <key> (NO --window on key).
 *   - dispatchType chain: windowactivate --sync wid → windowfocus --sync wid →
 *     type --clearmodifiers --delay 0 <text>.
 *   - 1500 ms DEFAULT_TIMEOUT_MS.
 *   - Key syntax regex /^[A-Za-z0-9_+\-]{1,64}$/.
 *   - 4096-char text limit.
 */

import { execFile } from 'node:child_process';

import { WEBAPPS_X11_ENV } from './window-discovery.js';

const DEFAULT_TIMEOUT_MS = 1500;

/**
 * Promise wrapper around execFile that injects WEBAPPS_X11_ENV.
 */
function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { ...opts, env: { ...process.env, ...WEBAPPS_X11_ENV } },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = String(stdout || '');
          err.stderr = String(stderr || '');
          reject(err);
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      },
    );
  });
}

/**
 * Dispatch a click (or mousedown/up) at (x, y) inside the given X11 wid.
 *
 * @param {number} wid    X11 window id (positive integer).
 * @param {number} x      Wid-relative x coordinate (pixel space).
 * @param {number} y      Wid-relative y coordinate (pixel space).
 * @param {1|2|3} button  1 = left, 2 = middle, 3 = right. Default 1.
 * @param {'click'|'mousedown'|'mouseup'|'doubleclick'} kind  Default 'click'.
 *
 * Why `windowactivate` instead of `--window` on click: Chrome (and many
 * GTK apps) ignore synthetic XSendEvent — `xdotool click --window <wid>`
 * dispatches the event but Chrome filters it as `send_event=True` and
 * drops it. The reliable pattern is:
 *   1. `xdotool windowactivate --sync <wid>` — give the bound window X11
 *      focus (sends _NET_ACTIVE_WINDOW; WM honors it; --sync waits for
 *      the focus-out/focus-in events).
 *   2. `xdotool windowfocus --sync <wid>` — X11 input focus directly,
 *      bypasses WM transfer asymmetry for Chrome --app= chromeless windows.
 *   3. `xdotool mousemove --window <wid> --sync <x> <y>` — move cursor
 *      to wid-relative (x, y); xdotool internally translates to screen
 *      coords using the wid's geometry.
 *   4. `xdotool click <btn>` (NO --window) — sends a real button event
 *      to the focused window (= the wid we just activated).
 */
export async function dispatchPointer(wid, x, y, button = 1, kind = 'click') {
  if (!Number.isInteger(wid) || wid <= 0) throw new Error(`invalid wid: ${wid}`);
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('invalid coords');
  const ix = Math.max(0, Math.round(x));
  const iy = Math.max(0, Math.round(y));
  const widStr = String(wid);
  // One xdotool invocation, four sub-commands, all chained.
  // `--clearmodifiers` resets stuck modifiers from prior xdotool calls.
  await execFileAsync(
    'xdotool',
    [
      'windowactivate', '--sync', widStr,
      'windowfocus', '--sync', widStr,
      'mousemove', '--window', widStr, '--sync', String(ix), String(iy),
      kind, '--clearmodifiers', String(button),
    ],
    { timeout: DEFAULT_TIMEOUT_MS },
  );
}

/**
 * Dispatch a single key press (or keydown/keyup) inside the given wid.
 * `key` is an X11 keysym name (e.g. `Return`, `BackSpace`, `Escape`,
 * `ctrl+a`). For typing arbitrary text, use `dispatchType` instead.
 *
 * kind: 'key' | 'keydown' | 'keyup' (default 'key').
 */
export async function dispatchKey(wid, key, kind = 'key') {
  if (!Number.isInteger(wid) || wid <= 0) throw new Error(`invalid wid: ${wid}`);
  if (typeof key !== 'string' || !key.trim()) throw new Error('invalid key');
  if (!/^[A-Za-z0-9_+\-]{1,64}$/.test(key)) {
    throw new Error(`invalid key syntax: ${JSON.stringify(key)}`);
  }
  const widStr = String(wid);
  await execFileAsync(
    'xdotool',
    [
      'windowactivate', '--sync', widStr,
      'windowfocus', '--sync', widStr,
      kind, '--clearmodifiers', key,
    ],
    { timeout: DEFAULT_TIMEOUT_MS },
  );
}

/**
 * Type literal text inside the given wid. Activate-first pattern.
 */
export async function dispatchType(wid, text) {
  if (!Number.isInteger(wid) || wid <= 0) throw new Error(`invalid wid: ${wid}`);
  if (typeof text !== 'string') throw new Error('invalid text');
  if (text.length > 4096) throw new Error('text too long (4096 char limit)');
  if (text.length === 0) return;
  const widStr = String(wid);
  await execFileAsync(
    'xdotool',
    [
      'windowactivate', '--sync', widStr,
      'windowfocus', '--sync', widStr,
      'type', '--clearmodifiers', '--delay', '0', text,
    ],
    { timeout: DEFAULT_TIMEOUT_MS },
  );
}
