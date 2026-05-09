// ui/app.js
// Live UI for selfclaude Phase 2. Owns: WebApp list, active stream selection,
// API calls (POST/GET/DELETE /api/webapps), status badge updates, sidebar
// rendering, chat-panel collapse toggle, error toasts. Imports the noVNC client
// wrapper and the icon table from sibling modules.
//
// Plan 02-03 — wires the static chassis from Plan 02-02 to the backend API
// from Plan 02-01. After this module loads:
//   - clicking [data-action="add-webapp"] prompts for a URL and POSTs it
//   - the sidebar list hydrates from GET /api/webapps every 2s
//   - clicking a sidebar webapp-item activates its noVNC stream into the canvas
//   - clicking [data-action="close-webapp"] DELETEs the WebApp + tears down stream
//   - the toolbar status-badge transitions: idle → loading → online → offline
//   - the chat-panel header toggles data-collapsed (input stays disabled —
//     Phase 4 wires real chat behavior)
import { icons } from '/icons.js';
import { connectStream, disconnectStream } from '/novnc-client.js';
import { startRecording, stopRecording, pushNote } from '/teach-recorder.js';
import { sendMessage as agentSend, setHandlers as agentSetHandlers } from '/agent-client.js';

// ---------- State ----------
const state = {
  webapps: [],         // [{webappId, streamId, wid, rfbPort, url, state, createdAt}]
  activeWebappId: null,
  apiKey: null,        // in-memory only per CHAT-01 (also documented in UI hint)
  streamHandle: null,  // { rfb, streamId, disconnect }
  // ---- Phase 3 additions ----
  skills: [],          // hydrated from GET /api/skills?webappId=<active> on switch
  recording: false,    // mirrored from teach-recorder.isRecording()
  pendingDelete: null, // { kind: 'skill', id, name } when ConfirmDestructiveModal is open
  pendingActionLog: null, // captured on Stop; consumed by SaveSkillModal Save handler
  // ---- Phase 4 additions ----
  chatStreaming: false,
  currentAgentBubble: null,
  thinkingMessage: null,
};

// ---------- DOM refs ----------
const $ = (sel) => document.querySelector(sel);

const els = {
  webappList:    $('#webapp-list'),
  webappEmpty:   $('#webapp-list-empty'),
  canvasFrame:   $('#canvas-frame'),
  emptyState:    $('#empty-state'),
  canvasStatus:  $('#canvas-status'),
  streamMeta:    $('#stream-meta'),
  toastStack:    $('#toast-stack'),
  authPill:      $('#auth-pill'),
  stepNoteModal: $('#step-note-modal'),
  stepNoteInput: $('#step-note-input-modal'),
  stepNoteIntro: $('#step-note-intro'),
  stepNoteSave:  $('#step-note-save'),
  addWebappModal: $('#add-webapp-modal'),
  addWebappUrl:   $('#add-webapp-url'),
  addWebappError: $('#add-webapp-error'),
  webappPresets:  $('#webapp-presets'),
  chatPanel:     $('#chat-panel'),
  chatBody:      $('#chat-body'),
  chatFooter:    document.querySelector('.chat-footer'),
  // ---- Phase 3 additions ----
  teachToggle:   $('#teach-toggle'),
  teachNoteInput: $('#teach-note-input'),
  skillsHeader:  $('#skills-header'),
  skillsEmpty:   $('#skills-empty'),
  saveSkillModal:        $('#save-skill-modal'),
  saveSkillIntro:        $('#save-skill-intro'),
  saveSkillNameInput:    $('#skill-name-input'),
  saveSkillError:        $('#save-skill-error'),
  saveSkillConfirm:      $('#save-skill-confirm'),
  destructiveModal:      $('#confirm-destructive-modal'),
  destructiveTitle:      $('#confirm-destructive-title'),
  destructiveBody:       $('#confirm-destructive-body'),
  destructiveButton:     $('#confirm-destructive-button'),
  // ---- Phase 4 additions ----
  chatMessages:    $('#chat-messages'),
  chatInput:       $('#chat-input'),
  chatSend:        $('#chat-send'),
  chatStatusBadge: $('#chat-status-badge'),
};

// ---------- API helpers ----------
async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text }; }
  if (!res.ok) {
    const err = new Error(parsed?.message || parsed?.error || `${res.status} ${res.statusText}`);
    err.status = res.status;
    err.code = parsed?.error;
    throw err;
  }
  return parsed;
}

// ---------- Toast (UI-SPEC §6.16) ----------
function toast({ variant = 'info', title, message, autoDismissMs = 6000 }) {
  if (!els.toastStack) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.setAttribute('data-variant', variant);
  el.setAttribute('role', 'status');
  el.innerHTML = `
    <div class="toast-body">
      <strong class="toast-title"></strong>
      <p class="toast-message"></p>
    </div>
    <button class="icon-btn" data-action="dismiss" aria-label="Dismiss">${icons.x}</button>`;
  el.querySelector('.toast-title').textContent = title || '';
  el.querySelector('.toast-message').textContent = message || '';
  el.querySelector('[data-action="dismiss"]').addEventListener('click', () => el.remove());
  els.toastStack.appendChild(el);
  if (variant !== 'error' && autoDismissMs > 0) {
    setTimeout(() => el.remove(), autoDismissMs);
  }
  // Cap to 3 visible per UI-SPEC §6.16
  while (els.toastStack.children.length > 3) els.toastStack.firstElementChild.remove();
}

// ---------- HTML escape (used for any user-supplied text in innerHTML) ----------
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function displayLabel(url) {
  try { return new URL(url).hostname; } catch { return url; }
}

function dotState(webappState) {
  if (webappState === 'online') return 'online';
  if (webappState === 'spawning' || webappState === 'loading') return 'loading';
  return 'offline';
}

