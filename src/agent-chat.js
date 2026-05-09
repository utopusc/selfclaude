// src/agent-chat.js
// Anthropic SDK Messages-API streaming chat with a 4-tool toolbox the agent
// can use to drive the user's WebApps.
//
// Implements:
//   - CHAT-01 — API key held in a module-level variable (NOT persisted).
//   - CHAT-02 — User text goes into Anthropic Messages API.
//   - CHAT-03 — Token-by-token streaming via client.messages.stream() text events.
//   - CHAT-04 — System prompt advertises list_webapps, list_skills, replay_skill, screenshot.
//   - CHAT-05 + REPLAY-04 — replay_skill tool dispatches to src/replay.js → same code
//     path as the manual UI Replay button.
//
// Single-user assumption: one global conversationHistory + one currentApiKey.
import Anthropic from '@anthropic-ai/sdk';
import { listWebApps } from './webapp-manager.js';
import { listSkillsByWebapp, getSkill } from './skills-store.js';
import { replaySkill } from './replay.js';
import { BYTEBOT_TOOLS, BYTEBOT_TOOL_NAMES, executeBytebotTool } from './bytebot-tools.js';

let currentApiKey = null;
let currentAuthMode = null; // 'apiKey' | 'oauth' | null
const conversationHistory = []; // single-user global

export function setApiKey(key) {
  if (typeof key !== 'string' || !key.startsWith('sk-ant-')) {
    const e = new Error('invalid_key: must start with sk-ant-');
    e.code = 'invalid_key';
    throw e;
  }
  currentApiKey = key;
  // sk-ant-oat... = OAuth subscription token (Claude Pro/Max)
  // sk-ant-api... = regular API key
  currentAuthMode = key.startsWith('sk-ant-oat') ? 'oauth' : 'apiKey';
}
export function getApiKey() { return currentApiKey; }
export function hasApiKey() { return !!currentApiKey; }
export function getAuthMode() { return currentAuthMode; }
export function resetConversation() { conversationHistory.length = 0; }

const SYSTEM_PROMPT = `You are Liv, an AI assistant inside a self-hosted Docker container that streams Chrome WebApps via VNC at a fixed 1280x720 viewport.

You have computer-use control over the active WebApp via Bytebot-style tools:
- computer_screenshot — capture a PNG of the WebApp (use this FIRST, every turn, to SEE)
- computer_click_mouse — click at {coordinates: {x, y}}, button "left"|"right"|"middle"
- computer_type_text — type a string into the focused element
- computer_type_keys — press a key or chord, e.g. ["Return"], ["ctrl+a"], ["Escape"]
- computer_scroll — scroll wheel at {coordinates}, direction "up"|"down"|"left"|"right"
- computer_wait — pause N ms (use ~500ms after a click before next screenshot)

Plus app-specific tools:
- list_webapps — discover open WebApps (their id, url, state)
- list_skills — list all teaching-mode skills the user saved
- get_skill(skillId) — fetch a skill's recorded action_log (clicks + step notes)
- replay_skill(skillId) — DUMB replay: send the recorded events verbatim via xdotool (for exact-repeat tasks)
- web_fetch(url) — pure HTTP GET for lookups/research (Wikipedia, docs, JSON APIs). MUCH cheaper than opening a streamed WebApp + screenshotting. Use this for "what is the population of X", "fetch this JSON endpoint", "summarize this article". Only fall back to computer-use tools when the page needs JS/login/interaction.

DUMB vs SMART replay — pick the right one:
- If user says "replay X" or the screen state is identical to when the skill was recorded → use replay_skill (fast, deterministic).
- If user says "run X on the next row", "apply X but for <new value>", or anything that requires adapting to current screen state → use get_skill to read the recorded clicks + step notes (free-text instructions like "type the US president's name here"), then USE COMPUTER-USE TOOLS YOURSELF: take a screenshot, find the right coordinates by vision, click and type. Notes from the user are your turn-by-turn guidance.

Example smart replay flow:
1. user: "Apply 'fill-presidents' skill to add 5 more rows"
2. you: list_skills → find skill id
3. you: get_skill(id) → see clicks at (296,239) note "type first name" → click at (450,239) note "type last name"
4. you: computer_screenshot → see current sheet state, find next empty row
5. you: computer_click_mouse on the new row's first-name cell → computer_type_text "Adams" → click last-name cell → computer_type_text "John Adams" → repeat

Workflow rule: screenshot → reason about visible state → act → wait briefly → screenshot to verify.
Coordinates are in canvas pixel space, origin top-left, valid range 0..1280 × 0..720.
The active WebApp is auto-resolved (single-WebApp container). If no WebApp is open, ask the user to add one.

Be concise. The user watches the streamed Chrome window and verifies your actions visually. Keep replies under 4 short sentences unless asked for detail.`;

