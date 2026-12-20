# Repo agent note — always MCP tools first

Standing rule for any agent (Hermes, DSH, session tools) working in this repo:

1. ALWAYS use the MCP tools (POST http://127.0.0.1:8471/mcp) before directly manipulating the DOM via the CDP/shim. Direct DOM probing is for debugging the MCP itself — never as the way to DO operations. If a tool is needed and doesn't exist, report it — do not work around it by hand-clicking.
2. Before trusting a screenshot for geometry/stack-up/overlap claims, take screenshots from ≥2 angles (e.g. isometric + top via view:'isometric' / view:'top'). A screenshot is diagnostic — it cannot prove millimeter contact or separation. The definitive verdict is the feature tree (get_features / get_parts) + the tool's own red/green feature state. Report geometry as likely/uncertain, not proven.
3. Never claim a tool works without seeing it pass live. No commit of an unverified feature.
4. The repo's existing agent-facing docs to read first: README.md (tool list) + notes/tool-verification-progress.md (live state).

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