// ---------- Sidebar rendering ----------
function renderWebappList() {
  const list = els.webappList;
  if (!list) return;
  list.innerHTML = '';
  if (state.webapps.length === 0) {
    if (els.webappEmpty) els.webappEmpty.hidden = false;
    // Phase 3: no WebApps → teach disabled.
    if (typeof syncTeachButtonForState === 'function') syncTeachButtonForState();
    return;
  }
  if (els.webappEmpty) els.webappEmpty.hidden = true;
  for (const wa of state.webapps) {
    const li = document.createElement('li');
    const selected = wa.webappId === state.activeWebappId;
    li.innerHTML = `
      <button class="webapp-item" data-state="${wa.state}" data-webapp-id="${escapeHtml(wa.webappId)}"
              ${selected ? 'data-selected="true" aria-pressed="true"' : 'aria-pressed="false"'}>
        <span class="status-dot" data-state="${dotState(wa.state)}" aria-hidden="true"></span>
        <span class="webapp-label">${escapeHtml(displayLabel(wa.url))}</span>
        <span class="icon-btn icon-btn-ghost item-close" data-action="close-webapp"
              role="button" tabindex="0"
              aria-label="Close ${escapeHtml(displayLabel(wa.url))}">${icons.x}</span>
      </button>`;
    list.appendChild(li);
  }
  // Phase 3: keep the teach button in sync with the active row's state.
  if (typeof syncTeachButtonForState === 'function') syncTeachButtonForState();
}

// ---------- Status badge updates (UI-06) ----------
function setCanvasStatus(s) {
  const badge = els.canvasStatus;
  if (!badge) return;
  badge.setAttribute('data-state', s);
  const dot = badge.querySelector('.status-dot');
  const label = badge.querySelector('.status-label');
  if (dot) dot.setAttribute('data-state', s);
  if (label) label.textContent = labelFor(s);
}

function labelFor(s) {
  return ({
    idle: 'Idle',
    loading: 'Loading',
    online: 'Online',
    offline: 'Offline',
    recording: 'Recording',
    replaying: 'Replaying',
    thinking: 'Thinking…',
  })[s] || 'Idle';
}

// ---------- Canvas frame state machine ----------
function setCanvasFrameState(s, ctx = {}) {
  const f = els.canvasFrame;
  if (!f) return;
  f.setAttribute('data-state', s);

  if (s === 'empty') {
    if (els.emptyState) els.emptyState.hidden = false;
    f.querySelector('#vnc-screen')?.remove();
    const old = f.querySelector('.loading-state');
    if (old?.dataset.timer) clearInterval(Number(old.dataset.timer));
    old?.remove();
    f.removeAttribute('aria-busy');
  } else if (s === 'loading') {
    if (els.emptyState) els.emptyState.hidden = true;
    f.querySelector('#vnc-screen')?.remove();
    f.setAttribute('aria-busy', 'true');
    if (!f.querySelector('.loading-state')) {
      const ls = document.createElement('div');
      ls.className = 'loading-state';
      ls.innerHTML = `
        <div class="loading-skeleton" aria-hidden="true"></div>
        <div class="loading-meta">
          <span class="status-badge" data-state="loading">
            <span class="status-dot" data-state="loading" aria-hidden="true"></span>
            <span>Spawning Chrome…</span>
          </span>
          <span class="loading-step mono">step 1/4 · launching browser</span>
        </div>`;
      f.appendChild(ls);
      // Step ticker — deterministic fallback (backend doesn't push events)
      const steps = [
        'step 1/4 · launching browser',
        'step 2/4 · waiting for window',
        'step 3/4 · attaching VNC',
        'step 4/4 · connecting stream',
      ];
      let i = 0;
      const stepEl = ls.querySelector('.loading-step');
      ls.dataset.timer = String(setInterval(() => {
        i = Math.min(i + 1, steps.length - 1);
        if (stepEl) stepEl.textContent = steps[i];
      }, 1100));
    }
    setCanvasStatus('loading');
  } else if (s === 'streaming') {
    if (els.emptyState) els.emptyState.hidden = true;
    const old = f.querySelector('.loading-state');
    if (old?.dataset.timer) clearInterval(Number(old.dataset.timer));
    old?.remove();
    f.removeAttribute('aria-busy');
    if (!f.querySelector('#vnc-screen')) {
      const screen = document.createElement('div');
      screen.id = 'vnc-screen';
      screen.className = 'vnc-screen';
      f.appendChild(screen);
    }
  } else if (s === 'error') {
    if (els.emptyState) els.emptyState.hidden = true;
    f.removeAttribute('aria-busy');
  }
}

// ---------- Add WebApp flow ----------
function openAddWebappModal() {
  const m = els.addWebappModal;
  if (!m) return;
  m.hidden = false;
  m.dataset.open = 'true';
  if (els.addWebappUrl) els.addWebappUrl.value = '';
  if (els.addWebappError) els.addWebappError.hidden = true;
  setTimeout(() => { try { els.addWebappUrl?.focus(); } catch {} }, 30);
}

function closeAddWebappModal() {
  const m = els.addWebappModal;
  if (!m) return;
  m.hidden = true;
  m.dataset.open = 'false';
}

async function confirmAddWebApp() {
  const v = (els.addWebappUrl?.value || '').trim();
  if (!v) {
    if (els.addWebappError) {
      els.addWebappError.hidden = false;
      els.addWebappError.textContent = 'Pick a preset above or enter a URL.';
    }
    return;
  }
  closeAddWebappModal();
  await addWebApp(v);
}

async function addWebApp(rawUrl) {
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    toast({ variant: 'error', title: 'Invalid URL',
            message: 'Enter a valid URL starting with http:// or https://.' });
    return;
  }

  // Optimistic placeholder so the sidebar updates immediately while the 5s
  // wmctrl poll runs server-side.
  const placeholderId = 'tmp-' + Math.random().toString(36).slice(2, 8);
  state.webapps.push({
    webappId: placeholderId,
    url: trimmed,
    state: 'spawning',
    wid: 0,
    rfbPort: 0,
    streamId: null,
    createdAt: new Date().toISOString(),
  });
  renderWebappList();
  setCanvasFrameState('loading', { url: trimmed });

  try {
    const result = await api('POST', '/api/webapps', { url: trimmed });
    // Replace placeholder with real record
    state.webapps = state.webapps.filter((w) => w.webappId !== placeholderId);
    state.webapps.push(result);
    state.activeWebappId = result.webappId;
    renderWebappList();
    await activateWebapp(result.webappId);
    toast({ variant: 'success', title: 'WebApp added',
            message: `${trimmed} is streaming.` });
  } catch (e) {
    state.webapps = state.webapps.filter((w) => w.webappId !== placeholderId);
    renderWebappList();
    setCanvasFrameState('empty');
    setCanvasStatus('idle');
    if (e.code === 'invalid_url') {
      toast({ variant: 'error', title: 'Invalid URL',
              message: 'Enter a valid URL starting with http:// or https://.' });
    } else if (e.code === 'window_timeout') {
      toast({ variant: 'error', title: 'Add WebApp',
              message: 'Chrome did not produce a window within 5 seconds. Try again.' });
    } else {
      toast({ variant: 'error', title: 'Could not add WebApp',
              message: e.message || 'Unknown error.' });
    }
  }
}

