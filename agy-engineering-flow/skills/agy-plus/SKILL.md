---
name: agy-plus
description: Repo-adaptive autonomous closed-loop delivery engine with a 3-Round Guaranteed-Convergence Funnel, Model-C working-tree closure, and strict stack-native verification.
---

# Autonomous Production-Ready Delivery Engine (`/agy-plus` v2.10.0)

Single-command closed-loop orchestrator built on `agy-{design,dev,bugfix,codereview,test,retro}`. Mounts the active repository's own domain pack and native toolchain, driving a **3-Round Guaranteed-Convergence Funnel** (`R1_BROAD_DISCOVERY` → `R2_CLOSED_VERIFICATION` → `R3_FINAL_DELTA_GATE`) on one working-tree baseline — plus **Mode E (`deep` / `audit-loop`)** for one-shot deep discovery → 4-bucket triage → multi-batch auto-convergence (`max_batches=3`) → optional 1-shot `AUTO_OPT` (`include-opt`). Defaults to **`exit=p1`** (`0 P0/P1` stops cleanly; `P2/Opt` advisory unless `exit=p2`), with decoupled inner verification retries, frozen residual/falsified ledgers, anti-cheat test guardrails, Model-C commit discipline, and deterministic 3-state termination (`🟢 READY` | `🟡 CONDITIONAL` | `🔴 ESCALATED`).

> Tip: Pair long multi-module epics or deep audit-and-fix runs with `/goal /agy-plus ...` (or `/goal /agy-plus deep [exit=p2] [include-opt]`) so the harness stays locked until the funnel terminates cleanly.

---

## 0. Hard Invariants, Dirty-Tree Pinning & Model-C Commit Boundary

1. **Mount Repository Gates & Stack First (`../agy-dev/references/project-gate-protocol.md`)**:
   - Read root `AGENTS.md`, `.agents/rules/workspacerules.md` (if present), diff-triggered rules in full, and the phase-matched `.agents/skills/*` skills.
   - Respect repository documentation bans (never create `docs/` or `plugins/` markdown files in repos whose `AGENTS.md` forbids unrequested docs!).
2. **Zero-Arg Auto-Scope Inheritance & Dirty-Tree Pinning (`PRE_EXISTING_WIP` & `TASK_PATHS`)**:
   - Snapshot `git status --porcelain` at entry (`PRE_EXISTING_WIP`).
   - **Zero-Arg Bare Invocation (`/agy-plus` with no paths)**: If an earlier turn in **this conversation** ran `dev`, `codereview`, `bugfix`, or `test`, **automatically inherit** `TASK_PATHS` (from the latest `提交闭合集` / `Plan vs Implementation` / session-edited files), `R1_DEFECTS`, `ACCEPTED_RESIDUALS`, and `FALSIFIED_DOUBTS` regardless of dirty file count — echoing `自动继承范围：<N> 个文件 | 冻结残留：<M> 项` at start (break out ONLY if user explicitly writes `全部工作区` or `deep all`).
   - Whenever the user specifies a feature, plan, bug, or target paths (Modes A, B, D, or scoped Mode C), pin **`TASK_PATHS`** strictly to this task's files/directories.
   - **Fresh Session Dirty-Tree Guard (`dirty_code_count > 40`)**: If there is NO prior closure set in chat AND `dirty_code_count > 40` (**uncommitted code files ONLY — excluding untracked `Docs/`/`*.md` historical docs!**) AND user did **NOT** write `全部工作区` or `deep all`, ask 1 concise scope-selection prompt before running Stage 4.
   - Pass `--paths <TASK_PATHS>` during Stage 4 diff capture (using `~/.gemini/config/plugins/agy-engineering-flow/scripts/capture-review-context.py` — under `scripts/`, NOT `skills/agy-codereview/scripts/`; caller `git grep` still scans the full repo!) and restrict Stage 5 auto-fixes strictly to `TASK_PATHS`. Whenever the scanner returns `missing_closure_deps`, add those required untracked/modified dependencies into `TASK_PATHS` (or verify them) before committing so staged commits never break on clean checkouts. Untouched `PRE_EXISTING_WIP` outside `TASK_PATHS` is **NEVER auto-edited** (note under `残留风险` only).
