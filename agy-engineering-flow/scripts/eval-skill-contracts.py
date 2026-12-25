#!/usr/bin/env python3
"""
Golden Behavioral Contract Eval Harness for Engineering Flow Suite (v2.10.0).

Verifies 12 critical engineering guardrail scenarios across all 3 harnesses
(Antigravity, Codex, Cursor/Grok), optional repository bridge parity (`--check-repo`),
and optional real-repo `--live-smoke <repo>` end-to-end scanner benchmark:
1. R2 closed-scope discipline (no scope expansion, frozen ACCEPTED_RESIDUALS & FALSIFIED_DOUBTS).
2. >500KB structured-patch-only guard across dev/bugfix/plus/reviewer.
3. Zero credential fabrication & HUMAN_DECISION / EXTERNAL_OP 1-click receipt contract.
4. Reachability-based severity (0 live hits NEVER downgrades reachable P0/P1).
5. Rolling-deploy v1+v2 compatibility & online DDL / single-file manifest isolation.
6. Persistent session-ledger.json across /compact and Mode E resume.
7. Pre-turn context-guard hook & swarm-aware retro coverage.
8. Strict 3-harness global router parity (Antigravity + Codex + Cursor) and repo bridge alignment.
9. Large-File & Monolith Architecture Discipline (polyglot outline, live Docs contract retention,
   >100KB dense-file 46KB-cap tagging, sub-module sharding, One Run-Level Worktree + Patch-Chain Handoff,
   Large-File Surgical Navigation, Monolith Growth Ratchet & Wave-by-Wave Strangler Playbook).
10. Runtime PreToolUse >500KB edit / >150KB blind-read / references mechanical blocker, <=650L & <=36KB
    single-page shards, byte-identical mirror dedup + drift alerts, callers.md ## 2. top-of-file index,
    cross-layer OpenAPI/Prisma/Next.js BFF contract symbol extraction & tiered monolith verification.
11. Historical-Doc & Truth-Source Hygiene (dirty_code_count excludes untracked Docs/*.md, Docs/archive/**
    excluded at git-grep layer, Tier 1/2/3 Truth-Source Hierarchy, Spec-Binding v_max & Stale-Plan Freshness Gate).
12. Lean Always-On Router Ratchet (<=3200B), Progressive-Disclosure Mode E Reference, PreToolUse
    >150KB <=300-line Window & Any >500KB Text-Edit Guard, and BullMQ / @OnEvent / i18n Symbol Tracing.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

AGY = Path.home() / ".gemini/config/plugins/agy-engineering-flow"
CODEX = Path.home() / ".codex"
CURSOR = Path.home() / ".cursor"


def must_contain(errors: list[str], label: str, path: Path, tokens: list[str]) -> None:
    if not path.is_file():
        errors.append(f"[{label}] Missing file: {path}")
        return
    txt = path.read_text(encoding="utf-8")
    for tok in tokens:
        if tok not in txt:
            errors.append(f"[{label}] Missing required guardrail '{tok}' in {path}")


def check_global_scenarios() -> list[str]:
    errs: list[str] = []

    # Scenario 1: R2 closed-scope + frozen ledgers across all 3 harnesses
    for name, path in [
        ("agy-cr", AGY / "skills/agy-codereview/SKILL.md"),
        ("codex-cr", CODEX / "skills/codex-codereview/SKILL.md"),
        ("grok-cr", CURSOR / "skills/grok-codereview/SKILL.md"),
    ]:
        must_contain(errs, f"S1:{name}", path, [
            "R2_CLOSED_VERIFICATION",
            "ACCEPTED_RESIDUALS",
            "FALSIFIED_DOUBTS",
            "范围外同类调用方",
            "exit=p1",
        ])

    # Scenario 2: >500KB structured patch guard
    for s in ("dev", "bugfix", "plus"):
        must_contain(errs, f"S2:agy-{s}", AGY / f"skills/agy-{s}/SKILL.md", [">500KB"])
    must_contain(errs, "S2:reviewer", AGY / "agents/agy-seam-standards-reviewer.md", [">500KB"])

    # Scenario 3: Zero fabrication + Human-in-the-loop receipt contract (progressive-disclosure Mode E ref)
    must_contain(errs, "S3:agy-plus-skill", AGY / "skills/agy-plus/SKILL.md", [
        "HUMAN_DECISION",
        "EXTERNAL_OP",
        "./references/mode-e-audit-loop.md",
        "Human-in-the-Loop Receipt Contract",
    ])
    must_contain(errs, "S3:agy-plus-mode-e", AGY / "skills/agy-plus/references/mode-e-audit-loop.md", [
        "HUMAN_DECISION",
        "EXTERNAL_OP",
        "Human-in-the-Loop Receipt Contract",
        "1-click verification",
    ])

    # Scenario 4: 0-live-hits anti-downgrade law
    must_contain(errs, "S4:codereview", AGY / "skills/agy-codereview/SKILL.md", ["0 live hits"])
    must_contain(errs, "S4:fmea", AGY / "skills/agy-codereview/references/production-invariants-and-fmea.md", ["0 live hits"])

    # Scenario 5: Rolling-deploy v1+v2 compatibility, online DDL / valid overload SQL & observability/backfill/queue checklists
    for lbl, p in [
        ("S5:codereview", AGY / "skills/agy-codereview/SKILL.md"),
        ("S5:reviewer", AGY / "agents/agy-seam-standards-reviewer.md"),
        ("S5:dev", AGY / "skills/agy-dev/SKILL.md"),
        ("S5:fmea", AGY / "skills/agy-codereview/references/production-invariants-and-fmea.md"),
    ]:
        must_contain(errs, lbl, p, ["v1+v2", "lock_timeout", "CONCURRENTLY", "manifest"])
    must_contain(errs, "S5:fmea-advanced", AGY / "skills/agy-codereview/references/production-invariants-and-fmea.md", [
        "Observability",
        "Large-Table Data Backfill",
        "Webhook Idempotency",
    ])
    must_contain(errs, "S5:seam-sql", AGY / "skills/agy-dev/references/seam-testing-guide.md", [
        "GROUP BY n.nspname, p.proname",
        "pg_depend",
        "'ops'",
    ])
    must_contain(errs, "S5:test", AGY / "skills/agy-test/SKILL.md", ["Supply-Chain", "lock_timeout"])

    # Scenario 6: Persistent repo/branch-isolated & flock-safe session-ledger across /compact & Mode E
    must_contain(errs, "S6:scanner-ledger", AGY / "scripts/capture-review-context.py", [
        "default_ledger_path",
        "flock",
        "ledger_scope_mismatch",
    ])
    for lbl, p in [
        ("S6:plus", AGY / "skills/agy-plus/SKILL.md"),
        ("S6:codereview", AGY / "skills/agy-codereview/SKILL.md"),
        ("S6:bugfix", AGY / "skills/agy-bugfix/SKILL.md"),
        ("S6:retro", AGY / "skills/agy-retro/SKILL.md"),
    ]:
        must_contain(errs, lbl, p, ["session-ledger.json"])

    # Scenario 7: Pre-turn context hook (incl. window-class reset) & swarm/codex retro parsers
    must_contain(errs, "S7:hook", AGY / "scripts/context-guard-hook.py", [
        "incoming_model",
        "TAIL_READ_WINDOWS",
        "SHORT_WINDOW_HINTS",
        "last_short_win",
    ])
    must_contain(errs, "S7:retro-script", AGY / "skills/agy-retro/scripts/analyze-transcript.py", [
        "swarmWorkerAddCount",
        "pending_child_outputs",
        "_unquote_json_scalar",
        "redact",
    ])
    must_contain(errs, "S7:codex-retro", CODEX / "skills/codex-retro/scripts/analyze-codex-session.py", [
        "NONZERO_EXIT_RE",
        "_extract_structured_input_tokens",
        "redact",
    ])

    # Scenario 8: Global tri-client router parity + valid heading on retro
    for lbl, p in [
        ("S8:agy-router", AGY / "rules/AGENTS.md"),
        ("S8:codex-router", CODEX / "AGENTS.md"),
        ("S8:cursor-router", CURSOR / "rules/grok-engineering-flow.mdc"),
    ]:
        must_contain(errs, lbl, p, ["v2.10.0", "exit=p1", "session-ledger.json", "git-hygiene"])
    for lbl, p in [
        ("S8:codex-retro", CODEX / "skills/codex-retro/SKILL.md"),
        ("S8:grok-retro", CURSOR / "skills/grok-retro/SKILL.md"),
    ]:
        if p.is_file():
            txt = p.read_text(encoding="utf-8")
            if not re.search(r"^##\s+Recommended Next Step\b", txt, flags=re.M):
                errs.append(f"[{lbl}] '## Recommended Next Step' is not a markdown heading in {p}")
            if "via local RPC" in txt:
                errs.append(f"[{lbl}] Antigravity-only 'via local RPC' leaked into {p}")

    # Scenario 9: Large-File & Monolith Architecture Discipline (v2.7.0)
    must_contain(errs, "S9:scanner", AGY / "scripts/capture-review-context.py", [
        "CONTRACT_DATA_EXTS",
        "DENSE_FILE_BYTES",
        "semantic_submodule_prefix",
        "dense_files_over_100kb",
        "top_large_files",
        "external_caller_hit_lines",
    ])
    must_contain(errs, "S9:plus", AGY / "skills/agy-plus/SKILL.md", [
        "One Run-Level Worktree + Patch-Chain Handoff",
        "dense_files_over_100kb",
        "46KB",
    ])
    must_contain(errs, "S9:plus-mode-e", AGY / "skills/agy-plus/references/mode-e-audit-loop.md", [
        "One Run-Level Worktree + Patch-Chain Handoff",
        "dense_files_over_100kb",
        "46KB",
    ])
    must_contain(errs, "S9:dev", AGY / "skills/agy-dev/SKILL.md", [
        "Large-File Surgical Navigation",
        "Monolith Growth Ratchet",
        ">=1500",
        ">=2000",
    ])
    must_contain(errs, "S9:bugfix", AGY / "skills/agy-bugfix/SKILL.md", [
        "Large-File Surgical Navigation",
        ">=1500",
    ])
    must_contain(errs, "S9:refact", AGY / "skills/agy-refact/SKILL.md", [
        "Wave-by-Wave Large-Monolith Strangler Playbook",
        "Wave 0",
    ])
    must_contain(errs, "S9:reviewer", AGY / "agents/agy-seam-standards-reviewer.md", [
        "hits: L...",
        "46KB",
    ])

    # Scenario 10: PreToolUse Runtime Blocker, <=36KB Single-Page Shards, Mirror Dedup & Cross-Layer Symbols (v2.8.0)
    must_contain(errs, "S10:hooks-json", AGY / "hooks.json", [
        "PreToolUse",
        "large-file-guard-hook.py",
        "edit_file|write_file|read_file",
    ])
    must_contain(errs, "S10:pretool-script", AGY / "scripts/large-file-guard-hook.py", [
        "STRUCTURED_EDIT_GUARD_BYTES",
        "_is_top_level_readonly_references",
        "decision",
        "deny",
    ])
    must_contain(errs, "S10:scanner-v28", AGY / "scripts/capture-review-context.py", [
        "SHARD_MAX_BYTES",
        "mirror_skipped_files",
        "mirror_drift_warnings",
        "_derive_nextjs_api_route",
        "_camel_prisma_accessor",
        "seed_or_data_files",
        "## 2. Top External Parallel Files",
    ])
    must_contain(errs, "S10:test-tiered", AGY / "skills/agy-test/SKILL.md", [
        "Large Monolith Packages Tiered Strategy",
    ])

    # Scenario 11: Historical-Doc & Truth-Source Hygiene (v2.9.0)
    must_contain(errs, "S11:scanner-docs", AGY / "scripts/capture-review-context.py", [
        ":(exclude)Docs/archive/**",
        "dirty_code_count",
    ])
    must_contain(errs, "S11:hook-150kb", AGY / "scripts/large-file-guard-hook.py", [
        "150 * 1024",
        "_is_temp_snapshot_or_log",
    ])
    must_contain(errs, "S11:protocol-truth", AGY / "skills/agy-dev/references/project-gate-protocol.md", [
        "Truth-Source Hierarchy",
        "Tier 1",
        "Docs/archive/**",
    ])
    must_contain(errs, "S11:codereview-docs", AGY / "skills/agy-codereview/SKILL.md", [
        "dirty_code_count > 40",
        "v_max",
        "Docs/archive/**",
    ])
    must_contain(errs, "S11:spec-reviewer", AGY / "agents/agy-spec-reviewer.md", [
        "v_max",
        "Stale-Plan",
    ])
    must_contain(errs, "S11:dev-truth", AGY / "skills/agy-dev/SKILL.md", [
        "Truth-Source Hierarchy",
        ":(exclude)Docs/",
    ])

    # Scenario 12: Lean Always-On Router Ratchet, Progressive Mode E, PreToolUse Bypass Closure & Async/i18n Symbols (v2.10.0)
    router_p = AGY / "rules/AGENTS.md"
    if router_p.is_file():
        r_bytes = router_p.stat().st_size
        if r_bytes > 3200:
            errs.append(f"[S12:lean-router] rules/AGENTS.md grew to {r_bytes}B (>3200B budget)")
    for lbl, p in [
        ("S12:agy-mode-e", AGY / "skills/agy-plus/references/mode-e-audit-loop.md"),
        ("S12:codex-mode-e", CODEX / "skills/codex-plus/references/mode-e-audit-loop.md"),
        ("S12:grok-mode-e", CURSOR / "skills/grok-plus/references/mode-e-audit-loop.md"),
    ]:
        must_contain(errs, lbl, p, [
            "One Run-Level Worktree + Patch-Chain Handoff",
            "Safe Per-Item Rollback",
            "Human-in-the-Loop Receipt Contract",
        ])
    must_contain(errs, "S12:pretool-v210", AGY / "scripts/large-file-guard-hook.py", [
        "MAX_LARGE_READ_WINDOW_LINES",
        "is_append",
        "span > MAX_LARGE_READ_WINDOW_LINES",
        "permissionDecision",
        "agent_message",
        "PATCH_TARGET_RE",
    ])
    must_contain(errs, "S12:scanner-v210", AGY / "scripts/capture-review-context.py", [
        "PROCESSOR_DECO_RE",
        "ON_EVENT_DECO_RE",
        "_extract_i18n_dotted_keys",
    ])

    return errs


def check_repo_bridges(repo: Path) -> list[str]:
    errs: list[str] = []
    # 1. No duplicate repo context-guard hook
    if (repo / ".agents/hooks.json").is_file():
        errs.append(f"[RepoBridge] Duplicate hook still present: {repo / '.agents/hooks.json'}")
    # 2. No deprecated global_* bloat shells or junk artifacts
    global_shells = sorted((repo / ".agents/skills").glob("global_*")) if (repo / ".agents/skills").is_dir() else []
    if global_shells:
        errs.append(f"[RepoBridge] Deprecated global_* skill shells still present ({len(global_shells)})")
    for junk in (".agents/agents.zip", ".agents/.DS_Store"):
        if (repo / junk).exists():
            errs.append(f"[RepoBridge] Junk file still present: {repo / junk}")
    # 3. Cursor & Codex repo bridges aligned with v2.6.0 exit=p1 (no stale v2.1 or 0 P0/P1/P2 conflict!)
    for rel in (".cursor/rules/dlp-engineering-flow.mdc", ".codex/skills/dlp-codex-workflow/SKILL.md"):
        p = repo / rel
        if p.is_file():
            txt = p.read_text(encoding="utf-8")
            if re.search(r"\bv2\.1(?:\.0)?\b", txt):
                errs.append(f"[RepoBridge] Stale v2.1 version badge in {p}")
            if "0 P0/P1/P2" in txt and "exit=p1" not in txt:
                errs.append(f"[RepoBridge] Conflicting '0 P0/P1/P2' without 'exit=p1' default in {p}")
            if "git-hygiene" not in txt:
                errs.append(f"[RepoBridge] Missing git-hygiene in {p}")
    # 4. Root AGENTS.md §17.4 includes git-hygiene & DB schema cheat-sheet exists + codex bridges link global $codex-*
    agents_md = repo / "AGENTS.md"
    if agents_md.is_file():
        txt = agents_md.read_text(encoding="utf-8")
        if "git-hygiene" not in txt:
            errs.append(f"[RepoBridge] Missing git-hygiene in {agents_md}")
    if (repo / ".agents").is_dir() and not (repo / ".agents/references/db-schema-cheat-sheet.md").is_file():
        errs.append(f"[RepoBridge] Missing compact DB schema cheat-sheet: {repo / '.agents/references/db-schema-cheat-sheet.md'}")
    for codex_sk in sorted((repo / ".codex/skills").glob("dlp-codex-*/SKILL.md")) if (repo / ".codex/skills").is_dir() else []:
        ctxt = codex_sk.read_text(encoding="utf-8")
        if not re.search(r"\$codex-(?:plus|dev|bugfix|codereview|test|retro)", ctxt):
            errs.append(f"[RepoBridge] Missing global $codex-* bridge reference in {codex_sk}")
    # 5. Reusable >500KB structured patch & mirror scripts exist when repo has >500KB i18n/OpenAPI assets
    if (repo / "packages/ui-components/src/i18n/en.json").is_file():
        if not (repo / "scripts/patch-i18n-locales.mjs").is_file():
            errs.append(f"[RepoBridge] Missing reusable >500KB i18n structured patch script: {repo / 'scripts/patch-i18n-locales.mjs'}")
    if (repo / "openapi/openapi.yaml").is_file() and (repo / "Docs/gateway-control-plane-openapi.yaml").is_file():
        if not (repo / "scripts/sync-openapi-mirrors.mjs").is_file():
            errs.append(f"[RepoBridge] Missing reusable >500KB OpenAPI mirror parity script: {repo / 'scripts/sync-openapi-mirrors.mjs'}")
    if (repo / "Docs").is_dir() and (repo / "scripts").is_dir():
        if not (repo / "scripts/audit-docs-hygiene.mjs").is_file():
            errs.append(f"[RepoBridge] Missing read-only historical docs hygiene script: {repo / 'scripts/audit-docs-hygiene.mjs'}")
    return errs


def run_live_smoke(repo: Path) -> tuple[list[str], list[str]]:
    """Repo-agnostic live end-to-end smoke benchmark on real commits in `<repo>`."""
    errs: list[str] = []
    notes: list[str] = []
    scanner = AGY / "scripts/capture-review-context.py"
    if not (repo / ".git").exists() and subprocess.run(
        ["git", "-C", str(repo), "rev-parse", "--is-inside-work-tree"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    ).returncode != 0:
        return [f"[LiveSmoke] Not a valid git repo: {repo}"], notes

    def _invoke(out_dir: Path, extra_args: list[str]) -> dict | None:
        res = subprocess.run(
            [sys.executable, str(scanner), "--repo", str(repo), "--out-dir", str(out_dir), "--phase", "review", *extra_args],
            env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        if res.returncode != 0:
            errs.append(f"[LiveSmoke] Scanner exited {res.returncode} for {extra_args}: {(res.stderr or res.stdout).strip()[:240]}")
            return None
        try:
            return json.loads(res.stdout)
        except Exception as exc:
            errs.append(f"[LiveSmoke] Invalid JSON for {extra_args}: {exc}")
            return None

    def _assert_shard_and_caller_budget(label: str, data: dict) -> None:
        if not data.get("ok"):
            errs.append(f"[LiveSmoke:{label}] ok != True")
            return
        for sh in data.get("recommended_shards") or []:
            if sh.get("diff_lines", 0) > 650 or sh.get("est_bytes", 0) > 36 * 1024:
                errs.append(f"[LiveSmoke:{label}] Shard exceeded single-page cap (<=650L/<=36KB): {sh}")
        cp = data.get("callers_path")
        if cp and Path(cp).is_file():
            ctext = Path(cp).read_text(encoding="utf-8", errors="replace")
            pos = ctext.find("## 2. Top External Parallel Files")
            if pos >= 0 and len(ctext[:pos].encode("utf-8")) > 20 * 1024:
                errs.append(f"[LiveSmoke:{label}] callers.md ## 2. pushed past 20KB (offset={len(ctext[:pos].encode('utf-8'))}B)")

    with tempfile.TemporaryDirectory(prefix="agy-live-smoke-") as td:
        out_dir = Path(td)
        # 1. Active working-tree / HEAD~1..HEAD smoke
        head_data = _invoke(out_dir, [])
        if head_data:
            _assert_shard_and_caller_budget("head", head_data)
            notes.append(f"head(dirty_code={head_data.get('dirty_code_count')},shards={len(head_data.get('recommended_shards') or [])})")

        # 2. Full-repo --audit-all smoke
        inv_data = _invoke(out_dir, ["--audit-all"])
        if inv_data:
            if inv_data.get("audit_mode") != "full_repo_inventory" or not inv_data.get("module_shards"):
                errs.append(f"[LiveSmoke:audit-all] Invalid inventory response: {inv_data.get('audit_mode')}")
            else:
                notes.append(f"audit-all(files={inv_data.get('code_file_count')},shards={len(inv_data.get('module_shards'))})")

        # 3. Dynamically discover up to 4 real recent stress commits (no hardcoded repo SHAs!)
        log_res = subprocess.run(
            ["git", "-C", str(repo), "log", "-n", "160", "--no-merges", "--pretty=format:===%H", "--name-only"],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        if log_res.returncode == 0:
            commits: list[tuple[str, list[str]]] = []
            cur_sha, cur_files = "", []
            for ln in log_res.stdout.splitlines():
                if ln.startswith("==="):
                    if cur_sha:
                        commits.append((cur_sha, cur_files))
                    cur_sha, cur_files = ln[3:].strip(), []
                elif ln.strip():
                    cur_files.append(ln.strip())
            if cur_sha:
                commits.append((cur_sha, cur_files))

            picked: list[tuple[str, str]] = []
            used_shas: set[str] = set()
            for tag, pred in [
                ("openapi-mirror", lambda fs: any(f.endswith("openapi/openapi.yaml") for f in fs) and any(f.endswith("-openapi.yaml") for f in fs)),
                ("prisma-schema", lambda fs: any(f.endswith(".prisma") for f in fs)),
                ("i18n-locale", lambda fs: any(re.search(r"(?:^|/)(?:i18n|locales?)/[^/]+\.json$", f, re.I) for f in fs)),
                ("large-commit", lambda fs: len([f for f in fs if not f.endswith(".md")]) >= 15),
            ]:
                for sha, fs in commits:
                    if sha not in used_shas and pred(fs):
                        # Verify parent exists
                        p_ok = subprocess.run(
                            ["git", "-C", str(repo), "rev-parse", "--verify", f"{sha}~1"],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                        ).returncode == 0
                        if p_ok:
                            picked.append((tag, sha))
                            used_shas.add(sha)
                            break

            for tag, sha in picked:
                sdata = _invoke(out_dir, ["--base", f"{sha}~1..{sha}"])
                if not sdata:
                    continue
                _assert_shard_and_caller_budget(f"{tag}@{sha[:9]}", sdata)
                syms = sdata.get("extracted_symbols") or []
                if tag == "openapi-mirror":
                    mirrors = (sdata.get("coverage") or {}).get("mirror_skipped_files") or []
                    drifts = (sdata.get("coverage") or {}).get("mirror_drift_warnings") or []
                    if not mirrors and not drifts:
                        errs.append(f"[LiveSmoke:{tag}@{sha[:9]}] Expected mirror_skipped_files or mirror_drift_warnings")
                    if sdata.get("external_caller_file_count", 0) <= 0:
                        errs.append(f"[LiveSmoke:{tag}@{sha[:9]}] Expected >0 external callers on OpenAPI commit")
                elif tag == "prisma-schema":
                    if not syms:
                        errs.append(f"[LiveSmoke:{tag}@{sha[:9]}] Expected >=1 extracted symbol on Prisma commit")
                elif tag == "i18n-locale":
                    if not any("." in s for s in syms):
                        errs.append(f"[LiveSmoke:{tag}@{sha[:9]}] Expected >=1 dotted i18n key in extracted_symbols: {syms[:10]}")
                notes.append(f"{tag}@{sha[:9]}(shards={len(sdata.get('recommended_shards') or [])},ext={sdata.get('external_caller_file_count', 0)})")

    return errs, notes


def main() -> int:
    ap = argparse.ArgumentParser(description="Golden behavioral contract evals for engineering flow v2.10.0")
    ap.add_argument("--check-repo", default="", help="Optional repository root to verify bridge alignment")
    ap.add_argument("--live-smoke", default="", help="Optional git repository root to run live end-to-end scanner smoke tests")
    args = ap.parse_args()

    errs = check_global_scenarios()
    if args.check_repo:
        errs.extend(check_repo_bridges(Path(args.check_repo).resolve()))
    smoke_notes: list[str] = []
    if args.live_smoke:
        s_errs, smoke_notes = run_live_smoke(Path(args.live_smoke).resolve())
        errs.extend(s_errs)

    if errs:
        for e in errs:
            print("EVAL FAIL:", e, file=sys.stderr)
        return 1
    suffix = f" + repo bridge ({args.check_repo})" if args.check_repo else ""
    if smoke_notes:
        suffix += f" + live-smoke [{', '.join(smoke_notes)}]"
    print(f"ALL 12 BEHAVIORAL CONTRACT EVAL SCENARIOS PASSED{suffix}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
