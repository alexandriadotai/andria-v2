# Alexandria v2 Feature Set

> **Baseline:** `main` at `a2cfb8ae0` (last merged PR: `#66`, Meta Ads Manager deep links).
> **Scope:** Grounded inventory of everything in the repository today (`PRODUCT.md`, `VISION.md`, `scripts/feature-map/feature-map.mjs`, `scripts/feature-map/parity.mjs`, merged PRs `#1`–`#66`, open PRs `#13`, `#56`–`#58`, `#67`, and nightly verification run `50011803186` on 2026-12-17), followed by fleshed-out specifications for existing features and prioritized **Proposals** for what to build next.

---

## 1. Executive Summary & Current Baseline

Alexandria v2 is built on a multi-surface agent runtime (web, API, worker, Slack, MCP connectors, computers, routines, and subagents) tailored to agents that run marketing for brands, starting with creators.

### Seven Core Capabilities (PRs `#49`–`#65`)

The recent capability push (`#49`–`#65`) shipped seven capabilities into `main`. Six were demonstrated in production during the last release; the seventh production proof remains open:

| #   | Capability                                                                           | Code Status           | Production Proof                                                                                | Key PRs & Files                                                                                                                                                                                                          |
| --- | ------------------------------------------------------------------------------------ | --------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | **Completion Recovery, Typed Source Diagnostics & Verified Workbook Delivery**       | Implemented           | Proven (workbook delivery)                                                                      | `#44`, `#47`, `#48`, `#49`, `#55`, `#60`; `packages/adapters/src/warehouse/source-diagnostics.ts`, `packages/adapters/src/warehouse/workbook-xlsx.ts`, `packages/adapters/src/runs/tools/run-tools-files.ts`             |
| 2   | **Slack Surface Parity, Channel Threading & Shared-Channel Privacy**                 | Partially implemented | Proven (shared Slack & DM privacy)                                                              | `#50`, `#59`, `#65`; `packages/contracts/src/spaces/space-policy.ts`, `apps/api/src/spaces/space-policy.ts`, `packages/adapters/src/runs/tools/run-tool-selection.ts`, `packages/db/src/messaging/messaging.ts`          |
| 3   | **Generalized Brand Ontology, Known-Unknowns Bootstrapping & SME Gold-Case Capture** | Partially implemented | Proven (one-brand ontology & gold cases)                                                        | `#16`, `#17`, `#38`, `#48`, `#51`, `#54`; `packages/adapters/src/warehouse/space-ontology.ts`, `packages/adapters/src/warehouse/brand-ontology-store.ts`, `packages/adapters/src/engine/space-engine-tools.ts`           |
| 4   | **Per-Action Approvals & Revision-Bound Space Inbox with Idempotent Resume**         | Partially implemented | Proven (revision-bound Inbox approvals)                                                         | `#52`, `#54`; `packages/adapters/src/inbox/space-inbox.ts`, `packages/adapters/src/engine/space-engine-tools.ts`, `packages/adapters/src/runtime/pi/tools/pi-runtime-tool-order.ts`                                      |
| 5   | **Event-Driven Proactivity & Idempotent Event Reducers**                             | Partially implemented | **Open** (authenticated `space.blocker` webhook reaching Space Inbox once, including on replay) | `#53`, `#59`, `#61`, `#63`; `packages/adapters/src/engine/event-reducer.ts`, `apps/api/src/webhooks/webhook.ts`, `packages/adapters/src/mcp/mcp-connector.ts`, `packages/adapters/src/routines/routine-failure-pause.ts` |
| 6   | **Workflow Compression, Meta-Loop Promotion Gate & Sandboxed `code_mode`**           | Partially implemented | Proven (sandboxed `code_mode`)                                                                  | `#53`, `#62`, `#64`; `packages/adapters/src/runtime/pi/tools/code-mode/`, `packages/adapters/src/routines/routine-script.ts`, `packages/adapters/src/engine/meta-loop.ts`, `infra/railway/Dockerfile`                    |
| 7   | **Outcome Scoreboard & Run/Cost Telemetry**                                          | Partially implemented | Proven (run & cost tracking)                                                                    | `#53`, `#54`, `#55`; `packages/adapters/src/engine/outcome-scoreboard.ts`, `packages/adapters/src/runs/executor/executor.ts`, `packages/adapters/src/engine/space-engine-tools.ts`                                       |

### Open PRs & Baseline Verification Health

- **PR `#67` (open — CI fix):** Fixes three failing Postgres journey tests on `main` (`finalizeRun` returning `messageId` after `#55`) and adds Postgres journey checks on PRs.
- **PRs `#56`, `#57`, `#58` (open — rename stack):** Rebranding stack moving user-facing/platform references to Alexandria. Not merged yet.
- **PR `#13` (open — parked & conflicting):** Durable Google Forms/Drive bulk ad upload pipeline. Parked because it conflicts with `main` and implements direct Meta Marketing API v21.0 transport instead of the requested Zernio MCP route.
- **Nightly verification run `50011803186` (2026-12-17, commit `bed3c9a81`):** Failed **11 web Playwright E2E tests** across shards 1, 2, 3, 5, and 6 (plus Playwright report upload failed due to missing `AWS_ACCESS_KEY_ID`):
  - `e2e/spaces/knowledge-panel.spec.ts:15` (Download button disabled state)
  - `e2e/settings/settings-shell.spec.ts:39` (settings navigation button state)
  - `e2e/bots/bot-organization.spec.ts:111` (bot reorder timeout)
  - `e2e/chat/choice-card.spec.ts:34` (choice card attribute check)
  - `e2e/bots/routine-crud.spec.ts:556` (change-trigger walkthrough count)
  - `e2e/chat/message-hover-actions.spec.ts:140` and `:419` (desktop hover & touch More actions)
  - `e2e/settings/app-marks.spec.ts:11` (light & dark visual/mark checks)
  - `e2e/settings/model-settings.spec.ts:768` and `:823` (device-code & pasted-code sign-in timeouts)

---

## 2. Current Feature Inventory

