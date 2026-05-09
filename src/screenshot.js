// src/screenshot.js
// PNG screenshot of a streamed WebApp window via `maim -i 0x<wid>`.
// Used by:
//   - agent-chat.js (the `screenshot` tool exposed to the chat agent)
//   - Phase 5 will also wire this to the MCP `screenshot` tool, sharing the
//     same backend handler so we don't duplicate logic.
//
// Returns base64-encoded PNG. The wid stored on a WebApp record (set by
// webapp-manager.js from wmctrl) is a DECIMAL number; maim/xdotool accept
// either decimal or hex but x11 idiomatic is hex (0x...) so we convert.
import { spawn } from 'node:child_process';
import { getWebApp } from './webapp-manager.js';

export async function screenshotWebapp(webappId) {
  const wa = getWebApp(webappId);
  if (!wa) {
    const e = new Error(`webapp_not_found: ${webappId}`); e.code = 'not_found'; throw e;
  }
  if (wa.state !== 'online') {
    const e = new Error(`webapp_offline: ${webappId}`); e.code = 'webapp_offline'; throw e;
  }
  const widDec = Number(wa.wid);
  if (!Number.isFinite(widDec) || widDec <= 0) {
    const e = new Error(`bad_wid: ${wa.wid}`); e.code = 'bad_wid'; throw e;
  }
  // maim -i expects DECIMAL wid (hex 0x... is parsed as 0 → BadWindow error)
  return new Promise((resolve, reject) => {
    const proc = spawn('maim', ['-i', String(widDec)], {
      env: { ...process.env, DISPLAY: process.env.DISPLAY ?? ':99' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks = [];
    const errChunks = [];
    proc.stdout.on('data', (c) => chunks.push(c));
    proc.stderr.on('data', (c) => errChunks.push(c));
    proc.on('error', (e) => reject(e));
    proc.on('close', (code) => {
      if (code !== 0) {
        const tail = Buffer.concat(errChunks).toString('utf-8').trim().slice(-200);
        const e = new Error(`screenshot_failed (maim exit=${code}): ${tail}`);
        e.code = 'screenshot_failed';
        reject(e);
        return;
      }
      const buf = Buffer.concat(chunks);
      resolve({
        base64: buf.toString('base64'),
        mimeType: 'image/png',
        bytes: buf.length,
      });
    });
  });
}
