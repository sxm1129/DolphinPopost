#!/usr/bin/env python3
"""
Tri-Harness PreToolUse Hook: Deterministic Large-File (>500KB Edit / >150KB Bounded-Window Read)
& Read-Only References Guard (v2.10.0 — Antigravity, OpenAI Codex, Cursor/Grok).

Enforces three mechanical, zero-prompt-dependence safety invariants at tool-execution time:
1. HARD DENY inline file edits (`edit_file`, `write_file`, `Edit`, `Write`, `StrReplace`, `apply_patch`,
   etc.) on ANY existing >500KB non-binary text/code/data/doc file (and ALWAYS deny even `Append=True`
   on `.json`/`.yaml`/`.yml`/`.sql`) to eliminate silent 0-byte inline-edit truncation.
2. HARD DENY edits inside workspace-root `references/` read-only trees
   (strictly preserving `.agents/references/` and `skills/*/references/`).
3. HARD DENY blind or oversized reads (`read_file`, `Read`, `view_file`) on existing >150KB
   text/code/doc files: unless `ByteOffset` is set, require either (`StartLine` + `EndLine` with
   span <= 300 lines) OR (`limit <= 300` lines) — exempting media binaries and temporary review
   snapshots/logs under `.system_generated/` or `.gemini/antigravity/brain/`.

Host output protocols (`--host auto|agy|codex|cursor`):
- `agy`:    `{"decision": "allow" | "deny", "reason": "..."}`
- `codex`:  allow -> `{}`; deny -> `{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "..."}}`
- `cursor`: allow -> `{"permission": "allow"}`; deny -> `{"permission": "deny", "user_message": "...", "agent_message": "..."}`
"""

import argparse
import json
import os
import re
import sys
from pathlib import Path

STRUCTURED_EDIT_GUARD_BYTES = 500 * 1024
UNBOUNDED_READ_GUARD_BYTES = 150 * 1024  # >3x read_file 46KB cap (catches schema.prisma, dense SQL, huge Docs)
MAX_LARGE_READ_WINDOW_LINES = 300  # Strict window cap on >150KB files to block StartLine=1/EndLine=5000 bypasses
STRUCTURED_DATA_EXTS = {".json", ".yaml", ".yml", ".sql"}
MEDIA_BINARY_EXTS = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".svg",
    ".pdf", ".mp4", ".mov", ".webm", ".mp3", ".wav", ".ogg", ".m4a",
}

DIRECT_EDIT_TOOLS = {
    "edit_file", "write_file", "replace_file_content", "multi_replace_file_content",
    "edit", "write", "strreplace", "str_replace", "patch_file", "multiedit",
    "multi_edit", "write_to_file", "create_file",
}
PATCH_TOOLS = {"apply_patch"}
SHELL_TOOLS = {"bash", "shell", "exec_command", "run_command"}
READ_TOOLS = {"read_file", "read", "view_file"}

PATCH_TARGET_RE = re.compile(
    r"^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+?)\s*$|^\*\*\*\s+Move\s+to:\s*(.+?)\s*$",
    re.M,
)


def _is_temp_snapshot_or_log(target: Path) -> bool:
    norm = str(target).replace("\\", "/")
    if "/.system_generated/" in norm or "/.gemini/antigravity/brain/" in norm:
        return True
    name_l = target.name.lower()
    if name_l.startswith("review-") and (name_l.endswith(".diff") or name_l.endswith(".callers.md")):
        return True
    if name_l.endswith(".log"):
        return True
    return False


def _detect_host(payload: dict, explicit_host: str) -> str:
    if explicit_host in {"agy", "codex", "cursor"}:
        return explicit_host
    if isinstance(payload.get("toolCall"), dict):
        return "agy"
    ev = str(payload.get("hook_event_name") or payload.get("event") or "")
    if "workspace_roots" in payload or ev in {"preToolUse", "beforeReadFile"}:
        return "cursor"
    if ev == "PreToolUse" or "tool_use_id" in payload or "tool_name" in payload:
        return "codex"
    return "agy"


def _emit(host: str, decision: str, reason: str = "") -> int:
    if host == "codex":
        if decision == "deny":
            out = {
                "hookSpecificOutput": {
                    "hookEventName": "PreToolUse",
                    "permissionDecision": "deny",
                    "permissionDecisionReason": reason,
                }
            }
        else:
            out = {}
    elif host == "cursor":
        if decision == "deny":
            out = {
                "permission": "deny",
                "user_message": reason,
                "agent_message": reason,
            }
        else:
            out = {"permission": "allow"}
    else:
        out = {"decision": decision}
        if reason:
            out["reason"] = reason
    print(json.dumps(out, ensure_ascii=False))
    return 0


def _resolve_path(raw: object, cwd: str, workspace_paths: list[str]) -> Path | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    p = Path(os.path.expanduser(raw.strip()))
    if not p.is_absolute():
        base = cwd or (workspace_paths[0] if workspace_paths else "")
        if base:
            p = Path(base) / p
    try:
        return p.resolve()
    except OSError:
        return p