| ID      | Feature                                                                                                               | Status                                                                | Primary Evidence (PRs & Files)                                                                                                                                                                                                                                                                                                                             |
| ------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **F1**  | Completion Recovery, Source Blocker Diagnostics & Verified Workbook Delivery                                          | **Implemented**                                                       | `#44`, `#47`, `#48`, `#49`, `#55`, `#60`; `packages/adapters/src/warehouse/source-diagnostics.ts`, `packages/adapters/src/warehouse/workbook-xlsx.ts`, `packages/adapters/src/runs/tools/run-tools-files.ts`, `packages/adapters/src/warehouse/brand-warehouse.tool-definition.ts`                                                                         |
| **F2**  | Slack Surface Parity, Channel Threading & Shared-Channel Privacy                                                      | **Partially implemented**                                             | `#50`, `#59`, `#65`; `packages/contracts/src/spaces/space-policy.ts`, `apps/api/src/spaces/space-policy.ts`, `apps/web/src/pages/settings/SpacePolicySettings.tsx`, `packages/adapters/src/runs/tools/run-tool-selection.ts`, `packages/db/src/messaging/messaging.ts`                                                                                     |
| **F3**  | Brand Ontology, Known-Unknowns Bootstrapping & SME Gold-Case Capture                                                  | **Partially implemented**                                             | `#8`, `#16`, `#17`, `#38`, `#44`, `#48`, `#51`, `#54`; `packages/adapters/src/warehouse/space-ontology.ts`, `packages/adapters/src/warehouse/brand-ontology-store.ts`, `packages/core/src/ontology/brand-ontology.ts`, `packages/adapters/src/providers/messaging/slack/brand-evidence-telemetry.ts`, `packages/adapters/src/engine/space-engine-tools.ts` |
| **F4**  | Per-Action Approvals & Revision-Bound Space Inbox                                                                     | **Partially implemented**                                             | `#44`, `#52`, `#54`; `packages/adapters/src/inbox/space-inbox.ts`, `packages/adapters/src/engine/space-engine-tools.ts`, `packages/adapters/src/runtime/pi/tools/pi-runtime-tool-order.ts`, `packages/adapters/src/messaging/slack-block-actions.ts`                                                                                                       |
| **F5**  | Event-Driven Proactivity & Idempotent Event Reducers                                                                  | **Partially implemented**                                             | `#53`, `#59`, `#61`, `#63`; `packages/adapters/src/engine/event-reducer.ts`, `apps/api/src/webhooks/webhook.ts`, `packages/adapters/src/mcp/mcp-connector.ts`, `packages/adapters/src/routines/routine-failure-pause.ts`                                                                                                                                   |
| **F6**  | Sandboxed `code_mode`, Routine Script Replay & Meta-Loop Promotion Gate                                               | **Partially implemented**                                             | `#53`, `#62`, `#64`; `packages/adapters/src/runtime/pi/tools/code-mode/`, `packages/adapters/src/routines/routine-script.ts`, `packages/adapters/src/engine/meta-loop.ts`, `packages/db/prisma/migrations/20270207000000_routine_script/`, `infra/railway/Dockerfile`, `docs/code-mode.md`                                                                 |
| **F7**  | Outcome Scoreboard & Run/Cost Telemetry                                                                               | **Partially implemented**                                             | `#53`, `#54`, `#55`; `packages/adapters/src/engine/outcome-scoreboard.ts`, `packages/adapters/src/runs/executor/executor.ts`, `packages/adapters/src/engine/space-engine-tools.ts`                                                                                                                                                                         |
| **F8**  | Per-Brand Embedded DuckDB/Parquet Analytical Store & Meta/PostHog Sync                                                | **Implemented**                                                       | `#38`, `#40`, `#44`, `#45`, `#48`, `#49`, `#66`; `packages/adapters/src/warehouse/brand-warehouse.ts`, `brand-warehouse-sync.ts`, `brand-warehouse-tools.ts`, `warehouse-meta-publication.ts`, `warehouse-posthog.ts`, `observed-revenue.ts`, `posthog-aggregates.ts`                                                                                      |
| **F9**  | Multimodal Creative Enrichment & Closed-Taxonomy Classification                                                       | **Implemented**                                                       | `#33`, `#35`, `#44`, `#45`; `packages/core/src/enrichment/creative-enrichment.ts`, `entity-enrichment.ts`, `packages/adapters/src/warehouse/creative-semantics-worker.ts`, `packages/adapters/src/warehouse/creative-enrichment.prompt.ts`                                                                                                                 |
| **F10** | Slack Visual Reporting, Native Tables, Multi-Chart Compiler & Structured Presentation                                 | **Implemented**                                                       | `#1`, `#7`, `#9`, `#19`–`#25`, `#29`, `#32`, `#33`, `#36`, `#43`, `#46`; `packages/adapters/src/providers/messaging/slack/slack-charts.ts`, `slack-chart-spec.ts`, `slack-executive-chart.ts`, `slack-thinking-status.ts`, `packages/core/src/plot/visual-planner.ts`, `visual-thread-state.ts`, `packages/adapters/src/messaging/reply-presentation.ts`   |
| **F11** | Read-Only Connector Inference, Caching, Retry & Parallel Subagent Fast Path                                           | **Implemented**                                                       | `#3`, `#6`, `#14`, `#18`, `#27`, `#29`–`#31`, `#37`, `#45`; `packages/core/src/runs/action-approval.ts`, `packages/adapters/src/mcp/installed-connectors.ts`, `packages/adapters/src/runs/`                                                                                                                                                                |
| **F12** | Creator Vetting Carousel & M2–M4 Slack Action Gate Workflows                                                          | **Partially implemented**                                             | `#1`, `#3`, `#4`, `#34`, `#35`; `packages/adapters/src/messaging/slack-commands.ts`, `slack-block-actions.ts`, `packages/adapters/src/providers/messaging/slack/creator-action-gate.ts`, `creator-campaign.ts`, `creator-compliance.ts`, `creator-gate-store.ts`, `creator-scoreboard.ts`, `slack-routine-actions.ts`                                      |
| **F13** | Slack Correction-to-Eval Compiler                                                                                     | **Partially implemented**                                             | `#2`; `packages/adapters/src/providers/messaging/slack/creator-compliance.ts` (`compileSlackCorrectionToEval`, `evaluateDraftEvals`, `evaluatePayoutEvals`), `packages/adapters/src/messaging/slack-commands.ts`                                                                                                                                           |
| **F14** | Earned Autonomy Ladder & Override Auto-Demotion                                                                       | **Partially implemented**                                             | `#5`, `#10`; `packages/adapters/src/providers/messaging/slack/creator-scoreboard.ts`, `batch-ad-engine.ts` (`applyHumanAdOverride`), `packages/adapters/src/messaging/slack-block-actions.ts`                                                                                                                                                              |
| **F15** | 1,000-Ad Batch Compliance Reviewer, Ad-Group Allocator & Bulk Upload Pipeline                                         | **Partially implemented** (`#10`) / **Only planned & parked** (`#13`) | `#10` (`packages/adapters/src/providers/messaging/slack/batch-ad-engine.ts`, `slack-commands.ts`); open PR `#13` (conflicting/parked)                                                                                                                                                                                                                      |
| **F16** | Business Events, Confounds Index, Outcome Hill-Climber & Private Brand Repo Provisioner                               | **Partially implemented**                                             | `#4`, `#8`, `#11`, `#12`; `packages/adapters/src/providers/messaging/slack/brand-evidence-telemetry.ts`, `outcome-hill-climber.ts`, `brand-repo-provisioner.ts`, `apps/web/src/pages/integrations/IntegrationSetup.tsx`                                                                                                                                    |
| **F17** | Difficulty-Based Model Routing                                                                                        | **Only planned** (unwired library)                                    | `#9`; `packages/adapters/src/providers/messaging/slack/model-routing.ts` (referenced only in `p2-visuals-steering-evals.test.ts`)                                                                                                                                                                                                                          |
| **F18** | Offline Slack Replay, Feature Map Parity & Growth/Teammate Eval Suites                                                | **Partially implemented**                                             | `#12`, `#15`, `#23`, `#26`, `#33`, `#35`, `#42`, `#44`, `#45`, `#47`, open `#67`; `scripts/slack-turn.mjs`, `scripts/feature-map/feature-map.mjs`, `scripts/feature-map/parity.mjs`, `packages/testkit/src/evals/suites/growth-system.ts`, `slack-teammate.ts`, `docs/agent-verification.md`                                                               |
| **F19** | Inherited Core Platform (Web, API, Worker, Computers, Routines, Memory, Integrations, Pages, Approvals, Voice, Admin) | **Implemented**                                                       | `PRODUCT.md`, `VISION.md`, `scripts/feature-map/feature-map.mjs`, `#28` (pruned mobile, desktop, Exact, marketing site)                                                                                                                                                                                                                                    |

---

## 3. Fleshed-Out Specifications for Existing Features

### F1 — Completion Recovery, Source Blocker Diagnostics & Verified Workbook Delivery

- **Status:** Implemented (production-proven for workbook delivery).
- **User-Facing Behavior:**
  - When an operator asks for a multi-tab Excel deliverable (e.g., paid-media performance or creator CAC/LTV analysis), the agent queries the per-brand analytical store (`query_brand_warehouse`) and generates a real `.xlsx` workbook via `export_workbook` (`packages/adapters/src/runs/tools/run-tools-files.ts`, backed by `buildVerifiedXlsxWorkbook` in `packages/adapters/src/warehouse/workbook-xlsx.ts`).
  - Before delivering, `buildVerifiedXlsxWorkbook` inspects every tab and flags completely blank columns or constant-value numeric columns across 3+ rows so placeholder metrics do not silently ship.
  - `export_workbook` returns structured metadata alongside the file artifact: `verification` flags, per-metric source attribution (`readSpaceMetricSources`), `knownUnknowns` from the Space's brand ontology, `coverageWarning` (when a requested dimension has partial data), and `benchmarkWarning` (when external benchmarks are unverified).
  - If a connector fails during sync or query, `classifySourceError` (`source-diagnostics.ts`) translates the failure into a typed blocker category (`auth_expired`, `permission_denied`, `missing_route`, `missing_mapping`, `transient`, `unknown`) with a concrete operator remediation step.
  - Deferred tool reload (`#49`, upstream `#9133`) allows runs to recover when tool schemas change or reload mid-execution without losing the user's request.
- **What Is Missing or Incomplete:**
  - `blankColumns`, `constantNumericColumns`, `coverageWarning`, and `benchmarkWarning` are returned as advisory metadata to the model rather than enforcing a hard gate or automatic repair retry before the file can be attached to a user-facing reply.
  - `export_workbook` caps sheets at 1,000 rows and 120,000 cells with no streaming or paginated fallback for large ad-level exports.
  - `classifySourceError` relies on string/regex matching over raw error messages rather than structured provider error codes.
  - No native web spreadsheet preview beyond generic artifact download cards.
