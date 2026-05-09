// ui/agent-client.js
// WebSocket client for the chat agent (/ws/agent). Connects lazily on first
// sendMessage() call. Auto-reopens on close — if the socket is gone when the
// next message is sent, ensureOpen() will dial fresh.
//
// Emits events via callbacks set with setHandlers({...}):
//   onThinking(start: bool)            — agent_thinking start/stop
//   onDelta(text: string)              — token deltas as the model streams
//   onToolUse({id, name, input})       — model emitted a tool_use block
//   onToolResult({tool_use_id, name, ok, summary})
//   onEnd(stopReason: string)          — message end
//   onError(message: string)
let ws = null;
let handlers = null;
let connecting = null;

function wsUrl() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws/agent`;
}

function ensureOpen() {
  if (ws && ws.readyState === WebSocket.OPEN) return Promise.resolve(ws);
  if (connecting) return connecting;
  connecting = new Promise((resolve, reject) => {
    const sock = new WebSocket(wsUrl());
    sock.addEventListener('open', () => {
      ws = sock;
      connecting = null;
      resolve(sock);
    });
    sock.addEventListener('error', () => {
      connecting = null;
      reject(new Error('ws connect failed'));
    });
    sock.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (!handlers) return;
      if (msg.type === 'agent_thinking') handlers.onThinking?.(!!msg.start);
      else if (msg.type === 'text_delta') handlers.onDelta?.(msg.text);
      else if (msg.type === 'tool_use') handlers.onToolUse?.(msg);
      else if (msg.type === 'tool_result') handlers.onToolResult?.(msg);
      else if (msg.type === 'message_end') handlers.onEnd?.(msg.stopReason);
      else if (msg.type === 'error') handlers.onError?.(msg.message);
    });
    sock.addEventListener('close', () => {
      ws = null;
      connecting = null;
    });
  });
  return connecting;
}

export function setHandlers(h) {
  handlers = h;
}

export async function sendMessage(text) {
  const sock = await ensureOpen();
  sock.send(JSON.stringify({ type: 'user_message', text }));
}