3. **Model-C Commit Boundary & Worktree Safety**:
   - **FORBIDDEN inside Rounds 1–3 (Modes A–D)**: `git commit`, `git push`, `git tag`, history rewrite, production DB writes, `server-deploy`, or paid live provider calls. Test, bugfix, and review MUST share the **same uncommitted working tree** using the **Closure-Set Manifest (`提交闭合集`)**.
   - **Multi-Batch Isolation & `BASE_SHA` Drift Guard (Mode E `deep` / `audit-loop`)**: When running `>=2` batches (or alongside concurrent dirty WIP), run inside an isolated run-level `git worktree` with `BASE_SHA` drift guard & dependency/env preflight (see [`./references/mode-e-audit-loop.md`](./references/mode-e-audit-loop.md)). Per-batch local checkpoint commits require explicit pre-authorization; never push/deploy/mutate prod.
   - **Exit Commit Rule**: Only after the funnel terminates with **`🟢 READY`** AND the user explicitly pre-authorized committing in this session may you execute a single atomic closure commit (`git add -- <closure_paths> && git commit`; NEVER `git add -A`). When commit was NOT pre-authorized, **DO NOT pop an `ask_question` modal** — deliver Section 3 directly in chat with the Closure-Set Manifest.
4. **Action-Class Redlines & Anti-Cheat Guardrails (Non-Negotiable)**:
   - **Never auto-execute**: production DB writes/migrations, `git push`/tag/deploy, credential/contract/OA-ID fabrication, auth/reauth bypass, paid live upstream calls, edits to read-only `references/*` or historical published migrations, or edits to `PRE_EXISTING_WIP` outside `TASK_PATHS`. Route these directly into `HUMAN_DECISION` or `EXTERNAL_OP`.
   - **Anti-Cheat Test Lock**: Never delete existing tests, weaken assertions, skip lint/typecheck, silence errors, or downgrade a reachable `P0/P1` to `P2` just to pass a gate. Any test deletion/assertion relaxation requires explicit justification in the final report and is treated as a redline failure if used to mask a regression.
   - **Large-File (`>500KB` Data/Contract, `>100KB` Dense & `>=1000`-Line Code) Discipline**: Never apply inline text-edit tools to `>500KB` JSON/YAML/generated data files (e.g., OpenAPI specs, large locale packs) — use a structured script + syntax validation. For `>=1000`-line or `>100KB` dense files (`dense_files_over_100kb`, where a single `read_file` page hits the `46KB` byte cap even below 800 lines), use `grep -n` + `.diff` `outline:` anchors to read `L1-L60` + targeted `<=120`-line hunk windows (or `ByteOffset`) instead of blind full-file reads.
5. **Silent Mid-Loop Execution & Never Empty-Body Modal**:
   - Track progress via **4–6 macro steps** in `update_steps` + `update_focus`. Never emit `tools=[]` `"received A, waiting for B..."` chat blurbs.
   - Pause ONLY on: **(a)** true Stage-1 product/architecture ambiguity (`<=1` consolidated `ask_question` **accompanied by a visible code-grounded summary**), **(b)** dirty-tree scope ambiguity (`>40` files without paths), **(c)** R2/R3 circuit breaker or `verify_retry` exhaustion, or **(d)** `>= 350K` context ceiling (proactively run `/agy-retro handoff` at the R1→R2 boundary before hitting auto-compaction ceilings so `session-ledger.json` transfers cleanly; never switch models in-place `>= 200K`).

---

## 1. Zero-Arg Entry Auto-Detection

