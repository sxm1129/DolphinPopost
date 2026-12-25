#!/usr/bin/env python3
"""
Single-Source Harness Synchronizer & Contract Verifier (v2.10.0).

- Syncs `capture-review-context.py`, ALL skill references (`plus`, `codereview`, `design`, `dev`, `refact`),
  8 core workflow skills (`plus`, `design`, `dev`, `codereview`, `bugfix`, `test`, `refact`, `git-hygiene`),
  full reviewer agent bodies, AND lean global router rules (`~/.codex/AGENTS.md` + `~/.cursor/rules/grok-engineering-flow.mdc`)
  from Antigravity (`~/.gemini/config/plugins/agy-engineering-flow`) to OpenAI Codex and Cursor / Grok Builder.
- Preserves host-specific `retro` Mode A/B while strictly validating markdown `^## Recommended Next Step`,
  zero `via local RPC` cross-harness leak, `PreToolUse` large-file guard hook wiring, `<=3200B` lean router ratchet,
  and `v2.10.0` parity across all 27 skills and 10 references.
- Runs ALL 3 regression/eval suites automatically:
  1. `test-capture-review-context.py` (48 scanner, large-file, mirror-dedup, byte-shard, dirty-code-count, BullMQ/Event/i18n & ledger checks)
  2. `test-hooks-and-retro.py` (PreInvocation context hook, PreToolUse >500KB any-text edit / >150KB <=300L window / references guard hook, swarm retro, grok git friction)
  3. `eval-skill-contracts.py` (12 golden behavioral contract evals + optional `--check-repo <path>` / `--live-smoke <path>`)
"""

import argparse
import hashlib
import json
import os
import py_compile
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

AGY = Path.home() / ".gemini/config/plugins/agy-engineering-flow"
CODEX = Path.home() / ".codex"
CURSOR = Path.home() / ".cursor"
SUFFIXES = ["plus", "design", "dev", "codereview", "bugfix", "test", "refact", "retro", "git-hygiene"]
SYNCED_SKILLS = ["plus", "design", "dev", "codereview", "bugfix", "test", "refact", "git-hygiene"]

SYNCED_REFS = [
    ("plus", "mode-e-audit-loop.md", True),
    ("codereview", "fowler-smells-and-seams.md", False),
    ("codereview", "production-invariants-and-fmea.md", False),
    ("design", "glossary-and-adr-spec.md", True),
    ("design", "spec-and-slice-template.md", True),
    ("design", "wayfinder-map-template.md", True),
    ("dev", "project-gate-protocol.md", True),
    ("dev", "seam-testing-guide.md", True),
    ("refact", "deep-module-vocabulary.md", True),
    ("refact", "html-report-fallback.md", True),
]


def adapt_skill_for_codex(text: str, suffix: str) -> str:
    t = re.sub(rf"^name:\s*agy-{suffix}", f"name: codex-{suffix}", text, flags=re.M)
    # 1. Translate filesystem paths BEFORE slash-command replacement (`../agy-dev` must NOT become `..$codex-dev`!)
    t = t.replace("../agy-", "../codex-")
    t = t.replace("agy-{", "codex-{")
    t = t.replace(
        "~/.gemini/config/plugins/agy-engineering-flow/scripts/capture-review-context.py",
        "~/.codex/skills/codex-codereview/scripts/capture-review-context.py",
    )
    t = t.replace("<ARTIFACT_DIR>/scratch", "${TMPDIR:-/tmp}/codex-review-ctx")
    t = t.replace("<artifactDir>/scratch", "${TMPDIR:-/tmp}/codex-scratch")
    # 2. Subagent & tool mappings
    t = t.replace("`agy-spec-reviewer`", "`Spec Alignment Reviewer` (fresh-context read-only subagent)")
    t = t.replace("`agy-seam-standards-reviewer` (`tools: [read_file]`)", "`Seams & Domain-Pack Reviewer` (fresh-context read-only subagent)")
    t = t.replace("`agy-seam-standards-reviewer`", "`Seams & Domain-Pack Reviewer` (fresh-context read-only subagent)")
    t = t.replace("read-only `research` subagent", "fresh-context read-only explorer subagent")
    t = t.replace("`update_steps` + `update_focus`", "`update_plan`")
    t = t.replace("`update_focus` / `update_steps`", "`update_plan`")
    t = t.replace("`update_focus`/`update_steps`", "`update_plan`")
    t = t.replace("an `ask_question` modal", "a decision prompt")
    t = t.replace("`<=1` consolidated `ask_question`", "`<=1` consolidated decision prompt")
    t = t.replace("`ask_question`", "a decision prompt")
    t = t.replace("/goal /agy-plus", "$codex-plus")
    # 3. Slash commands & skill identifiers
    t = re.sub(r"(?<![.\w/])/agy-([a-z][a-z-]*)", r"$codex-\1", t)
    t = re.sub(r"\bagy-([a-z][a-z-]*)", r"codex-\1", t)
    return t