- **Acceptance Criteria:**
  1. Exporting a workbook with a populated metric table produces a valid `.xlsx` artifact whose cell values match the underlying DuckDB query result and reports zero blank/constant-column anomalies.
  2. When a column is all-null or constant across 3+ rows, `verification` flags the exact tab and column name, and the reply either excludes the unpopulated column or explicitly discloses the gap as a known unknown rather than substituting a proxy (such as AOV/CAC for cohort LTV).
  3. An expired OAuth token, missing permission, or unmapped ad account returns the exact typed category (`auth_expired`, `permission_denied`, `missing_mapping`) with a single actionable remediation step.
  4. Mid-run deferred tool reload resumes and completes the original prompt without dropping tool results or duplicating side effects.

---

### F2 — Slack Surface Parity, Channel Threading & Shared-Channel Privacy

- **Status:** Partially implemented (DM vs. shared-channel privacy proven in production).
- **User-Facing Behavior:**
  - Bots participate in Slack DMs and shared channels using native Slack thread replies (`#50`, upstream `#8737`) without blocking on subagent concurrency slots (`#9173`).
  - In shared channels, `teamChatRunFromOwner` (`packages/db/src/messaging/messaging.ts`) returns `false` whenever any inbound `ExternalMessage.kind !== "direct"`. Even when the Space owner `@mentions` the bot in a shared channel, the run cannot read owner private memory, personal recall, owner scratchpad, or private connector history.
  - When a Space policy enables `SPACE_SCOPED_TOOLS_CAPABILITY` (`capability:space_scoped_tools` in `packages/contracts/src/spaces/space-policy.ts`), shared Slack channels gain access to the Space's analytical, brand ontology, Inbox, and scoreboard tools (`run-tool-selection.ts`) without exposing personal tools.
- **What Is Missing or Incomplete:**
  - **Missing UI toggle:** `apps/api/src/spaces/space-policy.ts` preserves `capability:space_scoped_tools` when saving policies, but `spaceTools()` (lines 138–190) never emits it in `SpacePolicyView.tools`. As a result, Space owners have **no toggle** in `apps/web/src/pages/settings/SpacePolicySettings.tsx` to enable or disable shared-channel Space-scoped tool parity without direct API/database writes.
  - Shared messaging channel runs are excluded from `prepareRoutineScript` (`packages/adapters/src/routines/routine-script.ts`), limiting script-replay parity in channel-triggered automations.
  - Slack-specific commands in `slack-commands.ts` (`Andria, ...`) bypass the Space policy capability layer and read workspace-keyed local JSON files directly.
- **Acceptance Criteria:**
  1. An owner `@mention` or ambient message in any shared Slack channel never loads personal memory, private recall, or personal connectors (`teamChatRunFromOwner === false`), while an owner DM loads them normally.
  2. Space owners can toggle `capability:space_scoped_tools` directly in `SpacePolicySettings.tsx`; turning it off removes `query_brand_warehouse`, `space_ontology_manage`, `space_inbox_manage`, and `space_scoreboard_read` from shared-channel runs, and turning it on restores them while keeping personal tools excluded.
  3. Replies in shared channels stay inside the originating thread and respect Space-scoped tool availability identically to web group chats.

---

### F3 — Brand Ontology, Known-Unknowns Bootstrapping & SME Gold-Case Capture

- **Status:** Partially implemented (one-brand ontology and gold-case capture proven in production).
- **User-Facing Behavior:**
  - Each Space maintains a structured **brand ontology** storing domain entities (`product`, `creator`, `offer`, `page`, `owner`, `rule`, `source_of_truth`), aliases, governed metric definitions, acquisition-funnel mappings, creative taxonomy definitions, known unknowns, and SME-verified gold cases (`space-ontology.ts`, `brand-ontology-store.ts`).
  - Operators and agents manage entities, resolve aliases, record corrections, and inspect missing foundational facts (`computeKnownUnknowns`) through `space_ontology_manage` (`space-engine-tools.ts`), `set_brand_metric_definition` / `correct_classification` (`brand-warehouse-tools.ts`), and Slack `Andria, set ontology` / `Andria, ontology` commands (`slack-commands.ts`).
  - When a critical truth source is absent (for example, no `source_of_truth` mapped for cohort LTV or net revenue), `computeKnownUnknowns` surfaces the gap so reporting refuses to fabricate proxy numbers.
- **What Is Missing or Incomplete:**
  - **Three unmerged brand-knowledge stores exist in parallel:**
    1. `space_ontology.json` via `packages/adapters/src/warehouse/space-ontology.ts` (Space-scoped entities, aliases, known unknowns, `goldCases` — `#51`, `#54`).
    2. `brand_ontology.json` via `packages/adapters/src/warehouse/brand-ontology-store.ts` (Space-scoped `anchorTruth`, `acquisitionMappings`, `canonicalAngles`, `brandHandles`, `creativeGold` — `#38`, `#44`, `#48`).
    3. `BrandBrainStore` via `packages/adapters/src/providers/messaging/slack/brand-evidence-telemetry.ts` (Slack `workspaceKey` + `brandSlug` ontology, business events, evidence — `#8`, `#16`, `#17`).
  - **No automated gold-case replay:** `goldCases` saved via `recordSpaceCorrection` are persisted and counted by `space_scoreboard_read`, but no CI job or eval suite automatically replays them against updated prompts or queries to catch regressions.
  - **Single-replica file persistence:** Both `space_ontology.json` and `brand_ontology.json` live on local disk (`RAILWAY_VOLUME_MOUNT_PATH` / `/data`) with in-process JS locks (`spaceLocks` / `ontologyLocks`), not Postgres.
  - **No multi-brand production proof yet:** Isolation across multiple concurrent brands is unit-tested (`space-ontology.test.ts`), not yet proven across 2+ production brands.
  - **No web UI:** Operators cannot inspect or edit the brand ontology, resolve known unknowns, or review gold cases in `apps/web`.
- **Acceptance Criteria:**
  1. A single per-Space brand ontology store holds entities, aliases, governed metric definitions, acquisition mappings, creative taxonomy overrides, business confounds, compliance rules, known unknowns, and SME gold cases.
  2. Updating a definition or recording a correction from either Slack or web immediately reflects across `query_brand_warehouse`, `export_workbook`, creator compliance checks, and `space_ontology_manage`.
  3. Operating two distinct brands in separate Spaces produces zero cross-brand alias, metric, or gold-case leakage.
  4. Every captured gold case can be replayed automatically in the offline eval suite, failing the run when a prompt or query change regresses an SME-verified answer.

---

### F4 — Per-Action Approvals & Revision-Bound Space Inbox

- **Status:** Partially implemented (revision-bound Inbox approvals proven in production via tool calls).
- **User-Facing Behavior:**
  - Mutating tool calls in the runtime execute through serialized per-action approvals (`pi-runtime-tool-order.ts`, `#52` / upstream `#9141`) so concurrent mutating actions cannot race past approval gates.
  - Space Inbox (`packages/adapters/src/inbox/space-inbox.ts`) stores structured operator items (`approval`, `blocker`, `question`, `draft`, `reconnect`) keyed by `spaceId` and `itemId`, stamping each payload with a canonical SHA-256 `revisionHash` (`computeRevisionHash`).
  - Decisions (`approve`, `reject`, `resolve`) via `space_inbox_manage` require a matching `expectedRevisionHash` so approving an outdated draft fails cleanly instead of executing mutated parameters.
  - `executeApprovedInboxItem` enforces revision matching and idempotent execution state (`executing` -> `executed`) so duplicate triggers cannot double-execute a side effect.
- **What Is Missing or Incomplete:**
  - **`executeApprovedInboxItem` is not wired into live paths:** It is currently only invoked in `packages/adapters/src/inbox/space-inbox.test.ts`. Neither `space_inbox_manage` (`list` / `enqueue` / `decide` only), Slack Block Kit button handlers, nor the run executor calls it to resume an approved payload.
  - **No web Space Inbox page and no Slack Block Kit bridge:** `apps/web` has no Space Inbox route; Slack interactive buttons currently talk to two older systems (`run_choice_*` DM cards and `creator-gate-store.ts` / `andria_governed_*` buttons in `slack-block-actions.ts`), not `space-inbox.ts`.
  - **Local filesystem storage & locks:** Items live in `space_inbox_items/<sha256>.json` protected by an in-process `writeLocks` `Map`, unsuitable for multi-replica deployments.
  - **No owner notification or SLA escalation:** Enqueuing an Inbox item does not ping the assigned owner in Slack or web, nor expire/re-surface stale pending items.
