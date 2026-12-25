---
name: agy-refact
description: Survey git hotspots for shallow modules, render visual Before/After HTML cards outside git, compare interfaces via Design-It-Twice, and execute zero-drift refactors.
---

# Deep-Module Architecture & Zero-Drift Refactoring (`/agy-refact` v2.10.0)

Turn high-churn, shallow code clusters into **deep modules** behind a clean, testable seam while strictly obeying **repository `AGENTS.md` conventions** (e.g., never extracting single-caller micro-helpers when a repo prefers direct inline code!) and guaranteeing **zero external behavioral drift**.

---

## 1. Scope Hotspots & Obey Repo Code-Style Laws

1. Read [references/deep-module-vocabulary.md](./references/deep-module-vocabulary.md) and root `AGENTS.md` (plus `Docs/GLOSSARY.md` / `Docs/adr/` if present).
2. Use the 7 canonical terms: **Module**, **Interface**, **Depth**, **Seam**, **Adapter**, **Leverage**, **Locality**.
3. If no target module was named, run `git log --format='' --name-only -n 80` to rank the top 3–5 high-churn code hotspots.

---

## 2. Deletion-Test Survey & Visual Before/After HTML Card

1. Check suspect layers against the **Deletion Test** (*does deleting this layer eliminate pass-through noise or scatter real complexity across N callers?*), formula duplication across parallel entry points, and leaky test mocks.
2. Write the visual Before/After HTML comparison card **strictly outside the git repository** (`<artifactDir>/scratch/arch-review-<timestamp>.html` — never pollute repo `docs/` or root!) using `~/.agents/skills/archify/SKILL.md` if installed or [references/html-report-fallback.md](./references/html-report-fallback.md).

---

## 3. `Design-It-Twice` & Behavior-Locked Execution

1. For non-trivial module reshaping, compare **2 contrasting interfaces** across **Caller Leverage (`Depth`)**, **Change `Locality`**, and **Public `Seam` Testability**.
2. Lock external behavior at the public seam first (`git grep -n` all callers; `Replace, don't layer` brittle internal tests), then execute bounded refactors via `agy-dev/SKILL.md` or wide shared-contract refactors via `Expand → Batch Migrate → Contract`.
3. **Wave-by-Wave Large-Monolith Strangler Playbook (`>=2000`-Line Services / Workspaces / Helpers)**:
   - **Wave 0 (Seam & Characterization Lock)**: Freeze the public class/component signature, exports, and prop contracts; `git grep -n` all callers and ensure characterization tests lock observable behavior at the public seam before moving a single line.
   - **Wave 1..N (Pure/Leaf-First Bounded Waves, `<=500` diff lines/wave)**: Extract one cohesive cluster per wave (pure functions/mappers → I/O or state sub-helpers → UI sub-panels/hooks), keeping thin delegators or barrel re-exports in the original file for **zero external caller signature/props drift**, and run the full package `test` + typecheck after EVERY wave.
   - **Final Wave (Contract)**: Remove obsolete internal glue only after every wave passes green and scoped review clears.

---

## 4. Mandatory Output Contract

1. **热点与 Deletion-Test 诊断表**（模块路径、痛点实证、ROI 评级）+ 可点击外部 `[arch-review-<timestamp>.html](file:///...)` 链接。
2. **`Design-It-Twice` 双方案接口比选表**（选定目标后输出）。
3. **调用方影响半径与行为零漂移测试边界**。

## Recommended Next Step (Strictly ONE Command!)

End with `## Recommended Next Step` offering **1 single self-contained scoped command** (e.g., `/agy-dev 按胜出接口深化 <module-path> 并保持公共接缝测试全绿。范围：<module-path + caller_paths>`).
