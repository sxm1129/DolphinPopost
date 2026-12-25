---
name: agy-test
description: Stack-adaptive layered verification: runs ONLY the active repository's real toolchain (Go/GORM 3-DB/Bun or pnpm/tsc/eslint/PG-sandbox/5-layer E2E) on the active working tree with scoped next steps.
---

# Stack-Adaptive Verification Engine (`/agy-test` v2.10.0)

Verify readiness using **the active repository's real toolchain and `AGENTS.md` gates** on the **current working tree** — never forcing `pnpm`, `tsc`, `prisma`, or PostgreSQL `SET CONSTRAINTS` onto non-Node/non-Prisma repositories, never claiming unverified DB/runtime coverage, and never bouncing an already-reviewed tree back into an unscoped review loop.

---

## 0. Discover Repository Stack & Verification Rules

1. Read root `AGENTS.md` and matching verification skills if present (`.agents/skills/*-verification/SKILL.md`, `.agents/skills/e2e-test/SKILL.md`, `web/AGENTS.md`).
2. Inspect `git status --short`, `git diff`, and workspace manifests (`go.mod`, `go.work`, `bun.lock*`, `pnpm-lock.yaml`, `package.json`, `supabase/migrations`) to build the **repo-native verification plan** (`../agy-dev/references/project-gate-protocol.md` §3).
3. **Single Working-Tree Baseline**: Record the tested **Closure-Set Manifest (`<closure_paths>`)** (touched files + imported unstaged definitions). Never switch the follow-up review baseline to `HEAD` or a partial commit after testing the working tree.
4. **Silent Async Execution**: Track 3–5 macro steps via `update_steps` + `update_focus` without mid-run `"waiting for test..."` chat spam. Remain **strictly read-only** during pure verification (never mutate code or trigger unauthorized paid external APIs).

---

## 1. Stack-Adaptive Verification Gates (Run Only What Applies to This Repo!)

- **Go Backend & Independent Submodules (`go.mod` / `go.work`)**:
  - Run `go test` on affected packages (check `gofmt -l` on touched `.go` files).
  - When independent submodules (such as `relaykit/` or `tokenkit/`) or their public contracts are touched, run `GOWORK=off go build ./...` and `GOWORK=off go test ./...` inside each submodule (root build alone is insufficient).
  - **Multi-DB Requirement**: When `AGENTS.md` mandates multi-engine verification (e.g., `SQLite` + `MySQL` + `PostgreSQL` + twice-run migration idempotency) and DB/model/locking code changed, exercise the available real DB instances and **explicitly report any missing engine as `BLOCKED / UNVERIFIED`** (never substitute mocks or single-dialect runs).
- **Frontend / TypeScript / Node Workspaces (`bun.lock*` vs `pnpm-lock.yaml`)**:
  - Use **`bun`** when `bun.lock`/`bun.lockb` or `AGENTS.md` specifies Bun (e.g. `web/` build, test, lint, `bun run i18n:*`).
  - Use **`pnpm --filter <pkg> ...`** when `pnpm-lock.yaml` exists:
    - **Contract-Chained Packages** (whose `"test"` script chains `test:unit` + `tests/integration/*.test.mjs` static contract guards): ALWAYS run the full package `"test"` script (never silently substitute `test:unit` alone), plus `tsc --noEmit`, `eslint --max-warnings=0` on touched files, and `build`.
    - **Large Monolith Packages Tiered Strategy (`>=200K`-LOC backends with heavy `pretest` like `prisma generate` + 100+ suites)**: during rapid `R1/R2` fix iterations, run **targeted `exec jest <affected-specs>` + `tsc --noEmit` + touched `tests/integration/*.test.mjs` contract tests** (skipping redundant `prisma generate` unless `schema.prisma` changed), reserving full-package `test` / `test:production-contracts` for milestone/pre-merge closure — and **explicitly disclose `targeted vs full` suite coverage** in the scorecard!