// ---------- Activate / switch stream ----------
async function activateWebapp(webappId) {
  const wa = state.webapps.find((w) => w.webappId === webappId);
  if (!wa) return;
  state.activeWebappId = webappId;
  renderWebappList();

  // Tear down any previous stream first.
  if (state.streamHandle) {
    try { disconnectStream(state.streamHandle); } catch { /* noop */ }
    state.streamHandle = null;
  }

  if (!wa.streamId) {
    // Placeholder row clicked while still spawning — nothing to attach to.
    setCanvasFrameState('loading');
    return;
  }

  setCanvasFrameState('streaming');
  const screen = els.canvasFrame.querySelector('#vnc-screen');
  if (!screen) return;

  state.streamHandle = connectStream(wa.streamId, screen, {
    onConnect: () => {
      setCanvasStatus('online');
      if (els.streamMeta) {
        els.streamMeta.hidden = false;
        const widHex = wa.wid ? '0x' + Number(wa.wid).toString(16) : '—';
        els.streamMeta.textContent = `wid ${widHex} · port ${wa.rfbPort} · 1280×720`;
      }
      // Phase 3: stream is now online — Teach button can engage.
      syncTeachButtonForState();
    },
    onDisconnect: (detail) => {
      setCanvasStatus('offline');
      if (state.activeWebappId === webappId && detail && detail.clean === false) {
        toast({ variant: 'error', title: 'Stream disconnected',
                message: detail?.reason || 'The stream was closed.' });
      }
      // Phase 3: stream lost — Teach button must disable. If a recording was
      // in progress, abort it so we don't leave dangling listeners on a dead canvas.
      if (state.recording) {
        try { stopRecording(); } catch { /* noop */ }
        state.recording = false;
        els.canvasFrame?.removeAttribute('data-teach-state');
      }
      syncTeachButtonForState();
    },
  });

  // Phase 3: load this WebApp's skills into the sidebar.
  loadSkillsForActive();
}

// ---------- Close WebApp ----------
async function closeWebapp(webappId) {
  // Tear down the stream first if it was active.
  if (state.activeWebappId === webappId && state.streamHandle) {
    // Phase 3: kill any in-flight teach recording.
    if (state.recording) {
      try { stopRecording(); } catch { /* noop */ }
      state.recording = false;
      els.canvasFrame?.removeAttribute('data-teach-state');
    }
    try { disconnectStream(state.streamHandle); } catch { /* noop */ }
    state.streamHandle = null;
    state.activeWebappId = null;
    setCanvasFrameState('empty');
    setCanvasStatus('idle');
    if (els.streamMeta) els.streamMeta.hidden = true;
    // Phase 3: clear the skills sidebar (no active WebApp).
    state.skills = [];
    renderSkillsList();
    syncTeachButtonForState();
  }

  // Optimistically remove from list (covers placeholder rows that have no
  // server-side counterpart).
  if (webappId.startsWith('tmp-')) {
    state.webapps = state.webapps.filter((w) => w.webappId !== webappId);
    renderWebappList();
    return;
  }

  try {
    await api('DELETE', `/api/webapps/${encodeURIComponent(webappId)}`);
    state.webapps = state.webapps.filter((w) => w.webappId !== webappId);
    renderWebappList();
    toast({ variant: 'info', title: 'WebApp closed', message: 'Stream stopped.' });
  } catch (e) {
    toast({ variant: 'error', title: 'Close failed',
            message: e.message || 'Unknown error.' });
  }
}

// ---------- Polling for offline detection (WEBAPP-06 + UI-06) ----------
async function pollWebapps() {
  try {
    const list = await api('GET', '/api/webapps');
    const byId = new Map((list || []).map((w) => [w.webappId, w]));
    let dirty = false;
    for (const wa of state.webapps) {
      if (wa.webappId.startsWith('tmp-')) continue; // ignore optimistic rows
      const fresh = byId.get(wa.webappId);
      if (fresh) {
        if (fresh.state !== wa.state) {
          wa.state = fresh.state;
          dirty = true;
          if (wa.webappId === state.activeWebappId && fresh.state === 'offline') {
            setCanvasStatus('offline');
          }
        }
      } else {
        // Backend dropped it — treat as offline locally.
        if (wa.state !== 'offline') { wa.state = 'offline'; dirty = true; }
      }
    }
    if (dirty) {
      renderWebappList();
      // Phase 3: an offline (or back-online) transition may flip teach availability.
      syncTeachButtonForState();
    }
  } catch {
    // Silent — server may be momentarily unreachable; we'll retry on next tick.
  }
}

// ============================================================================
// Phase 3 — Teach + Replay wiring
// ============================================================================

// ---------- Skills sidebar rendering (UI-SPEC §6.4) ----------
function shortHost(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; }
}

