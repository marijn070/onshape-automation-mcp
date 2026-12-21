# Repo agent note — always MCP tools first

Standing rule for any agent (Hermes, DSH, session tools) working in this repo:

1. ALWAYS use the MCP tools (POST http://127.0.0.1:8471/mcp) before directly manipulating the DOM via the CDP/shim. Direct DOM probing is for debugging the MCP itself — never as the way to DO operations. If a tool is needed and doesn't exist, report it — do not work around it by hand-clicking.
2. Before trusting a screenshot for geometry/stack-up/overlap claims, take screenshots from ≥2 angles (e.g. isometric + top via view:'isometric' / view:'top'). A screenshot is diagnostic — it cannot prove millimeter contact or separation. The definitive verdict is the feature tree (get_features / get_parts) + the tool's own red/green feature state. Report geometry as likely/uncertain, not proven.
3. Never claim a tool works without seeing it pass live. No commit of an unverified feature.
4. The repo's existing agent-facing docs to read first: README.md (tool list) + notes/tool-verification-progress.md (live state).

## NEVER use public-API calls (Jesse, 2026-12-21)
Public v8/v9 API calls count against the per-user cap and can trigger a ~22–24h 429 backoff on the shared account (happened Dec 2026). All work goes through the logged-in browser via CDP + in-page v14 fetch only — browser-side v14 traffic does NOT count (verified 2026-12-03). DSH probes must use CDP `Runtime.evaluate` / in-page fetch of `/api/v14/*` only; never `curl` the public API, never call v8/v9 endpoints, and stop immediately if a 429 appears (do not retry).

## Two lanes (verified 2026-12-20)
- **Lane A (default):** Chrome `:9222`, profile `~/.dd-chrome`, MCP `:8471` (`ONSHAPE_AUTOMATION_CDP_PORT=9222`), helper `.scratch/call.sh`.
- **Lane B:** second Chrome instance `:9223`, profile `~/.dd-chrome-2` (own window on Xvfb :91, renders independently — background tabs throttle, separate instances don't), MCP `:8472` (`ONSHAPE_AUTOMATION_CDP_PORT=9223`), helper `.scratch/callB.sh`. Auto-login works via shim `.env` creds; no code changes needed. Launch: `DISPLAY=:91 .../chrome --remote-debugging-port=9223 --user-data-dir=/home/jesse/.dd-chrome-2 --window-size=1366,900 https://cad.onshape.com/documents`. `Browser.createWindow` is not available in this Chrome build — multi-window means multi-instance. Use a **different document/studio per lane** (same-account tabs editing one doc race server-side). Lane servers share code on disk — restart a lane after editing `src/` or it keeps running old code.

## MISSION: fix, don't audit (Jesse, 2026-12-20)
This is a **bug and feature-incomplete list**, not a test report. Leaving a tool in its current state is not the goal. Anything found not working gets fixed — either by building a better test scene via MCP tools, or by dispatching DSH to change the code so the tool functions as the user expects when driven normally. `not_supported` is not an acceptable final state (Jesse, 2026-12-08): tools are either tested-working or actively being fixed. Only truly infeasible things are removed, and only with explicit user permission. Do not close a tool as "verified"/"broken" and move on — close it only when it works live on a realistic fixture, or keep it in the fix queue with a concrete next step.

**Gotcha (Jesse, 2026-12-20):** a RustDesk viewer window eats clicks during CDP testing — sketch drags/extrudes went red intermittently until it was closed. Never live-test while RustDesk is showing a window on the Chrome display. Also: this model has no vision tower — DSH/Hermes must parse MCP image results out (text blocks only) before feeding them back.

Tip: server health check — curl http://127.0.0.1:8471/health

## Server / env

- Health: `curl -s http://127.0.0.1:8471/health`
- Env override: `ONSHAPE_AUTOMATION_CDP_PORT=9222`, `ONSHAPE_AUTOMATION_TAB=<tab-id>` — the default headless shim launches a useless Sign-in tab; tools silently no-op without this.
- Server restart only with Jesse's explicit say-so: SIGTERM kill → background relaunch (`bun run src/http-server.ts` with env override) → `/health` → `get_features` sanity check.

## Dev methodologies

- Parts, not features: dialog fields take PARTS — the target arg is the part label (e.g. "Part 1").
- Search-tools palette activation for new/fixed tools (`input[placeholder="Search tools"]`), never toolbar-icon label match.
- Verify live: MCP call + tree membership + green (not-red) state before/after — tsc + unit tests alone do NOT count.
- Tree membership is NOT proof: a red feature = the tool committed garbage. Post-commit check required (5 attempts × 1.5s). Red → `not_supported`, cancel dialog, report.
- Never leave a dialog open: best-effort red X → Escape on error paths. Success gate requires dialog closure.
- Exact-match tree-row selection (trimmed text) against pre-existing features only; `.includes()` falsely matches dialog-open rows.
- No canvas coordinates for list picks — tree rows are clickable.
- Never kill running services without Jesse's explicit say-so. Never open PRs on Jesse's behalf.

## Ledger format

`notes/tool-verification-progress.md` is the ONE ledger: three buckets (verified / broken / unverified), tool names, no testing details. Basic happy path only — do NOT enumerate per-tool details, no hedge phrasing.
