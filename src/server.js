// Phase 1 skeleton extended in Phase 2 Plan 02-01:
//   - keeps GET /, GET /index.html, GET /health intact (Phase 1 contract).
//   - generalizes static-file serving from UI_DIR (path-traversal guarded).
//   - mounts POST /api/webapps, GET /api/webapps, DELETE /api/webapps/:id.
//   - mounts WS upgrade handler at /ws/stream/:streamId → attachVncBridge.
// Phase 4 Plan 04-01 extension:
//   - mounts POST/GET /api/key (in-memory only — CHAT-01).
//   - mounts WS /ws/agent (chat with Anthropic-backed agent — CHAT-02..05).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import * as fs from 'node:fs';
import { extname } from 'node:path';
import { WebSocketServer } from 'ws';
import { addWebApp, closeWebApp, listWebApps } from './webapp-manager.js';
import { getVncSession } from './stream-manager.js';
import { attachVncBridge } from './vnc-bridge.js';
import { createSkill, listSkillsByWebapp, getSkill, deleteSkill, init as initSkillsStore } from './skills-store.js';
import { replaySkill } from './replay.js';
import { setApiKey, hasApiKey, streamChat, getAuthMode } from './agent-chat.js';
import { startMcpServer } from './mcp-server.js';

const PORT = Number(process.env.PORT ?? 8080);
const HOST = process.env.HOST ?? '0.0.0.0';

// /ui inside the image (set by Dockerfile: COPY ui /ui).
// In dev (running directly on the host) we fall back to ./ui relative to the
// repo root so `npm start` works without docker.
const UI_DIR = existsSync('/ui') ? '/ui' : new URL('../ui/', import.meta.url).pathname;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'text/javascript; charset=utf-8',
  '.mjs':  'text/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif':  'image/gif',
  '.json': 'application/json; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2':'font/woff2',
  '.txt':  'text/plain; charset=utf-8',
};

function logLine(req, status, ms) {
  // One-line access log on stdout — dumb-init forwards it to docker logs.
  console.log(`${new Date().toISOString()} ${req.method} ${req.url} ${status} ${ms}ms`);
}

async function serveStatic(filePath, res) {
  const body = await readFile(filePath);
  res.writeHead(200, { 'content-type': MIME[extname(filePath)] ?? 'application/octet-stream' });
  res.end(body);
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}'));
      } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

// Warm the skills DB at boot so a fresh container can be smoked without first
// hitting an endpoint. init() is idempotent — first call creates the file +
// schema, subsequent calls are a no-op.
try { initSkillsStore(); console.log('[skills] db ready'); } catch (e) { console.error('[skills] init failed', e); }