function renderSkillsList() {
  const empty = els.skillsEmpty;
  const header = els.skillsHeader;
  if (!header || !empty) return;
  // Find or create the dynamic <div class="skills-list"> right after the SKILLS header.
  let list = document.getElementById('skills-list');
  if (!list) {
    list = document.createElement('div');
    list.id = 'skills-list';
    list.className = 'skills-list';
    // Insert after the SKILLS header, before the empty-state placeholder.
    header.parentNode.insertBefore(list, empty);
  }
  list.innerHTML = '';

  // Update the SKILLS heading to reflect the active webapp (or just "SKILLS").
  if (state.activeWebappId) {
    const wa = state.webapps.find((w) => w.webappId === state.activeWebappId);
    header.textContent = wa ? `SKILLS — ${shortHost(wa.url)}` : 'SKILLS';
  } else {
    header.textContent = 'SKILLS';
  }

  if (!state.activeWebappId || state.skills.length === 0) {
    empty.hidden = false;
    list.hidden = true;
    return;
  }

  empty.hidden = true;
  list.hidden = false;
  for (const sk of state.skills) {
    const row = document.createElement('div');
    row.className = 'skill-item';
    row.dataset.skillId = sk.id;
    row.dataset.skillName = sk.name;
    row.innerHTML = `
      <span class="skill-name" title="${escapeHtml(sk.name)}">${escapeHtml(sk.name)}</span>
      <div class="skill-actions">
        <button class="icon-btn" data-action="replay-skill" aria-label="Replay ${escapeHtml(sk.name)}">${icons.play}</button>
        <button class="icon-btn icon-btn-danger" data-action="delete-skill" aria-label="Delete ${escapeHtml(sk.name)}">${icons.x}</button>
      </div>
    `;
    list.appendChild(row);
  }
}

async function loadSkillsForActive() {
  if (!state.activeWebappId) {
    state.skills = [];
    renderSkillsList();
    syncTeachButtonForState();
    return;
  }
  try {
    const r = await fetch(`/api/skills?webappId=${encodeURIComponent(state.activeWebappId)}`);
    if (!r.ok) throw new Error(`GET /api/skills returned ${r.status}`);
    state.skills = await r.json();
  } catch (e) {
    console.warn('[skills] load failed', e);
    state.skills = [];
  }
  renderSkillsList();
  syncTeachButtonForState();
}

// ---------- Teach button state machine ----------
function getActiveCanvas() {
  // noVNC injects a <canvas> inside #vnc-screen after RFB connect.
  return document.querySelector('#vnc-screen canvas');
}

function setTeachButtonState(mode) {
  // mode: 'idle' | 'recording' | 'disabled'
  const btn = els.teachToggle;
  if (!btn) return;
  const label = btn.querySelector('.teach-label');
  if (mode === 'recording') {
    btn.disabled = false;
    btn.dataset.state = 'recording';
    btn.dataset.action = 'stop-teach';
    btn.title = 'Stop recording';
    if (label) label.textContent = 'Stop';
    // Swap mic icon → square (stop) icon.
    const svg = btn.querySelector('svg');
    if (svg) svg.outerHTML = icons.square;
  } else if (mode === 'idle') {
    btn.disabled = false;
    btn.dataset.state = 'idle';
    btn.dataset.action = 'start-teach';
    btn.title = 'Start recording';
    if (label) label.textContent = 'Teach';
    const svg = btn.querySelector('svg');
    if (svg) svg.outerHTML = icons.mic;
  } else {
    btn.disabled = true;
    btn.dataset.state = 'idle';
    btn.dataset.action = 'start-teach';
    btn.title = 'Select an active WebApp to record.';
    if (label) label.textContent = 'Teach';
    const svg = btn.querySelector('svg');
    // Make sure the icon is the mic when disabled (in case we previously
    // showed Stop, then the stream went offline mid-recording).
    if (svg && !svg.outerHTML.includes('rect x="6" y="2"')) {
      svg.outerHTML = icons.mic;
    }
  }
}

function syncTeachButtonForState() {
  if (!els.teachToggle) return;
  const wa = state.webapps.find((w) => w.webappId === state.activeWebappId);
  if (!wa || wa.state !== 'online') {
    setTeachButtonState('disabled');
    return;
  }
  setTeachButtonState(state.recording ? 'recording' : 'idle');
}

// ---------- Teach start/stop handlers ----------
function handleStartTeach() {
  if (!state.activeWebappId) return;
  const canvas = getActiveCanvas();
  if (!canvas) {
    toast({ variant: 'error', title: 'Cannot record',
            message: 'No live stream attached.' });
    return;
  }
  try {
    startRecording(canvas, state.activeWebappId, {
      onAfterClick: (click) => openStepNoteModal(click, canvas),
    });
    state.recording = true;
    els.canvasFrame?.setAttribute('data-teach-state', 'recording');
    setCanvasStatus('recording');
    setTeachButtonState('recording');
    // Reveal the step-note input so the user can annotate steps mid-recording.
    if (els.teachNoteInput) {
      els.teachNoteInput.hidden = false;
      els.teachNoteInput.value = '';
    }
    // Focus the canvas so keystrokes flow to it.
    try { canvas.focus(); } catch { /* noop */ }
  } catch (e) {
    console.error('[teach] startRecording failed', e);
    toast({ variant: 'error', title: 'Cannot record',
            message: String(e?.message || e) });
  }
}

function handleStopTeach() {
  const log = stopRecording();
  state.recording = false;
  els.canvasFrame?.removeAttribute('data-teach-state');
  setTeachButtonState('idle');
  // Hide the step-note input.
  if (els.teachNoteInput) {
    els.teachNoteInput.hidden = true;
    els.teachNoteInput.value = '';
  }
  if (!log || !log.events || log.events.length === 0) {
    setCanvasStatus(state.activeWebappId ? 'online' : 'idle');
    toast({ variant: 'info', title: 'Nothing to save',
            message: 'No events captured.' });
    return;
  }
  state.pendingActionLog = log;
  openSaveSkillModal(log);
}

// ---------- SaveSkillModal lifecycle ----------
const SKILL_NAME_RE = /^[a-z0-9-]{1,64}$/;

