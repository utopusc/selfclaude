// src/bytebot-tools.js
// Computer-use tools — schemas VERBATIM from Bytebot
// (https://github.com/bytebot-ai/bytebot, Apache 2.0).
//
// Handlers wire to Phase 2's input-dispatcher.js (chained xdotool windowactivate→click
// pattern that works on Chrome --app= windows) and Phase 4's screenshot.js.
//
// wid resolution: every tool auto-resolves to the single active WebApp (the only
// Chrome window streamed inside the container). For multi-WebApp scenarios in the
// future we can add an optional `webappId` field; for hackathon the auto-resolver
// keeps the schema bytebot-verbatim with no wrapper wid arg.

import { listWebApps, getWebApp } from './webapp-manager.js';
import { dispatchPointer, dispatchType, dispatchKey } from './input-dispatcher.js';
import { screenshotWebapp } from './screenshot.js';

// ─── shared schemas (verbatim) ─────────────────────────────────────────
const coordinateSchema = {
  type: 'object',
  properties: {
    x: { type: 'number', description: 'The x-coordinate' },
    y: { type: 'number', description: 'The y-coordinate' },
  },
  required: ['x', 'y'],
};

const buttonSchema = {
  type: 'string',
  enum: ['left', 'right', 'middle'],
  description: 'The mouse button',
};

// ─── tool definitions (verbatim from bytebot) ──────────────────────────
export const BYTEBOT_TOOLS = [
  {
    name: 'computer_screenshot',
    description: 'Captures a screenshot of the current WebApp window at 1280x720. Use this to SEE before acting.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'computer_click_mouse',
    description: 'Performs a mouse click at the specified coordinates. Uses chained xdotool windowactivate→click pattern that works on Chrome --app= windows.',
    input_schema: {
      type: 'object',
      properties: {
        coordinates: { ...coordinateSchema, description: 'Click coordinates in canvas space (1280x720, origin top-left)' },
        button: buttonSchema,
        clickCount: { type: 'integer', description: 'Number of clicks (e.g. 2 for double-click)', default: 1 },
      },
      required: ['coordinates', 'button'],
    },
  },
  {
    name: 'computer_scroll',
    description: 'Scrolls the mouse wheel at the given coordinates.',
    input_schema: {
      type: 'object',
      properties: {
        coordinates: { ...coordinateSchema, description: 'Coordinates where the scroll should occur' },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Scroll direction' },
        scrollCount: { type: 'integer', description: 'Number of scroll steps', default: 3 },
      },
      required: ['coordinates', 'direction'],
    },
  },
  {
    name: 'computer_type_text',
    description: 'Types a string of text character by character into the focused element. Click first to focus an input.',
    input_schema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The text string to type' },
      },
      required: ['text'],
    },
  },
  {
    name: 'computer_type_keys',
    description: 'Types a sequence of keys / hotkey chord (e.g. ["Return"], ["ctrl", "a"], ["ctrl", "l"]). Use xdotool keysym names.',
    input_schema: {
      type: 'object',
      properties: {
        keys: { type: 'array', items: { type: 'string' }, description: 'Array of key names. For chords pass them as one xdotool combo string in a single-element array, e.g. ["ctrl+a"].' },
      },
      required: ['keys'],
    },
  },
  {
    name: 'computer_wait',
    description: 'Pauses execution for a specified duration in milliseconds. Useful between actions to let UI settle.',
    input_schema: {
      type: 'object',
      properties: {
        duration: { type: 'integer', description: 'Wait duration in ms (e.g. 500, 1000)' },
      },
      required: ['duration'],
    },
  },
];

// ─── helpers ───────────────────────────────────────────────────────────

/**
 * Resolve target wid: use the single active WebApp. If 0 or >1 WebApps are
 * online, throw — caller (LLM) needs to add_webapp or specify which one.
 */
function resolveActiveWid() {
  const apps = listWebApps().filter((a) => a.state === 'online');
  if (apps.length === 0) {
    const e = new Error('no_active_webapp: open a WebApp first via list_webapps + add_webapp');
    e.code = 'no_active_webapp';
    throw e;
  }
  if (apps.length > 1) {
    const e = new Error(`multiple_webapps_active (${apps.length}): cannot auto-resolve target. Hackathon limit — close all but one.`);
    e.code = 'multiple_active';
    throw e;
  }
  return { wid: apps[0].wid, webappId: apps[0].webappId };
}

function bytebotButtonToXdotool(b) {
  // xdotool: 1=left, 2=middle, 3=right
  if (b === 'left') return 1;
  if (b === 'middle') return 2;
  if (b === 'right') return 3;
  return 1;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── dispatcher ────────────────────────────────────────────────────────
export async function executeBytebotTool(name, input) {
  if (name === 'computer_wait') {
    const ms = Math.max(0, Math.min(10_000, Number(input?.duration ?? 500)));
    await sleep(ms);
    return { ok: true, result: { waited: ms } };
  }

  if (name === 'computer_screenshot') {
    const { webappId } = resolveActiveWid();
    const shot = await screenshotWebapp(webappId);
    return { ok: true, result: shot, isImage: true };
  }

  if (name === 'computer_click_mouse') {
    const { wid } = resolveActiveWid();
    const c = input.coordinates ?? {};
    const button = bytebotButtonToXdotool(input.button ?? 'left');
    const count = Math.max(1, Math.min(3, input.clickCount ?? 1));
    for (let i = 0; i < count; i++) {
      await dispatchPointer(wid, c.x, c.y, button, 'click');
      if (count > 1 && i < count - 1) await sleep(80);
    }
    return { ok: true, result: { clicked: { x: c.x, y: c.y, button: input.button ?? 'left', count } } };
  }

  if (name === 'computer_scroll') {
    const { wid } = resolveActiveWid();
    const c = input.coordinates ?? {};
    const dir = input.direction ?? 'down';
    const count = Math.max(1, Math.min(20, input.scrollCount ?? 3));
    // xdotool scroll: button 4=up, 5=down, 6=left, 7=right
    const btn = dir === 'up' ? 4 : dir === 'down' ? 5 : dir === 'left' ? 6 : 7;
    for (let i = 0; i < count; i++) {
      await dispatchPointer(wid, c.x, c.y, btn, 'click');
    }
    return { ok: true, result: { scrolled: dir, steps: count } };
  }

  if (name === 'computer_type_text') {
    const { wid } = resolveActiveWid();
    await dispatchType(wid, String(input.text ?? ''));
    return { ok: true, result: { typed: String(input.text ?? '').length + ' chars' } };
  }

  if (name === 'computer_type_keys') {
    const { wid } = resolveActiveWid();
    const keys = Array.isArray(input.keys) ? input.keys : [];
    for (const k of keys) {
      await dispatchKey(wid, String(k), 'key');
    }
    return { ok: true, result: { keys: keys } };
  }

  return { ok: false, error: `unknown bytebot tool: ${name}` };
}

export const BYTEBOT_TOOL_NAMES = BYTEBOT_TOOLS.map((t) => t.name);
