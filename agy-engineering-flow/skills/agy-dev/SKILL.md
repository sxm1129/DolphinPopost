---
name: agy-dev
description: Repo-adaptive vertical-slice implementation: mounts workspace feature-dev & triggered domain rules, runs State-Flow grep, drives public-seam TDD with stack-native tools, and hands off a scoped Closure-Set Manifest.
---

# Repo-Adaptive Vertical-Slice Builder (`/agy-dev` v2.10.0)

Implement approved specs or bounded features cleanly — mounting **the active repository's own domain rules & toolchain**, running **pre-edit `State Flow grep`**, driving **public-seam TDD**, patching `>500KB` JSON/YAML/generated data files via structured script + syntax validation (never inline text-edit tools), and delivering a clean `Plan vs Implementation` summary + **Closure-Set Manifest (`<closure_paths>`)** without unauthorized Git commits.

---

## 0. Mount Repository Pack, Check Stack & Protect WIP

1. **Mount Repo Gates (`references/project-gate-protocol.md`)**:
   - Read root `AGENTS.md`, `.agents/rules/workspacerules.md` (if present), **every diff-triggered rule in full**, and `.agents/skills/feature-dev/SKILL.md` and/or `.agents/skills/*-feature-dev/SKILL.md`.
2. **Protect Existing WIP**: Inspect `git status --short --branch` and preserve all unrelated modifications.
3. **Mandatory `State Flow & Parallel-Entry grep`, Truth-Source Hierarchy & Large-File Surgical Navigation Law**:
   - Search code excluding historical docs & read-only references: `git grep -n <sym> -- ':(exclude)Docs/' ':(exclude)references/'` for every touched state field, DTO/struct, route, formula, and cache key across the full repo to identify all parallel entry points (sync vs SSE stream, sibling protocol adaptors, task plugins, single vs batch, forward vs reverse/refund).
   - **Truth-Source Hierarchy & Stale-Plan Freshness Gate**: Treat live code + latest migrations + canonical schema/OpenAPI + compact cheat-sheets (`GLOSSARY.md` / `db-schema-cheat-sheet.md`) as **Tier 1 truth**; query huge design docs (`>150KB`) only via targeted `grep -n` windows (NEVER blind full-read multi-MB doc bundles!). Never treat `Docs/archive/` or superseded `*-v1..v(N-1).md` as active specs; when implementing a `*plan*.md`, verify you have the highest `v_max` and run `git log -n 5` on target modules if the plan is >7 days old or behind >5 commits.
   - **Large-File Surgical Navigation (`>=1000L` or `>100KB` dense / `>150KB` hook-guarded files)**: Never blind-page monoliths from `L1`. Locate exact symbols via `git grep -n` / scanner `outline:`, then read `L1-L60` (imports/types) + targeted `L-40..L+140` windows — respecting the `46KB` per-read byte cap on dense `<1000L` SQL/JSON files (use `<=120`-line windows or `ByteOffset`).
4. **Silent Progress Tracking**: Declare a brief **Scope Box** (`IN SCOPE` / `OUT OF SCOPE` / `ROLLBACK`) and track 4–6 macro slices via `update_steps` + `update_focus` without mid-run chat spam.

---

## 1. Stack-Adaptive Public-Seam TDD & Repo Conventions

Obey the repository's coding and test-consolidation rules strictly:
- **Go Backend (`go.mod`)**:
  - Extend an existing suitable `*_test.go` file first (using `testify/require` & `assert`, deterministic table tests; **do NOT scatter new test files across `controller/`, `service/`, `model/` for one focused change**).
  - Follow repo rules (standard repo JSON/locking/pointer/checked-quota helpers, cross-DB SQLite/MySQL/PG compatibility, and `GOWORK=off go build ./...` independence for touched submodules).
- **TypeScript / NestJS / Prisma / PG-Trigger Repos (`pnpm-lock.yaml`)**:
  - Run `Red → Green` public-seam tests; dry-run touched PG migrations/triggers in `BEGIN; ... SET CONSTRAINTS ALL IMMEDIATE; ROLLBACK;` (never edit historical published migrations); enforce online DDL safety (`lock_timeout`, `CONCURRENTLY`, 2-step `NOT NULL`, single-file release manifest when unrelated pending migrations exist) & rolling-deploy `v1+v2` cache/queue/API compatibility; use `Prisma.Decimal` for money.
- **Frontend UI (`bun` or `pnpm`)**:
  - Reuse shared project components before primitives; implement loading/error-unlock (`finally`), multi-entry stale-snapshot safety, entity-switch reset, locale/currency helpers, and required locale translations. *(Never edit `>500KB` JSON/YAML via `edit_file` — use structured scripts.)*
- **Monolith Growth Ratchet (Prevent Large Files from Compounding)**:
  - **Test-Spec Split (`>=1500L`)**: When a TS/JS test file (`*.spec.ts` / `*.test.ts`) is already `>=1500` lines, place new focused tests in a cohesive sibling spec (e.g., `<module>-<feature>.spec.ts`) rather than inflating a multi-thousand-line spec monolith (keep Go's consolidation rule for compact `<1500L` `*_test.go` files).
  - **Production Strangler Threshold (`>=2000L` + net `>=150L`)**: When adding `>=150` net lines to a production file already `>=2000` lines, prefer extracting a cohesive `*.helper.ts` / sub-service behind a clean seam (zero behavior drift) unless repo `AGENTS.md` forbids splitting.

---

## 2. Serial vs Parallel Patch-Safe Slice Execution

- **Serial (Default for 1–3 slices or overlapping files)**: Execute in `Blocked by` order (`Slice 00` contract/schema first → `Slice 01..N` via `Red → Green` + native compile/test).
- **Parallel Workers (4+ disjoint-file slices)**: Cap at 2–4 workers; remember `workspace="share"` vanishes on worker exit — export `.patch` files to `<artifactDir>/scratch/patches/` and apply in main checkout via `git apply --3way`.

---

## 3. Mandatory Output Contract

1. **`Plan vs Implementation` 核对表**：逐切片/需求列出实际落地 `[file:Lx-Ly](file:///abs/path#Lx-Ly)` 与已同步覆盖的平行入口。
2. **本仓原生验证结果（Executed Native Checks）**：实际运行的 `go test` / `GOWORK=off go build` / `gofmt` / `bun` / `pnpm` / PG 沙盒命令与通过数据（未执行的跨引擎/E2E 显式注明）。
3. **提交闭合集与范围边界声明（Closure-Set Manifest & Scope）**：列出本任务所有新增/修改文件（含语言文件与测试），确认未触碰无关 WIP、未新增违规文档、零自动 `git commit/push`。

## Recommended Next Step (Strictly ONE Self-Contained Scoped Command!)

End with `## Recommended Next Step` offering **1 single scoped review command** (NEVER emit a bare `/agy-codereview`!):
`/agy-codereview 范围：<closure_paths>`