function openSaveSkillModal(log) {
  const modal = els.saveSkillModal;
  const intro = els.saveSkillIntro;
  const input = els.saveSkillNameInput;
  const error = els.saveSkillError;
  const confirm = els.saveSkillConfirm;
  if (!modal || !intro || !input || !error || !confirm) return;
  const seconds = Math.max(1, Math.round((log.endedAt - log.startedAt) / 1000));
  intro.textContent = `Captured ${log.events.length} events over ${seconds} seconds.`;
  input.value = '';
  input.classList.remove('input--error');
  error.hidden = true;
  error.textContent = '';
  confirm.disabled = true;
  modal.hidden = false;
  modal.dataset.open = 'true';
  setTimeout(() => { try { input.focus(); } catch { /* noop */ } }, 50);
  input.oninput = () => {
    const v = input.value;
    const ok = SKILL_NAME_RE.test(v);
    confirm.disabled = !ok;
    if (!ok && v) {
      error.hidden = false;
      error.textContent = 'Use only lowercase letters, digits, and hyphens (a-z, 0-9, -).';
      input.classList.add('input--error');
    } else {
      error.hidden = true;
      error.textContent = '';
      input.classList.remove('input--error');
    }
  };
  // Enter inside the input submits, Escape closes (Esc handled globally).
  input.onkeydown = (ev) => {
    if (ev.key === 'Enter' && !confirm.disabled) {
      ev.preventDefault();
      handleConfirmSaveSkill();
    }
  };
}

// ---------- StepNoteModal — opens after each Teach-mode click ----------
let stepNoteCanvas = null;

function openStepNoteModal(click, canvas) {
  const modal = els.stepNoteModal;
  if (!modal || !els.stepNoteInput) return;
  stepNoteCanvas = canvas;
  if (els.stepNoteIntro) {
    els.stepNoteIntro.textContent =
      `Click recorded at (${click.x}, ${click.y}). What is this step for? ` +
      `The agent will use your description to adapt the skill to new screen states.`;
  }
  els.stepNoteInput.value = '';
  modal.hidden = false;
  modal.dataset.open = 'true';
  // Focus input after browser paints.
  setTimeout(() => { try { els.stepNoteInput.focus(); } catch {} }, 30);
}

function confirmStepNote() {
  if (!els.stepNoteInput) return;
  const text = els.stepNoteInput.value.trim();
  if (text) {
    try { pushNote(text); } catch (e) { console.error('[teach] pushNote', e); }
    toast({ variant: 'success', title: 'Step noted', message: text.slice(0, 80) });
  }
  closeStepNoteModal(true);
}

function closeStepNoteModal(saved) {
  const modal = els.stepNoteModal;
  if (!modal) return;
  modal.hidden = true;
  modal.dataset.open = 'false';
  if (els.stepNoteInput) els.stepNoteInput.value = '';
  // Refocus canvas so next click + keys flow through to the streamed Chrome.
  if (stepNoteCanvas) {
    try { stepNoteCanvas.focus(); } catch { /* noop */ }
  }
  stepNoteCanvas = null;
}

function closeSaveSkillModal() {
  const modal = els.saveSkillModal;
  if (!modal) return;
  modal.hidden = true;
  modal.dataset.open = 'false';
  state.pendingActionLog = null;
  // Clear oninput / onkeydown to avoid leaking handler closures across opens.
  if (els.saveSkillNameInput) {
    els.saveSkillNameInput.oninput = null;
    els.saveSkillNameInput.onkeydown = null;
  }
  setCanvasStatus(state.activeWebappId ? 'online' : 'idle');
}

async function handleConfirmSaveSkill() {
  const input = els.saveSkillNameInput;
  const error = els.saveSkillError;
  const confirm = els.saveSkillConfirm;
  if (!input || !error || !confirm) return;
  const name = input.value.trim();
  if (!SKILL_NAME_RE.test(name)) {
    error.hidden = false;
    error.textContent = 'Use only lowercase letters, digits, and hyphens (a-z, 0-9, -).';
    input.classList.add('input--error');
    return;
  }
  if (!state.pendingActionLog) {
    error.hidden = false;
    error.textContent = 'Recording was lost. Close this dialog and record again.';
    return;
  }
  confirm.disabled = true;
  try {
    const r = await fetch('/api/skills', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        webappId: state.activeWebappId,
        name,
        actionLog: state.pendingActionLog,
      }),
    });
    if (r.status === 409) {
      error.hidden = false;
      error.textContent = `A skill named "${name}" already exists for this WebApp. Pick another name.`;
      input.classList.add('input--error');
      confirm.disabled = false;
      return;
    }
    if (!r.ok) {
      let body = {};
      try { body = await r.json(); } catch { /* noop */ }
      error.hidden = false;
      error.textContent = body.message || `Save failed (HTTP ${r.status}).`;
      confirm.disabled = false;
      return;
    }
    closeSaveSkillModal();
    toast({ variant: 'success', title: 'Skill saved',
            message: `${name} is ready to replay.` });
    await loadSkillsForActive();
  } catch (e) {
    error.hidden = false;
    error.textContent = String(e?.message || e);
    confirm.disabled = false;
  }
}

// ---------- ConfirmDestructiveModal lifecycle (delete-skill variant) ----------
function openConfirmDeleteSkill(skillId, name) {
  state.pendingDelete = { kind: 'skill', id: skillId, name };
  const modal = els.destructiveModal;
  const title = els.destructiveTitle;
  const body = els.destructiveBody;
  const btn = els.destructiveButton;
  if (!modal || !title || !body || !btn) return;
  title.textContent = 'Delete skill?';
  body.textContent = `This will permanently delete ${name} and its recorded actions. This cannot be undone.`;
  btn.textContent = 'Delete skill';
  modal.hidden = false;
  modal.dataset.open = 'true';
  // Cancel button gets initial focus per UI-SPEC §6.11.
  setTimeout(() => {
    try { modal.querySelector('[data-action="cancel-destructive"]')?.focus(); }
    catch { /* noop */ }
  }, 50);
}

function closeConfirmDestructive() {
  const modal = els.destructiveModal;
  if (!modal) return;
  modal.hidden = true;
  modal.dataset.open = 'false';
  state.pendingDelete = null;
}

async function handleConfirmDestructive() {
  const pd = state.pendingDelete;
  if (!pd || pd.kind !== 'skill') {
    closeConfirmDestructive();
    return;
  }
  try {
    const r = await fetch(`/api/skills/${encodeURIComponent(pd.id)}`, { method: 'DELETE' });
    if (r.ok) {
      toast({ variant: 'info', title: 'Skill deleted',
              message: `${pd.name} removed.` });
      await loadSkillsForActive();
    } else {
      toast({ variant: 'error', title: 'Delete failed',
              message: `HTTP ${r.status}` });
    }
  } catch (e) {
    toast({ variant: 'error', title: 'Delete failed',
            message: String(e?.message || e) });
  } finally {
    closeConfirmDestructive();
  }
}

