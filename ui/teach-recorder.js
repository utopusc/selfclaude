// ui/teach-recorder.js
// Capture DOM events on the live noVNC canvas during Teach mode.
// Coordinate translation: capture in canvas-pixel space (1280x720) so
// server-side replay coords match exactly without rescaling.
// No screenshot capture (Phase 3 v1 - see PLAN.md).
//
// Lifecycle:
//   startRecording(canvas, webappId) -> attaches listeners, captures
//                                       events into an internal array
//   stopRecording() -> detaches listeners, returns the action_log object,
//                      clears internal state
//   isRecording() -> boolean
//   recordingMeta() -> { webappId, eventCount, elapsedMs } | null
//
// Event coalescing: consecutive single-char printable keystrokes without
// modifiers are merged into a single 'type' event so the server can route
// them through xdotool's `type` subcommand. Named keys (Enter, Backspace,
// ArrowUp, ...) are recorded as discrete `key` events.
//
// noVNC observation pattern:
//   We attach listeners in the CAPTURE phase so we observe events before
//   noVNC's RFB layer (which forwards them to the streamed Chrome window).
//   We never call preventDefault() - the user sees their input land in
//   Chrome live during teach mode, which is the correct UX feedback.

let active = null;  // { canvas, webappId, events, startedAt, listeners, onAfterClick }

function ensureCanvasFocusable(canvas) {
  // Canvas needs tabindex to receive keyboard events. noVNC sets tabindex on
  // its parent div but not always on the <canvas> itself.
  if (!canvas.hasAttribute('tabindex')) canvas.setAttribute('tabindex', '0');
}

function pushClick(ev) {
  if (!active) return;
  const canvas = active.canvas;
  const rect = canvas.getBoundingClientRect();
  // Avoid divide-by-zero when canvas is hidden / 0-sized.
  if (!rect.width || !rect.height) return;
  const scaleX = canvas.width / rect.width;
  const scaleY = canvas.height / rect.height;
  // offsetX/Y are relative to the canvas's padding edge - exactly what we want.
  // Some browsers report sub-pixel values; round to int and clamp to [0, w/h-1].
  const x = Math.max(0, Math.min(canvas.width - 1, Math.round(ev.offsetX * scaleX)));
  const y = Math.max(0, Math.min(canvas.height - 1, Math.round(ev.offsetY * scaleY)));
  // Translate DOM mouse buttons to xdotool button numbers.
  //   DOM 0 (left)   -> xdotool 1
  //   DOM 1 (middle) -> xdotool 2
  //   DOM 2 (right)  -> xdotool 3
  let button;
  if (ev.button === 0) button = 1;
  else if (ev.button === 2) button = 3;
  else button = 2;
  active.events.push({ type: 'click', button, x, y, ts: Date.now() });
  // Optional per-click hook — UI uses this to pop a step-note dialog so the
  // user can annotate each click as it happens (e.g. "type the US president's
  // name here"). Hook fires AFTER the click is queued so notes follow clicks
  // in timestamp order. Defer to a microtask so noVNC can forward the click
  // to the streamed Chrome window before the popup blocks.
  if (active.onAfterClick) {
    const cb = active.onAfterClick;
    setTimeout(() => {
      try { cb({ x, y, button }); } catch (e) { console.error('[teach-recorder] onAfterClick threw', e); }
    }, 100);
  }
}

function pushKey(ev) {
  if (!active) return;
  const ts = Date.now();
  const key = ev.key;
  if (typeof key !== 'string' || key.length === 0) return;
  const hasModifier = ev.ctrlKey || ev.altKey || ev.metaKey;
  // Single printable char without a modifier? Coalesce into a 'type' event.
  // (Modifier-bearing combos must go through xdotool's `key` subcommand to
  // preserve the modifier semantics, so they never coalesce.)
  const isPrintable = key.length === 1 && !hasModifier;
  const last = active.events[active.events.length - 1];
  if (isPrintable) {
    if (last && last.type === 'type') {
      last.text += key;
      last.ts = ts;
    } else {
      active.events.push({ type: 'type', text: key, ts });
    }
    return;
  }
  // Named keys (Enter, Backspace, ArrowUp, etc.) - record as 'key' events.
  // The server's mapDomKeyToXdotool translates DOM key names to X11 keysyms.
  active.events.push({ type: 'key', key, ts });
}

