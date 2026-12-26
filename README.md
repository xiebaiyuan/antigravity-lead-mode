<div align="center">

# antigravity-lead-mode

A native Lead workflow plugin for Google Antigravity: the Lead clarifies requirements, plans, delegates, and reports verified conclusions, while subagents explore, build in isolated workspaces, and run independent verification. Antigravity provides the subagent runtime; this plugin provides the discipline, control plane, write guard, and interactive decision inbox.

English | [中文](README.zh-CN.md)

</div>

## What it is

`antigravity-lead-mode` brings structured multi-agent orchestration to Antigravity without altering your everyday single-agent sessions. When inactive, it stays completely out of the way. When activated for a session, it enforces a clean split between the **control plane** (Lead) and the **work plane** (subagents).

Core components bundled in this plugin:

- **Lean standing trigger rule** ([rules/AGENTS.md](rules/AGENTS.md)): Under 25 lines with zero YAML frontmatter. Keeps default sessions untouched and activates Lead mode on demand.
- **MCP Control Plane Server** (`mcp_config.json`):
  - **Session lifecycle**: `lead_mode_activate` (supports `effort`, `cwd`, `goal`, `allow_reports`), `lead_mode_deactivate`, `lead_mode_status`.
  - **Shared task board**: `lead_task_create`, `lead_task_update`, `lead_task_list` with `priority` (`main` / `support` / `side`), `blocked_by` dependencies, and built-in `write_scope` overlap conflict detection.
  - **Non-blocking decision inbox + MCP App**: `lead_decision_post` (`single` / `multi` / `freeform`, IDs `dec-1`, `dec-2`, ...), `lead_decision_list` (opens the interactive **Lead Decision Inbox** / **Lead 决策箱** side-pane app displaying the current goal with automatic fallback `goal` → `anchor.md` → first user request, current focus, live step progress from `update_steps`, shared task board, real-time subagent status, and pending decisions, with 5s silent auto-sync while active and multi-session switching), `lead_decision_answer`, `lead_decision_clear`.
  - **Read-only activity inspection**: `lead_activity` discovers spawned subagents and reads bounded recent events from `<appDataDir>/brain/<subagent-id>/.system_generated/logs/transcript.jsonl` strictly for stall troubleshooting (never for progress polling).
- **Unified Lead + Swarm Sidecar panel — Lead Panel (`sidecars/lead_panel/`)**: Reuses the same zero-runtime-dependency single-file frontend (`app/inbox.html`, ~160 KiB) in dual-runtime mode (Sidecar HTTP bridge + MCP App), supporting multiple concurrent Sidecar windows. When a Sidecar is alive (verified via PID liveness check), `lead_mode_activate`, `lead_mode_status`, `lead_task_*`, and `lead_decision_*` return `openPanel` so activation, dispatch, task, and decision replies end with a `/swarm`-style one-click pill `[打开 Lead 看板](sidecar://antigravity-lead-mode/lead_panel/)`. When the Sidecar is disabled or stopped, `openPanel` is `null`—emitting zero dead links and falling back automatically to the `lead_decision_list` MCP App. Running as a Sidecar also unlocks host theme synchronization, dynamic tab titles (`setTabTitle`), click-to-jump conversation switching (`toggleConversation`), one-click file opening (`toggleAuxPane`) from decision reference links or file-level task `write_scope` paths, and **zero-interference unified Swarm observability**:
  - Stays clean in standard Lead sessions (the Swarm tab remains hidden).
  - Automatically surfaces the **Swarm** tab whenever the current session belongs to a native `/swarm` (from either the coordinator or any worker conversation), and auto-focuses it in standalone `/swarm` sessions.
  - Bundles three Swarm sub-views backed by read-only `.system_generated/swarm/` parsing (zero extra agent tokens): **Members** (live activity, model, step count, unread count, quota/error alerts, `stuck` badges for stalled workers, click-to-jump via `toggleConversation`, and a quick composer to message the coordinator), **Board** (load-earlier-messages pagination, clickable `#seq` jump links, `@mention` / `@#channel` / `@all` highlighting, plus channel, sender, and search filters), and **Graph** (pure inline SVG directed `@mention` graph with timeline playback and an `@all` edge expansion toggle).
