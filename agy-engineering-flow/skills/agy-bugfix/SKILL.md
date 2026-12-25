---
name: agy-bugfix
description: Repo-adaptive bug investigation & batch review remediation: mounts workspace bugfix/hotfix + triggered domain rules, closes same-function adjacent failures, outputs a Closure-Set Manifest, and loops on one working-tree baseline.
---

# Tight-Loop Bugfix & Batch Remediation Engine (`/agy-bugfix` v2.10.0)

Prove root cause before editing, falsify opposite-side code before patching review items, close **same-function adjacent failure modes** in one pass, and verify with **the active repository's own native gates** on the **same working-tree baseline (Model C)**. Remain **strictly read-only** when asked for diagnosis only.

---

## 0. Mount Repository Pack, Redact Secrets & Select Track

1. **Mount Repo Gates First (`../agy-dev/references/project-gate-protocol.md`)**:
   - Read root `AGENTS.md`, `.agents/rules/workspacerules.md` (if present), **every diff-triggered domain rule in full**, and `.agents/skills/bugfix/SKILL.md` and/or `.agents/skills/*-bugfix/SKILL.md` (+ `hotfix/SKILL.md` for batch fixes if present).
2. **Redact all secrets (`<REDACTED>`)** and preserve unrelated `git status` WIP (never edit files outside the bug/closure scope).
3. **Zero-Arg Auto-Scope Inheritance & Track Selection**:
   - **Track B (Batch Review / Audit Remediation)**: Selected automatically when `P0/P1/P2` IDs + `file:line` are passed OR when the user types **bare `/agy-bugfix`** after a `codereview` / `test` turn in this conversation! Automatically inherit the latest defect list, `范围` (`TASK_PATHS`), and `已接受残留` (`ACCEPTED_RESIDUALS`) from `<ARTIFACT_DIR>/scratch/session-ledger.json` or chat — zero need for the user to copy-paste paths or IDs.
   - **Track A (Single Unexplained Bug)**: Selected for symptom/error reports without proven `file:line` root cause → execute Phases A1–A4.
4. **Silent Async Execution**: Update `update_steps` + `update_focus` across 4–5 macro steps; never spam chat with intermediate `"waiting for tests..."` blurbs.
5. **Pre-edit `PATCH_PLAN` & Large-File Surgical Navigation Law**: Before writing code, emit a 3–5 line `PATCH_PLAN` stating the core invariant(s) to preserve, exact files to touch, and diff budget (**recommended atomic batch: `<= 10` files / `<= 500` diff lines**). Larger review lists MUST be split into atomic batches before editing instead of running one sprawling pass.
   - **Large-File Surgical Navigation (`>=1000L` or `>100KB` dense / `>150KB` hook-guarded)**: Search code excluding historical docs (`git grep -n <pat> -- ':(exclude)Docs/' ':(exclude)references/'`) or check scanner `outline:`, then read `L1-L60` + targeted `L-40..L+140` windows (watching the `46KB` byte cap on dense `<1000L` files) instead of blind full-file reads.
   - **Structured Patch Only (`>500KB`) & `>=1500L` Spec Split**: For `>500KB` JSON/YAML/generated data files (e.g., OpenAPI specs, large locale packs), ALWAYS patch via a structured script + syntax validation (never raw inline text-edit tools). When adding regression tests for a TS/JS spec already `>=1500` lines, create a focused sibling regression spec rather than appending to a multi-thousand-line spec monolith.

---

## 1A. Track A: Tight Red-Loop Diagnosis (Single Bug)

