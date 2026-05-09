// src/replay.js
// Replay loop: read a skill from skills-store, walk its events in order,
// sleep min(ev.ts - prevTs, 2000) ms between events, dispatch each via
// input-dispatcher (which already encodes the chained xdotool pattern that
// bypasses Chrome's synthetic-event filter — do NOT bypass it here).
//
// Implements:
//   - REPLAY-01 — dispatch path (input-dispatcher → xdotool against the wid).
//   - REPLAY-02 — chained xdotool pattern (kept inside input-dispatcher.js).
//   - REPLAY-03 — capped inter-event sleep (min(delta, 2000) ms).
import { getSkill } from './skills-store.js';
import { getWebApp } from './webapp-manager.js';
import { dispatchPointer, dispatchKey, dispatchType } from './input-dispatcher.js';

const MAX_INTER_EVENT_MS = 2000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * DOM KeyboardEvent.key strings the recorder may capture, mapped to the
 * X11 keysym names xdotool's `key` subcommand expects. Plain printable
 * single-character keys are routed through `type` (not `key`) so this
 * map only needs to cover the named keys.
 *
 * Anything not in this map is rejected by input-dispatcher's regex
 * /^[A-Za-z0-9_+\-]{1,64}$/, which deliberately excludes shifted/punct
 * symbols — those should always be typed as text.
 */
const KEY_MAP = {
  Enter: 'Return',
  Return: 'Return',
  Tab: 'Tab',
  Escape: 'Escape',
  Esc: 'Escape',
  Backspace: 'BackSpace',
  Delete: 'Delete',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Home: 'Home',
  End: 'End',
  PageUp: 'Page_Up',
  PageDown: 'Page_Down',
  Space: 'space',
  ' ': 'space',
};

export function mapDomKeyToXdotool(key) {
  if (typeof key !== 'string' || !key) return null;
  if (Object.prototype.hasOwnProperty.call(KEY_MAP, key)) return KEY_MAP[key];
  // Single printable char -> caller should have used 'type' event. Fall back
  // to xdotool key if it happens to match the dispatcher regex.
  if (/^[A-Za-z0-9_+\-]{1,64}$/.test(key)) return key;
  return null;
}

/**
 * Replay the events of a saved skill against the wid currently associated
 * with the skill's WebApp. Throws synchronously if the skill or webapp is
 * missing/offline (caller can return 404 / 409). Per-event dispatch errors
 * are logged and skipped — replay is best-effort, a single missed click
 * should not abort the rest.
 */
export async function replaySkill(skillId) {
  const skill = getSkill(skillId);
  if (!skill) {
    const e = new Error(`skill not found: ${skillId}`); e.code = 'not_found'; throw e;
  }
  const webapp = getWebApp(skill.webappId);
  if (!webapp) {
    const e = new Error(`webapp not running: ${skill.webappId}`); e.code = 'webapp_not_running'; throw e;
  }
  if (webapp.state !== 'online') {
    const e = new Error(`webapp offline: ${skill.webappId}`); e.code = 'webapp_offline'; throw e;
  }
  const wid = webapp.wid;
  const events = skill.actionLog.events;
  // Use events[0].ts as the initial baseline so the FIRST event has ZERO
  // delay (don't sleep for the wallclock start-of-recording).
  let prevTs = events[0]?.ts ?? Date.now();

  let dispatched = 0;
  for (const ev of events) {
    const delta = Math.max(0, Number(ev.ts) - prevTs);
    if (delta > 0) {
      await sleep(Math.min(delta, MAX_INTER_EVENT_MS));
    }
    prevTs = Number(ev.ts);

    try {
      if (ev.type === 'click') {
        await dispatchPointer(wid, ev.x, ev.y, ev.button ?? 1, 'click');
      } else if (ev.type === 'key') {
        const k = mapDomKeyToXdotool(ev.key);
        if (!k) {
          console.warn(`[replay] skill=${skillId} skipping unmappable key: ${JSON.stringify(ev.key)}`);
          continue;
        }
        await dispatchKey(wid, k);
      } else if (ev.type === 'type') {
        await dispatchType(wid, ev.text);
      } else {
        console.warn(`[replay] skill=${skillId} unknown event type: ${ev.type}`);
        continue;
      }
      dispatched++;
    } catch (e) {
      console.error(`[replay] skill=${skillId} event #${dispatched} (${ev.type}) failed:`, e?.message || e);
      // Continue best-effort.
    }
  }
  console.log(`[replay] skill=${skillId} done: ${dispatched}/${events.length} events dispatched against wid=${wid}`);
  return { skillId, webappId: skill.webappId, eventsTotal: events.length, eventsDispatched: dispatched };
}