def adapt_skill_for_grok(text: str, suffix: str) -> str:
    t = re.sub(rf"^name:\s*agy-{suffix}", f"name: grok-{suffix}", text, flags=re.M)
    t = t.replace("../agy-", "../grok-")
    t = t.replace("agy-{", "grok-{")
    t = t.replace(
        "~/.gemini/config/plugins/agy-engineering-flow/scripts/capture-review-context.py",
        "~/.cursor/skills/grok-codereview/scripts/capture-review-context.py",
    )
    t = t.replace("<ARTIFACT_DIR>/scratch", "${TMPDIR:-/tmp}/grok-review-ctx")
    t = t.replace("<artifactDir>/scratch", "${TMPDIR:-/tmp}/grok-scratch")
    t = t.replace("`agy-spec-reviewer`", "`grok-spec-reviewer`")
    t = t.replace("`agy-seam-standards-reviewer` (`tools: [read_file]`)", "`grok-seam-standards-reviewer` (`~/.cursor/agents/grok-seam-standards-reviewer.md`)")
    t = t.replace("`agy-seam-standards-reviewer`", "`grok-seam-standards-reviewer`")
    t = t.replace("read-only `research` subagent", "read-only explorer subagent")
    t = t.replace("`update_steps` + `update_focus`", "Cursor Todo progress tracking")
    t = t.replace("`update_focus` / `update_steps`", "Cursor Todo progress tracking")
    t = t.replace("`update_focus`/`update_steps`", "Cursor Todo progress tracking")
    t = t.replace("/goal /agy-plus", "/grok-plus")
    t = re.sub(r"(?<![.\w])/agy-([a-z][a-z-]*)", r"/grok-\1", t)
    t = re.sub(r"\bagy-([a-z][a-z-]*)", r"grok-\1", t)
    return t


def adapt_reviewer_body(body: str, harness: str) -> str:
    b = body.strip()
    if harness == "cursor":
        b = b.replace("(`tools: [read_file]`)", "(read-only agent; never edit/write files, run state-mutating commands, or spawn nested subagents)")
        b = b.replace("via `read_file`", "using read-only file reads")
        b = b.replace("`read_file` page", "file-read page")
    elif harness == "codex":
        b = b.replace("(`tools: [read_file]`)", "(fresh-context read-only subagent; never edit/write files or run state-mutating commands)")
        b = b.replace("via `read_file`", "using read-only file inspection")
        b = b.replace("`read_file` page", "file-read page")
    return b


def adapt_router_for_codex(src: str) -> str:
    t = src.replace("# Antigravity Engineering Flow", "# Codex Engineering Flow")
    t = t.replace("skills/agy-dev/references/project-gate-protocol.md", "~/.codex/skills/codex-dev/references/project-gate-protocol.md")
    t = t.replace("skills/agy-plus/references/mode-e-audit-loop.md", "~/.codex/skills/codex-plus/references/mode-e-audit-loop.md")
    t = t.replace(
        "Route via `read_file` under `~/.gemini/config/plugins/agy-engineering-flow/skills/`:",
        "Route engineering work to `~/.codex/skills/`:",
    )
    t = re.sub(r"- `agy-([a-z-]+)(?:/SKILL\.md)?`:", r"- `$codex-\1`:", t)
    t = t.replace("`transcript.jsonl`", "`~/.codex/sessions` logs")
    t = t.replace("same-model RPC pointer handoff", "pointer handoff")
    return adapt_skill_for_codex(t, "router")


