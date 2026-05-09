/**
 *
 * Surgical edits for the hackathon image:
 *   - spawnVncForWindow: dropped the multi-user privilege wrapper (the original
 *     code prepended a privilege-elevation cmd plus DISPLAY / X-cookie env
 *     overrides). We run as root in the container; replaced the env-prefix
 *     with the `-display :99` flag straight to x11vnc.
 *   - Import path changed from '../webapps/window-discovery.js' to './window-discovery.js'
 *     (sibling module after the flatten).
 *
 * Strip rules applied:
 *   - TS type aliases (VncBridgeLogger, VncSpawnFactory, SpawnVncOpts,
 *     VncBridgeSocket, AttachVncBridgeOpts, VncNetConnect) dropped.
 *   - All `: Type` annotations and `as Type` casts removed.
 *   - `import type {...}` removed; replaced with regular import for spawn / connect.
 *
 * Load-bearing patterns kept verbatim — DO NOT alter:
 *   - 4 MB BACKPRESSURE_BYTES.
 *   - 100 ms DEFAULT_RETRY_DELAY_MS, 3 MAX_RETRY_ATTEMPTS.
 *   - Bidirectional close propagation.
 *   - ECONNREFUSED retry loop on initial connect (x11vnc bind-race mitigation).
 *   - 50-line stderr tail buffer dumped on non-zero exit.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { connect as nodeNetConnect } from 'node:net';

import { WEBAPPS_X11_ENV } from './window-discovery.js';

/** 4 MB — load-bearing backpressure threshold. */
export const BACKPRESSURE_BYTES = 4 * 1024 * 1024;

/** Default ECONNREFUSED retry delay (x11vnc bind race). */
const DEFAULT_RETRY_DELAY_MS = 100;
const MAX_RETRY_ATTEMPTS = 3;

/**
 * Spawn x11vnc bound to a single Chrome window.
 *
 * Returns the ChildProcess. Caller is responsible for killing it on
 * lifecycle close (window-gone, streams.stop).
 *
 * opts: { wid, rfbPort, spawnFactory?, logger? }.
 */
export function spawnVncForWindow(opts) {
  const factory = opts.spawnFactory ?? nodeSpawn;
  const widHex = '0x' + opts.wid.toString(16);
  // Hackathon container layout: we run as root with no privilege wrapper and
  // no X-cookie file. The `-display :99` flag replaces the env-prefix dance
  // from the original multi-user Linux-host argv.
  const args = [
    '-display', WEBAPPS_X11_ENV.DISPLAY,
    '-id', widHex,
    '-rfbport', String(opts.rfbPort),
    '-localhost', '-shared', '-forever', '-noxdamage', '-nopw',
  ];

  const proc = factory('x11vnc', args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, ...WEBAPPS_X11_ENV },
  });

  // stderr tail diagnostic — last 50 lines kept; dumped to logger.error on
  // non-zero exit.
  const stderrTail = [];
  proc.stderr?.on('data', (chunk) => {
    const line = chunk.toString('utf-8').trim();
    if (!line) return;
    opts.logger?.verbose?.(`x11vnc[wid=${opts.wid}] stderr: ${line}`);
    stderrTail.push(line);
    if (stderrTail.length > 50) stderrTail.shift();
  });

  proc.on('exit', (code, signal) => {
    if (code !== 0 && code !== null) {
      const tailMsg =
        stderrTail.length > 0
          ? `\n--- x11vnc stderr (last ${stderrTail.length}) ---\n${stderrTail.join('\n')}`
          : ' (no stderr captured)';
      opts.logger?.error(
        `x11vnc[wid=${opts.wid}] crashed (code=${code} signal=${signal} argv=${JSON.stringify(args)})${tailMsg}`,
      );
    }
  });

  return proc;
}

// ============================================================================

