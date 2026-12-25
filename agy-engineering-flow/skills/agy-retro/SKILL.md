---
name: agy-retro
description: Run transcript-driven session retrospectives to harden agent guardrails or execute pointer-based session handoffs preserving current model via local RPC.
---

# Session Guardrail Retro & Automated Pointer Handoff (`/agy-retro` v2.10.0)

Harden the engineering environment from real session friction (**Mode B: `retro`**, default after finishing work) or transition cleanly across `350K+` (or `150K+` on short-window models) context ceilings into a fresh same-model session (**Mode A: `handoff`**) while preserving `session-ledger.json`.

---

## 0. Smart Mode Detection & Repo Doc-Policy Check

1. Auto-select **`handoff`** when prompt mentions `handoff`/`交接` or context hits high watermark (`>= 350K` Gemini / `>= 150K` short-window model) with unfinished slices; otherwise default to **`retro`**.
2. **Respect Repo Doc Policy**: Check root `AGENTS.md` before writing `Docs/handoff-*.md`!
   - If `AGENTS.md` allows/uses `Docs/` (e.g., `DolphinLitePark`), save non-overwriting `Docs/handoff-<slug>-<YYYYMMDD>-v1.md`.
   - If `AGENTS.md` forbids unrequested `docs/` files (e.g., `new-api/AGENTS.md` line 156), save the pointer handoff to `<artifactDir>/scratch/handoff-<slug>-<YYYYMMDD>-v1.md` outside the git tree!

---

## Mode A: Pointer Handoff & Same-Model New Session (`handoff`)

1. Snapshot `git status --short --branch`, `$TMPDIR/agy-context-guard/$ANTIGRAVITY_CONVERSATION_ID.json` (`last_model`, `last_ctx`), and `<artifactDir>/scratch/session-ledger.json` (if present — carrying `TASK_PATHS`, `R1_DEFECTS`, `ACCEPTED_RESIDUALS`, `FALSIFIED_DOUBTS`, and Mode E batch state), redacting all secrets (`<REDACTED>`).
2. Write an `80–140` line pointer handoff (`Goal & Milestone`, `Touched Files & Branch`, `Locked Decisions`, `Session Ledger Path`, `Executed Verification`, `Exact First Command`).
3. Create a same-model conversation via local `ConversationService/CreateConversation` RPC (falling back cleanly to a 2-line copyable prompt if loopback HTTP is sandbox-blocked) and output the clickable handoff file + `[打开续接会话](conversation://<id>)` link (zero auto-commit).

---

## Mode B: Transcript-Driven Environment Retrospective (`retro`)

1. Run `python3 ~/.gemini/config/plugins/agy-engineering-flow/skills/agy-retro/scripts/analyze-transcript.py` strictly read-only (tracks parallel `invoke_subagent` calls AND `swarm(action="add")` workers, with secret redaction on error previews).
2. Rank high-ROI proposals (Pyramid order: **#1 Deterministic Automated Tests / Lint / Contract Guards** → **#2 Repo `.agents/` Review Checklist / Glossary** → **#3 Concise Navigation Pointers**).
3. **Human Confirmation Gate**: Remain **100% read-only** during `retro` analysis! Output **(1) 真实轨迹指标摘要**, **(2) 核心摩擦归因表**, and **(3) 加固提案优先级表（含精确目标路径）**.

## Recommended Next Step (Strictly ONE Command!)

End with `## Recommended Next Step` offering **1 single confirmation command** (e.g., `确认落地加固提案 #1、#2`).