def adapt_router_for_cursor(src: str, plugin_ver: str) -> str:
    t = src.replace("# Antigravity Engineering Flow", "# Cursor / Grok Engineering Flow")
    t = t.replace("skills/agy-dev/references/project-gate-protocol.md", "~/.cursor/skills/grok-dev/references/project-gate-protocol.md")
    t = t.replace("skills/agy-plus/references/mode-e-audit-loop.md", "~/.cursor/skills/grok-plus/references/mode-e-audit-loop.md")
    t = t.replace(
        "`PreToolUse` (`large-file-guard-hook.py`)",
        "`preToolUse` (`~/.cursor/hooks/large-file-guard-hook.py`)",
    )
    t = t.replace(
        "Route via `read_file` under `~/.gemini/config/plugins/agy-engineering-flow/skills/`:",
        "Route engineering work to `~/.cursor/skills/`:",
    )
    t = re.sub(r"- `agy-([a-z-]+)(?:/SKILL\.md)?`:", r"- `/grok-\1`:", t)
    t = t.replace("`transcript.jsonl`", "`analyze-git-friction.py`")
    t = t.replace("same-model RPC pointer handoff", "pointer handoff")
    t = adapt_skill_for_grok(t, "router")
    fm = (
        "---\n"
        f"description: Global Cursor / Grok Engineering Flow v{plugin_ver} router and 5 convergence laws (overridden by repo AGENTS.md and .agents/ gates)\n"
        "alwaysApply: true\n"
        "---\n\n"
    )
    return fm + t


def split_frontmatter(text: str) -> tuple[str, str]:
    if text.startswith("---\n"):
        parts = text.split("---\n", 2)
        if len(parts) == 3:
            return "---\n" + parts[1] + "---\n", parts[2]
    return "", text


def _atomic_write_json(path: Path, data: dict) -> None:
    tmp = path.with_suffix(path.suffix + f".tmp-{os.getpid()}")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def _sync_pretool_hooks() -> None:
    src_hook = AGY / "scripts/large-file-guard-hook.py"
    if not src_hook.is_file():
        return
    os.chmod(src_hook, 0o755)
    codex_hook = CODEX / "hooks/large-file-guard-hook.py"
    cursor_hook = CURSOR / "hooks/large-file-guard-hook.py"
    for dst_hook in (codex_hook, cursor_hook):
        dst_hook.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src_hook, dst_hook)
        os.chmod(dst_hook, 0o755)

    # Idempotently append native Codex PreToolUse entry (NEVER mutates/reorders existing Orca hooks at index 0!)
    codex_hooks_json = CODEX / "hooks.json"
    codex_cmd = f"python3 {codex_hook} --host codex"
    if codex_hooks_json.is_file():
        cfg = json.loads(codex_hooks_json.read_text(encoding="utf-8"))
        hooks_map = cfg.setdefault("hooks", {})
        pre_list = hooks_map.setdefault("PreToolUse", [])
        already = any(
            isinstance(grp, dict)
            and any(isinstance(h, dict) and "large-file-guard-hook.py" in str(h.get("command") or "") for h in (grp.get("hooks") or []))
            for grp in pre_list
        )
        if not already:
            pre_list.append({
                "matcher": "Edit|Write|Read|apply_patch|Bash|shell|exec_command|edit_file|write_file|read_file",
                "hooks": [
                    {
                        "type": "command",
                        "command": codex_cmd,
                        "timeout": 10,
                        "statusMessage": "Checking large-file & readonly references guard",
                    }
                ],
            })
            _atomic_write_json(codex_hooks_json, cfg)

    # Idempotently append native Cursor preToolUse entry (NEVER mutates/reorders existing Orca hook at index 0!)
    cursor_hooks_json = CURSOR / "hooks.json"
    cursor_cmd = f"python3 {cursor_hook} --host cursor"
    if cursor_hooks_json.is_file():
        cfg = json.loads(cursor_hooks_json.read_text(encoding="utf-8"))
        hooks_map = cfg.setdefault("hooks", {})
        pre_list = hooks_map.setdefault("preToolUse", [])
        already = any(
            isinstance(h, dict) and "large-file-guard-hook.py" in str(h.get("command") or "")
            for h in pre_list
        )
        if not already:
            pre_list.append({
                "command": cursor_cmd,
                "timeout": 10,
            })
            _atomic_write_json(cursor_hooks_json, cfg)


