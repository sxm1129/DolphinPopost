---
name: agy-git-hygiene
description: Audit local branches and git worktrees against the active main branch, verify whether unmerged branches are already superseded before merging/porting, and safely prune merged branches and clean worktrees after explicit user confirmation.
---

# Git Branch Merge & Worktree Hygiene (`/agy-git-hygiene` v2.10.0)

Keep local Git branches and worktrees clean without ever losing uncommitted work or blind-merging superseded branches. **Phase 1 is strictly read-only**; every merge, push, worktree removal, or branch deletion requires explicit user confirmation.

## 0. Merge & Cleanup Timing Policy (When to Merge / Clean)

- **When to merge into main (`main` / default trunk branch)**:
  1. **Immediately after closure**: once a fix/feature passes `agy-test` + `agy-codereview` (`0 P0/P1` & `✅ 可直接提交` / `✅ 建议先提交`), merge/commit into main right away — do not let short-lived `fix/*` branches age >24–48h.
  2. **Never blind-merge stale branches (>3 days or behind >20 commits)**: always run the Phase 1 Semantic Superseded Check first; if main already refactored or fixed the core bug, port only the remaining delta onto main instead of `git merge`.
- **When to clean branches & worktrees**:
  - **Immediately after `git push` succeeds** (or right after a worktree-based review/swarm finishes).
  - Run `/agy-git-hygiene` whenever local branches >3 or extra worktrees >1.

## 1. Phase 1 — Read-Only Audit & Superseded Check

1. Identify the active default/main branch (`git symbolic-ref --short refs/remotes/origin/HEAD` or current trunk branch such as `main`/`master`) and run read-only inspection:
   - `git branch --merged <main>` and `git branch --no-merged <main>`
   - `git worktree list` — for every secondary worktree, check `HEAD` ancestry against `<main>` (`git merge-base --is-ancestor`) and `git -C <wt> status -s` (`dirty_count`).
2. **Superseded Check for every unmerged branch**:
   - Run `git cherry -v <main> <branch>` and inspect `git show --stat <commit>` + `git grep` on current `<main>`.
   - Classify each unmerged branch into one of 3 buckets:
     - **Already Superseded**: core fix already exists in `<main>` → recommend safe port of any remaining delta (if wanted) or discard; **forbid blind `git merge`**.
     - **Clean Fast-Forward / Mergeable**: active delta still needed and low conflict → recommend merge/rebase.
     - **Active WIP**: has dirty worktree or ongoing work → keep untouched.
3. Present a concise 3-part report (`已合并可清理分支` / `未合并分支语义核验` / `可清理干净 worktree` vs `含未提交改动的 worktree`) and ask for explicit authorization before any mutation.

## 2. Phase 2 — Authorized Execution (Safety Rails)

Execute **ONLY** the exact actions the user approved:
1. **Worktree cleanup**: use `git worktree remove <path>` **ONLY** on worktrees verified `MERGED` and `dirty_count == 0` (NEVER `--force` without explicit user override), then `git worktree prune`.
2. **Branch cleanup**: use `git branch -d <merged_branches...>` (safe delete; refuses unmerged). Use `git branch -D` **ONLY** for branches explicitly confirmed as superseded/ported by the user.
3. **Never** run `git add -A`, `git reset --hard`, `git clean -fd`, or delete dirty worktrees unprompted.
4. End by printing `git worktree list` and `git branch -vv` to prove the final clean state.

## Recommended Next Step (Strictly ONE Command!)

End with `## Recommended Next Step` offering **1 single self-contained action**:
- **After Phase 1 read-only audit (cleanup candidates found)**: `确认清理上述已合并分支与干净 worktree` *(explicit user confirmation required before Phase 2)*
- **After Phase 2 cleanup (or when branches & worktrees are already clean)**: `闭环：停止迭代（分支与 worktree 已清理干净）`
