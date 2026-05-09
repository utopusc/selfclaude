// ui/icons.js
//
// 12 inline SVG strings used across the UI shell (UI-SPEC §1).
// Single-color (currentColor), 16x16 grid, hand-authored — heroicons-outline style.
// Names match UI-SPEC §1 verbatim:
//   plus, play, square, circle-dot, mic, x, chevron-right, chevron-down,
//   send, key, globe, cpu.
//
// Plan 02-02 ships the same SVG markup inline in index.html for first-paint
// speed; Plan 02-03's app.js uses the `injectIcon` helper below for
// dynamically-rendered list rows (webapp-item, skill-item, chat-message).
//
// Each SVG is a single-line template literal so we can drop it straight into
// `el.innerHTML` without introducing stray whitespace or text nodes.

export const icons = {
  // Add WebApp CTA + Add row in sidebar.
  plus: `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>`,

  // Replay skill.
  play: `<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M5 3.5v9l7-4.5z"/></svg>`,

  // Stop recording (replaces mic when teach-toggle is active).
  square: `<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1"/></svg>`,

  // Recording active indicator (filled red dot).
  'circle-dot': `<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true"><circle cx="8" cy="8" r="4"/></svg>`,

  // Teach toggle (idle).
  mic: `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="2" width="4" height="7" rx="2"/><path d="M4 8a4 4 0 0 0 8 0M8 12v2"/></svg>`,

  // Close / Delete.
  x: `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>`,

  // Sidebar / chat-panel collapsed state.
  'chevron-right': `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>`,

  // Sidebar / chat-panel expanded state.
  'chevron-down': `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>`,

  // Chat send button.
  send: `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 8l12-5-5 12-2-5z"/></svg>`,

  // API key field affordance.
  key: `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="5" cy="11" r="2.5"/><path d="M7 9l6-6M11 5l1 1"/></svg>`,

  // WebApp favicon fallback + EmptyState illustration.
  globe: `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M2 8h12M8 2c2 2 2 10 0 12M8 2c-2 2-2 10 0 12"/></svg>`,

  // Tool-use indicator (agent calling a tool).
  cpu: `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1"/><rect x="6.5" y="6.5" width="3" height="3"/><path d="M2 6v0M2 10v0M14 6v0M14 10v0M6 2v0M10 2v0M6 14v0M10 14v0"/></svg>`,
};

// Helper: insert an icon by name into a DOM element. Used by Plan 02-03's
// app.js when it dynamically renders list rows after fetch responses arrive.
// The caller is responsible for any wrapping classes; this only sets innerHTML.
export function injectIcon(el, name) {
  if (!icons[name]) {
    console.warn('icons.js: unknown icon', name);
    return;
  }
  el.innerHTML = icons[name];
}

// Helper: build an icon span that can be inserted directly into a parent.
// Useful for cases where the caller doesn't already own an empty wrapper.
export function iconSpan(name, extraClass = '') {
  if (!icons[name]) {
    console.warn('icons.js: unknown icon', name);
    return document.createElement('span');
  }
  const span = document.createElement('span');
  span.className = ['icon', `icon-${name}`, extraClass].filter(Boolean).join(' ');
  span.innerHTML = icons[name];
  return span;
}