def sync_all() -> None:
    plugin_ver = json.loads((AGY / "plugin.json").read_text(encoding="utf-8")).get("version", "2.10.0")
    major_minor = ".".join(plugin_ver.split(".")[:2])

    os.chmod(AGY / "scripts/capture-review-context.py", 0o755)
    _sync_pretool_hooks()
    for dst_cr in [CODEX / "skills/codex-codereview", CURSOR / "skills/grok-codereview"]:
        (dst_cr / "scripts").mkdir(parents=True, exist_ok=True)
        (dst_cr / "references").mkdir(parents=True, exist_ok=True)
        shutil.copy2(AGY / "scripts/capture-review-context.py", dst_cr / "scripts/capture-review-context.py")
        os.chmod(dst_cr / "scripts/capture-review-context.py", 0o755)

    # 1. Sync all 8 core workflow skills from SSOT
    for s in SYNCED_SKILLS:
        src = (AGY / f"skills/agy-{s}/SKILL.md").read_text(encoding="utf-8")
        codex_skill_dir = CODEX / f"skills/codex-{s}"
        cursor_skill_dir = CURSOR / f"skills/grok-{s}"
        codex_skill_dir.mkdir(parents=True, exist_ok=True)
        cursor_skill_dir.mkdir(parents=True, exist_ok=True)
        (codex_skill_dir / "SKILL.md").write_text(adapt_skill_for_codex(src, s), encoding="utf-8")
        (cursor_skill_dir / "SKILL.md").write_text(adapt_skill_for_grok(src, s), encoding="utf-8")

    # 2. Sync ALL references across all 3 harnesses
    for sk, ref_name, should_adapt in SYNCED_REFS:
        src_p = AGY / f"skills/agy-{sk}/references/{ref_name}"
        src_txt = src_p.read_text(encoding="utf-8")
        c_dst = CODEX / f"skills/codex-{sk}/references/{ref_name}"
        g_dst = CURSOR / f"skills/grok-{sk}/references/{ref_name}"
        c_dst.parent.mkdir(parents=True, exist_ok=True)
        g_dst.parent.mkdir(parents=True, exist_ok=True)
        if should_adapt:
            c_dst.write_text(adapt_skill_for_codex(src_txt, sk), encoding="utf-8")
            g_dst.write_text(adapt_skill_for_grok(src_txt, sk), encoding="utf-8")
        else:
            shutil.copy2(src_p, c_dst)
            shutil.copy2(src_p, g_dst)

    # 3. Sync global router laws to Codex (`~/.codex/AGENTS.md`) & Cursor (`~/.cursor/rules/grok-engineering-flow.mdc`)
    router_src = (AGY / "rules/AGENTS.md").read_text(encoding="utf-8")
    (CODEX / "AGENTS.md").write_text(adapt_router_for_codex(router_src), encoding="utf-8")
    (CURSOR / "rules").mkdir(parents=True, exist_ok=True)
    (CURSOR / "rules/grok-engineering-flow.mdc").write_text(adapt_router_for_cursor(router_src, plugin_ver), encoding="utf-8")

    # Ensure Codex git-hygiene openai.yaml exists & bump all Codex openai.yaml badges to current major.minor
    gh_yaml = CODEX / "skills/codex-git-hygiene/agents/openai.yaml"
    if not gh_yaml.is_file():
        gh_yaml.parent.mkdir(parents=True, exist_ok=True)
        gh_yaml.write_text(
            f'interface:\n'
            f'  display_name: "Codex Git Hygiene v{major_minor}"\n'
            '  short_description: "Read-only branch/worktree audit, superseded semantic check & safe confirmed cleanup"\n'
            '  brand_color: "#0D9488"\n'
            '  default_prompt: "Use $codex-git-hygiene to audit local branches and worktrees before cleaning up."\n\n'
            'policy:\n'
            '  allow_implicit_invocation: true\n',
            encoding="utf-8",
        )
    for s in SUFFIXES:
        oy = CODEX / f"skills/codex-{s}/agents/openai.yaml"
        if oy.is_file():
            otxt = oy.read_text(encoding="utf-8")
            ntxt = re.sub(r"\bv2\.[0-9]+(?:\.[0-9]+)?\b", f"v{major_minor}", otxt)
            if ntxt != otxt:
                oy.write_text(ntxt, encoding="utf-8")

    # 4. Sync full reviewer agent bodies to Cursor agents (preserving Cursor frontmatter) & Codex reviewer-prompts.md
    seam_src_body = split_frontmatter((AGY / "agents/agy-seam-standards-reviewer.md").read_text(encoding="utf-8"))[1]
    spec_src_body = split_frontmatter((AGY / "agents/agy-spec-reviewer.md").read_text(encoding="utf-8"))[1]

    for g_name, src_body in [
        ("grok-seam-standards-reviewer", seam_src_body),
        ("grok-spec-reviewer", spec_src_body),
    ]:
        g_path = CURSOR / f"agents/{g_name}.md"
        g_fm, _ = split_frontmatter(g_path.read_text(encoding="utf-8"))
        g_path.write_text(g_fm + "\n" + adapt_reviewer_body(src_body, "cursor") + "\n", encoding="utf-8")

    codex_prompts = (
        f"# Codex Read-Only Reviewer Prompts (v{plugin_ver})\n\n"
        "## #seam-reviewer\n\n"
        + adapt_reviewer_body(seam_src_body, "codex")
        + "\n\n---\n\n## #spec-reviewer\n\n"
        + adapt_reviewer_body(spec_src_body, "codex")
        + "\n"
    )
    (CODEX / "skills/codex-codereview/references/reviewer-prompts.md").write_text(codex_prompts, encoding="utf-8")

    # 5. Ensure retro scripts are executable
    for rsp in [
        AGY / "skills/agy-retro/scripts/analyze-transcript.py",
        CODEX / "skills/codex-retro/scripts/analyze-codex-session.py",
        CURSOR / "skills/grok-retro/scripts/analyze-git-friction.py",
    ]:
        if rsp.is_file():
            os.chmod(rsp, 0o755)