// ---------- Replay skill ----------
async function handleReplaySkill(skillId) {
  const row = document.querySelector(`.skill-item[data-skill-id="${CSS.escape(skillId)}"]`);
  const name = row?.dataset?.skillName || skillId;
  try {
    const r = await fetch(`/api/skills/${encodeURIComponent(skillId)}/replay`, { method: 'POST' });
    if (!r.ok) {
      let body = {};
      try { body = await r.json(); } catch { /* noop */ }
      toast({ variant: 'error', title: 'Replay failed',
              message: body.message || `HTTP ${r.status}` });
      return;
    }
    // Visual feedback while replay runs server-side. Server doesn't push a
    // completion signal, so we use a heuristic timeout proportional to the
    // event count (cap 30s), then clear.
    if (row) row.dataset.replaying = 'true';
    setCanvasStatus('replaying');
    const wa = state.webapps.find((w) => w.webappId === state.activeWebappId);
    toast({ variant: 'info', title: 'Replaying skill',
            message: `${name} on ${shortHost(wa?.url || '')}.` });
    // Look up the skill's eventCount for a smarter timeout, fallback 8s.
    let timeoutMs = 8000;
    try {
      const skResp = await fetch(`/api/skills/${encodeURIComponent(skillId)}`);
      if (skResp.ok) {
        const sk = await skResp.json();
        const evts = sk?.actionLog?.events?.length || sk?.eventCount || 0;
        timeoutMs = Math.min(30000, Math.max(2000, evts * 600));
      }
    } catch { /* fallback already set */ }
    setTimeout(() => {
      if (row) row.dataset.replaying = 'false';
      // Only clear the badge if we're still in replaying state (don't clobber
      // a recording that may have started in the meantime).
      const badge = els.canvasStatus;
      if (badge?.getAttribute('data-state') === 'replaying') {
        setCanvasStatus(state.activeWebappId ? 'online' : 'idle');
      }
      toast({ variant: 'success', title: 'Replay complete',
              message: `${name} finished.` });
    }, timeoutMs);
  } catch (e) {
    toast({ variant: 'error', title: 'Replay failed',
            message: String(e?.message || e) });
  }
}

// ---------- Chat panel toggle (UI-SPEC §6.12) ----------
function toggleChatPanel() {
  if (!els.chatPanel) return;
  const collapsed = els.chatPanel.getAttribute('data-collapsed') === 'true';
  els.chatPanel.setAttribute('data-collapsed', collapsed ? 'false' : 'true');
  const header = els.chatPanel.querySelector('.chat-header');
  if (header) header.setAttribute('aria-expanded', collapsed ? 'true' : 'false');
  // CSS hides chat-body / chat-footer via [data-collapsed="true"], but the
  // chassis from Plan 02-02 also set the `hidden` attribute on first paint.
  // Clear / set `hidden` so it agrees with the new data-collapsed value.
  // (collapsed===true means we WERE collapsed before the toggle and are now
  // expanding, so body+footer should be visible.)
  const expanding = collapsed;
  if (els.chatBody)   els.chatBody.hidden   = !expanding;
  if (els.chatFooter) els.chatFooter.hidden = !expanding;
}

// ---------- Auth status pill ----------
// Backend auto-loads OAuth token from /root/.claude/.credentials.json mount.
// UI just reflects current state — no input field.
function setAuthPill(mode) {
  if (!els.authPill) return;
  const label = els.authPill.querySelector('.auth-pill-label');
  const dot   = els.authPill.querySelector('.status-dot');
  if (mode === 'oauth') {
    els.authPill.dataset.mode = 'oauth';
    if (dot) dot.dataset.state = 'online';
    if (label) label.textContent = 'Claude subscription';
    els.authPill.title = 'Authenticated via Claude OAuth subscription token (read-only mount).';
  } else if (mode === 'apiKey') {
    els.authPill.dataset.mode = 'apiKey';
    if (dot) dot.dataset.state = 'online';
    if (label) label.textContent = 'API key';
    els.authPill.title = 'Authenticated via Anthropic API key.';
  } else {
    els.authPill.dataset.mode = 'missing';
    if (dot) dot.dataset.state = 'offline';
    if (label) label.textContent = 'Not authenticated';
    els.authPill.title = 'No credentials. Mount ~/.claude/.credentials.json or run start.sh.';
  }
}

// ---------- Chat (UI-SPEC §6.12-§6.15) — Phase 4 ----------
function setChatStatus(s, label) {
  if (!els.chatStatusBadge) return;
  els.chatStatusBadge.setAttribute('data-state', s);
  const dot = els.chatStatusBadge.querySelector('.status-dot');
  if (dot) dot.setAttribute('data-state', s);
  const lab = els.chatStatusBadge.querySelector('.status-label');
  if (lab) lab.textContent = label || (s.charAt(0).toUpperCase() + s.slice(1));
}

function scrollChatToBottom() {
  if (!els.chatBody) return;
  els.chatBody.scrollTop = els.chatBody.scrollHeight;
}

function appendUserMessage(text) {
  if (!els.chatMessages) return;
  const li = document.createElement('li');
  li.className = 'chat-message';
  li.setAttribute('data-role', 'user');
  li.innerHTML = '<div class="chat-bubble"><p></p></div>';
  li.querySelector('p').textContent = text;
  els.chatMessages.appendChild(li);
  scrollChatToBottom();
}

function appendThinking() {
  if (!els.chatMessages) return;
  const li = document.createElement('li');
  li.className = 'chat-message';
  li.setAttribute('data-role', 'agent');
  li.innerHTML = `<div class="chat-bubble chat-bubble--thinking">
    <span class="thinking-dot"></span>
    <span class="thinking-dot"></span>
    <span class="thinking-dot"></span>
    <span class="visually-hidden">Agent is thinking</span>
  </div>`;
  els.chatMessages.appendChild(li);
  state.thinkingMessage = li;
  scrollChatToBottom();
}

