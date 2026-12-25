---
name: agy-codereview
description: Repo-adaptive critical read-only code & plan review: mounts workspace domain pack, enforces single working-tree baseline & closed-scope re-review, shards >15-file diffs, and puts P0-P2 defects on the first screen.
---

# Critical Read-Only Code & Plan Review (`/agy-codereview` v2.10.0)

Strictly read-only adversarial review that **mounts the active repository's own domain pack first**, enforces **Model-C single working-tree baseline, closed-scope re-review & default `exit=p1` convergence** (eliminating `codereview ↔ bugfix` ping-pong), and puts **verdict badge + coverage honesty + sorted `P0 → P1 → P2` defects on the very first screen** — zero 12-row PASS tables, zero unrequested `docs/` files, and zero tree-switching surprises.

---

## 0. Target Scope, Dirty-Tree Guard & Strict Read-Only / No-Doc Rules

1. **Plan Audit (`*plan*.md` explicitly passed, or user asks to audit a plan document)**:
   - Read and execute `~/.agents/skills/plan-audit/SKILL.md` (`Chief Architect + Product Expert` codebase cross-audit). Respect root `AGENTS.md` documentation rules before writing files.
2. **Single Working-Tree Baseline (Model C — Default for `quick`, `deep`, `all`, and Re-Review)**:
   - **Uncommitted working-tree edits ARE the review target!** Never switch to `HEAD`, `HEAD~1`, or `origin/<branch>` just because `git status` is dirty or a prior commit exists.
   - Use `--base <ref>` **ONLY** when the user explicitly requests auditing a specific commit/branch comparison. When `--base <ref>` IS used, separate `提交基线` vs `工作区`: if a called symbol's definition already exists in an unstaged/untracked working-tree file, report **1 `commit-scope gap`** (NOT a new logic defect and never ask to re-implement it).
3. **Zero-Arg Auto-Scope Inheritance & Dirty-Tree Scope Lock (`>40` Dirty Files)**:
   - **Zero-Arg Bare Invocation (`/agy-codereview` with no paths/flags)**:
     - If an earlier turn in **this conversation** ran `bugfix`, `dev`, `test`, or `codereview` (or `<ARTIFACT_DIR>/scratch/session-ledger.json` exists for this branch), **automatically inherit** `TASK_PATHS` (from `session-ledger.json` or the latest `提交闭合集` / `Plan vs Implementation` / session-edited files), `R1_DEFECTS`, `ACCEPTED_RESIDUALS`, and `FALSIFIED_DOUBTS` — and pass `--paths <inherited_closure_paths>` automatically! Persist updated ledgers via `--ledger-update-json` so `/compact` never loses frozen residuals. Do **NOT** require the user to type `范围：...` or `复审上一轮清单`.
     - Echo the inherited lock explicitly on Line 1 of the report (`自动继承范围：<N> 个文件 | 模式：<R1/R2> | 冻结残留：<M> 项`). Break out of inherited scope ONLY when the user explicitly writes `全部工作区` or `deep all`.
   - **Fresh Session Dirty-Tree Guard (`dirty_code_count > 40`)**: If there is NO prior closure set in this conversation AND `dirty_code_count > 40` (**uncommitted code files ONLY — explicitly excluding untracked `Docs/`/`*.md` historical docs!**) AND the user did NOT pass paths / `全部工作区` / `deep all`, stop and ask **1 concise 3-line scope prompt** listing the top dirty code directories so the user picks the target paths.