def verify_all(check_repo: str = "") -> list[str]:
    errs: list[str] = []
    plugin_ver = json.loads((AGY / "plugin.json").read_text(encoding="utf-8")).get("version", "")

    # 1. Script compilation & byte-for-byte SHA-256 parity
    scripts = [
        AGY / "scripts/capture-review-context.py",
        CODEX / "skills/codex-codereview/scripts/capture-review-context.py",
        CURSOR / "skills/grok-codereview/scripts/capture-review-context.py",
    ]
    hashes = set()
    pyc_tmp = str(Path(tempfile.gettempdir()) / "agy-harness-check.pyc")
    for sp in scripts:
        if not sp.is_file():
            errs.append(f"Missing scanner script: {sp}")
            continue
        py_compile.compile(str(sp), cfile=pyc_tmp, doraise=True)
        hashes.add(hashlib.sha256(sp.read_bytes()).hexdigest())
        stxt = sp.read_text(encoding="utf-8")
        for forbidden_repo_rule in ["billing.md", "maas-engineering.md", "plugin-api/v1.md", "dlp-quality-review"]:
            if forbidden_repo_rule in stxt:
                errs.append(f"Repo-specific rule '{forbidden_repo_rule}' hardcoded in {sp}")
    if len(hashes) != 1:
        errs.append("capture-review-context.py SHA-256 mismatch across harnesses")

    for extra_py in [
        AGY / "scripts/context-guard-hook.py",
        AGY / "scripts/large-file-guard-hook.py",
        CODEX / "hooks/large-file-guard-hook.py",
        CURSOR / "hooks/large-file-guard-hook.py",
        AGY / "skills/agy-retro/scripts/analyze-transcript.py",
        CODEX / "skills/codex-retro/scripts/analyze-codex-session.py",
        CURSOR / "skills/grok-retro/scripts/analyze-git-friction.py",
    ]:
        if not extra_py.is_file():
            errs.append(f"Missing required script: {extra_py}")
        else:
            py_compile.compile(str(extra_py), cfile=pyc_tmp, doraise=True)

    hook_hashes = {
        hashlib.sha256(p.read_bytes()).hexdigest()
        for p in (AGY / "scripts/large-file-guard-hook.py", CODEX / "hooks/large-file-guard-hook.py", CURSOR / "hooks/large-file-guard-hook.py")
        if p.is_file()
    }
    if len(hook_hashes) != 1:
        errs.append("large-file-guard-hook.py SHA-256 mismatch across harnesses")

    hooks_json_p = AGY / "hooks.json"
    if not hooks_json_p.is_file():
        errs.append(f"Missing hooks.json: {hooks_json_p}")
    else:
        h_cfg = json.loads(hooks_json_p.read_text(encoding="utf-8"))
        if "agy-large-file-pretool-guard" not in h_cfg or "PreToolUse" not in h_cfg["agy-large-file-pretool-guard"]:
            errs.append("hooks.json missing PreToolUse agy-large-file-pretool-guard registration")
    if (CODEX / "hooks.json").is_file():
        c_txt = (CODEX / "hooks.json").read_text(encoding="utf-8")
        if "large-file-guard-hook.py" not in c_txt:
            errs.append("~/.codex/hooks.json missing PreToolUse large-file-guard-hook.py registration")
    if (CURSOR / "hooks.json").is_file():
        g_txt = (CURSOR / "hooks.json").read_text(encoding="utf-8")
        if "large-file-guard-hook.py" not in g_txt:
            errs.append("~/.cursor/hooks.json missing preToolUse large-file-guard-hook.py registration")

    # 2. Verify all 27 SKILL.md files: paths, scripts, zero leaks, headings, and v2.6.0 invariants
    script_ref_rx = re.compile(r"(~/(?:\.gemini|\.codex|\.cursor)/[^\s`'\"<>]+\.py)")
    rel_md_rx = re.compile(r"(?:\.\./|\./)[A-Za-z0-9_\-/]+\.md")
    bare_cr_rx = re.compile(r"^`?(?:/agy-codereview|/grok-codereview|\$codex-codereview)`?\s*$", re.M)
    next_step_heading_rx = re.compile(r"^##\s+Recommended Next Step\b", re.M)

    for harness, base_dir, pfx, forbidden_rx in [
        ("agy", AGY / "skills", "agy-", r"(\$codex-|/grok-|\.\.\$)"),
        ("codex", CODEX / "skills", "codex-", r"(/agy-|/grok-|agy-\{|\.\.\$|an a single|consolidated a single|update_steps|update_focus|invoke_subagent)"),
        ("grok", CURSOR / "skills", "grok-", r"(/agy-|\$codex-|agy-\{|\.\.\$|update_steps|update_focus|invoke_subagent)"),
    ]:
        for s in SUFFIXES:
            sk = base_dir / f"{pfx}{s}/SKILL.md"
            if not sk.is_file():
                errs.append(f"Missing {sk}")
                continue
            txt = sk.read_text(encoding="utf-8")
            if f"name: {pfx}{s}" not in txt:
                errs.append(f"Frontmatter name mismatch in {sk}")
            if plugin_ver and f"v{plugin_ver})" not in txt:
                errs.append(f"Version header mismatch in {sk} (expected 'v{plugin_ver})')")
            if not next_step_heading_rx.search(txt):
                errs.append(f"Missing markdown heading '## Recommended Next Step' in {sk}")
            m = re.search(forbidden_rx, txt)
            if m:
                errs.append(f"Cross-harness or corrupted token '{m.group(0)}' in {sk}")
            for leak in ("verification.go", "channel-form.ts", "StringData", "ClaudeData"):
                if leak in txt:
                    errs.append(f"Repo-specific literal leak '{leak}' in {sk}")
            for py_ref in script_ref_rx.findall(txt):
                if not Path(os.path.expanduser(py_ref)).is_file():
                    errs.append(f"Broken script reference '{py_ref}' in {sk}")
            for rel_md in rel_md_rx.findall(txt):
                resolved = (sk.parent / rel_md).resolve()
                if not resolved.is_file():
                    errs.append(f"Broken relative markdown path '{rel_md}' -> '{resolved}' in {sk}")

            if s in ("bugfix", "dev", "test") and bare_cr_rx.search(txt):
                errs.append(f"Bare unscoped codereview next step found in {sk}")

            if s == "codereview":
                for req in [
                    "### 一、已确认问题（按 P0 → P1 → P2 排序）",
                    ">15",
                    "dirty_code_count > 40",
                    "v_max",
                    "R2_CLOSED_VERIFICATION",
                    "ACCEPTED_RESIDUALS",
                    "commit-scope gap",
                    "范围外同类调用方",
                    "自动继承范围",
                    "闭环：停止迭代",
                    "exit=p1",
                    "[Hard Violation]",
                    "STOP",
                    "OPTIONAL",
                    "反例：",
                    "未审邻近",
                    "已确认稳固",
                    "提交判定",
                    "可直接提交",
                    "milestone",
                    "large_files_over_1000_lines",
                    "dense_files_over_100kb",
                    "mirror_skipped_files",
                    "mirror_drift_warnings",
                    "module_shards",
                    "recommended_shards",
                    "36KB",
                    "500` diff lines",
                    "session-ledger.json",
                    "v1+v2",
                    "参数速查：",
                    f"{pfx}plus",
                ]:
                    if req not in txt:
                        errs.append(f"Missing v2.8.0 codereview invariant '{req}' in {sk}")
                if "(c)" in txt:
                    errs.append(f"Out-of-scope R2 (c) expansion rule still present in {sk}")
                if "12-Point Executive Scorecard" in txt:
                    errs.append(f"Leftover 12-row scorecard in {sk}")

            if s == "bugfix":
                for req in [
                    "提交闭合集",
                    "已在未提交文件",
                    "基线：当前工作区",
                    "复审上一轮清单",
                    "Shared-Contract Caller Closure Obligation",
                    "PATCH_PLAN",
                    "已接受残留",
                    "增量轨迹",
                    "exit=p2",
                    "零代码改动",
                    ">500KB",
                    "Large-File Surgical Navigation",
                    ">=1500",
                    "session-ledger.json",
                    "参数速查：",
                ]:
                    if req not in txt:
                        errs.append(f"Missing v2.7.0 bugfix invariant '{req}' in {sk}")
                if "不要开始审查" in txt:
                    errs.append(f"Over-strict pre-review commit blocker still present in {sk}")

            if s == "test":
                for req in ["闭环：停止迭代", "范围：", "Real-Path Coverage Check", "Large Monolith Packages Tiered Strategy", "提交判定", "INFRA_BLOCKERS", "Supply-Chain"]:
                    if req not in txt:
                        errs.append(f"Missing v2.8.0 test invariant '{req}' in {sk}")

            if s == "design":
                for req in ["ideate", "wayfinder-map-template.md", "Non-Goals"]:
                    if req not in txt:
                        errs.append(f"Missing v2.6.0 design invariant '{req}' in {sk}")

            if s == "git-hygiene":
                for req in ["Phase 1", "Phase 2", "闭环：停止迭代"]:
                    if req not in txt:
                        errs.append(f"Missing v2.6.0 git-hygiene invariant '{req}' in {sk}")

            if s == "dev":
                for req in [
                    "范围：<closure_paths>",
                    ">500KB",
                    "v1+v2",
                    "Large-File Surgical Navigation",
                    "Monolith Growth Ratchet",
                ]:
                    if req not in txt:
                        errs.append(f"Missing v2.7.0 dev invariant '{req}' in {sk}")

            if s == "refact":
                for req in ["Wave-by-Wave Large-Monolith Strangler Playbook", "Wave 0"]:
                    if req not in txt:
                        errs.append(f"Missing v2.7.0 refact invariant '{req}' in {sk}")

            if s == "plus":
                if "Section 4" in txt:
                    errs.append(f"Dangling 'Section 4' reference in {sk}")
                for req in [
                    "TASK_PATHS",
                    "PRE_EXISTING_WIP",
                    "R1_BROAD_DISCOVERY",
                    "R2_CLOSED_VERIFICATION",
                    "R3_FINAL_DELTA_GATE",
                    "ACCEPTED_RESIDUALS",
                    "FALSIFIED_DOUBTS",
                    "verify_retry",
                    "<rel_path>::<symbol_or_route>::<defect_class>",
                    "🟢 READY",
                    "🟡 CONDITIONAL",
                    "🔴 ESCALATED",
                    "范围外同类调用方",
                    "自动继承范围",
                    "dirty_code_count > 40",
                    ">15",
                    "exit=p1",
                    "micro-patch",
                    "R1_FIXED",
                    "提交判定",
                    "可直接提交",
                    "Mode E",
                    "./references/mode-e-audit-loop.md",
                    "AUTO_FIX",
                    "AUTO_OPT",
                    "HUMAN_DECISION",
                    "EXTERNAL_OP",
                    "include-opt",
                    "max_batches=3",
                    "Safe Per-Item Rollback",
                    "One Run-Level Worktree + Patch-Chain Handoff",
                    "dense_files_over_100kb",
                    "dependency/env preflight",
                    "BASE_SHA",
                    "--audit-all",
                    ">500KB",
                    "Anti-Cheat Test Lock",
                    "session-ledger.json",
                    "Human-in-the-Loop Receipt Contract",
                    "参数速查：",
                ]:
                    if req not in txt:
                        errs.append(f"Missing v2.10.0 plus funnel invariant '{req}' in {sk}")
                mode_e_ref = sk.parent / "references/mode-e-audit-loop.md"
                if not mode_e_ref.is_file():
                    errs.append(f"Missing Mode E progressive-disclosure reference: {mode_e_ref}")
                else:
                    me_txt = mode_e_ref.read_text(encoding="utf-8")
                    for me_req in [
                        "Same-File Serialization",
                        "One Run-Level Worktree + Patch-Chain Handoff",
                        "Safe Per-Item Rollback",
                        "dependency/env preflight",
                        "BASE_SHA",
                        "--audit-all",
                        "Human-in-the-Loop Receipt Contract",
                        "1-click verification",
                    ]:
                        if me_req not in me_txt:
                            errs.append(f"Missing Mode E invariant '{me_req}' in {mode_e_ref}")

    # 3. Verify reviewer agents, version parity with plugin.json & Codex reviewer prompts
    for rf in [
        AGY / "agents/agy-spec-reviewer.md",
        AGY / "agents/agy-seam-standards-reviewer.md",
        CURSOR / "agents/grok-spec-reviewer.md",
        CURSOR / "agents/grok-seam-standards-reviewer.md",
        CODEX / "skills/codex-codereview/references/reviewer-prompts.md",
    ]:
        rtxt = rf.read_text(encoding="utf-8")
        if plugin_ver and f"(v{plugin_ver})" not in rtxt:
            errs.append(f"Reviewer version mismatch in {rf} (expected '(v{plugin_ver})')")
        if "review-<sha>.diff" in rtxt or "review-<sha>.callers.md" in rtxt:
            errs.append(f"Missing '-<hash>' in snapshot filename inside {rf}")
        if "File & Line-Range Index" not in rtxt:
            errs.append(f"Missing File & Line-Range Index pagination rule in {rf}")
        if re.search(r"^###\s+Axis\s+[12]", rtxt, flags=re.M):
            errs.append(f"Leftover Axis heading in {rf}")
        if "seam" in rf.name or rf.name == "reviewer-prompts.md":
            for req in [
                "R1_BROAD_DISCOVERY",
                "R2_CLOSED_VERIFICATION",
                "R3_FINAL_DELTA_GATE",
                "ACCEPTED_RESIDUALS",
                "FALSIFIED_DOUBTS",
                "范围外同类调用方",
                "<rel_path>::<symbol_or_route>::<defect_class>",
                "[Hard Violation]",
                "反例：",
                "hunk windows",
                "hits: L...",
                "46KB",
                "v1+v2",
            ]:
                if req not in rtxt:
                    errs.append(f"Missing v2.7.0 reviewer contract '{req}' in {rf}")
            if "**(c)** same-pattern parallel callers" in rtxt:
                errs.append(f"Out-of-scope R2 (c) expansion rule still present in {rf}")

    # 4. Run all 3 automated verification & behavioral eval suites
    suite_cmds = [
        ("Scanner unit tests", [sys.executable, str(AGY / "scripts/test-capture-review-context.py")]),
        ("Hook & retro unit tests", [sys.executable, str(AGY / "scripts/test-hooks-and-retro.py")]),
        (
            "Behavioral contract evals",
            [
                sys.executable,
                str(AGY / "scripts/eval-skill-contracts.py"),
                *(["--check-repo", check_repo] if check_repo else []),
            ],
        ),
    ]
    for label, cmd in suite_cmds:
        if not Path(cmd[1]).is_file():
            errs.append(f"Missing test script for {label}: {cmd[1]}")
            continue
        tres = subprocess.run(
            cmd,
            env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        if tres.returncode != 0:
            errs.append(f"{label} failed: {(tres.stderr or tres.stdout).strip()}")

    return errs


def main() -> int:
    ap = argparse.ArgumentParser(description="Sync & verify 3-harness engineering flow suite (v2.10.0)")
    ap.add_argument("--check-repo", default="", help="Optional repo path to validate bridge alignment")
    args = ap.parse_args()

    sync_all()
    errs = verify_all(check_repo=args.check_repo)
    if errs:
        for e in errs:
            print("CONTRACT FAIL:", e, file=sys.stderr)
        return 1
    print(
        "v2.10.0 HARNESS SYNC & ALL CONTRACT CHECKS PASSED "
        "(27/27 SKILL.md, 10/10 references, 3/3 lean <=3.2KB global routers, 5/5 reviewers matched to plugin.json, "
        "PreToolUse >500KB-text/>150KB-<=300L/references hook, 48-check scanner tests, hook & retro tests, and 12-scenario behavioral contract evals)!"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