const TOOLS = [
  {
    name: 'list_webapps',
    description: 'List the currently active Chrome WebApps streamed inside the container. Returns id, url, state.',
    input_schema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'web_fetch',
    description: 'Fetch a URL via HTTP GET and return the response body as text. Use this for QUICK research / lookups (Wikipedia, docs, JSON APIs) instead of opening a streamed WebApp + computer_screenshot. Returns up to 50KB. HTML is stripped to text. JSON is returned as-is. Times out after 10s.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http(s) URL to GET.' },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_skills',
    description: 'List saved skills (recorded action logs) for a given WebApp, or all skills across all WebApps if no webappId is given.',
    input_schema: {
      type: 'object',
      properties: {
        webappId: {
          type: 'string',
          description: 'WebApp id from list_webapps. Optional — omit to list everything.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'replay_skill',
    description: 'DUMB replay: dispatch a skill\'s recorded events verbatim via xdotool. Fast, deterministic, but does NOT adapt to screen changes. Use only when the screen is identical to recording time.',
    input_schema: {
      type: 'object',
      properties: {
        skillId: { type: 'string', description: 'Skill id from list_skills.' },
      },
      required: ['skillId'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_skill',
    description: 'Fetch a skill\'s recorded action_log (clicks, keys, and free-text step notes the user added during teach mode). Use this when you need to ADAPT a skill to a new screen state instead of replaying it verbatim — read the notes, then use computer-use tools yourself.',
    input_schema: {
      type: 'object',
      properties: {
        skillId: { type: 'string', description: 'Skill id from list_skills.' },
      },
      required: ['skillId'],
      additionalProperties: false,
    },
  },
  ...BYTEBOT_TOOLS,
];

async function executeTool(name, input) {
  try {
    if (name === 'list_webapps') {
      return { ok: true, result: listWebApps() };
    }
    if (name === 'list_skills') {
      if (input && input.webappId) {
        return { ok: true, result: listSkillsByWebapp(input.webappId) };
      }
      const all = listWebApps().flatMap((w) =>
        listSkillsByWebapp(w.webappId).map((s) => ({ ...s, webappUrl: w.url }))
      );
      return { ok: true, result: all };
    }
    if (name === 'replay_skill') {
      const r = await replaySkill(input.skillId);
      return { ok: true, result: r };
    }
    if (name === 'get_skill') {
      const s = getSkill(input.skillId);
      if (!s) return { ok: false, error: `skill_not_found: ${input.skillId}` };
      return { ok: true, result: { id: s.id, name: s.name, webappId: s.webappId, action_log: s.actionLog } };
    }
    if (name === 'web_fetch') {
      return await executeWebFetch(input);
    }
    if (BYTEBOT_TOOL_NAMES.includes(name)) {
      return await executeBytebotTool(name, input);
    }
    return { ok: false, error: `unknown tool: ${name}` };
  } catch (e) {
    return { ok: false, error: String(e?.message || e), code: e?.code };
  }
}

// ---------- Web fetch (lightweight research helper) ----------
// Browser-free fetch so the agent can look up info / docs / Wikipedia / JSON
// APIs without spinning up a streamed Chrome window. Returns up to ~50KB of
// text; HTML is stripped to plain text via a simple regex.
async function executeWebFetch({ url }) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    return { ok: false, error: 'web_fetch: url must start with http:// or https://' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const r = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'selfclaude/1.0 (+https://example.com)',
        'Accept': 'text/html,application/json,*/*;q=0.8',
      },
    });
    const ctype = r.headers.get('content-type') || '';
    let body = await r.text();
    if (body.length > 50_000) body = body.slice(0, 50_000) + '\n…[truncated at 50KB]';
    let cleaned = body;
    if (/text\/html/i.test(ctype) && !/application\/json/i.test(ctype)) {
      // Strip <script> / <style> blocks first, then all tags.
      cleaned = body
        .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    }
    return {
      ok: true,
      result: {
        url: r.url,             // final URL after redirects
        status: r.status,
        contentType: ctype,
        bytes: cleaned.length,
        text: cleaned,
      },
    };
  } catch (e) {
    if (e?.name === 'AbortError') return { ok: false, error: 'web_fetch: timed out after 10s' };
    return { ok: false, error: `web_fetch: ${e?.message || e}` };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * streamChat({ userText, onEvent }) — runs one user-turn through the agent,
 * including the inner tool-call loop. Returns when the assistant produces a
 * final response (stop_reason !== 'tool_use') or after the safety cap is hit.
 *
 * onEvent(eventObj) is called with one of:
 *   {type:'agent_thinking', start:true|false}
 *   {type:'text_delta', text:string}
 *   {type:'tool_use', id, name, input}
 *   {type:'tool_result', tool_use_id, name, ok, summary}
 *   {type:'message_end', stopReason}
 *   {type:'error', message}
 */
export async function streamChat({ userText, onEvent }) {
  if (!currentApiKey) {
    onEvent({ type: 'error', message: 'No API key — paste one in the header first.' });
    return;
  }
  // Dual-mode: OAuth subscription tokens (sk-ant-oat...) need authToken + beta header.
  // Regular API keys (sk-ant-api...) use apiKey field as before.
  const client = currentAuthMode === 'oauth'
    ? new Anthropic({
        authToken: currentApiKey,
        defaultHeaders: { 'anthropic-beta': 'oauth-2025-04-20' },
      })
    : new Anthropic({ apiKey: currentApiKey });
  conversationHistory.push({ role: 'user', content: userText });

  // No artificial loop cap — computer-use sessions can legitimately span 50-100
  // tool calls (iterate over rows in a sheet, navigate multi-step forms, etc.).
  // The Anthropic SDK already protects against budget runaway via max_tokens
  // and the user can stop the WS at any time.
  while (true) {
    onEvent({ type: 'agent_thinking', start: true });

    let assistantBlocks = [];
    let stopReason = null;
    try {
      const stream = client.messages.stream({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1024,
        system: SYSTEM_PROMPT,
        tools: TOOLS,
        messages: conversationHistory,
      });

      stream.on('text', (delta) => {
        onEvent({ type: 'agent_thinking', start: false });
        onEvent({ type: 'text_delta', text: delta });
      });

      const final = await stream.finalMessage();
      assistantBlocks = final.content;
      stopReason = final.stop_reason;
    } catch (e) {
      onEvent({ type: 'agent_thinking', start: false });
      onEvent({ type: 'error', message: String(e?.message || e) });
      return;
    }

    onEvent({ type: 'agent_thinking', start: false });

    // Append assistant turn (preserve full content array so tool_use blocks
    // stay aligned with their tool_result references in the next turn).
    conversationHistory.push({ role: 'assistant', content: assistantBlocks });

    const toolUses = assistantBlocks.filter((b) => b.type === 'tool_use');
    if (toolUses.length === 0 || stopReason !== 'tool_use') {
      onEvent({ type: 'message_end', stopReason });
      return;
    }

    // Execute each tool call, collect tool_result blocks for the next turn.
    const toolResultBlocks = [];
    for (const tu of toolUses) {
      onEvent({ type: 'tool_use', id: tu.id, name: tu.name, input: tu.input });
      const r = await executeTool(tu.name, tu.input);
      let content;
      let summary;
      if (r.ok) {
        if (r.isImage && r.result?.base64) {
          content = [
            { type: 'text', text: `Screenshot captured (${r.result.bytes} bytes).` },
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: r.result.mimeType,
                data: r.result.base64,
              },
            },
          ];
          summary = `image ${r.result.bytes}B`;
        } else {
          content = JSON.stringify(r.result).slice(0, 8000);
          summary = (typeof r.result === 'object') ? 'ok' : String(r.result);
        }
      } else {
        content = `Error: ${r.error}`;
        summary = `error: ${r.error}`;
      }
      toolResultBlocks.push({
        type: 'tool_result',
        tool_use_id: tu.id,
        content,
        is_error: !r.ok,
      });
      onEvent({
        type: 'tool_result',
        tool_use_id: tu.id,
        name: tu.name,
        ok: r.ok,
        summary,
      });
    }
    conversationHistory.push({ role: 'user', content: toolResultBlocks });
  }
  // unreachable — while(true) loop only exits via return inside.
}
