// ui/novnc-client.js
// Wraps @novnc/novnc RFB. Exposes connectStream(streamId, mountEl, callbacks)
// and disconnectStream(handle). The actual RFB instance lives in the handle's
// `rfb` property so the caller can read .viewOnly / .scaleViewport if needed.
//
// Phase 2 / Plan 02-03 — turns a streamId from POST /api/webapps into a live
// pixel stream rendered into a DOM mount point, with mouse + keyboard input
// reaching the streamed Chrome window (viewOnly = false).
import RFB from '/vendor/novnc/rfb.js';

/**
 * Connect a noVNC RFB client to /ws/stream/<streamId>.
 *
 * @param {string} streamId   — UUID returned by POST /api/webapps
 * @param {HTMLElement} mountEl — empty <div> the RFB will inject a <canvas> into
 * @param {object} callbacks  — {onConnect, onDisconnect, onCredentialsRequired}
 * @returns {{rfb: any, streamId: string, disconnect: ()=>void}}
 */
export function connectStream(streamId, mountEl, callbacks = {}) {
  if (!streamId || typeof streamId !== 'string') {
    throw new Error('connectStream: streamId required');
  }
  if (!mountEl || !(mountEl instanceof HTMLElement)) {
    throw new Error('connectStream: mountEl required');
  }

  // Compute WS URL from the page's location so it works through any reverse
  // proxy. For localhost http:// pages this resolves to ws://, for https://
  // pages it resolves to wss://.
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${window.location.host}/ws/stream/${streamId}`;

  // Empty the mount element — RFB injects its own <canvas> child.
  mountEl.innerHTML = '';

  const rfb = new RFB(mountEl, wsUrl, {
    credentials: { password: '' },
  });

  // STREAM-05: write-enabled. The user's clicks and keys reach the streamed
  // Chrome window. (Read-only viewOnly=true would be a Phase 5 nice-to-have.)
  rfb.viewOnly = false;

  // Scale the rendered framebuffer to fit the canvas-frame. The canvas-frame
  // is sized via CSS to 1280x720 by default but may shrink on smaller windows;
  // scaleViewport keeps aspect ratio.
  rfb.scaleViewport = true;

  // We don't request server-side resize; framebuffer stays 1280x720.
  rfb.resizeSession = false;

  rfb.addEventListener('connect', () => {
    console.log('[rfb] connect', streamId);
    try { callbacks.onConnect?.(); } catch (e) { console.error('onConnect threw', e); }
  });
  rfb.addEventListener('disconnect', (ev) => {
    console.log('[rfb] disconnect', streamId, ev?.detail);
    try { callbacks.onDisconnect?.(ev?.detail); } catch (e) { console.error('onDisconnect threw', e); }
  });
  rfb.addEventListener('credentialsrequired', () => {
    // x11vnc was started with -nopw; this should not fire. Send an empty
    // credentials object so RFB doesn't hang.
    console.warn('[rfb] credentialsrequired (x11vnc was started with -nopw — should not happen)');
    try { callbacks.onCredentialsRequired?.(); } catch (e) { console.error('onCredentialsRequired threw', e); }
    rfb.sendCredentials({ password: '' });
  });

  return {
    rfb,
    streamId,
    disconnect() {
      try { rfb.disconnect(); } catch (e) { console.warn('disconnect threw', e); }
    },
  };
}

/**
 * Tear down a stream handle returned by connectStream().
 * Safe to call with null/undefined.
 */
export function disconnectStream(handle) {
  if (!handle) return;
  handle.disconnect?.();
}