4. **Chat-Only Report by Default**:
   - Write the review report **in chat only**. Write a review file **ONLY** when the user explicitly asks to save a document in this turn **AND** root `AGENTS.md` permits creating docs.
   - Silently tolerate minor flag typos (e.g., `uick` → `quick`). Follow the **3-Tier Cross-Verification Matrix** (never mix discovery with fix loops):
     - **Tier 1 (Daily slice `<=10` files)**: single-pass reviewer + opposite-side code falsification (deeper on high-risk domains; no swarm).
     - **Tier 2 (Post-`/agy-bugfix` `R2_CLOSED_VERIFICATION`)**: **zero cross-exam**, zero scope expansion (`TASK_PATHS` + `PATCH_PATHS` callers only).
     - **Tier 3 (`milestone` / `deep all` mode — ONLY at milestones, new subsystems, `>15` files / `>1200` LOC, security/billing overhauls, or pre-merge to main; NEVER inside an incremental fix loop)**: run 2-round `/swarm` cross-examination with orthogonal **Tech/Correctness** + **Product/UX** lenses, strictly separate **`P0/P1` `[Hard Violation]` Bugs** from **Deferred Roadmap Ideas** (routed to `/agy-design ideate`), and emit a **`<=10`-file Batched Execution Roadmap** (`Batch 1 / Batch 2`).

---

## 1. Snapshot Diff, Scan Full-Repo Parallel Callers & Mount Domain Pack

1. Run the language-agnostic snapshot + full-repo caller scanner once upfront:
   ```bash
   python3 ~/.gemini/config/plugins/agy-engineering-flow/scripts/capture-review-context.py \
     --repo "<WORKSPACE_ROOT>" \
     --out-dir "<ARTIFACT_DIR>/scratch" \
     --phase review
   ```
   *(Pass `--paths <closure_paths...>` whenever scoped by `范围`, re-review, or dirty-tree lock — diff is scoped while caller `git grep` remains full-repo; pass `--base <ref>` ONLY when explicitly requested.)*
   - **Fail-Closed Scanner Gate**: If `capture-review-context.py` exits non-zero or returns `"ok": false`, **STOP immediately** and report the Git/scanner error — NEVER write `0 P0 / 0 P1 / 0 P2` on a failed scan!
2. **Mount Repository Domain Pack (`../agy-dev/references/project-gate-protocol.md`)**:
   - Inspect `existing_rules`, `phase_skills`, and `touched_dirs` returned by the scanner: read root `AGENTS.md` (and any ancestor `<subdir>/AGENTS.md`) first, then read **in full** every rule in `.agents/rules/*.md` or contract doc that `AGENTS.md` triggers for `touched_dirs`.
   - Follow root `AGENTS.md` routing to mount **this phase's Gate Skill + Phase Flow Skill** in order: `.agents/skills/code-review/SKILL.md` and/or `.agents/skills/*-quality-review/SKILL.md` (adding `code-review-pro` ONLY when repo `AGENTS.md` routes financial/pre-release reviews there; do NOT glob-load `global_*` or unrelated skills).
   - **Precedence**: The mounted Gate Skill & `AGENTS.md` govern seams, redlines, and severity. If a repo flow skill mentions spawning its own `agy-*` dual subagents or writing docs, **this `v2.10.0` protocol governs orchestration**.
   - **Triggered Lifecycle Gates (Only When Diff Touches These Surfaces)**:
     - **Rolling-Deploy `v1+v2` Compatibility**: When touching DB migrations, Redis/cache schemas, queue/BullMQ payloads, or API response/status contracts, verify mixed-version backward compatibility (`Expand -> Contract`, additive payloads) and online DDL safety (`lock_timeout`, `CONCURRENTLY`, 2-step `NOT NULL`, single-file manifest isolation when unrelated pending migrations exist).
     - **Supply-Chain & Performance Triggers**: When touching `package.json`/lockfiles/`go.mod`/`Dockerfile`/`.github/workflows`, inspect dependency/base-image/non-root/secret-arg risks; when touching hot SQL/stream/bundle entry paths, flag provable N+1 / missing-index / unbounded-buffer regressions (`反例：`; speculative tuning stays `[Opt]`).
   - Only when the repository has **no** review skill/rules, use **strictly the diff-relevant items** from [production-invariants-and-fmea.md](./references/production-invariants-and-fmea.md).

---

## 2. Mode Selection (`DISCOVER` vs Closed-Scope `VERIFY`), Sharding & Severity Law