const server = createServer(async (req, res) => {
  const start = Date.now();
  try {
    // --- health (Phase 1) ---
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'ok', phase: 4, ts: new Date().toISOString() }));
      return logLine(req, 200, Date.now() - start);
    }

    // --- POST /api/webapps {url} ---
    if (req.method === 'POST' && req.url === '/api/webapps') {
      try {
        const body = await readJsonBody(req);
        const result = await addWebApp(body.url);
        sendJson(res, 200, result);
        return logLine(req, 200, Date.now() - start);
      } catch (e) {
        const code = e?.code;
        if (code === 'invalid_url') {
          sendJson(res, 400, { error: 'invalid_url', message: 'URL must start with http:// or https://' });
          return logLine(req, 400, Date.now() - start);
        }
        if (code === 'window_timeout') {
          sendJson(res, 504, { error: 'window_timeout', message: 'Chrome did not produce a window within 5 seconds' });
          return logLine(req, 504, Date.now() - start);
        }
        console.error('addWebApp failed', e);
        sendJson(res, 500, { error: 'spawn_failed', message: String(e?.message || e) });
        return logLine(req, 500, Date.now() - start);
      }
    }

    // --- GET /api/webapps ---
    if (req.method === 'GET' && req.url === '/api/webapps') {
      sendJson(res, 200, listWebApps());
      return logLine(req, 200, Date.now() - start);
    }

    // --- DELETE /api/webapps/:id ---
    if (req.method === 'DELETE' && req.url?.startsWith('/api/webapps/')) {
      const id = req.url.slice('/api/webapps/'.length);
      if (!id || id.includes('/')) {
        sendJson(res, 400, { error: 'bad_id' });
        return logLine(req, 400, Date.now() - start);
      }
      const ok = closeWebApp(id);
      if (!ok) {
        sendJson(res, 404, { error: 'not_found' });
        return logLine(req, 404, Date.now() - start);
      }
      sendJson(res, 200, { webappId: id, state: 'closed' });
      return logLine(req, 200, Date.now() - start);
    }

    // --- POST /api/skills {webappId, name, actionLog} ---
    if (req.method === 'POST' && req.url === '/api/skills') {
      try {
        const body = await readJsonBody(req);
        const result = createSkill({
          webappId: body.webappId,
          name: body.name,
          actionLog: body.actionLog,
        });
        sendJson(res, 201, result);
        return logLine(req, 201, Date.now() - start);
      } catch (e) {
        const code = e?.code;
        if (code === 'invalid_request' || code === 'invalid_name' || code === 'invalid_action_log') {
          sendJson(res, 400, { error: code, message: String(e.message || e) });
          return logLine(req, 400, Date.now() - start);
        }
        if (code === 'duplicate_name') {
          sendJson(res, 409, { error: 'duplicate_name', message: String(e.message || e) });
          return logLine(req, 409, Date.now() - start);
        }
        console.error('createSkill failed', e);
        sendJson(res, 500, { error: 'create_failed', message: String(e?.message || e) });
        return logLine(req, 500, Date.now() - start);
      }
    }

    // --- GET /api/skills?webappId=:id ---
    if (req.method === 'GET' && req.url?.startsWith('/api/skills') && !req.url.startsWith('/api/skills/')) {
      const u = new URL(req.url, 'http://localhost');
      const wid = u.searchParams.get('webappId');
      if (!wid) {
        sendJson(res, 400, { error: 'missing_webappId' });
        return logLine(req, 400, Date.now() - start);
      }
      sendJson(res, 200, listSkillsByWebapp(wid));
      return logLine(req, 200, Date.now() - start);
    }

    // --- POST /api/skills/:id/replay (MUST come BEFORE the bare /:id GET/DELETE branches) ---
    if (req.method === 'POST' && /^\/api\/skills\/[^/]+\/replay$/.test(req.url || '')) {
      const id = req.url.split('/')[3];
      try {
        // Synchronously validate skill + webapp before responding 202 so most error
        // states surface immediately. The actual dispatch loop runs after we
        // respond — replays may take 30+ seconds and shouldn't hold the HTTP
        // request open. Async errors are logged to stdout (visible in docker logs).
        const skill = getSkill(id);
        if (!skill) { sendJson(res, 404, { error: 'not_found' }); return logLine(req, 404, Date.now() - start); }
        const promise = replaySkill(id);
        promise.catch((e) => console.error(`[replay] background failure for ${id}:`, e?.message || e));
        sendJson(res, 202, { skillId: id, state: 'replaying' });
        return logLine(req, 202, Date.now() - start);
      } catch (e) {
        const code = e?.code;
        if (code === 'not_found') { sendJson(res, 404, { error: 'not_found' }); return logLine(req, 404, Date.now() - start); }
        if (code === 'webapp_not_running' || code === 'webapp_offline') {
          sendJson(res, 409, { error: code, message: String(e.message || e) });
          return logLine(req, 409, Date.now() - start);
        }
        console.error('replaySkill failed (sync)', e);
        sendJson(res, 500, { error: 'replay_failed', message: String(e?.message || e) });
        return logLine(req, 500, Date.now() - start);
      }
    }

    // --- GET /api/skills/:id ---
    if (req.method === 'GET' && /^\/api\/skills\/[^/]+$/.test(req.url || '')) {
      const id = req.url.split('/')[3];
      const skill = getSkill(id);
      if (!skill) { sendJson(res, 404, { error: 'not_found' }); return logLine(req, 404, Date.now() - start); }
      sendJson(res, 200, skill);
      return logLine(req, 200, Date.now() - start);
    }

    // --- DELETE /api/skills/:id ---
    if (req.method === 'DELETE' && /^\/api\/skills\/[^/]+$/.test(req.url || '')) {
      const id = req.url.split('/')[3];
      const ok = deleteSkill(id);
      if (!ok) { sendJson(res, 404, { error: 'not_found' }); return logLine(req, 404, Date.now() - start); }
      sendJson(res, 200, { skillId: id, state: 'deleted' });
      return logLine(req, 200, Date.now() - start);
    }

    // --- POST /api/key {key} — held in memory only (CHAT-01) ---
    if (req.method === 'POST' && req.url === '/api/key') {
      try {
        const body = await readJsonBody(req);
        setApiKey(body.key);
        sendJson(res, 200, { ok: true });
        return logLine(req, 200, Date.now() - start);
      } catch (e) {
        if (e?.code === 'invalid_key') {
          sendJson(res, 400, { error: 'invalid_key', message: 'Key must start with sk-ant-' });
          return logLine(req, 400, Date.now() - start);
        }
        sendJson(res, 400, { error: 'bad_request', message: String(e?.message || e) });
        return logLine(req, 400, Date.now() - start);
      }
    }

    // --- GET /api/key — has-key flag (never returns the key itself) ---
    if (req.method === 'GET' && req.url === '/api/key') {
      sendJson(res, 200, { hasKey: hasApiKey(), mode: getAuthMode() });
      return logLine(req, 200, Date.now() - start);
    }

    // --- Static UI files (any GET that isn't /api/* or /ws/*) ---
    if (req.method === 'GET' && req.url && !req.url.startsWith('/api/') && !req.url.startsWith('/ws/')) {
      const safe = req.url.split('?')[0];
      if (safe.includes('..')) {
        res.writeHead(400);
        res.end('bad path');
        return logLine(req, 400, Date.now() - start);
      }
      const filePath = `${UI_DIR}${safe === '/' ? '/index.html' : safe}`;
      try {
        await serveStatic(filePath, res);
        return logLine(req, 200, Date.now() - start);
      } catch (e) {
        if (e && e.code === 'ENOENT') {
          // fall through to 404 below
        } else {
          throw e;
        }
      }
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    logLine(req, 404, Date.now() - start);
  } catch (err) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Internal Server Error');
    console.error('server error', err);
    logLine(req, 500, Date.now() - start);
  }
});

