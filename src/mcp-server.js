// src/mcp-server.js
// Phase 5 — Streamable HTTP MCP server.
//
// Exposes the same 5 backend operations the UI/agent already use, wrapped in
// the Model Context Protocol so external Claude Code or Claude Desktop on the
// host can drive the container via:
//   claude mcp add selfclaude --transport http http://localhost:8090/mcp
//
// Implements:
//   - MCP-01 — Streamable HTTP endpoint at :8090/mcp (separate listener from main UI :8080).
//   - MCP-02 — Exactly 5 tools: add_webapp, list_webapps, list_skills, replay_skill, screenshot.
//   - MCP-03 — claude mcp add over HTTP transport works (smoke covers tools/list).
//   - MCP-04 — Each tool dispatches to the same backend module the UI/agent path uses
//              (webapp-manager, skills-store, replay, screenshot) — no logic duplication.
//   - MCP-05 — screenshot returns base64 PNG content via the MCP image content type.
//
// Stateless transport: a fresh McpServer + StreamableHTTPServerTransport pair per
// request, mirroring the SDK's `simpleStatelessStreamableHttp.js` example. No
// session validation, no auth — localhost-only by design (hackathon).
import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as z from 'zod/v4';

import { addWebApp, listWebApps } from './webapp-manager.js';
import { listSkillsByWebapp } from './skills-store.js';
import { replaySkill } from './replay.js';
import { screenshotWebapp } from './screenshot.js';

function jsonText(obj) {
  return { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] };
}

function errorResult(msg) {
  return { content: [{ type: 'text', text: `Error: ${msg}` }], isError: true };
}

function buildMcpServer() {
  const server = new McpServer({
    name: 'selfclaude',
    version: '1.0.0',
  });

  // 1. add_webapp(url) — open a new streamed Chrome WebApp
  server.registerTool(
    'add_webapp',
    {
      description:
        'Open a website in a new streamed Chrome WebApp inside the container. Returns the new webappId, streamId, and wid so the caller can list_skills or screenshot it.',
      inputSchema: {
        url: z.string().describe('http(s) URL to open as a Chrome --app= window'),
      },
    },
    async ({ url }) => {
      try {
        const r = await addWebApp(url);
        return jsonText({
          webappId: r.webappId,
          streamId: r.streamId,
          wid: r.wid,
          url: r.url,
          state: r.state,
        });
      } catch (e) {
        return errorResult(`${e?.code ?? 'add_webapp_failed'}: ${e?.message ?? e}`);
      }
    },
  );

  // 2. list_webapps() — currently active WebApps
  server.registerTool(
    'list_webapps',
    {
      description:
        'List the currently active Chrome WebApps streamed inside the container. Returns id, url, state and stream metadata.',
      inputSchema: {},
    },
    async () => {
      try {
        return jsonText(listWebApps());
      } catch (e) {
        return errorResult(String(e?.message ?? e));
      }
    },
  );

  // 3. list_skills(webappId?) — saved skills, optionally scoped
  server.registerTool(
    'list_skills',
    {
      description:
        'List saved skills (recorded action logs). Pass a webappId to scope, or omit to list all skills across all active WebApps.',
      inputSchema: {
        webappId: z
          .string()
          .optional()
          .describe('WebApp id from list_webapps. Optional — omit for everything.'),
      },
    },
    async ({ webappId }) => {
      try {
        if (webappId) {
          return jsonText(listSkillsByWebapp(webappId));
        }
        const all = listWebApps().flatMap((w) =>
          listSkillsByWebapp(w.webappId).map((s) => ({ ...s, webappUrl: w.url })),
        );
        return jsonText(all);
      } catch (e) {
        return errorResult(String(e?.message ?? e));
      }
    },
  );

  // 4. replay_skill(skillId) — same code path as the UI Replay button.
  server.registerTool(
    'replay_skill',
    {
      description:
        'Replay a previously taught skill against its target WebApp window. Same backend code path as the UI Replay button.',
      inputSchema: {
        skillId: z.string().describe('Skill id from list_skills'),
      },
    },
    async ({ skillId }) => {
      try {
        const r = await replaySkill(skillId);
        return jsonText(r);
      } catch (e) {
        return errorResult(`${e?.code ?? 'replay_failed'}: ${e?.message ?? e}`);
      }
    },
  );

  // 5. screenshot(webappId) — base64 PNG via MCP image content type.
  server.registerTool(
    'screenshot',
    {
      description:
        'Capture a PNG screenshot of a streamed WebApp window. Returns a base64-encoded image inline.',
      inputSchema: {
        webappId: z.string().describe('WebApp id from list_webapps'),
      },
    },
    async ({ webappId }) => {
      try {
        const shot = await screenshotWebapp(webappId);
        return {
          content: [
            { type: 'text', text: `Screenshot: ${shot.bytes} bytes (${shot.mimeType})` },
            { type: 'image', data: shot.base64, mimeType: shot.mimeType },
          ],
        };
      } catch (e) {
        return errorResult(`${e?.code ?? 'screenshot_failed'}: ${e?.message ?? e}`);
      }
    },
  );

  return server;
}

/**
 * Boot a plain node:http server on the given port that handles MCP traffic
 * at /mcp. Stateless: each POST builds a fresh McpServer + Transport pair.
 *
 * Returns the underlying http.Server so callers can pass it to a shutdown
 * routine if they want.
 */
export function startMcpServer({ port = 8090, host = '0.0.0.0' } = {}) {
  const httpServer = createServer(async (req, res) => {
    try {
      // POST /mcp — JSON-RPC payload (stateless: new server+transport per request)
      if (req.method === 'POST' && req.url === '/mcp') {
        const server = buildMcpServer();
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined, // stateless mode
        });
        res.on('close', () => {
          try { transport.close(); } catch { /* noop */ }
          try { server.close(); } catch { /* noop */ }
        });
        await server.connect(transport);
        await transport.handleRequest(req, res);
        return;
      }

      // GET /mcp — SSE not used in stateless mode; return 405.
      if (req.method === 'GET' && req.url === '/mcp') {
        res.writeHead(405, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Method not allowed.' },
          id: null,
        }));
        return;
      }

      // DELETE /mcp — session deletion not supported in stateless mode.
      if (req.method === 'DELETE' && req.url === '/mcp') {
        res.writeHead(405, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Method not allowed.' },
          id: null,
        }));
        return;
      }

      // Anything else — 404.
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not Found');
    } catch (e) {
      console.error('[mcp] handler error', e);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        }));
      }
    }
  });

  httpServer.listen(port, host, () => {
    console.log(`[mcp] listening on http://${host}:${port}/mcp`);
  });

  return httpServer;
}