1. **Select Review Mode (`R1_BROAD_DISCOVERY` vs Auto-Inherited `R2_CLOSED_VERIFICATION`)**:
   - **`R1_BROAD_DISCOVERY` (Initial Review)**: First review of a change in this session (or explicit `全部工作区` / `deep all`). Untouched `[EXTERNAL CALLER]` files outside `TASK_PATHS` are promoted to `P0/P1` **ONLY** when this diff actively breaks them (signature/compile break, new panic, new double-charge); pre-existing sibling callers with an older pattern NOT broken by this diff go into `残留风险` as `范围外同类调用方：<paths>` (never expanding scope!).
   - **`R2_CLOSED_VERIFICATION` (Closed-Scope Re-Review)**: Triggered **automatically** whenever the immediately preceding workflow turn in this session was `bugfix` (even on bare `/agy-codereview`!), OR whenever the prompt includes `复审上一轮清单`, `范围：<paths>`, or `已接受残留：<list>`. Pass `TASK_PATHS`, `R1_DEFECTS`, `ACCEPTED_RESIDUALS`, and `FALSIFIED_DOUBTS` explicitly into the reviewer prompt:
     - Confirm defects **ONLY** for: `(a)` unclosed items from `R1_DEFECTS` whose file is inside `范围` / `TASK_PATHS`, and `(b)` regressions introduced inside `范围` / `TASK_PATHS` by the remediation patch. Restrict untouched `[EXTERNAL CALLER]` reads strictly to symbols touched by `PATCH_PATHS`.
     - Same-pattern callers **outside** `范围` / `TASK_PATHS` are **NOT** new `P0/P1/P2`! Record them once under `残留风险` as `范围外同类调用方：<paths>`, and **NEVER** emit a bugfix command that grows `范围` to chase them.
     - Keep `ACCEPTED_RESIDUALS` as residuals (NEVER promote unless the diff edited that exact code); do NOT re-raise `FALSIFIED_DOUBTS` or open untouched product surfaces. If `(a)` and `(b)` are empty, the verdict MUST be `0 P0 / 0 P1 / 0 P2` even when outside callers still exist.
2. **Conditional Spec Subagent & Spec-Binding 3 Laws (Never Bind Stale Historical Plans!)**:
   - Dispatch `agy-spec-reviewer` **ONLY** when the user explicitly supplied a spec path OR a `*plan*.md` was created/modified in the **current working tree or active branch** (NEVER auto-pick arbitrary historical `*plan*.md` files from `Docs/`, NEVER read `Docs/archive/**`, and for versioned `*-v1..vN.md` chains bind **strictly the highest `v_max`**; skip during `R2_CLOSED_VERIFICATION` unless spec clauses themselves were part of `R1_DEFECTS`).
   - Otherwise record `规格轴：跳过（没有可对照的方案）` in one line.
3. **Primary Seam & Domain-Pack Reviewer (Auto-Shard at `>15` Files, `>1200` Diff Lines, or Single File `>500` Diff Lines)**:
   - Dispatch `agy-seam-standards-reviewer` (`tools: [read_file]`) passing exact paths to `review-<sha>-<hash>.diff`, `review-<sha>-<hash>.callers.md`, every mounted repo gate/rule file, and the active Round-Mode & Scope Ledger.
   - **Large-Diff Sharding (`>15` touched code files OR `>650` diff lines / `>36KB` OR a single file `>450` / `>500` diff lines) & Sub-Module `--audit-all`**: Follow the scanner's deterministic **`recommended_shards`** JSON plan (every shard is bounded strictly `<=650` diff lines AND `<=36KB` `est_bytes` so 1 shard fits inside 1 `read_file` page with zero silent 46KB truncation; byte-identical mirrors like dual OpenAPI specs are deduplicated into `mirror_skipped_files`, while diverged mirrors surface `mirror_drift_warnings`; under `--audit-all`, follow monorepo sub-module `module_shards` and `top_large_files`) across parallel `agy-seam-standards-reviewer` shards while **passing the exact same full-repo `callers.md` (with `## 2.` Top-35 ranked callers + `hits: L...` + large-caller `outline:` at the very top!) to every shard** (preserving cross-directory visibility); the parent agent deduplicates by canonical fingerprint (`fp: <rel_path>::<symbol_or_route>::<defect_class>`) and merges all shards into **one single `P0 → P1 → P2` list**.
   - UI/interaction boundary checks run **ONLY on UI/config surfaces touched by the diff** (skip completely on pure backend diffs).