def _extract_path(args: dict, cwd: str, workspace_paths: list[str]) -> Path | None:
    raw = (
        args.get("Path")
        or args.get("path")
        or args.get("TargetFile")
        or args.get("file_path")
        or args.get("filePath")
        or args.get("target_file")
        or ""
    )
    return _resolve_path(raw, cwd, workspace_paths)


def _extract_patch_targets(raw_input: object, args: dict, cwd: str, workspace_paths: list[str]) -> list[Path]:
    texts: list[str] = []
    if isinstance(raw_input, str):
        texts.append(raw_input)
    for k in ("patch", "input", "content", "command", "cmd"):
        v = args.get(k)
        if isinstance(v, str) and "*** " in v:
            texts.append(v)
    targets: list[Path] = []
    seen: set[str] = set()
    for txt in texts:
        for m in PATCH_TARGET_RE.finditer(txt):
            rel = (m.group(1) or m.group(2) or "").strip().strip("'\"")
            rp = _resolve_path(rel, cwd, workspace_paths)
            if rp is not None and str(rp) not in seen:
                seen.add(str(rp))
                targets.append(rp)
    return targets


def _is_top_level_readonly_references(target: Path, workspace_paths: list[str], cwd: str) -> bool:
    roots: list[Path] = []
    for wp in workspace_paths or []:
        if isinstance(wp, str) and wp.strip():
            try:
                roots.append(Path(wp).resolve())
            except OSError:
                pass
    if cwd:
        try:
            cp = Path(cwd).resolve()
            if cp not in roots:
                roots.append(cp)
        except OSError:
            pass
    for root in roots:
        try:
            rel = target.relative_to(root)
        except ValueError:
            continue
        if rel.parts and rel.parts[0] == "references":
            return True
    return False


def _structured_patch_hint(target: Path) -> str:
    norm = str(target).replace("\\", "/").lower()
    if norm.endswith("/i18n/en.json") or norm.endswith("/i18n/zh.json"):
        return (
            "Use `node scripts/patch-i18n-locales.mjs --patch-file <patch.json> [--dry-run]` "
            "followed by `node scripts/patch-i18n-locales.mjs --check`."
        )
    if "openapi" in target.name.lower() and target.suffix.lower() in {".yaml", ".yml"}:
        return (
            "Use a structured Node/Python YAML script with atomic temp-file rename, then run "
            "`node scripts/sync-openapi-mirrors.mjs --sync-to-docs` and `--check` (or SHA-256 parity check)."
        )
    return (
        "Use a structured Node/Python script with atomic temp-file rename + syntax verification "
        "instead of inline edit/patch tools."
    )


def _parse_pos_int(val: object) -> int | None:
    if isinstance(val, bool) or val is None:
        return None
    try:
        n = int(val)
        return n if n >= 1 else None
    except (TypeError, ValueError):
        return None


def _check_edit_target(
    target: Path,
    tool_name: str,
    args: dict,
    workspace_paths: list[str],
    cwd: str,
) -> tuple[str, str]:
    if _is_top_level_readonly_references(target, workspace_paths, cwd):
        return (
            "deny",
            f"BLOCKED (PreToolUse Guard): `{target}` is inside read-only top-level `references/` directory. "
            "Do not edit external reference repositories unless the user explicitly overrides.",
        )
    if target.is_file() and target.suffix.lower() not in MEDIA_BINARY_EXTS:
        try:
            fsize = target.stat().st_size
        except OSError:
            fsize = 0
        if fsize > STRUCTURED_EDIT_GUARD_BYTES:
            ext_l = target.suffix.lower()
            is_append = tool_name in {"write_file", "write"} and bool(args.get("Append") or args.get("append"))
            if ext_l in STRUCTURED_DATA_EXTS or not is_append:
                kb = fsize // 1024
                hint = _structured_patch_hint(target)
                return (
                    "deny",
                    f"BLOCKED (PreToolUse >500KB Guard): `{target.name}` is {kb}KB (>500KB). "
                    f"Inline `{tool_name}` risks silent 0-byte truncation. {hint}",
                )
    return "allow", ""


def _extract_tool_call(payload: dict) -> tuple[str, dict, object, str, list[str]]:
    cwd = str(payload.get("cwd") or "").strip()
    workspace_paths = payload.get("workspacePaths") or payload.get("workspace_roots") or []
    if not isinstance(workspace_paths, list):
        workspace_paths = []
    workspace_paths = [str(w) for w in workspace_paths if isinstance(w, str) and w.strip()]

    tc = payload.get("toolCall")
    if isinstance(tc, dict):
        tool_name = str(tc.get("name") or "").strip().lower()
        raw_input = tc.get("args")
    else:
        tool_name = str(payload.get("tool_name") or "").strip().lower()
        raw_input = payload.get("tool_input")

    args = raw_input
    if isinstance(args, str):
        try:
            parsed = json.loads(args)
            args = parsed if isinstance(parsed, dict) else {}
        except Exception:
            args = {}
    if not isinstance(args, dict):
        args = {}

    return tool_name, args, raw_input, cwd, workspace_paths


