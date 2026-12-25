---
name: agy-design
description: Align requirements via grounded two-beat frontier interviews and synthesize a vertical-slice construction spec (respecting repository AGENTS.md doc-creation policies).
---

# Grounded Design, Ideation & Vertical-Slice Spec Engine (`/agy-design` v2.10.0)

Eliminate product and architectural ambiguity with a **code-grounded adaptive interview** (or clean-tree **3-axis ROI ideation** / **wayfinder** roadmap) — while strictly respecting each repository's documentation rules.

## 0. Mode Selection (`quick` | `deep` | `ideate` | `wayfinder`)

- **`quick` (default)**: 1-beat frontier interview (`3–5` independent trade-offs) → vertical-slice spec.
- **`deep` (complex multi-module / high-risk requirements)**: adaptive `2–3` rounds × `3–5` genuinely irreversible Product/Architecture trade-offs (2–3 concrete options + rationale + `(Recommended)` first; **stop immediately upon convergence** — never pad to fixed 25 questions and never ask codebase-answerable facts!).
- **`ideate` (3-Axis Product+Tech Backlog Discovery — Strictly Read-Only)**:
  - **Clean-Tree Pre-Gate**: Check `git status --short` first. If uncommitted WIP exists, warn the user and recommend committing/parking current work before expanding scope (proceed read-only only if explicitly confirmed).
  - Inspect live code + root `AGENTS.md` redlines, then list **`<= 3` high-ROI candidates per axis** across **① 新增功能迭代 / ② 现有功能深入 / ③ 前端 UI 完善**. Every candidate MUST include: user pain + `file:line` anchor, impact scope & cost (`S/M/L`), and timing (`Now / Next / Defer`), plus **`>= 2` explicit Non-Goals**. Zero file edits.
- **`wayfinder` (multi-phase ambiguous epics)**: map multi-wave milestones using [references/wayfinder-map-template.md](./references/wayfinder-map-template.md) before slicing Wave 1.

---

## 1. Ground Codebase Facts & Check Repo Doc Policy

1. Read root `AGENTS.md`, matching design gate if present (`.agents/skills/*-change-design/SKILL.md`), triggered domain rules (e.g., `.agents/rules/billing.md`, `web/AGENTS.md`), and `Docs/GLOSSARY.md` / `Docs/adr/` (if present).
2. **Check Documentation Policy First**:
   - If root `AGENTS.md` **requires** saving plans to `Docs/` (e.g., `DolphinLitePark/AGENTS.md §2.4`), persist a non-overwriting `Docs/<topic>-plan-<YYYYMMDD>-v1.md` (chunked `<180` lines per write).
   - If root `AGENTS.md` **forbids** adding unrequested files under `docs/` or `plugins/` (e.g., `new-api/AGENTS.md` lines 155–158), **DO NOT write any tracked `docs/` file unless the user explicitly asked to create one** — deliver the full construction spec directly in chat (or `<artifactDir>/scratch/` outside the repo)!
3. Inspect live source files, data models, contracts, and run `git grep -n` to map parallel entry points. **Never ask the user a factual question the codebase already answers.**

---

## 2. Beat 1 — Grounded Context Brief + Adaptive Frontier Interview

When genuine product, UX, data-model, or architecture trade-offs exist (skip in Direct Spec or `ideate` mode):
1. **Visible Brief First**: Output a concise **「现状代码实证锚点 & 待拍板核心分歧」** block in chat (`file:line` facts) alongside `ask_question` — **never call `ask_question` with empty visible text (`resp_len=0`), and never stop after exploration without asking or synthesizing the spec!**
2. **Independent Frontier Questions (`quick`: 1 round × `3–5`; `deep`: adaptive `2–3` rounds × `3–5`, stop once converged)**: Give 2–3 concrete options per question (`(Recommended)` first) with pros/cons weighing technical invariants, backward/multi-DB compatibility, UX edge cases, and pragmatic reuse.

---

## 3. Beat 2 — Synthesize Vertical-Slice Construction Spec

Once decisions settle (or immediately in Direct Spec Mode):
1. Update `Docs/GLOSSARY.md` / `Docs/adr/` **only** when those directories exist in the repo and `AGENTS.md` permits doc updates.
2. Build the construction spec using [references/spec-and-slice-template.md](./references/spec-and-slice-template.md):
   - Exact `file:line` anchors + `git grep` parallel entry points (sync/stream, protocol adaptors, plugins, single/batch, forward/reverse).
   - Diff-relevant UX & failure boundaries (error unlock, stale multi-entry snapshot protection, zero-config default usability, cross-surface/locale parity).
   - Data/locking/dialect compatibility & fast rollback plan.
   - Public testing seams (consolidating into existing test files when repo `AGENTS.md` requires it, or splitting into a focused sibling spec when an existing TS/JS spec is already `>=1500` lines) + topological **Vertical-Slice DAG (`S00..SN`, applying Strangler helper/sub-service extraction when adding `>=150` net lines to a `>=2000`-line monolith)** + explicit **Non-Goals**.

---

## 4. Mandatory Output Contract

Render directly in chat:
1. **核心架构与产品拍板结论**（及落盘路径链接，若该仓允许落盘 `Docs/`）。
2. **影响面与平行调用链清单 + 显式 Non-Goals**。
3. **垂直切片 DAG 与公共测试接缝总览表（`S00..SN`）**。

## Recommended Next Step (Strictly ONE Command!)

End with `## Recommended Next Step` offering **1 single self-contained command**:
- If in **`ideate`** mode: `/agy-design deep <selected-Now-candidate>` *(once current WIP is committed)*
- If saved to `Docs/<plan-v1>.md`: `/agy-dev 按 Docs/<plan-v1>.md 逐切片实施` *(for high-risk financial/DB/architecture plans: `/agy-codereview Docs/<plan-v1>.md` or `/plan-audit Docs/<plan-v1>.md`)*
- If delivered in chat (repo forbids `docs/` files): `/agy-dev 按上述 S01..SN 切片方案实施`