4. **Silent Async Aggregation & Opposite-Side Falsification**:
   - Keep mid-run subagent wakeups completely out of chat (`update_focus` / `update_steps` only). Verify every cross-layer candidate against opposite-side source code before reporting.
5. **Default `exit=p1`, `[Hard Violation]` vs `[Judgement Call / Opt]` & Zero `0-Hit` Downgrade**:
   - **Default exit threshold = `exit=p1`**: `0 P0/P1` stops cleanly (`P2/Opt` are advisory unless the user explicitly passes `exit=p2`).
   - **`[Hard Violation]` vs `[Judgement Call / Opt]`**: Confirmed `P0/P1/P2` MUST be `[Hard Violation]`s backed by a concrete counterexample. Speculative hardening, style preferences, and patch-refinement nitpicks stay strictly capped at `[Opt]` (never inflated to `P1/P2` loops!).
   - Severity follows the mounted Gate Skill (or `production-invariants-and-fmea.md` Part 4 when no pack exists): **reachable financial loss (double/under/negative charge), auth bypass, deadlock/data corruption, or DB startup/migration failure inside scoped paths is ALWAYS `P0/P1`**.
   - Query live read-only DB hit counts **ONLY** when required by the repo gate AND authorized for this session, strictly to scope data repair or demote unreachable dead code. **`0 live hits` MUST NEVER downgrade a reachable `P0/P1` defect to `P2`!**

---

## 3. Mandatory Output Contract (Defects on First Screen — No 12-Row Table!)

