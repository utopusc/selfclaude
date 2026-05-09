// Vendored from @novnc/novnc v1.7.0 (npm).
// Source layout (preserved verbatim from the package's `files` field):
//   ./core/   — the RFB client implementation (entry: core/rfb.js)
//   ./vendor/ — the package's own vendored deps (pako); core/inflator.js
//               and core/deflator.js import from `../vendor/pako/...`,
//               so the sibling relationship between core/ and vendor/
//               must be preserved exactly.
//
// The package's `exports` field points at ./core/rfb.js. We expose a thin
// re-export here so the rest of the app can do:
//
//     import RFB from '/vendor/novnc/rfb.js';
//
// without having to know the inner path layout. Plan 02-03 will use this
// import to hand the RFB class a DOM mount point and a WebSocket URL.
//
// Note: the actual RFB class (3411 lines) lives at ./core/rfb.js and is
// loaded by the browser as a separate module fetch — this file is just a
// 1-line re-export shim, intentionally tiny.
export { default } from './core/rfb.js';