Inspect conversation context + `git status --short`:
- **Mode A — New Feature / Idea**: `Stage 1 (Design)` → `Stage 2 (Dev)` → `3-Round Funnel (Stages 3–5)` → `Section 3 Report`.
- **Mode B — Approved Plan (`*plan*.md`)**: Skip Stage 1 → `Stage 2 (Dev)` → `3-Round Funnel (Stages 3–5)` → `Section 3 Report`.
- **Mode C — Working-Tree Diff / Review Findings / Failing Test**: Skip Stages 1–2 → auto-inherit prior `TASK_PATHS` / `R1_DEFECTS` / `ACCEPTED_RESIDUALS` / `FALSIFIED_DOUBTS` if present in chat (fixing inherited review defects first, then verifying via `R2_CLOSED_VERIFICATION`), else enter `3-Round Funnel (Stages 3–5)` → `Section 3 Report`.
- **Mode D — Single Hard Bug Symptom**: Run `agy-bugfix` Track A (red-loop repro + minimal fix) → `3-Round Funnel (Stages 3–5)` → `Section 3 Report`.
- **Mode E — `deep` / `audit-loop` (Broad Audit → Triage → Multi-Batch Auto-Convergence)**: Triggered by `deep`, `deep all`, `audit`, or `audit-loop` (optional flags: `exit=p2`, `include-opt`, `max_batches=<1..5>` default `max_batches=3`). Executes **Section 2E** (Stage 0 single Tier-3 discovery + 4-bucket triage → Stage 1 fresh-worker batched 3-round funnels for `AUTO_FIX` → optional Stage 2 1-shot `AUTO_OPT` → Stage 3 consolidated human sign-off card).

---

## 2. 3-Round Guaranteed-Convergence Funnel & Decoupled Counters