Start with **strictly these 2 header lines** (reading the scanner's `coverage` JSON — `inlined_diff_files`/`full_read_files`, `large_files_over_1000_lines`, `dense_files_over_100kb`, `mirror_skipped_files`, `mirror_drift_warnings`, `truncated_files`, `deferred_untracked_files`, `untracked_budget_hit` — and `touched_dirs`; **for `>=1000`-line or `>100KB` dense files inspected via hunk windows or `46KB`-capped pages, explicitly disclose window coverage rather than claiming end-to-end whole-file read**; **never** overclaim whole-repo `"生产级"` and **never** emit `✅` until BOTH scoped review AND repo tests pass on this exact working tree):
- **Line 1**: `结论：STOP(可停) | FIX(必修 P0/P1) | OPTIONAL(仅 P2/Opt，建议停)` ｜ `提交判定：✅ 可直接提交 | ✅ 建议先提交(P2/Opt另开批) | 🟡 先修 P0/P1 再提交 | 🔴 阻断/待人工拍板` ｜ `审查基线：<branch @ short-sha + 工作区/范围 + 模式>` *(若自动继承，附：`自动继承范围：<N> 个文件 | 模式：<R1/R2> | 冻结残留：<M> 项`)*
- **Line 2**: `已审：<N> 全文 / <M> 截断(列文件名) | 未审邻近：<dirs or 无>` ｜ `已装载门禁：<exact repo skills/rules>`

Then render **strictly these 4 sections**:

### 一、已确认问题（按 P0 → P1 → P2 排序）
- **`[P0-1 / P1-1 / P2-1] 问题标题` `[纯代码|需迁移|需业务确认 · 难度:低/中/高 · 批次:1/2]`** — `[path/to/file:Lx-Ly](file:///abs/path#Lx-Ly)` (`fp: <rel_path>::<symbol_or_route>::<defect_class>`)
  - **接缝与触发**：具体调用链、平行入口与触发条件；必附 **`反例：输入/状态 → 错结果`**
  - **影响**：用户或运维实际会撞到的具体现象（而非仅写抽象标签）
  - **最小修法**：最小根因改法（附关键逻辑或代码片段）
*(没有确认问题时直接写：`0 P0 / 0 P1 / 0 P2`。)*

### 二、已证伪
- 实际经对端源码/约束证伪淘汰了几条就写几条（附对端 `file:line` 依据）。没有就写：`本轮没有需要保留的证伪项`（严禁硬凑条数）。

### 三、残留风险（冻结为下一轮 `已接受残留`）
- 列出本次静态审查无法证明的运行态、多库实机、多副本并发或外部上游边界（复审时原样保留上轮未触及的 `已接受残留`；范围外未改动同类调用方记为 `范围外同类调用方：<paths>`）。
- *(可选，≤2 条)* `已确认稳固`：仅列本轮实读代码验证通过的高风险不变量（严禁凑 12 行 PASS 表）。

### 四、结构优化（Opt，最多 3 条，不与缺陷混排）
- 仅列符合仓库 `AGENTS.md` 且高 ROI 的 `[Judgement Call / Opt]` 收敛/加固项（无则写 `无`；不得升格为 P1/P2）。
- 末尾单行注明：`规格轴：已对照 <path>` 或 `规格轴：跳过（没有可对照的方案）`。

## Recommended Next Step (Strictly ONE Self-Contained Command!)

Output `## Recommended Next Step` with **ONLY ONE** action (default **`exit=p1`**; NEVER emit a bare unscoped command in the printed handoff; note that in the **same conversation**, typing bare `/agy-bugfix` or `/agy-codereview` will automatically inherit this exact scope & frozen residuals!):
- **When `P0/P1` defects exist (or `P2` ONLY when user explicitly passed `exit=p2`)** (inline defect IDs + `file:line` + `范围` + `已接受残留`; in `milestone` / `deep all` mode with `>10` files, emit Batch 1 `<=10` files first):
  - **Multi-item (`>=2` pure-code items) or multi-batch findings (recommended zero-ping-pong auto-closure)**:
    `/goal /agy-plus 按 Batch 1 自动收敛修复 <P0-1 (path/a:L10), P1-2 (path/b:L45)>。范围：<closure_paths>。已接受残留：<residuals or 无>`
  - **Single small pure-code item (`1` item)**:
    `/agy-bugfix 按 Track B 修复 <P1-1 (path/a:L10)>。范围：<closure_paths>。已接受残留：<residuals or 无>`
- **When `0 P0/P1` (default `exit=p1`; or `0 P0/P1/P2` when `exit=p2`) on code diff AND tests have NOT yet run on this exact working tree** *(MUST be checked before any `✅` commit suggestion!)*:
  `/agy-test 验证当前改动受影响模块。范围：<closure_paths>`
- **When `0 P0/P1` and only `P2/Opt` remain (default `exit=p1`) AND tests ALREADY passed on this exact working tree**:
  `闭环：停止迭代（仅剩可选 P2/Opt，建议先按闭合集提交，P2/Opt 另开批处理；闭合集：<closure_paths>；push 后若分支>3或有额外 worktree 跑 /agy-git-hygiene）`
- **When `0 P0/P1/P2` on code diff AND tests ALREADY passed on this exact working tree (or closed-scope re-review passed)**:
  `闭环：停止迭代（按闭合集提交：<closure_paths>；push 后若分支>3或有额外 worktree 跑 /agy-git-hygiene）`
- **When an audited `*plan*.md` is ready to build**:
  `/agy-dev 按 <exact-plan-path> 实施`

**Mandatory 1-Line Echo Under `## Recommended Next Step`** *(always append verbatim when recommending `/goal /agy-plus`, `/agy-bugfix`, or `milestone`/`deep all` follow-up so users never have to memorize flags)*:
> *(参数速查：`/goal /agy-plus` 一键闭环 ｜ `deep` 全仓深审四桶分诊 ｜ `exit=p1` 默认 0 P0/P1 停 / `exit=p2` 连 P2 清零 ｜ `include-opt` 追加 1-shot Opt 失败自动回滚 ｜ `max_batches=3` 最多批次数)*