- **Hooks (`hooks.json`)**:
  - **`PreToolUse` write guard**: While Lead mode is active on the root session, blocks direct writes to business source code and repo docs while allowing `.scratch/` ledgers (`anchor.md`, `leftovers.md`), `reports/` team digests, and the conversation artifact directory (subagents are unaffected).
  - **`PreInvocation` context reminder**: Injects concise active-session Lead status reminders (including the one-click Lead Panel shortcut while the Sidecar is alive) so boundaries stay visible across turns.
- **Two runtime skills**:
  - [skills/lead-mode/SKILL.md](skills/lead-mode/SKILL.md) plus four on-demand reference guides under `skills/lead-mode/references/`.
  - [skills/team-digest/SKILL.md](skills/team-digest/SKILL.md) for six-section end-of-effort team digests saved to `reports/<YYYY-MM-DD>-<effort>.md`.

## Quick start

1. **Install the plugin** from [xiebaiyuan/antigravity-lead-mode](https://github.com/xiebaiyuan/antigravity-lead-mode) into your Antigravity plugins directory and make sure it is enabled on the **Customizations** page:

   ```bash
   git clone https://github.com/xiebaiyuan/antigravity-lead-mode.git ~/.gemini/config/plugins/antigravity-lead-mode
   ```

   > **First install or upgrade to `0.3.0+`**: Because the **Lead Panel** Sidecar declares conversation callback permissions (`allows_user_interactions`), confirm and enable the Sidecar once on Antigravity's **Customizations** plugin page. If left disabled, all MCP tools stay functional and automatically fall back to the `lead_decision_list` MCP App with zero dead links.

2. **Activate on demand in any session**: Tell the agent **"开启 Lead 模式"** (or **"Start Lead mode"** / **"Orchestrate this in Lead mode"**).
3. The agent calls `lead_mode_activate`, loads the `lead-mode` skill, and begins acting strictly as Lead—clarifying requirements, scoping criteria `#1..#M`, delegating execution to subagents, and verifying evidence before reporting back.
4. When done, call `lead_mode_deactivate` (or ask the agent to exit Lead mode) to lift the `PreToolUse` write guard.

For local development, run `npm test` to execute the test suite and `npm run build:app` to rebuild `app/inbox.html` from `app/src/`.

## How delegation works

### 1. Control plane vs. work plane

The Lead handles requirement refinement, architecture tradeoffs, task decomposition, delegation, and evidence-backed reporting. Reading repositories, editing code, running builds/tests, checking logs, and verifying diffs go to subagents (`define_subagent`, `invoke_subagent`, `send_message`, `manage_subagents`, `manage_task`, and `run_workflow` for large mechanical fan-outs).

Two narrow exceptions let the Lead answer directly without spawning a member: trivial questions that need zero file reads or commands, and reading one or two local log lines when delegating would cost more than checking directly.

### 2. Priority triage, physical write isolation & task board

- **Three-tier triage**: Every task is tagged **Primary** (serves criterion `#k`), **Supporting** (blocking prerequisite with an explicit stop line), or **Side** (logged directly into `.scratch/<effort>/leftovers.md` and excluded from parallel queues until primary criteria pass).
- **Physical isolation via Antigravity `Workspace`**: Read-only scouts/verifiers and non-overlapping small edits use `Workspace: "inherit"`; parallel authors editing or building simultaneously use `Workspace: "share"`; high-risk refactors use `Workspace: "branch"`. Always integrate edits before calling `manage_subagents(kill)`.
- **Conflict detection**: `lead_task_create` and `lead_task_update` check `write_scope` overlaps on the shared task board so parallel tasks never silently collide.
- **Durable worklogs**: Write-enabled execution members maintain `.scratch/<effort>/worklog-<mate>.md` (append-only rounds) so progress survives long sessions and handoffs; read-only scouts and read-only verifiers do not need a worklog.

### 3. Passive wakeup (zero polling) & non-blocking decision inbox

Antigravity automatically wakes the Lead when a subagent sends a message or completes. The Lead dispatches all ready parallel subagents in one turn, states who was dispatched and what it is waiting for, and ends its turn immediately—never polling `manage_subagents(list)`, `lead_activity`, `lead_task_list`, or timers.

When a non-blocking tradeoff arises on one branch, the Lead posts it with `lead_decision_post` (`dec-1`, `dec-2`, ...) so you can answer asynchronously while independent primary tracks keep moving. Whenever the **Lead Panel** Sidecar is running, activation, dispatch, task, and decision replies end with a one-click `[打开 Lead 看板](sidecar://antigravity-lead-mode/lead_panel/)` pill (with direct conversation switching via `toggleConversation`, plus the unified **Swarm** tab for Members, Board, and `@mention` Graph replay in `/swarm` sessions); if the Sidecar is off, `lead_decision_list` opens the side-pane **Lead Decision Inbox** MCP App as a fallback.

### 4. Three-tier verification, guardrails & team digest

Members return a 4-state closing contract (`DONE`, `DONE_WITH_CONCERNS`, `BLOCKED`, `NEEDS_CONTEXT`) with four blocks (Conclusion / File List / Verification Output / Spec Deviations). All reports are treated as claims until verified:

- **Direct pass verification**: Docs/notes or small low-risk code edits (<= 3 files, no public contract/security/irreversible changes, full green deterministic command output + `git diff --stat`) verified read-only by the Lead.
- **Light diff verification**: Moderate code edits with strong automated test coverage audited read-only by a lightweight (`flash`) independent subagent for scope creep or silent test weakening.
- **Full independent verification**: Core architecture/contract/security changes, multi-member merges, complex under-tested logic, or post-rework changes independently re-run by a fresh non-implementing member.

Seven acceptance guardrails enforce a strict budget (max 1 independent verification per single round, max 2 across long-horizon efforts; max 2 total rework rounds; default-pass presumption with a strict 3-item blocker whitelist; verbatim 4-part defect packets; regression locks). Any effort with 2+ members or 2+ rounds finishes by writing a six-section digest to `reports/<YYYY-MM-DD>-<effort>.md` via `team-digest`.

## Comparison with built-in `/swarm`

Antigravity's built-in `/swarm` provides a host-level multi-agent runtime—including a shared message board, channels, context `fork`, in-place model switching, and a native Swarm UI. `antigravity-lead-mode` operates at the plugin layer as an engineering governance and control plane—adding a `PreToolUse` write guard, `write_scope` overlap checks, an asynchronous decision inbox, and tiered verification with stop-loss guardrails. Because they live at different layers, you can use either on its own or layer them together.

| Dimension | `antigravity-lead-mode` (this plugin) | Built-in `/swarm` |
|---|---|---|
| Role & layer | Plugin-level engineering orchestration protocol & control plane | Host-level multi-agent runtime (marked Preview & Quota Heavy) |
| Communication topology | Hub-and-spoke: member reports pass through Lead verification before forwarding | Mesh shared message board: `#seq` references, direct peer `@` handoffs, `#channel` threads, and recursive helper spawning by workers |
| Main-session write guard | `PreToolUse` hook blocks direct writes to business code and repo docs (with symlink traversal protection) | Prompt convention only; no tool-level hook enforcement |
| Write-scope conflict check | `lead_task_*` enforces overlap detection across relative-path `write_scope` entries | Informal division inside `brief`; no automated overlap check |
| Context fork & live model switch | Default `invoke_subagent` relies on self-contained prompts, `worklog`, and `handoff` files (switches to native primitives under explicit `/swarm`) | Native `fork` from any member's history, in-place model switch on `waiting` members with live quota checks, and one-shot sharding via `tasks`/`n` |
| Quota & model policy | Four-tier role-based routing (`flash` / `inherit` / `pro` / `flash_lite`) to manage cost | All members default to the coordinator's model, with optional standing `monitor` / `narrator` agents |
| UI & async decisions | Unified Lead + Swarm **Lead Panel** Sidecar + MCP App fallback (zero runtime deps, ~160 KiB single file, multi-window Sidecar, zero extra agent tokens): one-click `sidecar://` shortcut pill (with PID liveness check), host theme sync, dynamic tab titles (`setTabTitle`), shared task board, non-blocking single/multi/freeform decisions, one-click file opening (`toggleAuxPane`) from references or file-level `write_scope`, click-to-jump subagent/member cards (`toggleConversation`), and in `/swarm` sessions an automatic **Swarm** tab with live Members (including `stuck` badges and quick coordinator messaging), Board (load-earlier-messages pagination, `#seq` jump, `@mention` highlight, channel/search filters), and inline SVG `@mention` Graph replay | Native Swarm UI (Overview, message board, UI screenshot timeline); no async decision inbox |
| Scope, verification & stop-loss | Three-tier triage (Primary/Supporting/Side), `leftovers.md`, three-tier verification with 3-item blocker whitelist, caps on independent verification & rework (≤2 checks / ≤2 rounds), and 2-round stall stop-loss | Optional `verifier` and `[checkpoint]` incremental integration; no hard budget or rework stop-loss caps |
| Artifacts & cross-session continuity | `anchor.md` charter, append-only `worklog` files, and six-section `team-digest` closing report | Relies on persisted message-board `#seq` logs; no structured closing digest |

**When to use which:**

- **`antigravity-lead-mode` alone (default `invoke_subagent`)**: Everyday 2–4 member parallel work where quota control, strict write guards, and bounded verification matter most.
- **Built-in `/swarm` alone**: Ad-hoc high-concurrency sharding or rapid visual UI iteration when you only need a shared message board, direct peer handoffs, and the screenshot timeline without governance ledgers.
- **`/swarm` + `antigravity-lead-mode` together**: Large-scale parallel runs, frequent peer reviews, or long-running work that need live model switching and sharding—call `lead_mode_activate` inside `/swarm` to combine the host runtime with the write guard, write-scope conflict checks, async decision inbox, and stop-loss guardrails (see [skills/lead-mode/references/swarm-integration.md](skills/lead-mode/references/swarm-integration.md)).

## Platform boundaries & `/swarm` support

- **Model switching & context compaction**: Standard `invoke_subagent` does not support switching an existing subagent's model mid-flight or forcing context compaction from a plugin. When upgrading to `pro` after 2 stagnant rounds or recovering from context degradation, the member writes its `worklog` and `handoff-<mate>-<n>.md`, merges isolated workspace changes, and a fresh subagent takes over at the target `Model` tier (`inherit` / `pro` / `flash` / `flash_lite`).
- **`/swarm` compatibility**: When you explicitly start a `/swarm` session, `skills/lead-mode/references/swarm-integration.md` maps Lead workflows onto `swarm(action="add" / "status" / "model" / "kill" / "title" / "channel")` and message-board primitives (`post_message` / `read_board` / `swarm_wait`), including history-preserving mid-flight model switching via `swarm(action="model")`, `fork` with mandatory identity-switch headers, and zero-token unified Swarm observability inside **Lead Panel** (no standing `narrator` agent required). Outside explicit `/swarm` sessions, `swarm` tools are never called.

## Documentation index

| Document | Purpose |
|---|---|
| [rules/AGENTS.md](rules/AGENTS.md) | Standing session-activation trigger rule (<= 25 lines) |
| [skills/lead-mode/SKILL.md](skills/lead-mode/SKILL.md) | Core Lead operating discipline |
| [skills/lead-mode/references/member-models.md](skills/lead-mode/references/member-models.md) | Per-role `Model` tier selection (`inherit`/`pro`/`flash`/`flash_lite`) and escalation |
| [skills/lead-mode/references/long-horizon.md](skills/lead-mode/references/long-horizon.md) | Multi-round control loop, `anchor.md`, `N/M` progress ledger, and 2-round stall stop-loss |
| [skills/lead-mode/references/handoff-and-escalation.md](skills/lead-mode/references/handoff-and-escalation.md) | Context-degradation handoff (4-step ladder), worklog/handoff schemas, and plan-only specialist escalation |
| [skills/lead-mode/references/swarm-integration.md](skills/lead-mode/references/swarm-integration.md) | Compatibility guide for explicit `/swarm` sessions |
| [skills/team-digest/SKILL.md](skills/team-digest/SKILL.md) | Six-section end-of-effort team digest spec and 3-layer evidence sourcing |
| [GLOSSARY.md](GLOSSARY.md) | Shared domain glossary (Chinese) |

## Attribution & License

The Lead operating methodology, triage discipline, four-state closing contract, tiered verification guardrails, long-horizon stop-loss loop, and six-section team digest format are adapted from [xiebaiyuan/dsh-lead-mode](https://github.com/xiebaiyuan/dsh-lead-mode) (release `0.3.4`), re-architected from the ground up for Google Antigravity's native subagent, workspace isolation, hook, Sidecar, and MCP App architecture.

MIT + NO CLAUDE License (MITNC-1.0). Full text in [LICENSE](./LICENSE).

MIT terms for everyone except Anthropic, PBC and its affiliates, which get no license or right of any kind, including no right to access, train on, evaluate on, or mine this project.