- **Acceptance Criteria:**
  1. Approving an item via Slack interactive button, web Inbox, or `space_inbox_manage` verifies `expectedRevisionHash`, triggers `executeApprovedInboxItem` exactly once, and records the execution receipt.
  2. Mutating an item's payload after it is enqueued invalidates the prior `revisionHash`, causing stale approval clicks to reject with a clear "payload changed; review latest revision" prompt.
  3. Re-delivering the same approval click or webhook does not re-run the underlying external action (strictly idempotent resume).
  4. New `blocker`, `approval`, and `reconnect` items notify the configured Space owner on Slack and appear in a dedicated Space Inbox view in `apps/web`.

---

### F5 — Event-Driven Proactivity & Idempotent Event Reducers

- **Status:** Partially implemented (**7th production proof still open**).
- **User-Facing Behavior:**
  - External and internal signals route through `processSpaceEvent` (`packages/adapters/src/engine/event-reducer.ts`) against `DEFAULT_SPACE_EVENT_RULES`, deduplicated via atomic hard-linked markers (`processed_events/<sha256>.json`) so repeated deliveries never spawn duplicate Space Inbox items.
  - Three live producers are wired into `processSpaceEvent`:
    1. **Inbound webhooks** (`apps/api/src/webhooks/webhook.ts`, `#61`): Authenticated webhook payloads with `space.blocker` or `space.approval` types create Space Inbox items idempotently.
    2. **Organization MCP reconnect failures** (`packages/adapters/src/mcp/mcp-connector.ts`, `#59`): Emits `mcp.auth_expired` to enqueue a `reconnect` item in Space Inbox.
    3. **Shared scheduled routine failure pauses** (`packages/adapters/src/routines/routine-failure-pause.ts`, `#63`): Emits `routine.paused_after_failures` when a shared routine auto-pauses after consecutive failures (excluding private bots and personal `memberUserId` routines).
- **What Is Missing or Incomplete:**
  - **Open 7th production proof:** End-to-end verification in production that an authenticated `space.blocker` webhook event reaches Space Inbox exactly once—including on duplicate replay—has not yet been completed (covered only by unit tests in `webhook.test.ts` and `engine-primitives.test.ts`).
  - **Personal/user-owned MCP servers excluded:** `mcp-connector.ts` only emits `mcp.auth_expired` when `assignment.server.organizationId && !assignment.server.userId`.
  - **No Slack event producer rules:** `"slack"` is in `SpaceEventSource`, but `DEFAULT_SPACE_EVENT_RULES` contains zero Slack rules.
  - **Hardcoded rules & unwired routine trigger:** Spaces cannot configure custom reducer rules, and the `trigger_routine` reducer action has no live callback wired at ingress.
  - **Webhook response ambiguity when a routine also matches:** In `apps/api/src/webhooks/webhook.ts`, if a webhook triggers both `processSpaceEvent` and a matching routine, the handler returns the routine response without surfacing `inboxItemId` or deduplication state.
  - **Filesystem dedup scope:** Hard-link deduplication assumes API and worker processes share the same mounted volume.
- **Acceptance Criteria:**
  1. Sending an authenticated `space.blocker` webhook to production creates exactly one `blocker` item in Space Inbox; replaying the exact event ID returns a duplicate acknowledgement without creating a second item.
  2. Both organization-owned and Space-assigned user MCP auth expirations enqueue a single deduplicated `reconnect` Inbox item and notify the owner.
  3. Reducer deduplication is backed by a Postgres unique constraint (`spaceId`, `eventId`) so API and worker replicas enforce idempotency without shared local disk.
  4. Spaces can enable/disable event rules and bind eligible events to `trigger_routine` safely.

---

### F6 — Sandboxed `code_mode`, Routine Script Replay & Meta-Loop Promotion Gate

- **Status:** Partially implemented (sandboxed `code_mode` proven in production).
- **User-Facing Behavior:**
  - Agents can execute multi-step tool orchestration inside a restricted QuickJS-WASI sandbox running in pinned Deno 2 (`packages/adapters/src/runtime/pi/tools/code-mode/`, `infra/railway/Dockerfile` with `denoland/deno:bin-2.9.9` and `CODE_MODE_DENO=/usr/local/bin/deno`, `docs/code-mode.md`). Execution is bounded to 16 MiB heap, 60-second deadline, and 32 tool calls with no network/filesystem escape.
  - Scheduled timer routines (`packages/adapters/src/routines/routine-script.ts`, `#64`) can persist an encrypted `Task.routineScript` (`20270207000000_routine_script`) and replay it on subsequent scheduled runs to compress repeated multi-turn LLM orchestration into deterministic code execution.
  - `packages/adapters/src/engine/meta-loop.ts` (`#53`) defines `recordWorkflowTrace` and `evaluateScriptPromotion` to score repeated tool sequences on accuracy and cost before promoting them into reusable scripts.
- **What Is Missing or Incomplete:**
  - **`meta-loop.ts` is completely unwired:** `recordWorkflowTrace` and `evaluateScriptPromotion` are only called in `packages/adapters/src/engine/engine-primitives.test.ts`—neither `executor.ts` nor `routine-script.ts` records workflow traces or evaluates promotion thresholds.
  - **Shared-channel and event-driven routines excluded:** `prepareRoutineScript` explicitly returns `undefined` for `ctx.source.messagingChannelRun`, manual runs, webhook runs, and resumed runs.
  - **No operator inspection or rollback UI:** Operators cannot view, diff, audit, or disable a routine's saved `routineScript` in `apps/web` or Slack.
  - **Local test gating:** Deno execution tests in `code-mode.test.ts` are skipped unless `CODE_MODE_DENO` is set in the environment.
- **Acceptance Criteria:**
  1. `code_mode` executes bounded JS against permitted Space tools in production while rejecting filesystem, network, memory, and call-count overruns.
  2. Completed multi-tool runs emit workflow traces to `recordWorkflowTrace`; once a recurring pattern clears the promotion threshold (minimum runs, accuracy parity against gold cases, and no unapproved write drift), it proposes a script via Space Inbox or routine review before activating.
  3. Operators can inspect, test, and disable saved `Task.routineScript` artifacts from the routine detail page in `apps/web`.
  4. Read-only shared-channel scheduled digests can safely reuse verified routine scripts without leaking personal context.

---

### F7 — Outcome Scoreboard & Run/Cost Telemetry

- **Status:** Partially implemented (run and cost tracking proven in production).
- **User-Facing Behavior:**
  - Whenever a run finalizes, `finalizeRun` (`packages/adapters/src/runs/executor/executor.ts`, `#55`) writes a best-effort, idempotent `run:<runId>` outcome event via `recordOutcomeEvent` (`packages/adapters/src/engine/outcome-scoreboard.ts`) capturing tokens, turns, USD cost, duration, status, and whether the run completed autonomously (`humanInteractionCount === 0`).
  - `space_scoreboard_read` (`packages/adapters/src/engine/space-engine-tools.ts`, `#54`) aggregates outcome events alongside open Space Inbox items, known unknowns from the Space ontology, and captured gold cases to give an operator a single operational readout.
- **What Is Missing or Incomplete:**
  - **Raw `botId` as responsibility & missing `blocked` status:** `executor.ts` writes `responsibility: input.botId` (a raw identifier rather than a human-readable marketing responsibility such as `"Weekly Meta ROAS Brief"` or `"Creator Draft Compliance"`) and only emits `"completed"` or `"failed"`—never `"blocked"` even when a run stops on a source blocker or pending approval.
  - **Unbounded full-directory reads & no time windows:** `computeOutcomeScoreboard` reads every JSON file under `outcome_events/` on every call with no date-range filtering (e.g., 7d / 30d) or Postgres indexing.
  - **No web dashboard or Slack weekly digest:** Accessible only via the `space_scoreboard_read` tool.
  - **Split telemetry:** Coexists with the older `BrandBrainStore.summarizeUsage()` (`Andria, usage`) in `brand-evidence-telemetry.ts`.
- **Acceptance Criteria:**
  1. Every finalized run records a human-readable responsibility label (derived from bot/routine/workflow name, never a raw ID) and accurately distinguishes `completed`, `blocked`, and `failed`.
  2. `space_scoreboard_read` supports time windows (7d, 30d, 90d, all-time) backed by indexed Postgres queries rather than full-directory JSON scans.
  3. Operators can view the Space Outcome Scoreboard in `apps/web` and optionally subscribe a Slack channel to a scheduled weekly summary.

---

### F8 — Per-Brand Embedded DuckDB/Parquet Analytical Store & Meta/PostHog Sync

