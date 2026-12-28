# onshape-automation-mcp

Browser-based Onshape MCP automator: exposes [Model Context Protocol](https://modelcontextprotocol.io/) tools that act on your own logged-in Onshape session — no public-API quota, no keys.

Every tool in this project drives the Onshape web app **through the logged-in Chrome tab** via Chrome DevTools Protocol (CDP): keystrokes, clicks, DOM reads, and `Runtime.evaluate`. **CDP is the primary mechanism.** Only a handful of tools use Onshape's internal v14 app API directly — and those are all listed in the [Architecture](#architecture) section below. It only signs in for you if you set `ONSHAPE_LOGIN` and `ONSHAPE_PASSWORD`, and never touches the public v9/v8 API. `create_document` reads the page's XSRF cookie.

> **Not an API wrapper.** This is a single-user, single-tab automator that drives your own account through your own browser — not a scraping tool, not a public-document extractor.

## What it does

Any MCP-compatible client (Hermes, Claude Desktop, MCP Inspector, etc.) can:

- **Discover** documents, workspaces, part studios, unit/precision settings
- **Create** new documents and part studios (account-level scope is intentionally limited to creation — deletions stay in Onshape and are done manually)
- **Sketch** — rectangles, circles, lines, arcs, dimensions, constraints, on the top plane (viewport-pixel coords via `take_screenshot`)
- **Build parts** — extrude, thicken, revolve, linearly/circularly pattern, boolean, fillet, chamfer, shell, hole, mirror, move face, plane, loft, sweep, enclose, rib, wrap, split, draft, body draft, cap, face blend, replace face, modify fillet, transform
- **Sheet metal** — base feature, flange, face flange, fold, thickness change (reform is `not_supported`)
- **Variables** — read, set, create variable studios
- **Drawings** — read sheets, find broken dimensions, fill in title blocks, switch configurations
- **Analyze** — features, parts, volume and mass, bounding box, eval_featurescript (`not_supported` — no FeatureScript engine in the browser)
- **Screenshot** the live viewport via CDP

## Architecture

```
agent (MCP client)
  │  stdio or HTTP POST /mcp
  ▼
MCP server (server.ts / http-server.ts)
  │  registry.ts — tool definitions + executeTool
  ▼
rateLimiter.ts — single-action-at-a-time queue (read: 1500ms, write: 3000ms spacing)
  │
  ▼
shim.ts — CDP (Bun WebSocket) → Runtime.evaluate in the logged-in tab
  │
  ▼
logged-in tab (cad.onshape.com)
```

**Every tool runs through `shim.ts` as a CDP `Runtime.evaluate`** — clicking the Feature toolbar, reading the DOM, dispatching keyboard shortcuts, simulating drags. Most tools never touch v14 at all:

| Tier | Mechanism | Tools |
|------|-----------|-------|
| **Most tools (47)** | Pure CDP/DOM — Runtime.evaluate + key/mouse events | Everything except the discovery tools and the shortcut-resolution fallback tools below |
| **6 direct v14 calls** | Same-origin `fetch()` to `/api/v14/*` inside the tab | `list_documents`, `get_document`, `list_workspaces`, `find_part_studios`, `get_unit_info`, `create_document` |
| **8 shortcut-resolution fallbacks** | CDP-first; `fetch()` to `/api/v14/keyboardshortcuts/users/<id>` **only if** the live DOM can't locate the control | `create_sketch_line`, `create_sketch_arc`, `create_sketch_dimension`, `create_sketch_constraint`, `create_loft`, `create_sweep`, `create_enclose`, `create_rib` |

(`create_sketch_circle` hardcodes `KeyC` after a one-time verification against the v14 shortcut table — it does not call v14 at call time. `eval_featurescript` is `not_supported` by design — no FeatureScript engine is reachable from the browser.)

- `src/shim.ts` — `resolveTabId()` (env or first `cad.onshape.com` tab), `evaluate()`, and `v14()` (in-page fetch; non-2xx and in-page errors become `OnshapeError('api')`).
- `src/rateLimiter.ts` — one action in flight; errors do not wedge the queue.
- `src/tools/*.ts` — one module per category; `buildTools()` in the registry merges them.
- `src/registry.ts` — `buildTools()` = all real tools, 0 stubs.

## Status

**82 tools registered.**

| Category | Tools | Count |
|----------|-------|-------|
| **Discovery** | `list_documents`, `get_document`, `list_workspaces`, `find_part_studios`, `get_unit_info`, `take_screenshot` | 6 |
| **Creation** | `create_document`, `create_part_studio` | 2 |
| **Sketch** | `create_sketch_rectangle`, `create_sketch_circle`, `create_sketch_line`, `create_sketch_arc`, `create_sketch_dimension`, `create_sketch_constraint`, `create_sketch_delete_entity`, `create_sketch_mirror`, `create_sketch_linear_pattern`, `create_sketch_circular_pattern`, `create_sketch_chamfer`, `create_sketch_fillet`, `delete_feature` | 13 |
| **Features** | `create_extrude`, `create_thicken`, `create_linear_pattern`, `create_circular_pattern`, `create_revolve` | 5 |
| **Body** | `create_fillet`, `create_chamfer`, `create_shell`, `create_hole`, `create_boolean`, `create_mirror`, `create_move_face`, `create_plane`, `create_loft`, `create_sweep`, `create_enclose`, `create_rib`, `create_wrap`, `create_split`, `create_draft`, `create_body_draft`, `create_cap`, `create_face_blend`, `create_replace_face`, `create_modify_fillet`, `create_transform` | 21 |
| **Sheet metal** | `create_sheet_metal_base_feature`, `create_sheet_metal_flange`, `create_sheet_metal_face_flange`, `create_sheet_metal_fold`, `create_sheet_metal_thickness_change`, `create_sheet_metal_reform` (`not_supported`) | 6 |
| **Analysis** | `get_features`, `get_parts`, `get_body_details`, `get_bounding_box`, `eval_featurescript` (`not_supported`) | 5 |
| **FeatureScript** | see [FeatureScript](#featurescript) | 7 |
| **Drawings** | see [Drawings](#drawings) | 7 |
| **Variables** | `get_variables`, `set_variable`, `create_variable_studio` | 3 |

## Quick start

### 1. Install

```bash
bun install
```

### 2. Start the server

```bash
bun run start        # stdio MCP server
bun run start:http   # HTTP on :8471 (POST /mcp, GET /health)
bun run typecheck
```

### 3. Sign in once

```bash
bun run login
```

This opens a visible window with its own profile (`~/.onshape-automation-chrome`). Sign in yourself; the window closes when it is done. After that the server starts the same profile without a window, so it cannot take focus from what you are doing. Run it again when Onshape signs you out.

If the 1Password app is installed, the first sign-in also opens the page of its browser extension. Add it once and it can fill in the login from then on. Extensions are only active in this window, not in the background browser. If the background browser is still running, `bun run login` asks you to close it first.

The background browser keeps running after the server stops. While it runs, other programs on this computer can control it through its local debugging port.

To drive a browser you started yourself, set `ONSHAPE_AUTOMATION_CDP_PORT` to its remote debugging port. If it has several Onshape tabs, also set `ONSHAPE_AUTOMATION_TAB` (see `http://127.0.0.1:<port>/json/list`).

## FeatureScript

Writing a part as code needs no screenshots or pixel positions, so it is the most exact and the cheapest way to work.

| Tool | Purpose |
|---|---|
| `open_page` | Open a document link, switch tabs |
| `create_feature_studio` | Add a code tab |
| `read_feature_studio`, `write_feature_studio` | Read or replace the code; writing returns errors with line numbers |
| `get_featurescript_notices` | Errors, warnings and `println` output |
| `insert_custom_feature`, `edit_custom_feature` | Use the feature in a Part Studio and check that it builds |

These tools only use the visible interface, not Onshape's internal API. They can set text, number, checkbox and list parameters. Geometry selections need a default in the code.

## Drawings

| Tool | Purpose |
|---|---|
| `get_drawing` | Properties, and per sheet: views with their configuration, broken dimensions, anything outside the frame or over the title block, empty title block fields. Does not open the drawing |
| `set_drawing_properties` | Set Title 1, Title 2, Drawn by and so on; title blocks that use them update on every sheet |
| `open_drawing_sheet` | Show a sheet, and tell when the models changed since the last update |
| `zoom_drawing` | Zoom to an area in mm and get the formula from mm to screen position |
| `get_drawing_view` | Real size of the views on a sheet and where their lines are, in mm |
| `add_dimensions` | Place all horizontal and vertical dimensions of a sheet in one call, attached to the model |
| `add_balloons` | Number the parts in an assembly view from the parts list on the drawing. After a change of configuration it also replaces balloons that lost their part, have an old number or cover the model |
| `remove_broken_annotations` | Delete dimensions and balloons that lost what they were attached to |
| `get_properties` | Name, part number, description and material of all parts or an assembly, in every configuration |
| `set_properties` | Fill in those values per configuration in one call, and read them back |
| `set_drawing_configuration` | Change the configuration of a part or assembly on a sheet and report dimensions that broke or changed value |
| `do_steps` | Anything else: a list of clicks, keys and text in one call, by button label or position. Waits after every step until Onshape is done and stops at the first step that fails |

Reading, setting properties and placing dimensions and balloons use the same internal addresses as the Onshape web app, from inside the signed-in page. Onshape [does not count](https://onshape-public.github.io/docs/auth/limits/) calls from its own signed-in web pages towards the yearly API limit.

Only one window can have a drawing open. The tools refuse to take over a drawing that is open elsewhere unless `takeOver` is set.

## Several AI sessions at once

Each server process works in a window of its own in the shared background browser, so two sessions do not change each other's document or slow each other down. A window is reused after its server has stopped.

## Choosing tools

Every tool description takes up space in the AI client. This selection is about 17,000 characters instead of 139,000:

```bash
ONSHAPE_AUTOMATION_IMAGES=on-request
ONSHAPE_AUTOMATION_TOOLS=open_page,list_documents,create_document,find_part_studios,create_feature_studio,read_feature_studio,write_feature_studio,get_featurescript_notices,insert_custom_feature,edit_custom_feature,get_features,get_parts,get_bounding_box,get_body_details,get_variables,set_variable,delete_feature,get_drawing,set_drawing_properties,open_drawing_sheet,zoom_drawing,set_drawing_configuration,get_drawing_view,add_dimensions,add_balloons,remove_broken_annotations,get_properties,set_properties,do_steps,take_screenshot
```

## Recording an interaction trace

To build a tool against a real success case (the "record, then replay" methodology), capture the user's actual clicks/keystrokes in the UI:

1. **Install the recorder** (once per tab/session):
   ```bash
   bun run scripts/install-observer.mjs
   ```
   Injects a MutationObserver + capture-phase click/keydown/input/change listeners into the live tab. Every interaction is appended to `window.__domLog` (capped at 8000 entries). Read-only — no fetch/XHR hooks, nothing external leaves the page. Idempotent (safe to re-run).

2. **Dump the trace** (background, keeps running until you Ctrl-C):
   ```bash
   bun run scripts/record-interactions.mjs <output.jsonl>
   ```
   Polls `window.__domLog` every 2s and appends fresh events as JSONL lines: `{t, kind, x, y, tag, text, cls, id, inDialog, key, nodes, ...}`.

3. **Jesse performs the interaction in the UI** (narrate it; every click is captured). Kill the dumper with Ctrl-C when done.

4. Feed the trace to the coding worker (e.g. DSH) so it can fix/replay the tool against the real verified path — see `notes/tool-verification-progress.md` for the in-repo workflow and the Mirror 2026-12-19 example.

Caveats:
- The observer lives in-page, so navigating the tab away wipes it — reinstall after navigation.
- The trace is best-effort DOM observation, not a screen recording — review it before acting on it.
- This is a dev-capture tool, not a production feature — it is not part of the MCP server and not exercised by any tool.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `ONSHAPE_AUTOMATION_TAB` | no | Explicit tab id to drive. If unset, the server uses a window of its own. |
| `ONSHAPE_AUTOMATION_TOOLS` | no | Comma-separated list of tools to expose (default: all). |
| `ONSHAPE_AUTOMATION_IMAGES` | no | `on-request` returns images only from `take_screenshot`. |
| `ONSHAPE_AUTOMATION_CHROME` | no | Browser to run (default: Chromium or Chrome from `PATH`). |
| `ONSHAPE_AUTOMATION_PROFILE` | no | Profile folder (default `~/.onshape-automation-chrome`). |
| `ONSHAPE_AUTOMATION_CDP_PORT` | no | Use an already running browser on this debugging port. |
| `ONSHAPE_LOGIN`, `ONSHAPE_PASSWORD` | no | If both are set, the server fills in the sign-in form itself. `bun run login` avoids storing a password. |
| `ONSHAPE_USER_ID` | no | Your Onshape user id. If unset, it is read from the signed-in session. |
| `ONSHAPE_MCP_HOST` | no | HTTP bind host (default `127.0.0.1`). |
| `ONSHAPE_MCP_PORT` | no | HTTP bind port (default `8471`). |
| `ONSHAPE_MCP_TOKEN` | no | If set, require `Authorization: Bearer <token>` on non-GET requests. |

## Limitations & Warnings

**This is not a drop-in, production-ready replacement for the public API.** Each tool drives a live application via DOM/CDP keystrokes and clicks, so:

- **UI-driven flows can break.** Tools rely on live-DOM control discovery and never hardcode selectors. If Onshape renames a control, a tool raises `not_supported` rather than silently misbehaving — that is the intended behavior.
- **Coordinates are viewport-relative.** Sketch tools take viewport pixel coordinates (`take_screenshot` first to inspect). Tools are best-effort and unverified live.
- **Unverifiable steps raise errors.** Any step that can't be verified — locating a control, committing a feature, detecting a new feature in the tree — throws `not_supported` with a reason instead of claiming success.
- **Shallow DOM surface.** Tools read whatever the app exposes in the DOM (the feature tree, the Parts list, document structure). `get_bounding_box` and `get_body_details` report real measurements, but always for the default configuration.
- **`eval_featurescript` and `create_sheet_metal_reform`** are `not_supported` by design (no FeatureScript engine in the browser; reform flow is not drivable reliably via CDP).
- **Account-level operations are out of scope.** New document/part studio creation is supported; deletions/replacement/removal stay in Onshape and are done manually.
- **Limited tests.** `bun test` covers helpers, not the tools against live Onshape. Verify against your own sandbox document.

## Terms of use

Onshape's [Terms of Use](https://onshape.com/en/legal/gov-terms-of-use) prohibit *any* robot, spider, scraper, or other automated means to access the Service for **data mining or extraction** — and separately prohibit scraping public documents. Onshape's own moderator (Jason_S, Feb 2020, in [this discussion](https://forum.onshape.com/discussion/13038/question-about-terms-of-use-and-automated-means-to-access-the-service)) confirmed that **automating your own model is fine**: *"You would be manipulating your model, not trying to uncover trade secrets/exploit Onshape. Full speed ahead on the automation of your model."*

This tool is designed around that scope: one logged-in user, one session, own model only. It never scrapes, never extracts data from public documents, never collects anything beyond what the user's own session already exposes. Do not use it to traverse other users' data or public documents.

Undocumented v14 app internals **can break** between Onshape app releases — this applies to the handful of direct v14 calls (and the keyboardshortcuts fallback), not to the CDP-driven tools. Do not rely on v14 for production-critical data extraction.

## License

MIT. Copyright (c) 2026 Jesse Foltz.