/**
 * Bridge a WebSocket subscriber to a per-window x11vnc TCP rfbport.
 *
 * Behaviour:
 *   - On connect: pipe ws.message → tcp.write, tcp.data → ws.send (binary).
 *   - On bufferedAmount > 4 MB: ws.close(1013, 'try again later') + tcp.destroy.
 *   - On ws close/error: tcp.destroy.
 *   - On tcp close/error: ws.close(1011, ...).
 *   - On initial ECONNREFUSED: retry 3× with 100 ms backoff. After 3 fails,
 *     ws.close(1011, 'vnc backend unreachable').
 *
 * opts: { host, port, netConnect?, retryDelayMs?, backpressureBytes?, logger? }.
 */
export function attachVncBridge(ws, opts) {
  const connect =
    opts.netConnect ??
    ((port, host) => nodeNetConnect({ port, host }));
  const retryDelay = opts.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const backpressureBytes = opts.backpressureBytes ?? BACKPRESSURE_BYTES;
  let attempts = 0;
  let activeTcp = null;
  let wsClosed = false;
  let backendDone = false;

  const tryConnect = () => {
    attempts += 1;
    const tcp = connect(opts.port, opts.host);
    let connected = false;

    tcp.on('connect', () => {
      connected = true;
      activeTcp = tcp;
      // Wire byte pipe ws → tcp
      ws.on('message', (data) => {
        const buf = data;
        if (tcp.writable !== false) {
          tcp.write(buf);
        }
      });
      // Wire byte pipe tcp → ws (with backpressure)
      tcp.on('data', (data) => {
        const buffered = ws.bufferedAmount ?? 0;
        if (buffered > backpressureBytes) {
          opts.logger?.warn(
            `vnc-bridge: dropping slow subscriber (buffered=${buffered} > ${backpressureBytes})`,
          );
          try {
            ws.close(1013, 'try again later');
          } catch {
            /* noop */
          }
          try {
            tcp.destroy();
          } catch {
            /* noop */
          }
          activeTcp = null;
          backendDone = true;
          return;
        }
        try {
          ws.send(data);
        } catch (err) {
          opts.logger?.warn(`vnc-bridge: ws.send threw — destroying tcp`, err);
          try {
            tcp.destroy();
          } catch {
            /* noop */
          }
        }
      });
      // Close propagation: tcp side
      tcp.on('close', () => {
        if (wsClosed || backendDone) return;
        backendDone = true;
        try {
          ws.close(1011, 'vnc backend closed');
        } catch {
          /* noop */
        }
      });
      tcp.on('error', (err) => {
        opts.logger?.warn(`vnc-bridge: tcp error`, err);
        if (wsClosed || backendDone) return;
        backendDone = true;
        try {
          ws.close(1011, 'vnc backend error');
        } catch {
          /* noop */
        }
      });
    });

    tcp.on('error', (err) => {
      if (connected) return; // post-connect errors handled above
      // x11vnc bind race — retry ECONNREFUSED up to 3×
      if (err.code === 'ECONNREFUSED' && attempts < MAX_RETRY_ATTEMPTS) {
        opts.logger?.verbose?.(
          `vnc-bridge: ECONNREFUSED on attempt ${attempts}, retrying in ${retryDelay}ms`,
        );
        setTimeout(() => {
          if (!wsClosed) tryConnect();
        }, retryDelay);
        return;
      }
      // Out of retries OR non-ECONNREFUSED
      opts.logger?.warn(
        `vnc-bridge: connect failed after ${attempts} attempts (code=${err.code ?? 'unknown'})`,
      );
      if (!wsClosed) {
        wsClosed = true;
        try {
          ws.close(1011, 'vnc backend unreachable');
        } catch {
          /* noop */
        }
      }
    });
  };

  // Close propagation: ws side (registered ONCE, not per-attempt).
  // ws.close → activeTcp.destroy. ws.error → activeTcp.destroy.
  ws.on('close', () => {
    wsClosed = true;
    if (activeTcp) {
      try {
        activeTcp.destroy();
      } catch {
        /* noop */
      }
    }
  });
  ws.on('error', (err) => {
    opts.logger?.warn(`vnc-bridge: ws error`, err);
    wsClosed = true;
    if (activeTcp) {
      try {
        activeTcp.destroy();
      } catch {
        /* noop */
      }
    }
  });

  tryConnect();
}