function clearThinking() {
  if (state.thinkingMessage) {
    state.thinkingMessage.remove();
    state.thinkingMessage = null;
  }
}

function startAgentBubble() {
  if (!els.chatMessages) return;
  clearThinking();
  const li = document.createElement('li');
  li.className = 'chat-message';
  li.setAttribute('data-role', 'agent');
  li.innerHTML = '<div class="chat-bubble"><p></p></div>';
  els.chatMessages.appendChild(li);
  state.currentAgentBubble = li.querySelector('p');
  scrollChatToBottom();
}

function appendAgentText(text) {
  if (!state.currentAgentBubble) startAgentBubble();
  if (state.currentAgentBubble) {
    state.currentAgentBubble.textContent += text;
    scrollChatToBottom();
  }
}

function appendToolUse(tu) {
  if (!els.chatMessages) return;
  state.currentAgentBubble = null;
  const li = document.createElement('li');
  li.className = 'chat-message chat-message--tool';
  li.setAttribute('data-role', 'agent');
  li.setAttribute('data-tool-id', tu.id);
  const argsStr = JSON.stringify(tu.input || {});
  li.innerHTML = `<div class="tool-use" data-state="running">
    <svg class="icon icon-cpu icon-sm" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="3" y="3" width="10" height="10" rx="1.5"/><path d="M5.5 5.5h5v5h-5z"/></svg>
    <span class="tool-name mono"></span>
    <span class="tool-args mono"></span>
    <span class="status-badge" data-state="thinking">
      <span class="status-dot"></span><span>Running</span>
    </span>
  </div>`;
  li.querySelector('.tool-name').textContent = tu.name;
  li.querySelector('.tool-args').textContent = argsStr.length > 60 ? argsStr.slice(0, 57) + '…' : argsStr;
  els.chatMessages.appendChild(li);
  scrollChatToBottom();
}

function markToolResult(tr) {
  if (!els.chatMessages) return;
  const row = els.chatMessages.querySelector('[data-tool-id="' + (window.CSS?.escape ? CSS.escape(tr.tool_use_id) : tr.tool_use_id) + '"]');
  if (!row) return;
  const tu = row.querySelector('.tool-use');
  if (!tu) return;
  tu.setAttribute('data-state', tr.ok ? 'success' : 'error');
  const badge = tu.querySelector('.status-badge');
  if (badge) {
    badge.setAttribute('data-state', tr.ok ? 'online' : 'idle');
    const labelSpan = badge.querySelector('span:last-child');
    if (labelSpan) labelSpan.textContent = tr.ok ? 'Done' : 'Error';
  }
  // For replay_skill, surface canvas-status so judges see the live action.
  if (tr.name === 'replay_skill' && tr.ok) {
    setCanvasStatus('replaying');
    setTimeout(() => {
      const cs = els.canvasStatus;
      if (cs?.getAttribute('data-state') === 'replaying') {
        setCanvasStatus(state.activeWebappId ? 'online' : 'idle');
      }
    }, 6000);
  }
}

function appendChatError(msg) {
  if (!els.chatMessages) return;
  clearThinking();
  state.currentAgentBubble = null;
  const li = document.createElement('li');
  li.className = 'chat-message';
  li.setAttribute('data-role', 'agent');
  li.innerHTML = '<div class="chat-bubble" style="color: var(--destructive, #c00);"><p></p></div>';
  li.querySelector('p').textContent = 'Error: ' + msg;
  els.chatMessages.appendChild(li);
  scrollChatToBottom();
}

async function handleChatSend() {
  const text = (els.chatInput?.value || '').trim();
  if (!text) return;
  // Server validates apiKey presence; on fresh page load with subscription
  // mount the local state.apiKey may not have hydrated yet. Skip the local
  // pre-flight and let the server respond with a clear error if needed.
  if (state.chatStreaming) return; // prevent double-fire
  els.chatInput.value = '';
  appendUserMessage(text);
  state.chatStreaming = true;
  setChatStatus('thinking', 'Thinking');
  appendThinking();
  try {
    await agentSend(text);
  } catch (e) {
    appendChatError(String(e?.message || e));
    state.chatStreaming = false;
    setChatStatus('idle', 'Idle');
  }
}