- **Status:** Implemented (for Meta via Zernio + PostHog).
- **User-Facing Behavior:**
  - Each Space gets an isolated local DuckDB + Parquet analytical store (`packages/adapters/src/warehouse/brand-warehouse.ts`, `brand-warehouse-sync.ts`, `brand-warehouse-tools.ts`) synced via `sync_brand_warehouse` and queried via read-only SQL (`query_brand_warehouse`).
  - Sync pulls Meta ad performance through Zernio (`warehouse-meta-publication.ts`, including Ads Manager `account_id` and `ad_url` deep links added in `#66`) and PostHog product/revenue events (`warehouse-posthog.ts`, `observed-revenue.ts`, `posthog-aggregates.ts`), publishing atomically via generation pointers with a 15-minute freshness TTL and metric-signature staleness fencing.
  - SQL validation enforces read-only execution and blocks unverified proxy substitutions via prompt and tool definitions (`brand-warehouse.tool-definition.ts`).
- **What Is Missing or Incomplete:**
  - **Connector coverage limited to Meta (via Zernio) and PostHog:** Schema placeholders exist for other channels, but TikTok Ads, Google Ads, Shopify, Stripe, Recharge, and creator payout ledgers are not synced.
  - **On-demand sync only:** No scheduled incremental background sync; max pull window is 90 days.
  - **Local volume storage only:** Parquet files live under `RAILWAY_VOLUME_MOUNT_PATH` / `/data`, tying Spaces to a single volume/replica.
- **Acceptance Criteria:**
  1. `sync_brand_warehouse` atomically refreshes Meta (via Zernio) and PostHog tables for a Space without serving partial reads during refresh.
  2. Every Meta ad row includes valid `account_id` and clickable `ad_url` deep links to Meta Ads Manager (`#66`).
  3. Read-only SQL guardrails reject DDL/DML, path traversal, and cross-Space file reads; stale snapshots automatically report their `syncedAt` timestamp and metric-signature mismatch.

---

### F9 — Multimodal Creative Enrichment & Closed-Taxonomy Classification

- **Status:** Implemented (for synced Meta ad creatives).
- **User-Facing Behavior:**
  - `creative-semantics-worker.ts` and `packages/core/src/enrichment/creative-enrichment.ts` enrich synced ad creatives using a closed taxonomy (angle, format, hook, persona, offer) cached across refreshes.
  - Operators can override misclassifications via `correct_classification` (`brand-warehouse-tools.ts`), which persists corrections in `brand__correction_eval` so future queries and refreshes respect human ground truth (`#44`, `#48`).
- **What Is Missing or Incomplete:**
  - Only runs on Meta ad creatives ingested through Zernio—not on inbound creator UGC drafts (Google Drive video/image submissions) prior to ad launch.
  - `correct_classification` is currently restricted to owner-DM surfaces and writes into `brand_ontology.json` rather than a unified brand ontology.
- **Acceptance Criteria:**
  1. Newly synced creatives receive deterministic closed-taxonomy classifications within the configured enrichment budget and are queryable in `query_brand_warehouse`.
  2. Operator overrides recorded via `correct_classification` immediately supersede model labels on subsequent queries and survive re-syncs.
  3. Unenriched creatives are labeled explicitly as pending/unclassified rather than fabricated.

---

### F10 — Slack Visual Reporting, Native Tables, Multi-Chart Compiler & Structured Presentation

- **Status:** Implemented.
- **User-Facing Behavior:**
  - Replies in Slack render native Block Kit tables, multi-type charts (`slack-charts.ts`, `slack-chart-spec.ts`, `slack-executive-chart.ts`), structured action buttons (`prepare_reply_chart` and `prepare_reply_actions` in `reply-presentation.ts`), question-aware thinking status (`slack-thinking-status.ts`), and DM failure notices (`#46`).
  - `visual-planner.ts` and `visual-thread-state.ts` prevent repetitive chart spam across turns in a thread and keep QuickChart URLs under Slack's 3,000-character limit.
- **What Is Missing or Incomplete:**
  - Two chart-generation paths coexist: structured `prepare_reply_chart` tool calls and legacy `[CHART:{...}]` inline tag parsing.
  - Chart rendering depends on external QuickChart URLs subject to the 3,000-character Slack image URL limit rather than first-party image rendering/upload for dense charts.
  - Visual thread state is Slack-specific rather than shared with web rich cards.
- **Acceptance Criteria:**
  1. Metric comparisons render as native Slack tables or readable charts within Slack's block and URL limits without truncating labels or leaking raw JSON/tag markup.
  2. Thinking status acknowledges user messages within 3 seconds with context-relevant progress, and terminal failures surface a clear notice instead of silent stalls (`#46`).
  3. Structured `prepare_reply_chart` / `prepare_reply_actions` output validates cleanly and degrades gracefully to formatted tables if image rendering fails.

---

### F11 — Read-Only Connector Inference, Caching, Retry & Parallel Subagent Fast Path

- **Status:** Implemented.
- **User-Facing Behavior:**
  - `action-approval.ts` and `read-only-tool-name.ts` classify read-only MCP/connector calls so analytics and inspection queries run without unnecessary approval friction while writes remain gated.
  - `installed-connectors.ts` caches read-only MCP responses (256-entry LRU, 90-second TTL), deduplicates concurrent identical calls, invalidates cache entries on writes, retries transient failures while respecting HTTP 429 cooldowns, and attaches self-correction hints on `isError`.
  - Read-only analytics subagents execute in parallel via a TLA+-verified join barrier (`#45`) using a no-sandbox fast path for lower latency.
- **What Is Missing or Incomplete:**
  - Cache is process-local in memory (not shared across multiple workers).
  - Read-only inference for third-party MCP servers without explicit annotations falls back to tool-name heuristics.
- **Acceptance Criteria:**
  1. Concurrent identical read-only connector queries coalesce to one upstream call and invalidate cleanly after any mutating tool call on the same connector.
  2. Parallel analytics subagents join deterministically without deadlocking or leaking partial results when one branch fails.
  3. Unknown or mutating connector tools default to approval-gated rather than read-only.

---

### F12 — Creator Vetting Carousel & M2–M4 Slack Action Gate Workflows

- **Status:** Partially implemented.
- **User-Facing Behavior:**
  - Provides Slack-native creator campaign controls (`slack-commands.ts`, `slack-block-actions.ts`, `creator-action-gate.ts`, `creator-campaign.ts`, `creator-compliance.ts`, `creator-gate-store.ts`, `creator-scoreboard.ts`):
    - Horizontal creator photo carousel with Prev / Next / Approve / Reject buttons and a 10-minute hold window before dispatch.
    - `Andria, stop` / `Andria, resume` workspace lane freeze.
    - `Andria, quote <creator> <amount>` / `counter` projected-CAC quote evaluation.
    - `Andria, check draft` FTC/disclosure/link compliance check and lock/bounce actions.
    - `Andria, mark paid` payout recording with eval cap checks.
    - `Andria, scorecard` / `graduation` Day-45 creator program scorecard.
    - Governed action approve/cancel buttons (`#34`) and opt-in routine promotion (`#35`).
- **What Is Missing or Incomplete:**
  - **No live Zernio launch on button click:** `prepareMetaShipperLaunch` (`creator-campaign.ts:369`) and the `andria_ship_launch:` button (`slack-block-actions.ts:507`) do **not** call Zernio; they set local status to `approved_for_launch` and instruct the user to type `@Andria Pilot create paused Meta ad ... via Zernio`.
  - **Placeholder external intake/compliance fallback:** `issueCreatorLinkWithMcp` and `checkDraftComplianceWithMcp` fall back to placeholder URLs (`https://anvilstudios.co/creator/<token>`) and basic text checks whenever an external `ALEXANDRIA_MCP` server is unset.
  - **Hardcoded brand assumptions:** `buildSuperpowerMetaAdName` and default slugs (`"superpower"`, `"canva-print"`) are baked into Slack command handlers instead of being read from the Space's brand ontology.
  - **Siloed persistence:** State lives in `/data/andria-action-gate.json` keyed by Slack `workspaceId`, disconnected from `space-inbox.ts`, `space-ontology.ts`, and Postgres.
  - **Missing real creator ops connectors:** No live integration for creator sourcing lists, Gmail/IG/TikTok DM outreach & thread tracking, signed usage-rights contracts, or real payout execution (Stripe/Wise/Tipalti).
- **Acceptance Criteria:**
  1. Every brand naming template, payout cap, target CAC, and required disclosure is read from the Space's brand ontology with zero hardcoded brand slugs.
  2. Approving a creator brief or launch routes through revision-bound Space Inbox (`space-inbox.ts`) and triggers real Zernio PAUSED ad creation with read-back verification.
  3. Creator draft upload uses a live intake destination (Google Drive or hosted upload route) and evaluates video/audio/caption disclosures before locking for paid amplification.
  4. Freezing a lane (`stop`) blocks all pending creator dispatches and ad launches across restarts until resumed.

---