// --- WebSocket upgrade dispatch ---
//   /ws/stream/:streamId → x11vnc rfbPort byte pipe (Phase 2)
//   /ws/agent            → Anthropic-backed chat (Phase 4)
const wss = new WebSocketServer({ noServer: true });
const wssAgent = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const url = req.url || '';

  if (url === '/ws/agent') {
    wssAgent.handleUpgrade(req, socket, head, (ws) => {
      console.log('[ws] /ws/agent connected');
      ws.on('message', async (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString('utf-8'));
        } catch {
          try { ws.send(JSON.stringify({ type: 'error', message: 'invalid json' })); } catch { /* noop */ }
          return;
        }
        if (msg.type !== 'user_message' || typeof msg.text !== 'string' || !msg.text.trim()) {
          try { ws.send(JSON.stringify({ type: 'error', message: 'expected {type:"user_message", text}' })); } catch { /* noop */ }
          return;
        }
        try {
          await streamChat({
            userText: msg.text,
            onEvent: (ev) => {
              try { ws.send(JSON.stringify(ev)); } catch { /* socket may be closed */ }
            },
          });
        } catch (e) {
          try { ws.send(JSON.stringify({ type: 'error', message: String(e?.message || e) })); } catch { /* noop */ }
        }
      });
      ws.on('close', () => console.log('[ws] /ws/agent disconnected'));
    });
    return;
  }

  const m = url.match(/^\/ws\/stream\/([0-9a-fA-F-]{8,36})$/);
  if (!m) {
    socket.destroy();
    return;
  }
  const streamId = m[1];
  const session = getVncSession(streamId);
  if (!session) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    console.log(`[ws] /ws/stream/${streamId} → 127.0.0.1:${session.rfbPort}`);
    attachVncBridge(ws, {
      host: '127.0.0.1',
      port: session.rfbPort,
      logger: {
        info: (...a) => console.log('[bridge]', ...a),
        warn: (...a) => console.warn('[bridge]', ...a),
        error: (...a) => console.error('[bridge]', ...a),
        verbose: () => {},
      },
    });
  });
});

server.listen(PORT, HOST, () => {
  console.log(`selfclaude server listening on http://${HOST}:${PORT}`);
  console.log(`UI dir: ${UI_DIR}`);
  console.log(`DISPLAY: ${process.env.DISPLAY ?? '(unset)'}`);
  // Auto-load Anthropic OAuth token from a mounted credentials file. The host
  // mounts ~/.claude/.credentials.json (Linux) or an extracted keychain dump
  // (macOS). On Linux the file is the standard claude-code shape; on macOS the
  // user runs `security find-generic-password -s "Claude Code-credentials" -w`
  // and saves the JSON to a path then volume-mounts it. Either way:
  //   { claudeAiOauth: { accessToken, refreshToken, expiresAt, ... } }
  try {
    const path = '/root/.claude/.credentials.json';
    if (fs.existsSync(path)) {
      const raw = fs.readFileSync(path, 'utf-8');
      const json = JSON.parse(raw);
      const token = json?.claudeAiOauth?.accessToken;
      if (typeof token === 'string' && token.startsWith('sk-ant-')) {
        setApiKey(token);
        console.log('[auth] auto-loaded Claude subscription token from /root/.claude/.credentials.json');
      } else {
        console.log('[auth] /root/.claude/.credentials.json present but no claudeAiOauth.accessToken');
      }
    }
  } catch (e) {
    console.log('[auth] failed to auto-load credentials:', e?.message || e);
  }
});

// --- Phase 5: MCP HTTP server on a separate port (default 8090) ---
try {
  startMcpServer({
    port: Number(process.env.MCP_PORT ?? 8090),
    host: HOST,
  });
} catch (e) {
  console.error('[mcp] failed to start (continuing without MCP):', e?.message || e);
}

// Clean shutdown — dumb-init sends SIGTERM, we close the socket and exit 0.
function shutdown(sig) {
  console.log(`received ${sig}, closing`);
  try { wss.close(); } catch { /* noop */ }
  try { wssAgent.close(); } catch { /* noop */ }
  server.close(() => process.exit(0));
  // Hard-stop after 5s in case a stuck connection blocks close.
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));
