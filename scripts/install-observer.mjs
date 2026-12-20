#!/usr/bin/env node
// install-observer.mjs — install the in-page interaction recorder into the logged-in tab.
//
// What this does: injects a MutationObserver + capture-phase click/keydown/input/change listeners
// into the live Hole Test Block tab. Every user interaction is appended to `window.__domLog`
// (capped at 8000 entries) — nothing is sent externally; the log lives in-page and is drained by
// record-interactions.mjs.
//
// Safety: read-only in-page instrumentation (no fetch/XHR hooks, no network interception).
// The tab must already be on an authenticated Onshape document (e.g. FE87907443C33364CE7733F0386AA771).
// Safe to re-run — no-op if already installed.
//
// Usage (from repo root):
//   bun run scripts/install-observer.mjs
//   # or: node --import tsx/esm scripts/install-observer.mjs
import { evaluate } from '../src/shim';

const res = await evaluate(`(() => {
  if (window.__domObserverInstalled) return { already: true };
  window.__domObserverInstalled = true;
  window.__domLog = [];
  const MAX = 8000;
  const push = (e) => {
    const LOG = window.__domLog; // dynamic lookup — a reset that replaces window.__domLog still lands here
    if (!LOG) return;
    e.t = Date.now() - (window.__t0 || (window.__t0 = Date.now()));
    LOG.push(e);
    if (LOG.length > MAX) LOG.shift();
  };

  // click listeners (capture) — log clicks anywhere on the page with coordinates + selector
  document.addEventListener('click', (ev) => {
    const el = ev.target;
    push({ kind: 'click', x: Math.round(ev.clientX), y: Math.round(ev.clientY), tag: el.tagName, text: (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60), cls: String(el.className || '').slice(0, 90), id: el.id || '', inDialog: !!el.closest('.ns-dialog-panel, [class*="feature-dialog"]') });
  }, true);

  // keyboard + input events in the dialog region
  document.addEventListener('keydown', (ev) => { push({ kind: 'keydown', key: ev.key, inDialog: !!ev.target.closest('.ns-dialog-panel, [class*="feature-dialog"]') }); }, true);
  document.addEventListener('input', (ev) => { push({ kind: 'input', tag: ev.target.tagName, text: (ev.target.value !== undefined ? ev.target.value : ev.target.textContent || '').slice(0, 120), cls: String(ev.target.className || '').slice(0, 80), inDialog: !!ev.target.closest('.ns-dialog-panel, [class*="feature-dialog"]') }); }, true);
  document.addEventListener('change', (ev) => { push({ kind: 'change', tag: ev.target.tagName, text: (ev.target.value !== undefined ? ev.target.value : ev.target.textContent || '').slice(0, 120), inDialog: !!ev.target.closest('.ns-dialog-panel, [class*="feature-dialog"]') }); }, true);

  // dialog open/close transitions, via MutationObserver on the body
  const obs = new MutationObserver((muts) => {
    for (const m of muts) {
      const added = [...m.addedNodes].map(n => n.tagName).filter(Boolean).slice(0, 8);
      if (added.length) push({ kind: 'node-added', nodes: added, inDialog: !!m.target.closest('.ns-dialog-panel, [class*="feature-dialog"]') });
      const removed = [...m.removedNodes].map(n => n.tagName).filter(Boolean).slice(0, 8);
      if (removed.length) push({ kind: 'node-removed', nodes: removed, inDialog: !!m.target.closest('.ns-dialog-panel, [class*="feature-dialog"]') });
    }
  });
  obs.observe(document.body, { childList: true, subtree: true });

  // snapshot of dialog state at install time
  push({ kind: 'install', dialogOpen: !!document.querySelector('#feature-dialog, .ns-dialog-panel, [class*="feature-dialog"]') });
  return { installed: true };
})()`);
console.log('install:', res);