### F13 — Slack Correction-to-Eval Compiler

- **Status:** Partially implemented.
- **User-Facing Behavior:**
  - Operators can type natural-language guardrails in Slack (`Andria, rule: ...`, `never ...`, `always ...`) which `compileSlackCorrectionToEval` (`creator-compliance.ts`) compiles into structured `EVAL-001`-style rules enforced by `evaluateDraftEvals` and `evaluatePayoutEvals`.
- **What Is Missing or Incomplete:**
  - Compiled rules only live in `creator-gate-store.ts` (`/data/andria-action-gate.json`) and only gate Slack creator draft/payout commands.
  - Disconnected from `space-ontology.ts` (`rule` entities / `goldCases`) and never evaluated during general agent runtime tool execution or ad launches.
- **Acceptance Criteria:**
  1. Rules authored via Slack or web persist as `rule` entities in the unified Space brand ontology.
  2. Both creator workflows and general mutating marketing actions evaluate active Space rules before execution, surfacing the exact rule ID when blocking or escalating to Space Inbox.

---

### F14 — Earned Autonomy Ladder & Override Auto-Demotion

- **Status:** Partially implemented.
- **User-Facing Behavior:**
  - `Andria, autonomy` renders an interactive Slack card (`buildAutonomyScoreboardCard` in `creator-scoreboard.ts`) showing the workspace's autonomy rung (e.g., `day1_approve` -> higher autonomy rungs) with Promote / Demote buttons (`slack-block-actions.ts`).
  - `applyHumanAdOverride` (`batch-ad-engine.ts`) automatically demotes autonomy when an operator overrides a proposed ad action.
- **What Is Missing or Incomplete:**
  - Disconnected from the core runtime's approval modes (`Ask` / `Auto` / `Never ask`) and Space Inbox—promoting or demoting on the Slack card does not alter whether real MCP write tools require approval.
  - Stored per Slack `workspaceId` in local JSON instead of per-Space, per-action-class in Postgres.
- **Acceptance Criteria:**
  1. Autonomy rungs are tracked per Space and per action class (e.g., creator outreach, PAUSED ad creation, budget changes, payouts) and directly govern whether the runtime auto-executes or routes to Space Inbox.
  2. Promotion requires meeting explicit accuracy and volume thresholds from the Outcome Scoreboard plus operator confirmation; any operator override immediately demotes that action class and logs the event.

---

### F15 — 1,000-Ad Batch Compliance Reviewer, Ad-Group Allocator & Bulk Upload Pipeline

- **Status:** Partially implemented (`#10` merged) / Only planned & parked (`#13` open).
- **User-Facing Behavior:**
  - `batch-ad-engine.ts` (`#10`) implements deterministic batch compliance review (`reviewAdBatch`), ad-group density allocation (`allocateAdGroups`), and paused launch orchestration (`launchAdBatchPaused`).
  - Open PR `#13` explored durable Google Forms/Drive intake and chunked resumable PAUSED uploads, but is conflicting and parked because it used direct Meta Marketing API v21.0 transport instead of Zernio.
- **What Is Missing or Incomplete:**
  - In `main`, `Andria, review batch` (`slack-commands.ts:172–265`) runs against a synthetic generator (`generateSyntheticTrybeBatch`), hardcodes `"canva-print"` / `"PRINT20"` compliance rules, and executes a dry-run callback (`dryrun_${p.adId}`) instead of real creative ingestion or Zernio ad creation.
  - No live Google Forms/Sheets/Drive ingestion, file-ID deduplication, durable batch checkpointing, or Zernio PAUSED upload exists on `main`.
- **Acceptance Criteria:**
  1. Real creator submissions from Google Forms/Sheets + Google Drive are ingested with file-ID deduplication and evaluated against the Space's brand ontology rules (not synthetic batches or hardcoded slugs).
  2. Approved batches allocate ads into ad sets respecting density limits, request one revision-bound Space Inbox approval with cost/count summary, and upload exclusively as `PAUSED` via Zernio MCP with idempotent checkpoint/resume and Meta Ads Manager deep links returned.
  3. Any per-item upload failure is isolated and retryable without duplicating already-created paused ads.

---

### F16 — Business Events, Confounds Index, Outcome Hill-Climber & Private Brand Repo Provisioner

- **Status:** Partially implemented.
- **User-Facing Behavior:**
  - `brand-evidence-telemetry.ts` (`#8`, `#11`) tracks business events/confounds (`Andria, log event`, `events`, `refresh evidence`) so performance swings caused by site outages, stockouts, or promos are not misattributed to ad creatives.
  - `outcome-hill-climber.ts` (`#11`) computes deterministic rule proposals from recorded 14-day outcomes and operator overrides (`Andria, hill-climb`).
  - `brand-repo-provisioner.ts` (`#4`, `Andria, provision brand <slug>`) scaffolds a per-brand private repository (or local staged directory) with secret-leak assertions; `IntegrationSetup.tsx` (`#12`) includes a Day-0 onboarding action.
- **What Is Missing or Incomplete:**
  - Evidence and 14-day net-of-refund outcomes are not automatically hydrated from `brand-warehouse.ts`, PostHog, or commerce/billing sources—they rely on manual `BrandBrainStore` writes.
  - `BrandRuleProposal` items are emitted as text only; they do not open a Space Inbox approval or update the brand ontology.
  - `brand-repo-provisioner.ts` does not stay in sync with `space_ontology.json`, `brand_ontology.json`, or Space rules.
  - The 70/30 hillclimb experiment has not been run (and remains out of scope until explicitly authorized).
- **Acceptance Criteria:**
  1. Business confounds (promos, stockouts, site incidents, tracking outages) are stored inside the unified brand ontology and surfaced automatically alongside metric anomalies in `query_brand_warehouse` and `export_workbook`.
  2. Outcome-based rule proposals are grounded in live verified analytical data and submitted as revision-bound Space Inbox drafts before altering any active brand rule.

---

### F17 — Difficulty-Based Model Routing

- **Status:** Only planned (unwired prototype library).
- **User-Facing Behavior:**
  - Intended to classify incoming queries by complexity (`classifyQueryDifficulty` in `packages/adapters/src/providers/messaging/slack/model-routing.ts`, `#9`) and route simpler queries to faster/cheaper models while reserving stronger models for complex analysis.
