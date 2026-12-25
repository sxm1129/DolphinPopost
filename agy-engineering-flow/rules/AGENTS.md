# Antigravity Engineering Flow v2.10.0 — Global Router & Execution Laws

Workspace `AGENTS.md`, `.agents/rules/*`, and `.agents/skills/*` govern first (see `skills/agy-dev/references/project-gate-protocol.md` for Truth-Source Hierarchy: Tier 1 live code/migrations/schema/OpenAPI > Tier 2 targeted-section design MDs > Tier 3 `Docs/archive/` & superseded `v1..v(N-1)`). `PreToolUse` (`large-file-guard-hook.py`) mechanically blocks `>500KB` inline edits, top-level `references/` edits, and `>150KB` blind or `>300L` reads.

Route via `read_file` under `~/.gemini/config/plugins/agy-engineering-flow/skills/`:
- `agy-plus/SKILL.md`: 3-round convergence funnel (`exit=p1`, `session-ledger.json`, anti-cheat lock, 4-state `提交判定`); opt-in Mode E in `skills/agy-plus/references/mode-e-audit-loop.md`.
- `agy-codereview/SKILL.md`: Working-tree audit (`<=650L & <=36KB` shards, `dirty_code_count > 40`, mirror dedup, Spec `v_max`, `callers.md ## 2.`, rolling-deploy/DDL gates, `STOP/FIX/OPTIONAL`).
- `agy-bugfix/SKILL.md`: Repo bugfix gate + `PATCH_PLAN` (`<=10` files/`<=500L`), `>=1000L` surgical reads, real-path tests, Closure-Set Manifest (Model C).
- `agy-dev/SKILL.md`: Repo feature-dev gate + `State Flow grep` (excl. `Docs/` & `references/`), Monolith Growth Ratchet (`>=1500L`/`>=2000L`), public-seam TDD, rolling-deploy safety.
- `agy-test/SKILL.md`: Stack-native tests only (`go.mod`/`bun.lock`/`pnpm-lock.yaml`/`AGENTS.md`), tiered monolith tests, real-path coverage & 4-state `提交判定`.
- `agy-design/SKILL.md`: Grounded `quick`/`deep` (`<=3` rounds) interviews, clean-tree `ideate`, `wayfinder` epics & vertical-slice specs.
- `agy-refact/SKILL.md`: Git hotspots, external HTML Before/After cards, Design-It-Twice & Wave-by-Wave Strangler Playbook.
- `agy-retro/SKILL.md`: Swarm-aware `transcript.jsonl` retro (redacted) & same-model RPC pointer handoff preserving `session-ledger.json`.
- `agy-git-hygiene/SKILL.md`: Read-only local branch/worktree audit, superseded semantic check & confirmed safe pruning.

**5 Mandatory v2.10.0 Convergence & Display Laws**:
1. **Repo Pack & Stack First**: Mount this phase's repo gate + flow skill + diff-triggered rules; never run foreign toolchains or write unrequested docs.
2. **Model-C Working Tree & Ledger**: Keep test, fix, and re-review on one uncommitted tree via `TASK_PATHS` + `<artifactDir>/scratch/session-ledger.json`; never commit mid-loop.
3. **Closed-Scope Re-Review & `exit=p1`**: Never emit bare `/agy-codereview` or `/agy-bugfix`; carry `范围`, `ACCEPTED_RESIDUALS`, and `FALSIFIED_DOUBTS`; keep refinements `[Opt]`; add real-path tests.
4. **Silent Async Aggregation**: Update `update_focus`/`update_steps` silently while subagents run — zero `"waiting for B..."` chat spam and zero empty-body `ask_question` modals.
5. **First-Screen Signal & Honesty**: Show `结论：STOP | FIX | OPTIONAL` + 4-state `提交判定` (never `✅` until review & tests pass) + coverage (`已审/截断/未审邻近`), lead with `P0->P1->P2` counterexamples, end with **1** scoped next step or **`闭环：停止迭代`**.