1. **Phase A1 — Fast Deterministic Red Repro**: Build one fast command (focused `go test -run` / Jest / Bun test / repro script) that reproduces the exact symptom and goes red. *(If blocked by external environment state, stop read-only and request the exact redacted trace/query needed.)*
2. **Phase A2 — Falsify Across Parallel Seams**: Trace the repository's real call chain and `git grep -n` parallel entry points (e.g., sync vs SSE stream, sibling protocol adaptors, task plugins, single vs batch, forward vs reverse/refund).
3. **Phase A3 — Root-Cause Fix, Bounded Adjacent Closure & Real-Path Test**:
   - Emit the 3–5 line **`PATCH_PLAN`** before editing, and obey repo coding & test rules strictly (e.g., extend an existing suitable `*_test.go` file in Go repos using `testify/require` & `assert` rather than scattering per-layer test files; respect repo JSON/locking/decimal helpers).
   - **Same-Function Adjacent-Failure Closure** (bounded): When fixing **billing/quota/ledger**, **auth/permissions**, **locks/transactions**, or **streaming/async cleanup**, audit every sibling exit branch in the **same function** and modify a sibling branch **only when the same failure contract is demonstrably broken** (e.g., flush/settlement failure still charging, usage written before event persistence, auth/verification leaking account existence before consumption, or guard tightening locking out valid sibling roles/newly onboarded principals). If closing adjacent sites would add **`> 2` extra files**, defer them explicitly into `已接受残留` instead of expanding the diff mid-loop; stop once demonstrable failures in the function are closed — do NOT expand into unrelated modules!
   - **Mandatory Real-Path (Non-Mocked) Test**: Whenever a fix introduces or modifies a helper, I/O layer, HTTP/stream wrapper, parser, or state machine, add at least 1 **real-path test** exercising the production path (never rely solely on mocks that bypass the changed branch).
4. **Phase A4 — Stack-Native Post-Patch Gates (Section 2)**.

---

## 1B. Track B: Confirmed Review List Batch Remediation

1. **Working-Tree Check & Opposite-Side Falsification First**:
   - Before editing, check the current working tree (including unstaged/untracked files). If a reported defect is **already implemented/fixed in an unstaged working-tree file**, record **`✅ Fixed（已在未提交文件）`**, add that file to the **Closure-Set Manifest**, and **DO NOT rewrite it**!
   - Read both producer and consumer code for every item. If opposite-side code already guards/converts it safely, mark **`⚪ False Positive Skipped`** (`file:line` proof) and DO NOT touch stable code.
2. **Dependency Order, Bounded Adjacent Closure, Shared-Contract Callers & Real-Path Test**:
   - Emit the 3–5 line **`PATCH_PLAN`** before editing (if the list exceeds `<= 10` files / `<= 500` diff lines, split into atomic batches first). Fix shared models/helpers/migrations → backend services/handlers/adaptors → frontend UI/i18n → regression tests.
   - Apply **Same-Function Adjacent-Failure Closure** (billing, auth, locks/transactions, streaming/async cleanup), modifying sibling exit branches **only when the same failure contract is demonstrably broken**.
   - **Shared-Contract Caller Closure Obligation** (bounded): Whenever your fix changes a shared helper's success/error contract (e.g., stream write/flush, settlement/refund, auth/verify, lock/tx), `git grep` **all production callers in this same pass**: fix every caller that still treats that failure as success **only when the same failure contract is demonstrably broken** (adding touched files to `提交闭合集`); if closing adjacent/caller sites would add **`> 2` extra files**, defer them explicitly into `已接受残留` with a brief reason instead of expanding the diff mid-loop — **NEVER leave an unacknowledged outside caller for the next review round to discover!**
   - **Mandatory Real-Path (Non-Mocked) Test**: Whenever a fix introduces or modifies a helper, I/O layer, HTTP/stream wrapper, parser, or state machine, add at least 1 **real-path test** exercising the production path (never rely solely on mocks that bypass the changed branch).
3. **Run Stack-Native Post-Patch Gates (Section 2)**.

---

## 2. Mandatory Stack-Adaptive Post-Patch Gates (Run Applicable Repo Gates Only!)

1. **Gate 1 — Native Build, Format & Package Tests (`AGENTS.md` + Lockfiles)**:
   - **Go (`go.mod`)**: `gofmt` on touched `.go` files, `go test` on affected packages, and `GOWORK=off go build ./...` (+ `go test ./...`) inside touched independent submodules (`relaykit/`, `tokenkit/`).
   - **Frontend / TS (`bun.lock*` / `pnpm-lock.yaml`)**: Run the repo's configured package manager (`bun` or `pnpm`) for typecheck, lint (e.g. `eslint --max-warnings=0` or i18n check), affected package `test`, and `build`.
