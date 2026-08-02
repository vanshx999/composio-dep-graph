# Composio Tool Dependency Graph

A **dependency graph of Composio actions** for the **Google Super** (467 tools) and **GitHub** (893 tools) toolkits — showing which action must run *before* another, and exactly what value flows between them.

> **The core question the graph answers:** when an agent executes actions inside Composio, for each action it needs to know — *"which inputs can another action produce (and which action)?, and which must I ask the user for?"*

![Visualization](docs/graph-visualization.png)

## Quick start

Open **`graph.html`** in any browser (it is fully self-contained — no internet or server needed):

```sh
open graph.html
```

- **Tabs** — switch between *Google Super*, *GitHub*, and *All*.
- **Click a node** — the sidebar shows *"Needs from other tools"* (producer actions + the value they supply), *"User / context inputs"*, and *"Produces for other tools"*.
- **Search** — type `REPLY_TO_THREAD`, `drive`, `issue`, … to focus a single tool.
- **Drag** to pan, **scroll** to zoom. Layout is pre-computed, so it is instant and always responsive.

Try clicking `GOOGLESUPER_REPLY_TO_THREAD`:

```
GOOGLESUPER_LIST_THREADS ──thread_id──▶ GOOGLESUPER_REPLY_TO_THREAD
GOOGLESUPER_FETCH_EMAILS ──thread_id──▶ GOOGLESUPER_REPLY_TO_THREAD
```

## Why this graph exists

Some actions cannot execute until a *precursor action* has produced a value for them. For example, `GMAIL_REPLY_TO_THREAD` needs a `thread_id`, which you get from `GMAIL_LIST_THREADS` (or other actions). Similarly, a "send email" action needs a recipient email — which may itself come from a contacts lookup.

This graph encodes those *producer → consumer* relationships, so an agent can decide whether to **ask the user** or **run another action first**.

## Repository layout

| Path | What it is |
|------|------------|
| `graph.html` | **Interactive visualization** — self-contained (vis.js inlined), opens in any browser. |
| `graph.json` | The machine-readable graph: `nodes`, `edges`, and `toolSummary`. |
| `googlesuper_tools.json` / `github_tools.json` | Raw tool schemas pulled from the Composio SDK. |
| `docs/graph-visualization.png` | Static screenshot of the graph. |
| `src/fetch-tools.ts` | Pulls raw tool schemas from the Composio SDK into the `*_tools.json` files. |
| `src/analyze.ts` | Heuristic edge extraction (documented mentions + schema field matching). |
| `src/llm-enrich.ts` | LLM verification pass (OpenRouter) that prunes/confirms producers per parameter. |
| `src/merge.ts` | Merges all signals into the final `graph.json`. |
| `src/render-viz.ts` | Computes the static layout and emits `graph.html`. |
| `readme.md` | The original task brief. |

## Edge semantics

An edge `A ──param──▶ B` means: **running `A` produces the artifact `param` that `B` needs as input.** Arrow direction is always *producer → consumer*.

Every edge is tagged with a `method` that records how it was discovered (and its confidence):

| method | confidence | meaning |
|--------|-----------|---------|
| `description-param` | 1.0 | The tool's own schema explicitly says "use `A` to get this value". Highest precision — these are **documented** dependencies. |
| `description-tool` | 0.8 | The tool description references another action as a step. |
| `llm` | 0.9 | Producer candidates **verified/selected by an LLM** from the tool schema. |
| `schema-field` | 0.6 | **Inferred** mechanically: the required param is an identifier and the producer's output schema contains a matching field (e.g. `thread_id` ← `threads[].id`). |

## Example dependencies in the graph

**Gmail** — thread / message ids:
```
GOOGLESUPER_LIST_THREADS             ──thread_id──▶  GOOGLESUPER_REPLY_TO_THREAD
GOOGLESUPER_FETCH_EMAILS             ──thread_id──▶  GOOGLESUPER_REPLY_TO_THREAD
GOOGLESUPER_FETCH_MESSAGE_BY_THREAD_ID ──message_id──▶ GOOGLESUPER_ADD_LABEL_TO_EMAIL
GOOGLESUPER_FETCH_EMAILS             ──message_id──▶  GOOGLESUPER_ADD_LABEL_TO_EMAIL
```

**Google Calendar** — calendar / event ids:
```
GOOGLESUPER_LIST_CALENDARS ──calendar_id──▶ CREATE_EVENT / FIND_EVENT / ACL_* …
GOOGLESUPER_FIND_EVENT     ──event_id──▶  UPDATE_EVENT / DELETE_EVENT / GET_EVENT
```

**Drive / Sheets / Docs** — file / spreadsheet ids:
```
GOOGLESUPER_FIND_FILE / LIST_FILES ──file_id──▶ EDIT_FILE / COPY_FILE / ADD_FILE_SHARING_PREFERENCE
GOOGLESUPER_SEARCH_SPREADSHEETS     ──spreadsheet_id──▶ ADD_SHEET / AGGREGATE_COLUMN_DATA / FIND_REPLACE
GOOGLESUPER_SEARCH_DOCUMENTS        ──file_id──▶ CREATE_COMMENT / CREATE_FOOTER
```

**GitHub** — repo / issue / project ids:
```
GITHUB_GET_REPOSITORY       ──repo──▶  OPEN_ISSUE / CREATE_PR / LIST_*_FOR_REPOSITORY …
GITHUB_SEARCH_ISSUES_AND_PR ──issue_number──▶ UPDATE_ISSUE / COMMENT_ON_ISSUE / CLOSE_ISSUE
GITHUB_LIST_PROJECTS        ──project_id──▶ ADD_PROJECT_COLLABORATOR / UPDATE_PROJECT
```

## How the analysis works

1. **Fetch** — raw tool schemas from the Composio SDK (`getRawComposioTools`) for both toolkits, giving full JSON Schemas of inputs and outputs.
2. **Documented mentions** — scan every tool description *and* parameter description for references to other action slugs (e.g. `GOOGLESUPER_ACL_GET` says *"use GOOGLECALENDAR_LIST_ACL_RULES to find valid IDs"*). Doc names (`GMAIL_LIST_THREADS`) are normalized to raw slugs (`GOOGLESUPER_LIST_THREADS`).
3. **Schema field matching** — for each required identifier param (thread, message, file, spreadsheet, event, issue, PR, …), find `list/get/find/search` actions in the same toolkit whose **output schema** contains the corresponding id field (e.g. `threads[].id`), respecting object context to avoid false positives.
4. **LLM verification** — for Google Super tools with identifier inputs, an LLM reviews each param against its producer candidates, keeps the canonical producers, and marks genuinely user-supplied params as `user` — removing noisy heuristic matches.
5. **Merge & render** — all signals are merged into `graph.json`; a force-directed static layout is computed and baked into the self-contained `graph.html`.

## Run the pipeline yourself

```sh
bun install

# 1. refresh raw schemas (requires COMPOSIO_API_KEY)
COMPOSIO_API_KEY=your_key bun run src/fetch-tools.ts

# 2. heuristic edges
bun run src/analyze.ts

# 3. LLM verification (requires OPENROUTER_API_KEY in .env)
bun run src/llm-enrich.ts

# 4. final graph + visualization
bun run src/merge.ts && bun run src/render-viz.ts
open graph.html
```

## Stats

- **1,360 nodes** — 467 Google Super + 893 GitHub tools
- **790 dependency edges**, triaged by method:
  - 123 `description-param` (documented, highest confidence)
  - 120 `description-tool`
  - 174 `llm` (verified)
  - 373 `schema-field` (inferred)

## License

MIT