// ---------- Event wiring ----------
function wireEvents() {
  document.addEventListener('click', (ev) => {
    const t = ev.target.closest('[data-action]');
    if (!t) return;
    const action = t.getAttribute('data-action');
    if (action === 'add-webapp') { ev.preventDefault(); openAddWebappModal(); return; }
    if (action === 'cancel-add-webapp') { ev.preventDefault(); closeAddWebappModal(); return; }
    if (action === 'confirm-add-webapp') { ev.preventDefault(); confirmAddWebApp(); return; }
    if (action === 'save-step-note')  { ev.preventDefault(); confirmStepNote(); return; }
    if (action === 'skip-step-note')  { ev.preventDefault(); closeStepNoteModal(false); return; }
    if (action === 'chat-send')  { ev.preventDefault(); handleChatSend(); return; }
    if (action === 'close-webapp') {
      ev.preventDefault(); ev.stopPropagation();
      const id = t.closest('.webapp-item')?.getAttribute('data-webapp-id');
      if (id) closeWebapp(id);
      return;
    }
    if (action === 'toggle-collapse') { ev.preventDefault(); toggleChatPanel(); return; }
    // ---- Phase 3 actions ----
    if (action === 'start-teach') { ev.preventDefault(); handleStartTeach(); return; }
    if (action === 'stop-teach')  { ev.preventDefault(); handleStopTeach(); return; }
    if (action === 'cancel-save-skill')  { ev.preventDefault(); closeSaveSkillModal(); return; }
    if (action === 'confirm-save-skill') { ev.preventDefault(); handleConfirmSaveSkill(); return; }
    if (action === 'cancel-destructive') { ev.preventDefault(); closeConfirmDestructive(); return; }
    if (action === 'confirm-destructive'){ ev.preventDefault(); handleConfirmDestructive(); return; }
    if (action === 'replay-skill') {
      ev.preventDefault(); ev.stopPropagation();
      const row = t.closest('.skill-item');
      if (row) handleReplaySkill(row.dataset.skillId);
      return;
    }
    if (action === 'delete-skill') {
      ev.preventDefault(); ev.stopPropagation();
      const row = t.closest('.skill-item');
      if (row) openConfirmDeleteSkill(row.dataset.skillId, row.dataset.skillName);
      return;
    }
  });

  // Esc closes whichever modal is open (UI-SPEC §10.1).
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    if (els.saveSkillModal && !els.saveSkillModal.hidden) {
      ev.preventDefault();
      closeSaveSkillModal();
      return;
    }
    if (els.destructiveModal && !els.destructiveModal.hidden) {
      ev.preventDefault();
      closeConfirmDestructive();
    }
  });

  // Backdrop click closes the matching modal (click outside .modal but inside
  // the .modal-backdrop area). The form/buttons inside .modal naturally
  // stop here because the click event is dispatched only when the actual
  // target IS the backdrop element itself.
  if (els.saveSkillModal) {
    els.saveSkillModal.addEventListener('click', (ev) => {
      if (ev.target === els.saveSkillModal) closeSaveSkillModal();
    });
  }
  if (els.destructiveModal) {
    els.destructiveModal.addEventListener('click', (ev) => {
      if (ev.target === els.destructiveModal) closeConfirmDestructive();
    });
  }

  // Sidebar webapp-item click → activate (when not clicking the close icon).
  if (els.webappList) {
    els.webappList.addEventListener('click', (ev) => {
      if (ev.target.closest('[data-action="close-webapp"]')) return;
      const item = ev.target.closest('.webapp-item');
      if (!item) return;
      const id = item.getAttribute('data-webapp-id');
      if (id && id !== state.activeWebappId && !id.startsWith('tmp-')) {
        activateWebapp(id);
      }
    });
  }

  // Chat header keyboard toggle (UI-SPEC §10.1)
  const chatHeader = els.chatPanel?.querySelector('.chat-header');
  if (chatHeader) {
    chatHeader.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        toggleChatPanel();
      }
    });
  }

  // Step-note modal — Enter saves, Esc skips.
  if (els.stepNoteInput) {
    els.stepNoteInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); confirmStepNote(); }
      if (ev.key === 'Escape') { ev.preventDefault(); closeStepNoteModal(false); }
    });
  }
  // Backdrop click on step-note modal = skip
  if (els.stepNoteModal) {
    els.stepNoteModal.addEventListener('click', (ev) => {
      if (ev.target === els.stepNoteModal) closeStepNoteModal(false);
    });
  }

  // Add-WebApp modal — Enter on URL field = confirm; Esc = cancel.
  if (els.addWebappUrl) {
    els.addWebappUrl.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); confirmAddWebApp(); }
      if (ev.key === 'Escape') { ev.preventDefault(); closeAddWebappModal(); }
    });
  }
  if (els.addWebappModal) {
    els.addWebappModal.addEventListener('click', (ev) => {
      if (ev.target === els.addWebappModal) closeAddWebappModal();
    });
  }
  // Preset cards: click → instant add-webapp with that URL
  if (els.webappPresets) {
    els.webappPresets.addEventListener('click', (ev) => {
      const card = ev.target.closest('[data-preset-url]');
      if (!card) return;
      ev.preventDefault();
      const url = card.dataset.presetUrl;
      closeAddWebappModal();
      addWebApp(url);
    });
  }

  // Phase 4: chat input — Enter sends (Shift+Enter inserts newline).
  if (els.chatInput) {
    els.chatInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        handleChatSend();
      }
    });
  }

  // Teach note input — Enter pushes a 'note' event into the active recording
  // and clears the field so the user can keep annotating step after step.
  if (els.teachNoteInput) {
    els.teachNoteInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        const txt = els.teachNoteInput.value.trim();
        if (!txt) return;
        try { pushNote(txt); } catch (e) { console.error('[teach] pushNote failed', e); return; }
        els.teachNoteInput.value = '';
        toast({ variant: 'success', title: 'Step noted', message: txt.slice(0, 80) });
      }
    });
  }
}

// ---------- Init ----------
function init() {
  wireEvents();
  // Phase 4: subscribe to /ws/agent events through agent-client.
  agentSetHandlers({
    onThinking: (start) => {
      if (start) {
        if (!state.thinkingMessage && !state.currentAgentBubble) appendThinking();
        setChatStatus('thinking', 'Thinking');
      }
    },
    onDelta: (text) => {
      if (!state.currentAgentBubble) startAgentBubble();
      appendAgentText(text);
    },
    onToolUse: (tu) => {
      clearThinking();
      appendToolUse(tu);
      setChatStatus('thinking', 'Running ' + tu.name);
    },
    onToolResult: (tr) => {
      markToolResult(tr);
      setChatStatus('thinking', 'Thinking');
    },
    onEnd: () => {
      clearThinking();
      state.currentAgentBubble = null;
      state.chatStreaming = false;
      setChatStatus('idle', 'Idle');
    },
    onError: (msg) => {
      appendChatError(msg);
      state.chatStreaming = false;
      setChatStatus('idle', 'Idle');
    },
  });
  // Hydrate from backend in case server already has WebApps from a previous
  // session (e.g., page reload with the container still running).
  api('GET', '/api/webapps').then((list) => {
    state.webapps = list || [];
    renderWebappList();
  }).catch(() => { /* server may not be ready yet; ignore */ });
  // Hydrate API key status: if the server already has a key (e.g. auto-loaded
  // from /root/.claude/.credentials.json mount), reflect it in the UI so the
  // user doesn't see "API key required" on a fresh page load.
  api('GET', '/api/key').then((r) => {
    if (r && r.hasKey) {
      state.apiKey = '__present__'; // sentinel — real key never sent to client
      setAuthPill(r.mode === 'oauth' ? 'oauth' : 'apiKey');
    } else {
      setAuthPill('missing');
    }
  }).catch(() => setAuthPill('missing'));
  // Phase 3: render the (initially-empty) skills sidebar shell so the SKILLS
  // header reflects the no-active-WebApp state.
  renderSkillsList();
  syncTeachButtonForState();
  // Poll every 2s for state changes (offline detection).
  setInterval(pollWebapps, 2000);
}

init();