2. **Gate 2 — Database & Cross-Layer Contract Gate**:
   - **Multi-DB GORM Repos (`SQLite` + `MySQL` + `PostgreSQL`)**: Verify locking, cross-dialect SQL/migrations, and run real 3-DB checks when DB/model/locks change (explicitly report any unavailable DB engine as a blocker — never fake completion!).
   - **PostgreSQL-Trigger / Prisma Repos**: Run `BEGIN; ... SET CONSTRAINTS ALL IMMEDIATE; ROLLBACK;` sandbox, check `pg_proc` overloads, and verify zero edits to historical published migrations.
   - **UI ↔ API Contract**: Verify omitted optional fields vs explicit zero values, error codes, i18n locale keys, and L1/L2 cache invalidation.
3. **Gate 3 — Diff Red-Team Self-Audit (`N+1` Second-Order Side Effects)**:
   - Zero leftover `[DEBUG-*]` probes; zero network I/O or global flush added inside held DB locks/transactions; no process-local `sync.Map`/`Mutex` replacing multi-replica DB/Redis atomicity; sibling roles/principals & default empty-config deployment stay unblocked; downstream consumers (reconcile/refund/cancel/UI) handle any new state/error cleanly.

---

## 3. Mandatory Output Contract

1. **本轮清单闭环表（Remediation Summary）**：每项状态（`✅ Fixed` / `✅ Fixed（已在未提交文件）` / `⚪ False Positive Skipped`）、修复元标签 `[纯代码|需迁移|需业务确认 · 难度:低/中/高]`、精确 `file:line`、根因与同函数相邻失败路径修复说明、已扫网的平行入口及对应 **real-path 测试**证据（涉及 helper/I/O/wrapper/parser/state machine 时必填）。
   - 表末附 1 行 **`增量轨迹`**：`R1: X open → 本轮: Y closed, Z deferred[原因], 0 new`（按实际轮次与新增数如实填写）。
2. **实测验证与二阶副作用反审结果（Verification & Red-Team Audit）**：实际执行的本仓命令与结果（未覆盖的外部/多库引擎显式标明阻塞或边界；受环境所限暂无 real-path 测试时须显式说明）。
3. **提交闭合集与残留风险（Closure-Set Manifest & Residual Risks）**：
   - 明确列出本轮 **`提交闭合集`**（本轮修改的文件 + 这些文件调用到的未提交定义文件 + 本轮涉及的语言/配置/测试文件）及因超出 `> 2` 额外文件边界而延后到 **`已接受残留`** 的相邻/调用方点位。
   - 若本轮为 **`P2`-only closure**（仅剩 `P2` 项闭合），无需强制再开一轮修复循环，除非用户显式要求 `exit=p2`。
   - **Model-C 铁律**：无需为了复审而提前 `git commit`；复审与测试始终共享当前工作区同一棵树（严禁未授权 `git commit/push`）。

## Recommended Next Step (Strictly ONE Self-Contained Scoped Command!)

End with `## Recommended Next Step` offering **1 single self-contained action** (NEVER emit a bare `/agy-codereview` in the printed handoff, and NEVER block re-review on an intermediate commit! In the **same conversation**, the user may also simply type bare `/agy-codereview` — or `/goal /agy-plus` to auto-close all remaining rounds hands-free — and it will auto-inherit this exact `范围` and `已接受残留`; `P2`-only closure does not require forcing another fix loop unless the user asked for `exit=p2`):
- **When `>= 1` code file was edited**:
  `/agy-codereview 复审上一轮清单。基线：当前工作区。范围：<closure_paths>。已接受残留：<residuals or 无>`
- **When `0` code files were edited** (all items `⚪ False Positive Skipped` or `✅ Fixed（已在未提交文件）` AND tests already passed on this working tree):
  `闭环：停止迭代（零代码改动；如需提交，闭合集为：<closure_paths>）`

**Mandatory 1-Line Echo Under `## Recommended Next Step`** *(always append verbatim when recommending `/agy-codereview` so users can switch to hands-free convergence without memorizing flags)*:
> *(参数速查：`/goal /agy-plus` 一键闭环 ｜ `deep` 全仓深审四桶分诊 ｜ `exit=p1` 默认 0 P0/P1 停 / `exit=p2` 连 P2 清零 ｜ `include-opt` 追加 1-shot Opt 失败自动回滚 ｜ `max_batches=3` 最多批次数)*