def evaluate_payload(payload: dict) -> tuple[str, str]:
    tool_name, args, raw_input, cwd, workspace_paths = _extract_tool_call(payload)
    if not tool_name:
        return "allow", ""

    if tool_name in DIRECT_EDIT_TOOLS:
        target = _extract_path(args, cwd, workspace_paths)
        if target is None:
            return "allow", ""
        return _check_edit_target(target, tool_name, args, workspace_paths, cwd)

    if tool_name in PATCH_TOOLS or tool_name in SHELL_TOOLS:
        targets = _extract_patch_targets(raw_input, args, cwd, workspace_paths)
        for tgt in targets:
            dec, reason = _check_edit_target(tgt, tool_name, args, workspace_paths, cwd)
            if dec == "deny":
                return dec, reason
        return "allow", ""

    if tool_name in READ_TOOLS:
        target = _extract_path(args, cwd, workspace_paths)
        if target is None:
            return "allow", ""
        start_val = _parse_pos_int(
            args.get("StartLine") if args.get("StartLine") is not None else args.get("start_line")
        )
        end_val = _parse_pos_int(
            args.get("EndLine") if args.get("EndLine") is not None else args.get("end_line")
        )
        if start_val is not None and end_val is not None and end_val < start_val:
            return (
                "deny",
                f"BLOCKED (PreToolUse Invalid Line Range): `{target.name}` received `StartLine={start_val}` > `EndLine={end_val}`. "
                "`EndLine` is an absolute 1-based line number (NOT a line count). "
                f"Retry with `StartLine={start_val}` and `EndLine={start_val + 249}` (window <= {MAX_LARGE_READ_WINDOW_LINES} lines).",
            )
        if (
            target.is_file()
            and target.suffix.lower() not in MEDIA_BINARY_EXTS
            and not _is_temp_snapshot_or_log(target)
        ):
            try:
                fsize = target.stat().st_size
            except OSError:
                fsize = 0
            if fsize > UNBOUNDED_READ_GUARD_BYTES:
                has_offset = bool(args.get("ByteOffset") or args.get("byte_offset"))
                if not has_offset:
                    kb = fsize // 1024
                    # Support Cursor/Codex Read (`offset` + `limit` or `line_limit`) in addition to StartLine/EndLine
                    limit_val = _parse_pos_int(
                        args.get("limit") if args.get("limit") is not None else args.get("line_limit")
                    )
                    if limit_val is not None:
                        if limit_val <= MAX_LARGE_READ_WINDOW_LINES:
                            return "allow", ""
                        return (
                            "deny",
                            f"BLOCKED (PreToolUse >150KB Window Guard): `{target.name}` is {kb}KB and requested "
                            f"`limit={limit_val}` exceeds the <= {MAX_LARGE_READ_WINDOW_LINES}-line cap. "
                            "Locate exact symbols with `git grep -n` or scanner `outline:` and pass `offset` + `limit <= 300`.",
                        )
                    if start_val is None or end_val is None:
                        return (
                            "deny",
                            f"BLOCKED (PreToolUse >150KB Window Guard): `{target.name}` is {kb}KB (>150KB; `read_file` caps at 46KB/page). "
                            f"Both `StartLine` and `EndLine` (or `offset` + `limit`, window <= {MAX_LARGE_READ_WINDOW_LINES} lines) or `ByteOffset` are required. "
                            "Locate exact line numbers with `git grep -n` or scanner `outline:` first.",
                        )
                    span = end_val - start_val + 1
                    if span < 1 or span > MAX_LARGE_READ_WINDOW_LINES:
                        return (
                            "deny",
                            f"BLOCKED (PreToolUse >150KB Window Guard): `{target.name}` is {kb}KB and requested window "
                            f"`L{start_val}-L{end_val}` ({span} lines) exceeds the <= {MAX_LARGE_READ_WINDOW_LINES}-line cap. "
                            "Locate exact symbols with `git grep -n` or scanner `outline:` and narrow `StartLine`/`EndLine` to <= 300 lines (or use `ByteOffset`).",
                        )

    return "allow", ""


def main() -> int:
    ap = argparse.ArgumentParser(add_help=False)
    ap.add_argument("--host", default="auto", choices=("auto", "agy", "codex", "cursor"))
    known, _ = ap.parse_known_args()

    try:
        raw = sys.stdin.read()
        if not raw.strip():
            return _emit(known.host if known.host != "auto" else "agy", "allow")
        payload = json.loads(raw)
        if not isinstance(payload, dict):
            return _emit(known.host if known.host != "auto" else "agy", "allow")
    except Exception:
        return _emit(known.host if known.host != "auto" else "agy", "allow")

    host = _detect_host(payload, known.host)
    decision, reason = evaluate_payload(payload)
    return _emit(host, decision, reason)


if __name__ == "__main__":
    sys.exit(main())
