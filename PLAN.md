# Onshape Automation MCP — Plan

Goal: rebuild the current Onshape MCP implementation as a browser-based automator — acting on behalf of one user through their own logged-in browser session, instead of the public API.

## Scope (Jesse, 2026-12-03)

1. Rebuild the current implementation on a browser-based Chrome automation platform (Playwright/CDP)
2. Self-rate-limit to what an advanced user could accomplish via the app: ~1–3s between calls depending on the action. The point is NOT to skirt the public API — it's to be a reasonable single user driving the app. No concurrent document editing; a queue of agent actions, streamed at reasonable completion times. Don't anger Onshape.
3. Same architecture: TypeScript + Bun, stdio MCP server + HTTP MCP server (both interfaces)
4. Existing MCP code (`~/projects/onshape-mcp-ts`) stays in place — this is a parallel, migrated implementation

## Why

- Public v9/v8 API has per-endpoint 429s (window can be hours) + annual per-user cap (2,500/yr Free: 23.24% used). Browser-side v14 traffic does NOT count (verified 2026-12-03: count unchanged across a full page load + shim experiments)
- The public API is free of the app's UI-era constraints... but the web app is the ground truth for what's possible
- Public API remains for: eval_featurescript (read-only, public v8) and the mutation paths not yet captured in v14

## Architecture

```
agent (mcp server client)
  │  MCP protocol (stdio or HTTP POST /mcp)
  ▼
MCP server (TS/Bun)
  │  registry.ts — tool definitions + handlers
  ▼
Action queue (1 action at a time, 1–3s spacing, no concurrent edits)
  │
  ▼
Shim — CDP → in-page fetch() → v14 internals, same-origin (cookies/WAF/session supplied by the browser)
  │
  ▼
logged-in Chrome tab (dd-chrome or any Playwright chromium with --remote-debugging-port)
```

- **Shim** = `cdp_eval(tabId, js)` → run in-page expression via CDP `Runtime.evaluate`. Proven pattern (documents list returned 5 docs, status 200).
- **Rate limiter** = one queue, one worker. Actions: `read` (1–2s spacing), `mutating` (3s spacing). Hard serialization — no document edit runs concurrently.
- **Not a replay**: we never read HttpOnly cookie values; the browser supplies auth.
- **Session**: the automator needs a visible, logged-in browser tab (dd-chrome on Hydra). It does NOT auto-login. Jesse logs in manually (or via vault).

## Migration map (what exists → how the automator serves it)

| Existing tool | Public API (current) | Browser (v14) target |
|---|---|---|
| list_documents | v6 GET /documents | v14 globaltreenodes (objectTypes=1, sort=modifiedAt desc) — proven |
| get_document | v6 GET /documents/{id} | v14 GET /api/v14/documents/{id} — wired (idle doc page calls it) |
| list_workspaces | v6 /documents/d/.../workspaces | v14: createIfNecessary POST exists; GET unknown (capture in phase 2/3) |
| get_unit_info | v6 unitinfo | v14 unknown — capture in phase 3 |
| find_part_studios | v9 GET elements | v14 GET /api/v14/documents/d/{docId}/w/{wid}/elements — proven |
| create_part_studio | v9 | NOT via v14 (element creation 405) — UI-driven flow (bottom-left + button → Create Part Studio) — verified |
| create_document | v6 | v14 POST /api/v14/documents — proven (2026-12-20) |
| sketches, features, patterns, revolve, sketch-ops | v9 | v14 unknown (capture in phase 4) — MUTATIONS |
| eval_featurescript | v8 | public API (unchanged) — no v14 endpoint found in idle view |
| get_body_details, get_features, get_bounding_box | v9 | v14 unknown (capture in phase 4) — may keep public API |
| variables (studio create/get/set) | v2/3 | v14 unknown (capture in phase 3) |

Phase 0: scaffold (package.json, tsconfig, README, .env loader optional)
Phase 1: shim + rate limiter (~80 lines) — PROVEN pattern
Phase 2: migrate READ tools first (list/get documents, unit info, workspaces) — verifiable against sandbox doc
Phase 3: capture v14 write/mutation endpoints by driving the sandbox doc UI via CDP (safe, scratch) — sketches, features, vars — then migrate
Phase 4: migrate mutations (sketches/features/patterns/revolve/sketch-ops/variables) through the shim
Phase 5: stdio + HTTP transports; live verification; handoff notes

## Non-goals / caveats

- NOT a stable public contract — v14 is internal app plumbing. Breaks with app changes. Fine for single-user automator.
- Do NOT dirty the sandbox doc during capture without Jesse's authorization (scratch operations are on the dummy doc, which is shared — safe to create/delete, but no destructive changes to anything else)
- Browser must stay open and logged in the entire time the MCP runs (current limitation)
- replay with screenshots/UI element clicking is a fallback only, never primary
- FeatureScript via the app UI or v14: NOT captured — keep public v8 until proven
- Adding auth means operating under the account's normal use terms (single user, reasonable pacing)
- The existing MCP (`onshape-mcp-ts`) is untouched; nothing replaces it until the automator is verified