- **What Is Missing or Incomplete:**
  - **Completely unwired:** Never imported outside `p2-visuals-steering-evals.test.ts`.
  - Hardcodes outdated model slugs (`claude-sonnet-4.6`, `claude-haiku-4.5`) instead of reading configured workspace/bot connection settings (violating `AGENTS.md`'s rule against hardcoded provider/model config if wired as-is).
- **Acceptance Criteria:**
  1. Either remove the dead prototype file or wire routing through the workspace's configured model connection settings and verified `experiments` flags (`packages/contracts/src/experiments.ts`), measuring latency, cost, and rubric quality on the Outcome Scoreboard.

---

### F18 — Offline Slack Replay, Feature Map Parity & Growth/Teammate Eval Suites

- **Status:** Partially implemented (with active CI & nightly E2E gaps).
- **User-Facing Behavior:**
  - `pnpm verify:slack-turn` (`scripts/slack-turn.mjs`, `docs/agent-verification.md`) replays real Slack interactions offline through the full pipeline.
  - `packages/testkit/src/evals/suites/growth-system.ts` (L1–L3, `Eval-Q`, `Eval-V`, `Eval-E`/`Eval-A`) and `slack-teammate.ts` (16 scenarios) evaluate analytical rigor, visual clarity, and Slack teammate behavior.
  - `scripts/feature-map/feature-map.mjs` and `scripts/feature-map/parity.mjs` map platform features to web routes, tests, and checks.
- **What Is Missing or Incomplete:**
  - **Alexandria blind spot in `feature-map.mjs`:** Only one Alexandria feature (`slack-turn`) is registered in `feature-map.mjs`; none of F1–F16 are tracked for parity or coverage.
  - **Failing Postgres tests on `main`:** Three Postgres journey tests are red on `main` pending PR `#67`.
  - **11 failing nightly web E2E tests:** Run `50011803186` (2026-12-17) failed 11 tests across 5 shards plus Playwright report upload (`AWS_ACCESS_KEY_ID` missing).
  - **Live eval drift:** Recent PRs (`#48`–`#66`) mostly ran unit tests without `pnpm test:evals:compare`.
- **Acceptance Criteria:**
  1. `main` is green on Postgres journey tests (`#67` resolved) and all 11 failing nightly web E2E tests are triaged and passing, with Playwright report upload configured.
  2. Every active Alexandria capability (F1–F16) is represented in `scripts/feature-map/feature-map.mjs` with linked unit/integration/eval checks verified by `parity.mjs`.
  3. Prompt and tool-definition changes run `pnpm test:evals:compare` including captured Space brand ontology gold cases.

---

### F19 — Inherited Core Platform (Web, API, Worker, Computers, Routines, Memory, Integrations, Pages, Approvals, Voice, Admin)

- **Status:** Implemented (web + API + worker + Slack active; mobile, desktop, Exact, and marketing site pruned in `#28`).
- **User-Facing Behavior:**
  - Multi-tenant Spaces, bots, group chats, subagents, scheduled/webhook/event routines, isolated computers/sandboxes, Pages/artifacts/Board, Vault secrets, MCP connectors/skills/plugins, memory & recall, approval cards, voice/meetings, billing, and `/admin` console (`PRODUCT.md`, `VISION.md`, `scripts/feature-map/feature-map.mjs`).
- **What Is Missing or Incomplete:**
  - Brand identity/naming migration to Alexandria is open in PR stack `#56`–`#58`.
  - Some legacy entries and docs from pruned surfaces remain (`README.md`, `PRODUCT.md`, and `feature-map.mjs` entries like `phone-server-pairing` and `client-updates`).
- **Acceptance Criteria:**
  1. Naming and documentation align with the active Alexandria web/API/worker/Slack footprint once the `#56`–`#58` rename decision is settled.
  2. Pruned surface references no longer fail parity or confuse new operators.

---

## 4. Proposed Next Features (Priority Order)

> **All items in this section are PROPOSALS.** Each proposal is tied directly to gaps found in Sections 1–3 and aimed at Alexandria's core mission: agents that run marketing for brands, starting with creators.

### Proposal P0 — Close the 7th Production Proof, Stabilize Baseline CI, and Move Operational State to Postgres

- **Gap Addressed:** Open 7th production proof (F5), failing Postgres journey tests (`#67`) and 11 nightly E2E failures (F18), and single-replica local JSON/hard-link persistence across `space-ontology.ts`, `brand-ontology-store.ts`, `space-inbox.ts`, `outcome-scoreboard.ts`, and `event-reducer.ts`.
- **Proposed Behavior:**
  1. Execute and record the production proof for an authenticated `space.blocker` webhook reaching Space Inbox once—and deduplicating on replay.
  2. Resolve the baseline CI failures (`#67` Postgres tests + the 11 failing nightly E2E specs + Playwright artifact credentials) so new work lands on a trustworthy green baseline.
  3. Migrate Space Inbox, Event Reducer deduplication keys, Outcome Scoreboard events, and the unified Brand Ontology from local `/data/*.json` + in-process `Map` locks to Postgres tables (using backward-compatible additive migrations and transactions/leases per `AGENTS.md`).
- **Subsystems & Risks:** `packages/db/prisma/schema.prisma` + migrations, `packages/adapters/src/inbox/`, `packages/adapters/src/engine/`, `packages/adapters/src/warehouse/`, `apps/api/src/webhooks/`. Main risk is preserving zero-downtime migration compatibility and importing existing Railway `/data` JSON files during cutover.

### Proposal P1 — Unify the Brand Ontology (Single Source of Truth) + Multi-Brand Proof + Web Inspector

- **Gap Addressed:** Three unmerged stores (`space_ontology.json`, `brand_ontology.json`, `BrandBrainStore`), un-replayed gold cases, missing multi-brand production proof, and no web UI (F3, F13, F16).
- **Proposed Behavior:**
  1. Consolidate entities (`product`, `creator`, `offer`, `page`, `owner`, `rule`, `source_of_truth`), governed metric definitions, acquisition mappings, creative taxonomy overrides, business confounds, compliance rules, known unknowns, and SME gold cases into one per-Space **brand ontology**.
  2. Wire every reader/writer (`space_ontology_manage`, `set_brand_metric_definition`, `correct_classification`, `query_brand_warehouse`, `export_workbook`, creator compliance checks, and Slack commands) to that single source of truth.
  3. Add an automated gold-case replay harness (`pnpm test:evals` / offline check) that verifies recorded SME gold cases against current prompts and queries.
  4. Ship a clean Space-level **Brand Ontology** page in `apps/web` showing entities, known unknowns checklist (with one-click resolution), active rules, and captured gold cases.
  5. Run a live 2-brand production proof confirming zero cross-brand leakage.
- **Subsystems & Risks:** `packages/core/src/ontology/`, `packages/adapters/src/warehouse/`, `packages/adapters/src/providers/messaging/slack/`, `apps/api/`, `apps/web/src/pages/spaces/`. Main risk is reconciling overlapping field schemas across the three legacy stores without losing existing brand definitions.

### Proposal P2 — End-to-End Space Inbox Execution, Slack Interactive Cards & `SpacePolicy` Toggle

- **Gap Addressed:** `executeApprovedInboxItem` is unwired outside tests; no Slack Block Kit cards or web UI for Space Inbox; missing `capability:space_scoped_tools` toggle in `SpacePolicySettings.tsx`; missing owner alerts (F2, F4).
- **Proposed Behavior:**
  1. Expose `capability:space_scoped_tools` in `apps/api/src/spaces/space-policy.ts` (`spaceTools()`) so Space owners can toggle shared-channel Space-scoped tool parity from `SpacePolicySettings.tsx`.
  2. Wire `executeApprovedInboxItem` into the live approval resume path (Slack Block Kit button handler, web Inbox approve action, and `space_inbox_manage`) with strict `revisionHash` verification and idempotent receipt logging.
  3. Route Slack interactive approvals (`approval`, `blocker`, `reconnect`, `draft`) through Space Inbox cards—retiring the parallel `/data/andria-action-gate.json` approval silo—and notify assigned Space owners on Slack when new items arrive.
  4. Add a Space Inbox view in `apps/web` with filters (`pending`, `executed`, `rejected`), payload diffing on stale revisions, and one-click approve/reject/reconnect actions.
- **Subsystems & Risks:** `packages/adapters/src/inbox/space-inbox.ts`, `packages/adapters/src/messaging/slack-block-actions.ts`, `apps/api/src/spaces/space-policy.ts`, `apps/web/src/pages/settings/SpacePolicySettings.tsx`, new Inbox route in `apps/web`. Main risk is keeping Slack card interaction payloads under Slack's action-value size limits while carrying `spaceId`, `itemId`, and `revisionHash`.

### Proposal P3 — End-to-End Creator Operations Loop (Sourcing -> Outreach -> Brief/Intake -> Multimodal Compliance -> Usage Rights -> Payout)

- **Gap Addressed:** Creator workflows in Slack rely on placeholder portal URLs, hardcoded brand slugs (`superpower`, `canva-print`), manual Zernio prompts, and disconnected JSON ledgers (F12, F13).
- **Proposed Behavior:**
  1. Model creators, briefs, drafts, usage-rights windows (e.g., 90-day whitelisting/paid-usage expiry), and payout milestones inside the Space's **brand ontology** and Postgres operational tables (removing all hardcoded brand defaults).
  2. Connect provider-neutral tools already supported by the platform: Gmail/DM outreach & rate-negotiation drafts grounded in the brand's live target CAC (`query_brand_warehouse`), real Google Drive / hosted brief upload intake, and structured creator roster tracking.
  3. Extend multimodal creative enrichment (F9) to inbound creator UGC drafts (video/audio transcript + visual frames) to check brand brief requirements, FTC `#ad` disclosures, banned medical/product claims, and landing-page match against the brand ontology's active rules before locking a draft.
  4. Route creator approvals, contract/usage-rights sign-off, and payouts through revision-bound Space Inbox items with audit receipts and automated Day-45 creator CAC/LTV scorecards.
- **Subsystems & Risks:** `packages/adapters/src/providers/messaging/slack/creator-*.ts`, `packages/core/src/enrichment/`, `packages/adapters/src/inbox/`, `packages/adapters/src/warehouse/`, MCP connector integrations (Gmail, Google Drive, Zernio, payout provider). Main risk is video transcription/frame inspection latency and avoiding over-coupling to a single creator CRM or payout vendor (keep behind provider-neutral interfaces per `AGENTS.md`).

### Proposal P4 — Zernio-Routed Bulk Creator Ad Launch Pipeline (Superseding Parked PR `#13`)

- **Gap Addressed:** `Andria, review batch` runs synthetic data + dry-run stubs (F15); `andria_ship_launch:` does not call Zernio (F12); parked PR `#13` conflicts with `main` and bypasses Zernio with direct Meta API calls.
- **Proposed Behavior:**
  1. Ingest real creator deliverables from Google Sheets/Forms + Google Drive with Drive `fileId` deduplication and per-brand naming conventions read from the brand ontology.
  2. Run deterministic compliance review (`reviewAdBatch` backed by brand ontology rules + multimodal draft checks) and ad-group density allocation (`allocateAdGroups`).
  3. Enqueue one revision-bound Space Inbox approval summarizing creative count, target campaign/ad sets, naming preview, and PAUSED-only guarantee.
  4. On approval, execute chunked, resumable, idempotent **PAUSED** ad creation exclusively through the **Zernio MCP route**, perform read-back verification, and post a Slack summary table with clickable Meta Ads Manager deep links (`ad_url`, `#66`).
- **Subsystems & Risks:** `packages/adapters/src/providers/messaging/slack/batch-ad-engine.ts`, `creator-campaign.ts`, `slack-commands.ts`, `slack-block-actions.ts`, `packages/adapters/src/inbox/`, Zernio MCP adapter. Dependencies: Zernio MCP tool capabilities for media upload + paused ad/adset creation and rate-limit handling. Main risk is partial batch failure mid-upload, mitigated by per-item idempotency keys and resumable checkpoints.

### Proposal P5 — Expand Marketing & Commerce Data Connectors for True Closed-Loop Attribution

- **Gap Addressed:** `sync_brand_warehouse` only syncs Meta (via Zernio) and PostHog (F8); cohort LTV, net-of-refund revenue, TikTok/Google paid media, and creator attribution remain `knownUnknowns` for most brands (F1, F16).
- **Proposed Behavior:**
  1. Add provider-neutral sync adapters into the per-brand analytical store for **Shopify / Stripe** (orders, refunds, subscriptions, 14-day/30-day cohort net revenue) and **TikTok Ads / Google Ads** (spend, impressions, clicks, creative metadata) alongside Meta + PostHog, plus creator fee + affiliate/discount-code attribution.
  2. Add scheduled incremental background sync routines (using Graphile Worker backup jobs + Postgres leases per `AGENTS.md`) so operators get warm data without waiting on full 90-day pulls.
  3. Feed real 14-day net-of-refund outcomes directly into `outcome-hill-climber.ts` and creator Day-45 scorecards, and upgrade `export_workbook` anomaly checks from advisory warnings to configurable strict mode (auto-retry or block blank/constant columns).
- **Subsystems & Risks:** `packages/adapters/src/warehouse/`, `packages/adapters/src/providers/`, worker scheduling. Main risk is schema normalization across ad networks and attribution identity joining (UTM / coupon / creator code -> order -> refund).

### Proposal P6 — Operationalize Event-Driven Proactivity & Automated Workflow Compression

- **Gap Addressed:** `meta-loop.ts` is unwired (F6); `mcp.auth_expired` skips user-owned servers (F5); no Slack reducer rules or configurable per-Space rules (F5); shared-channel routines skip script replay (F6).
- **Proposed Behavior:**
  1. Extend `processSpaceEvent` to cover Space-assigned user MCP connections, Slack channel/thread triggers (e.g., new creator brief posted or urgent performance alert), and per-Space configurable rules with `trigger_routine` wired to the routine runner.
  2. Wire `recordWorkflowTrace` into `executor.ts` and `evaluateScriptPromotion` into scheduled routines so repeated multi-turn workflows (weekly brand reporting, daily spend/ROAS checks, creator intake triage) automatically propose compressed `code_mode` routine scripts via Space Inbox once they pass accuracy parity.
  3. Enable safe read-only `routineScript` reuse for shared Slack channel scheduled digests, and add a routine script inspector/rollback panel in `apps/web`.
- **Subsystems & Risks:** `packages/adapters/src/engine/event-reducer.ts`, `meta-loop.ts`, `packages/adapters/src/mcp/mcp-connector.ts`, `packages/adapters/src/routines/routine-script.ts`, `packages/adapters/src/runs/executor/executor.ts`, `apps/web`. Main risk is promoting brittle scripts when upstream tool schemas drift; mitigated by mandatory fallback to full agent execution on script error plus auto-demotion.

### Proposal P7 — Unified Autonomy Governance, Named Responsibilities & Web Outcome Scoreboard

- **Gap Addressed:** Earned Autonomy Ladder is disconnected from runtime approval gates (F14); Outcome Scoreboard logs raw `botId` and omits `blocked` status, time windows, and web UI (F7).
- **Proposed Behavior:**
  1. Bind Earned Autonomy rungs (per Space, per action class) directly to the core runtime's approval gate so autonomy promotion/demotion actually governs whether actions auto-run or queue in Space Inbox.
  2. Enrich `recordOutcomeEvent` in `executor.ts` with human-readable responsibility names (bot/routine/workflow label) and explicit `blocked` status when a run halts on a source blocker or pending approval.
  3. Ship a Space **Outcome Scoreboard** view in `apps/web` (7d / 30d / 90d trends for autonomous completion rate, cost per completed task, blocked reasons, pending Inbox SLA, and gold-case pass rate) plus an opt-in weekly Slack digest.
- **Subsystems & Risks:** `packages/adapters/src/engine/outcome-scoreboard.ts`, `packages/adapters/src/runs/executor/executor.ts`, `packages/adapters/src/providers/messaging/slack/creator-scoreboard.ts`, `apps/api/`, `apps/web`.

### Proposal P8 — Expand Feature Map Parity & Release Verification for Alexandria Capabilities

- **Gap Addressed:** `scripts/feature-map/feature-map.mjs` tracks only `slack-turn` for Alexandria; live eval comparisons are easy to skip (F18).
- **Proposed Behavior:**
  1. Register all active Alexandria capabilities (F1–F16) in `scripts/feature-map/feature-map.mjs` with explicit Slack, API, worker, and web surface coverage checked by `scripts/feature-map/parity.mjs`.
  2. Retire stale pruned-surface entries (`phone-server-pairing`, `client-updates`) once confirmed unused, and consolidate dual Slack chart paths onto `prepare_reply_chart`.
  3. Gate prompt and tool-definition PRs with deterministic offline evals + Space brand ontology gold-case replay.
- **Subsystems & Risks:** `scripts/feature-map/feature-map.mjs`, `scripts/feature-map/parity.mjs`, `packages/testkit/src/evals/`, `.github/workflows/`.

---

## 5. Open Questions for Review

1. **Postgres migration timing vs. feature velocity:** Should migrating Space Inbox, brand ontology, Event Reducer dedup, and Outcome Scoreboard from local `/data` JSON files to Postgres (Proposal P0) happen immediately before onboarding additional brands, or stay on single-replica Railway volume while creator workflows ship first?
2. **Disposition of open PRs (`#67`, `#56`–`#58`, `#13`):**
   - Ready to land `#67` first to restore green Postgres CI on `main`?
   - Should the rename stack (`#56`, `#57`, `#58`) merge now or wait until the feature roadmap settles?
   - Confirm closing `#13` and rebuilding bulk PAUSED ad upload strictly on the Zernio MCP route (Proposal P4).
3. **Creator workflow integration stack:** For the initial creator-marketing loop (Proposal P3), which concrete systems should be first-class connectors behind provider-neutral interfaces (e.g., Gmail + Google Drive/Sheets + Zernio + Stripe/Wise, or Notion/Airtable/creator discovery tools)? Should creator draft upload use Google Drive folders or a hosted Alexandria intake link?
4. **7th production proof target:** Which Space and bot webhook endpoint should be used to run and verify the remaining production proof (authenticated `space.blocker` webhook reaching Space Inbox once, including on replay)?
5. **Slack-first vs. Web control plane priority:** Which web surfaces matter most right now—Space Inbox, Brand Ontology & Known-Unknowns editor, Outcome Scoreboard, or only the missing `capability:space_scoped_tools` toggle in `SpacePolicySettings.tsx` while keeping daily ops in Slack?
6. **Legacy `Andria, ...` Slack commands vs. natural-language runtime tools:** Should regex-matched commands in `slack-commands.ts` (including hardcoded `superpower` / `canva-print` defaults and synthetic batch commands) be deprecated in favor of unified Space tools (`space_ontology_manage`, `space_inbox_manage`, `space_scoreboard_read`)?
7. **Next marketing & commerce connectors after Meta (Zernio) + PostHog:** Which channel/truth source unlocks the highest immediate value for initial brands—Shopify/Stripe net-of-refund revenue for cohort LTV, or TikTok Ads / Google Ads via Zernio/connectors?
8. **Difficulty-based model routing (`model-routing.ts`) and private brand repo provisioning (`brand-repo-provisioner.ts`):** Should these be kept on the roadmap and wired into the core runtime, or removed as unused prototypes to keep the codebase lean?