- **Prisma / Dual-OpenAPI / PostgreSQL Trigger Sandbox (Only When Present in Repo)**:
  - Run OpenAPI SHA-256 parity, Prisma/migration parity, and PG `BEGIN; ... SET CONSTRAINTS ALL IMMEDIATE; ROLLBACK;` **only** when those artifacts exist and were touched. Mark inapplicable items `跳过（本仓不使用）`.
- **5-Layer Penetrative E2E (When Requested on Local / Staging Cross-Service Journeys)**:
  - Walk BFF/API route → service logs (zero swallowed catch) → real DB row/trigger assertions → forward & reverse state machine → Playwright/browser UI & drill cleanup.
- **Real-Path Coverage Check**:
  - For touched helpers, I/O layers, HTTP/stream wrappers, parsers, or state machines, note honestly when coverage is **mock-only** rather than exercising the real production path. Flag mock-only blind spots explicitly — never weaken tests, fake mocks, or imply real-path coverage that did not run.
- **Triggered Supply-Chain, Online-DDL & Performance Checks (Only When Touched)**:
  - When `package.json`/lockfiles/`go.mod`/`Dockerfile` changed: run repo-native dependency/build audit if installed (e.g., `pnpm audit --prod` / `govulncheck` / `docker build --check`; mark unavailable tools `BLOCKED/SKIPPED` honestly).
  - When SQL migrations changed: verify pending-migration manifest isolation (`--verify-only` when manifest mode exists) + `lock_timeout` / `CONCURRENTLY` / `pg_proc` overload safety.
  - When hot query / stream / frontend entry bundle changed: report bundle/build size or query plan evidence when available.

---

## 2. Mandatory Output Contract

1. **实测验证成绩单（Executed Verification Scorecard — Only Repo-Applicable Rows）**：
   | 验证项 | 执行命令 | 实测结果（Pass/Fail 计数、版本或阻塞原因） | 状态 |
   | :--- | :--- | :--- | :---: |
   | ... | `...` | ... | `🟢 PASS / 🔴 FAIL / 🟡 BLOCKED` |
2. **失败项定位与诚实覆盖边界（Failures, Mock-Only Blind Spots & Unverified Scope）**：
   - Triage any failure (`Introduced by current diff` vs `Pre-existing` vs `Missing local DB/infra`).
   - Explicitly separate **Verified Scope** (calling out real-path vs mock-only coverage for touched helpers, I/O, or state machines) from **Unverified / Skipped Scope**.
3. **结论**：`🟢 GO` / `🟡 CONDITIONAL (含环境未测项)` / `🔴 NO-GO` ｜ **`提交判定`**：`✅ 可直接提交` *(仅当本工作区已通过范围审查且全部门禁绿)* | `🟡 先修 P0/P1 再提交` *(未跑范围审查或有失败用例)* | `🔴 阻断/待人工拍板` *(含 `INFRA_BLOCKERS` 环境阻塞)*.

## Recommended Next Step (Strictly ONE Self-Contained Command!)

End with `## Recommended Next Step` offering **1 single self-contained action** (NEVER emit a bare unscoped command!):
- **If a code defect failed**: `/agy-bugfix 修复失败用例 <test-name> (<path/to/file:line>)。范围：<closure_paths>`
- **If `🟡 CONDITIONAL` due to `INFRA_BLOCKERS` (missing local DB/infra)**: exact single verification command to clear the missing infra check (or explicitly ask the user whether to accept a CI-verified branch commit)
- **If all executable checks passed AND this working tree has NOT yet passed scoped review**: `/agy-codereview 范围：<closure_paths>`
- **If all executable checks passed AND this exact working tree ALREADY passed scoped review**: `闭环：停止迭代（按闭合集提交：<closure_paths>；push 后若分支>3或有额外 worktree 跑 /agy-git-hygiene）`