/**
 * Start a recording session bound to the given canvas and webappId.
 * Throws if a recording is already active or the args are bad.
 *
 * @param {HTMLElement} canvas - the live <canvas> element noVNC injected
 * @param {string} webappId    - the WebApp the recording is scoped to
 * @param {object} [opts]
 * @param {(click:{x,y,button})=>void} [opts.onAfterClick] - fires 100ms after
 *   each captured click. UI pops a step-note dialog from this hook so the
 *   user can annotate each click as it happens. Skipping (Cancel) leaves the
 *   click in the action_log without an attached note.
 */
export function startRecording(canvas, webappId, opts = {}) {
  if (active) throw new Error('teach-recorder: already recording');
  if (!canvas || !(canvas instanceof HTMLElement)) {
    throw new Error('teach-recorder: canvas required');
  }
  if (typeof webappId !== 'string' || !webappId) {
    throw new Error('teach-recorder: webappId required');
  }
  ensureCanvasFocusable(canvas);
  const onMouseDown = (ev) => pushClick(ev);
  const onKeyDown = (ev) => pushKey(ev);
  // Capture phase so we get the event before noVNC's RFB handlers consume it.
  // noVNC will STILL forward the click/key to the streamed Chrome window -
  // we only observe; we do not preventDefault.
  canvas.addEventListener('mousedown', onMouseDown, true);
  canvas.addEventListener('keydown', onKeyDown, true);
  active = {
    canvas,
    webappId,
    events: [],
    startedAt: Date.now(),
    listeners: { onMouseDown, onKeyDown },
    onAfterClick: typeof opts.onAfterClick === 'function' ? opts.onAfterClick : null,
  };
}

/**
 * Stop the active recording. Returns the action_log object, or null
 * if no recording is active.
 *
 * @returns {{version:1, webappId:string, startedAt:number, endedAt:number,
 *            events:Array<object>} | null}
 */
export function stopRecording() {
  if (!active) return null;
  const { canvas, webappId, events, startedAt, listeners } = active;
  canvas.removeEventListener('mousedown', listeners.onMouseDown, true);
  canvas.removeEventListener('keydown', listeners.onKeyDown, true);
  const endedAt = Date.now();
  active = null;
  return {
    version: 1,
    webappId,
    startedAt,
    endedAt,
    events,
  };
}

export function isRecording() {
  return active !== null;
}

export function recordingMeta() {
  if (!active) return null;
  return {
    webappId: active.webappId,
    eventCount: active.events.length,
    elapsedMs: Date.now() - active.startedAt,
  };
}

/**
 * Append a free-text note ("step instruction") into the action log mid-recording.
 * Notes interleave with click/key/type events by timestamp so the agent sees
 * "click at (296,239) → note: 'type the US president's first name here'" and
 * can adapt the recorded skill to a new context (e.g. iterate down a sheet).
 *
 * Per Phase 4-extension: the agent reads notes via the `get_skill` tool and
 * uses them as turn-by-turn guidance during smart replay.
 *
 * @param {string} text - free-text instruction (1..512 chars). Empty/whitespace ignored.
 */
export function pushNote(text) {
  if (!active) throw new Error('teach-recorder: not recording');
  if (typeof text !== 'string') return;
  const trimmed = text.trim();
  if (!trimmed) return;
  const capped = trimmed.slice(0, 512);
  active.events.push({ type: 'note', text: capped, ts: Date.now() });
}
