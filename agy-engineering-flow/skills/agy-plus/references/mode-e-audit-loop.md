# Mode E: `deep` / `audit-loop` Outer Batch Orchestrator (`v2.10.0`)

Load this reference **only** when the user explicitly invokes `/agy-plus` in **Mode E** (`deep`, `deep all`, `audit`, or `audit-loop`, with optional flags `exit=p2`, `include-opt`, `max_batches=<1..5>` default `max_batches=3`).

Use Mode E when the goal is **"discover as many real bugs & optimizations as possible once, then autonomously close every safe code batch behind strict guardrails"** — without human clipboard ping-pong.

---

## Multi-Batch Isolation & `BASE_SHA` Drift Guard

When running `>=2` batches (or when concurrent sessions / unrelated dirty files exist):
1. Create an **isolated run-level `git worktree`**, record **`BASE_SHA=$(git rev-parse HEAD)`**, and run a fast **dependency/env preflight** (check `node_modules` / Go cache / lockfile / `.env` readiness; never commit secrets or force-symlink broken binaries).
2. If the worktree cannot satisfy dependencies offline, **explicitly degrade to sequential single-workspace execution** instead of running broken tests.
3. Before integrating results back into the main checkout, verify `HEAD == BASE_SHA`; if a concurrent session advanced `HEAD`, **STOP auto-merging**, preserve the worktree branch/patch, and report the drift instead of overwriting concurrent commits.
4. Per-batch local checkpoint commits are allowed **ONLY** when explicitly pre-authorized in the invocation; otherwise preserve uncommitted diffs per batch and never push/deploy/mutate prod.

---

## Stage 0 — Quick Baseline & Single Read-Only Deep Discovery + 4-Bucket Triage (Run ONCE)

1. Run a fast read-only preflight first (recent 30-day `git log` hotspots + currently failing fast checks/typecheck when available) so Tier-3 discovery targets real risk density and module shards on large repos.
2. On a **clean working tree** under `deep all`, invoke `capture-review-context.py --audit-all` to get the full-repo module-sharded inventory — **never** accept the default `HEAD~1..HEAD` fallback as a full-repo audit!
3. Execute `agy-codereview` Tier-3 (`milestone` / `deep all`, 2-round cross-examination: Tech/Correctness + Product/UX) with `capture-review-context.py` and opposite-side code falsification. **Never re-run `deep all` inside any subsequent batch!**
4. Classify EVERY discovered item into **exactly one of 4 hard buckets**:
   - **`AUTO_FIX`**: Pure-code `[Hard Violation]` (`P0/P1`, plus `P2` only when `exit=p2`) with concrete `反例：`, zero DB/prod/contract/business ambiguity.
   - **`AUTO_OPT`**: High-ROI `[Judgement Call / Opt]` (`<=2` files, zero behavior change, directly verifiable by targeted test). **Ignored/deferred unless the user explicitly passed `include-opt`.**
   - **`HUMAN_DECISION`**: `需业务确认` (pricing/billing policy, permission/proxy defaults, product trade-offs, external contract/OA IDs — **never fabricate**).
   - **`EXTERNAL_OP`**: `需迁移`, prod DB writes, Admin Reauth, release/deploy, or paid live upstream probes.

---

## Stage 1 — Outer Multi-Batch Scheduler (`AUTO_FIX` Only, `max_batches=3`)

1. Partition `AUTO_FIX` by dependency and risk (`P0 → P1 → P2`) into atomic batches of **`<=10` files / `<=500` diff lines**; cap execution at **`max_batches=3`** per run (list any leftover batches cleanly for the next run).
2. **Same-File Serialization — One Run-Level Worktree + Patch-Chain Handoff**:
   - When two batches touch overlapping files (especially the **same `>=1000`-line file**), either merge them (when still `<=10` files / `<=500` diff lines) or run them **strictly sequentially inside ONE shared run-level `git worktree`** — spawning a fresh `<150K`-token worker per batch on top of the accumulated tree (saving each batch's `.patch` into `<ARTIFACT_DIR>/scratch/patches/` and updating `session-ledger.json`) so Batch 2 never clobbers Batch 1's uncommitted hunks!
   - Fork **parallel worktrees** ONLY for **strictly disjoint** file sets, exporting `.patch` files and applying them cleanly into the run-level worktree / main checkout via `git apply --3way` after confirming `HEAD == BASE_SHA`.
3. **Fresh Worker Context per Batch (`<150K` tokens) & Coordinator Zero Full-Read**:
   - Spawn a fresh worker per batch to run the **standard 3-Round Funnel (Stages 3–5)** on that batch's `TASK_PATHS`.
   - Coordinator holds **only** structured batch summaries (`fp`, `TASK_PATHS`, verification pass counts, frozen `ACCEPTED_RESIDUALS` / `FALSIFIED_DOUBTS`) and `<150`-line targeted falsification windows — never full-reads `>=1000`-line or `>100KB` (`dense_files_over_100kb`, where `read_file` caps at `46KB`/page) files into coordinator context.
4. **Escalation Isolation**:
   - If a batch hits `🔴 ESCALATED` (R2 breaker / `verify_retry > 2` / redline), **halt that batch cleanly**, preserve its diff/evidence, skip dependent batches, and continue only independent batches.

---

## Stage 2 — Bounded `AUTO_OPT` Pass (ONLY with `include-opt`, Strictly 1-Shot)

1. Runs **only** after Stage 1 finishes with zero unresolved escalated dependencies.
2. Cap at **1 batch (`<=3–5` `[Opt]` items)**.
3. **Safe Per-Item Rollback (NEVER overwrite Stage-1 `AUTO_FIX`!)**:
   - Before applying each item, save a pre-item reverse patch or exact file snapshot into scratch (or isolate on a local checkpoint inside the `git worktree`).
   - Run affected tests + delta-only check, and **revert ONLY that single item's patch/hunks** immediately on any test failure or regression — **NEVER** run whole-file `git checkout -- <file>` over uncommitted `AUTO_FIX` edits!
   - `[Opt]` items MUST NEVER spawn a new `P1/P2` fix loop.

---

## Stage 3 — Consolidated Human Sign-Off Card & 1-Click Verification Receipts

1. Emit the standard Section 3 report once for the whole run: per-batch funnel ledger + exact verification pass counts + reverted/skipped `AUTO_OPT` items + combined `提交闭合集` + `session-ledger.json` path + **1 consolidated `HUMAN_DECISION` / `EXTERNAL_OP` decision table** (zero mid-run nagging!).
2. **Human-in-the-Loop Receipt Contract**: For every `HUMAN_DECISION` / `EXTERNAL_OP` item (e.g., Admin Reauth UI patch, single-file prod migration manifest, external contract ID), include:
   - **(a)** exact operator steps/gotchas, AND
   - **(b)** a **read-only 1-click verification command** (SQL/curl/CLI) so once the user replies "done", the agent can deterministically verify closure without back-and-forth.
