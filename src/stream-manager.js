// src/stream-manager.js
// rfbPort allocator + VncSession registry. Wraps spawnVncForWindow so callers
// just say "give me a stream for wid X" and get back {streamId, rfbPort}.
//
// Implements:
//   - WEBAPP-04 — concurrent streams, each with its own port.
//   - STREAM-01 — rfbPort allocation from [5900, 6100) ring.
//   - STREAM-06 — multiple subscribers per stream (handled by x11vnc -shared).
//   - WEBAPP-06 — offline detection on x11vnc exit (callback into webapp-manager).
import { randomUUID } from 'node:crypto';
import { spawnVncForWindow } from './vnc-bridge.js';

const PORT_MIN = 5900;
const PORT_MAX = 6100; // exclusive — gives 200 ports
const usedPorts = new Set();
let nextPort = PORT_MIN;

export function allocateVncPort() {
  // Linear scan with wraparound.
  for (let i = 0; i < (PORT_MAX - PORT_MIN); i++) {
    const candidate = nextPort;
    nextPort = nextPort + 1 >= PORT_MAX ? PORT_MIN : nextPort + 1;
    if (!usedPorts.has(candidate)) {
      usedPorts.add(candidate);
      return candidate;
    }
  }
  throw new Error(`stream-manager: no rfbPort available in [${PORT_MIN}, ${PORT_MAX})`);
}

export function releaseVncPort(port) {
  usedPorts.delete(port);
}

const sessions = new Map(); // streamId -> VncSession

const logger = {
  info: (...a) => console.log('[stream]', ...a),
  warn: (...a) => console.warn('[stream]', ...a),
  error: (...a) => console.error('[stream]', ...a),
  verbose: () => {}, // mute verbose logs in the hackathon build
};

/**
 * Spawn x11vnc for a window. Returns {streamId, rfbPort, session}.
 * Caller passes opts.onCrash callback if it wants to be notified when x11vnc
 * exits unexpectedly (used by webapp-manager to mark the WebApp offline).
 */
export function createVncSession({ wid, onCrash }) {
  if (!Number.isInteger(wid) || wid <= 0) {
    throw new Error(`createVncSession: wid must be a positive integer (got ${wid})`);
  }
  const rfbPort = allocateVncPort();
  const x11vnc = spawnVncForWindow({ wid, rfbPort, logger });
  const streamId = randomUUID();
  const session = {
    streamId, wid, rfbPort, x11vnc,
    status: 'alive',
    stopRequested: false,
    startedAt: Date.now(),
  };
  sessions.set(streamId, session);

  x11vnc.on('exit', (code, signal) => {
    if (session.stopRequested) {
      logger.info(`stream ${streamId}: x11vnc exited cleanly`);
    } else {
      logger.error(`stream ${streamId}: x11vnc died (code=${code} signal=${signal} wid=${wid})`);
      session.status = 'crashed';
      try { onCrash?.(session); } catch (e) { logger.warn('onCrash threw', e); }
    }
    releaseVncPort(rfbPort);
  });

  return { streamId, rfbPort, session };
}

export function getVncSession(streamId) {
  return sessions.get(streamId) ?? null;
}

export function listVncSessions() {
  return Array.from(sessions.values());
}

export function stopVncSession(streamId) {
  const session = sessions.get(streamId);
  if (!session) return false;
  session.stopRequested = true;
  try { session.x11vnc.kill('SIGTERM'); } catch { /* noop */ }
  sessions.delete(streamId);
  return true;
}