### Canonical State Ledgers (Carry Forward Across Rounds!)
- **`session-ledger.json` (Persistent Cross-`/compact` & Mode E Resume Ledger)**: On every review round and Mode E batch boundary, persist/merge `TASK_PATHS`, `R1_DEFECTS`, `ACCEPTED_RESIDUALS`, `FALSIFIED_DOUBTS`, `INFRA_BLOCKERS`, and `mode_e_batches` into `<ARTIFACT_DIR>/scratch/session-ledger.json` via `capture-review-context.py --ledger-update-json ...` so `/compact`, model switches, or interrupted Mode E runs resume with **zero ledger loss**.
- **`fp` (Canonical Defect Fingerprint)**: `<rel_path>::<symbol_or_route>::<defect_class>` *(NO line numbers so edits don't spoof new fingerprints!)*.
- **`TASK_PATHS`**: Pinned task files + unstaged definitions they call + touched locale files (**Closure-Set Manifest**).
- **`R1_DEFECTS`**: Confirmed defects from Round 1 (each with `fp`).
- **`ACCEPTED_RESIDUALS`**: Frozen after Round 1 (runtime/multi-DB/out-of-scope residuals; **immutable in R2/R3**).
- **`FALSIFIED_DOUBTS`**: Disproved suspicions from R1 (skipped in R2/R3 unless touched in `PATCH_PATHS`).
- **`INFRA_BLOCKERS`**: Unavailable local DB/infra engines (never weakened/mocked; yields `🟡 CONDITIONAL` when `0 P0/P1`).
- **`PATCH_PATHS_R1` / `PATCH_PATHS_R2`**: Exact files modified in Stage 5 of Round 1 / Round 2.
- **Exit Threshold (Default = `exit=p1`)**: Stop cleanly at `0 P0/P1` (`P2/Opt` are advisory and marked `OPTIONAL`, never forcing another fix loop). Strict `0 P0/P1/P2` applies **ONLY** when the user explicitly passes `exit=p2`.

### Stages 1–2 (Entry Build)
1. **Stage 1 — Grounded Design (Mode A only)**: Follow `agy-design/SKILL.md` (persist spec file ONLY if permitted by repo `AGENTS.md`).
2. **Stage 2 — Slice Dev (`agy-dev`)**: Follow `agy-dev/SKILL.md` and mounted repo `feature-dev` / `*-feature-dev` rules; record all touched files into `TASK_PATHS`.

### Stage 3 — Stack-Adaptive Verification with Decoupled `verify_retry <= 2`
- Run **ONLY** the verification commands matching this repository's `AGENTS.md` and manifests (`project-gate-protocol.md` §3) on affected packages/submodules:
  - **Go (`go.mod`)**: `go test` on affected packages, `gofmt`, `GOWORK=off go build ./...` (& `go test ./...`) in touched independent submodules (`relaykit/`, `tokenkit/`), and required multi-DB checks (`SQLite` + `MySQL` + `PostgreSQL`).
  - **Web / Node**: `bun` (when `bun.lock*` / `AGENTS.md` specifies Bun) or `pnpm` (when `pnpm-lock.yaml` exists) for affected test/lint/typecheck/build scripts.
  - **Repo-Specific DB / Contract Gates**: Run Prisma / dual-OpenAPI parity / PG `SET CONSTRAINTS ALL IMMEDIATE; ROLLBACK;` sandbox **ONLY** in repos that use them.
- **Decoupled Inner Retry (`verify_retry <= 2`)**:
  - Code/test failure caused by `TASK_PATHS` → fix locally inside `TASK_PATHS` and re-run Stage 3 (`verify_retry += 1`). **This inner loop NEVER consumes a review round (`R1/R2/R3`) and NEVER trips the review strict-decrease breaker!** If `verify_retry > 2` and tests still fail → hard-stop **`🔴 ESCALATED`**.
  - Missing local infra / DB engine → record exact blocked command into `INFRA_BLOCKERS` (`🟡 BLOCKED (Missing Local Infra)`), **NEVER delete/weaken tests or fake mocks**, and continue to Stage 4.

### Stages 4–5 — Monotonic 3-Round Review Funnel (Hard Cap = 3, Zero Round 4!)
On **every** review round, re-run `capture-review-context.py --phase review --paths <round_paths>` to produce a fresh snapshot. **Fail-Closed Guard**: if the scanner exits non-zero, returns `"ok": false`, or has `touched_count == 0` in Modes A/B/D → **STOP immediately (`🔴 ESCALATED`)**; never treat a failed scan as `0 P0/P1/P2`. **Never run `deep all` / full-repo discovery inside R2 or R3** — bank a clean commit after `🟢 READY` first before starting any milestone audit or `/agy-design ideate`.

- **Round 1 — `R1_BROAD_DISCOVERY` (Baseline Scope = `TASK_PATHS`)**:
  - Dispatch `agy-seam-standards-reviewer` in `R1_BROAD_DISCOVERY` mode (auto-shard diff ranges only when `>15` touched code files or `>650` diff lines / `>36KB`, sharing one full-repo `callers.md`; add `agy-spec-reviewer` ONLY when the user explicitly supplied a spec path or a `*plan*.md` was touched in this working tree/branch, strictly using highest `v_max` and never `Docs/archive/`). Untouched external callers outside `TASK_PATHS` are confirmed as `P0/P1` ONLY when this diff actively breaks them; pre-existing sibling callers go into `ACCEPTED_RESIDUALS` as `范围外同类调用方：<paths>`.
  - Falsify cross-layer candidates against opposite-side code. Freeze **`ACCEPTED_RESIDUALS`** and **`FALSIFIED_DOUBTS`**.
  - If `0 P0/P1` (default `exit=p1`; or `0 P0/P1/P2` when `exit=p2`) → terminate immediately to **Section 3** (`🟢 READY` when `0 INFRA_BLOCKERS` — noting any bounded `P2/Opt` as `OPTIONAL`; `🟡 CONDITIONAL` when `INFRA_BLOCKERS` exist or `exit=p2` has residual `P2`).
  - Otherwise record `R1_DEFECTS` → **Stage 5 (R1 Comprehensive Fix)**: fix blocking `R1_DEFECTS` (`P0/P1`, plus `P2` only if `exit=p2`) + demonstrably broken same-function adjacent exit branches (billing/auth/locks/streams); if changing a shared helper's success/error contract, `git grep` all production callers in this same pass and either fix them or defer to `ACCEPTED_RESIDUALS`; record modified files into `PATCH_PATHS_R1` (union into `TASK_PATHS`), re-run **Stage 3 (`verify_retry <= 2`)** including real-path tests for changed helpers/I/O, then enter **Round 2**.

- **Round 2 — `R2_CLOSED_VERIFICATION` (Scoped Re-Review on `TASK_PATHS` + `PATCH_PATHS_R1`)**:
  - Dispatch `agy-seam-standards-reviewer` in **`R2_CLOSED_VERIFICATION`** mode passing `R1_DEFECTS`, `PATCH_PATHS_R1`, `ACCEPTED_RESIDUALS`, and `FALSIFIED_DOUBTS`.
  - Reviewer may **ONLY** confirm: **(a)** unclosed `R1_DEFECTS` inside `TASK_PATHS`, and **(b)** regressions introduced inside `TASK_PATHS` by `PATCH_PATHS_R1` (restricting untouched `[EXTERNAL CALLER]` reads strictly to symbols touched by `PATCH_PATHS_R1`). Same-pattern callers **outside** `TASK_PATHS` are NOT new defects (list once as `范围外同类调用方：<paths>` under Residual Risks). **Zero goalpost-moving** (no promoting `ACCEPTED_RESIDUALS`, no re-raising `FALSIFIED_DOUBTS`, no untouched product areas).
  - If `0 P0/P1` (default `exit=p1`; or `0 P0/P1/P2` when `exit=p2`) → terminate to **Section 3** (`🟢 READY` or `🟡 CONDITIONAL`).
  - **R2 Convergence Breaker**: Let `R1_FIXED` = count of `R1_DEFECTS(P0,P1)` closed in R2. If ANY `P0/P1` repeats an exact `fp` from `R1_DEFECTS`, **OR** net-new `P0/P1 > R1_FIXED` → **STOP immediately (`🔴 ESCALATED`)** with full `file:line` root-cause evidence! *(Genuine `1→1` progress where R1's bug was fixed does NOT trip the breaker.)*
  - Otherwise → **Stage 5 (R2 Surgical Fix)**: surgically fix `R2_OPEN`, record modified files into `PATCH_PATHS_R2` (union into `TASK_PATHS`), re-run **Stage 3 (`verify_retry <= 2`)**, then enter **Round 3**.

- **Round 3 — `R3_FINAL_DELTA_GATE` (Delta-Only Closure Gate on `--paths <PATCH_PATHS_R2>`)**:
  - Dispatch `agy-seam-standards-reviewer` in **`R3_FINAL_DELTA_GATE`** mode on `PATCH_PATHS_R2` only (with full-repo `callers.md` restricted to symbols touched by `PATCH_PATHS_R2` + frozen ledgers).
  - **1-Shot Surgical Micro-Patch Fast-Path (Strictly Capped at 1 Shot — Zero Open-Ended Round 4!)**: If R3 leaves **strictly `1` `P0/P1`** that is **single-file**, **`<= 10` LOC**, and **directly verifiable by a targeted real-path test**, execute **ONE** surgical micro-patch + targeted real-path test + delta-only check on that single file (updating `TASK_PATHS`). If it closes cleanly → evaluate exit states below; if the test fails, a regression appears, or it exceeds 1 file / 10 LOC → **`🔴 ESCALATED`** immediately.
  - **Hard Termination (ZERO Round 4!)**:
    - **`🟢 READY`**: `0 P0/P1` and `0 INFRA_BLOCKERS` (under default `exit=p1`; if bounded `P2/Opt` remain, note them explicitly as `OPTIONAL` — never overclaim whole-repo `"生产级"`!)
    - **`🟡 CONDITIONAL`**: `0 P0/P1` with disclosed `INFRA_BLOCKERS`, OR user explicitly requested `exit=p2` with residual `P2`
    - **`🔴 ESCALATED`**: `>= 1 P0/P1` unresolved after R3 (and the 1-shot micro-patch fast-path, if eligible)

---

## 2E. Mode E: `deep` / `audit-loop` Outer Batch Orchestrator (Opt-In — Progressive Disclosure)

> **Load ONLY when Mode E is explicitly triggered** (`deep`, `deep all`, `audit`, `audit-loop`; optional flags: `exit=p2`, `include-opt`, `max_batches=<1..5>` default `max_batches=3`).

Read [`./references/mode-e-audit-loop.md`](./references/mode-e-audit-loop.md) before executing Stage 0. Summary of its 4 mandatory stages:
1. **Stage 0 (Run ONCE)**: Fast baseline + `capture-review-context.py --audit-all` (on clean tree) + Tier-3 discovery → 4-bucket triage (`AUTO_FIX` / `AUTO_OPT` / `HUMAN_DECISION` / `EXTERNAL_OP`). Never re-run `deep all` inside subsequent batches.
2. **Stage 1 (`AUTO_FIX`, `max_batches=3`)**: Partition into `<=10` files / `<=500` diff lines; serialize overlapping files via **One Run-Level Worktree + Patch-Chain Handoff** with `BASE_SHA` drift guard and fresh `<150K`-token workers running the standard 3-Round Funnel (Stages 3–5).
3. **Stage 2 (`AUTO_OPT`, ONLY with `include-opt`)**: Strictly 1-shot (`<=3–5` items) with **Safe Per-Item Rollback** (never overwrite Stage-1 `AUTO_FIX` hunks; never spawn a new fix loop).
4. **Stage 3 (Consolidated Sign-Off)**: Emit Section 3 once + combined `提交闭合集` + `session-ledger.json` + **Human-in-the-Loop Receipt Contract** (operator steps + read-only 1-click verification command for every `HUMAN_DECISION` / `EXTERNAL_OP`).

---

## 3. Mandatory Output Contract (3-State Verdict & Closure-Set Manifest)

Render **ALL 3 compact blocks** directly in main chat:

1. **三轮漏斗收敛轨迹（3-Round Funnel Ledger）**：
   - Lead with a compact 1-line-per-round delta (e.g., `R1: 4 open → R2: 3 closed, 1 deferred[业务确认], 0 new → R3: 0 open [verify_retry=1]`), then list confirmed defects (`fp`, `file:line`, `[纯代码|需迁移|需业务确认 · 难度:低/中/高 · 批次:1/2]`), fixes applied, and falsified doubts — never swallow subagent discoveries!
2. **本仓验证门禁实测成绩单与最终裁决（Stack-Native Exit Gates & Verdict: `🟢 READY` | `🟡 CONDITIONAL` | `🔴 ESCALATED` ｜ 提交判定：`✅ 可直接提交` | `✅ 建议先提交(P2/Opt另开批)` | `🟡 先修 P0/P1 再提交` | `🔴 阻断/待人工拍板`）**：
   - Show ONLY gates applicable to this repository (exact pass counts, `INFRA_BLOCKERS` if any, any bounded `P2/Opt` labeled `OPTIONAL`, and `PRE_EXISTING_WIP` untouched confirmation).
   - Map `提交判定`: `🟢 READY` (0 P2) → `✅ 可直接提交`; `🟢 READY` (bounded P2/Opt under `exit=p1`) → `✅ 建议先提交(P2/Opt另开批)`; `🟡 CONDITIONAL` (`INFRA_BLOCKERS`) or `🔴 ESCALATED` (R2 breaker / `需业务确认` / scanner fail) → `🔴 阻断/待人工拍板`; code-fixable `P0/P1` → `🟡 先修 P0/P1 再提交`.
3. **提交闭合集与残留风险（Closure-Set Manifest `TASK_PATHS` & Frozen `ACCEPTED_RESIDUALS`）**。

## Recommended Next Step (Strictly ONE Command!)

End with `## Recommended Next Step` offering **1 single self-contained action**:
- When **`🟢 READY`** (and commit not pre-authorized; if bounded `P2/Opt` remain under default `exit=p1`, note `仅剩可选 P2/Opt，建议先提交再另开批处理`): `闭环：停止迭代（按闭合集提交：<closure_paths>；push 后若分支>3或有额外 worktree 跑 /agy-git-hygiene；先提交落袋后再做里程碑大审或 /agy-design ideate）`
- When **`🟡 CONDITIONAL`**: exact single verification command to clear `INFRA_BLOCKERS` (or single scoped `/agy-bugfix` / closure-set note when `exit=p2` was requested and residual P2 remains).
- When **`🔴 ESCALATED`**: exact `/agy-bugfix` command embedding remaining defect IDs + `file:line` + `范围：<closure_paths>` (or explicit human sign-off prompt when stopped by R2 breaker / `需业务确认` / `需迁移`).

**Mandatory 1-Line Echo Under `## Recommended Next Step`** *(always append verbatim so users never have to memorize flags)*:
> *(参数速查：`/goal /agy-plus` 一键闭环 ｜ `deep` 全仓深审四桶分诊 ｜ `exit=p1` 默认 0 P0/P1 停 / `exit=p2` 连 P2 清零 ｜ `include-opt` 追加 1-shot Opt 失败自动回滚 ｜ `max_batches=3` 最多批次数)*
