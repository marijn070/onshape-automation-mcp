import { OnshapeError } from '../errors';
import { sessionInfo } from '../shim';
import type { Shim } from '../shim';
import type { ScheduleFn } from '../rateLimiter';
import type { ToolSpec } from '../toolTypes';
import { resolveUserId } from '../userId';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * start_session — the explicit, idempotent initial step for any MCP work session.
 *
 * 1. Ensures the shim is alive and logged in (auto-launch + scripted auto-login
 *    where configured — both memoized once per process).
 * 2. If the tab is not already on the Onshape documents page (the only page that
 *    carries the owner `nodeId` the tools need), navigates to it and waits for it.
 * 3. Resolves the owner id (cached in-process from here on).
 * 4. Returns the live session state so the caller can see what's running.
 *
 * This is the sanctioned way to get a usable session before calling tools —
 * follow its output/errors rather than hand-driving the browser.
 */
export function makeSessionTools(shim: Shim, schedule: ScheduleFn): ToolSpec[] {
  return [
    {
      name: 'start_session',
      description:
        'Ensure the MCP has a usable session: the Onshape browser is up (auto-launching if unset) and a logged-in cad.onshape.com tab is open. ' +
        'Navigates the tab to the documents page when it is not already there (the only page carrying the owner id the tools need), and returns the session state — port, tab id/title/url, resolved owner id, and whether it navigated. ' +
        'Use this first, before any other tool, and check its output; if it reports an error, the error tells you what is wrong.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      handler: async () => {
        return schedule(async () => {
          // 1. Ensure shim alive + logged in.
          const { port, tabId, tabTitle } = await sessionInfo();

          // 2. Navigate to the documents page when the id cannot be resolved from the current page.
          const before = await shim.evaluate<{ pathname: string; href: string; title: string }>(`(function(){ const u = new URL(location.href); return { pathname: u.pathname, href: location.href, title: document.title }; })()`);
          const onDocsPage = Boolean(before && before.pathname === '/documents');
          let navigated = false;
          if (!onDocsPage) {
            await shim.evaluate(`location.href = 'https://cad.onshape.com/documents'`, 30_000);
            navigated = true; // reset — only reported as done once verified below
          }

          // 3. Verify the session STAYS at /documents and actually renders the app — not just
          // lands on the transient URL. A 401-style bounce to the marketing sign-in page must
          // stop, never report navigated: true for a session that bounced.
          const stateProbe = `(function(){ const u = new URL(location.href); return { pathname: u.pathname, href: location.href, title: document.title, loginForm: !!document.querySelector('input[type=email], input[name=email]') }; })()`;
          const deadline = Date.now() + 60_000;
          let stable = 0;
          let lastState: { pathname: string; href: string; title: string; loginForm: boolean } | undefined;
          for (;;) {
            await sleep(1500);
            const state = await shim.evaluate<{ pathname: string; href: string; title: string; loginForm: boolean }>(stateProbe);
            lastState = state;
            if (state && state.pathname === '/documents' && !state.loginForm) {
              stable += 1;
              if (stable >= 3) break; // verified: 3 consecutive stable polls (~4.5s+)
            } else {
              stable = 0;
            }
            if (Date.now() >= deadline) {
              navigated = false;
              throw new OnshapeError('network', `Documents page did not load within 60s (last href: ${lastState?.href ?? '?'}) — the tab is not logged in and did not reach a stable /documents state.`, undefined, 'Check the saved Onshape session in the MCP tab (sign in yourself if the session expired), then call start_session again.');
            }
          }

          // 4. Resolve the owner id (cached in-process from here on).
          const userId = await resolveUserId(shim);

          const after = await shim.evaluate<{ href: string; title: string }>(`(function(){ return { href: location.href, title: document.title }; })()`);
          const url = after?.href ?? lastState?.href ?? before?.href ?? '?';
          const title = after?.title ?? tabTitle;
          return JSON.stringify({
            port,
            tabId,
            tabTitle: title,
            url,
            userId,
            navigated,
            note: 'use this session state — do not hand-drive the browser; call other tools next',
          }, null, 2);
        }, { kind: 'write' });
      },
    },
  ];
}
