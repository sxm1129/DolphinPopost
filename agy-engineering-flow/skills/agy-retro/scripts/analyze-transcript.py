#!/usr/bin/env python3
"""
Read-only Antigravity Conversation Transcript Analyzer for /agy-retro (v2.10.0).

- Parses PLANNER_RESPONSE.tool_calls and GENERIC tool outputs from compact transcript.jsonl.
- Tracks BOTH parallel `invoke_subagent` calls AND `swarm(action="add")` workers without
  dropping child conversation IDs when multiple workers launch in a single turn.
- Resolves truncated error details by fetching ONLY matching 0-based line indices from transcript_full.jsonl.
- Redacts secrets (API keys, Bearer tokens, DB URL passwords, inline SECRET/TOKEN values) in previews.
"""

import argparse
import json
import os
import re
import sys

UUID_RE = re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b")

SECRET_PATTERNS = [
    (re.compile(r"(sk-[A-Za-z0-9_\-]{16,})"), "<REDACTED_KEY>"),
    (re.compile(r"(Bearer\s+[A-Za-z0-9._\-]{20,})", re.I), "Bearer <REDACTED_TOKEN>"),
    (re.compile(r"(postgres(?:ql)?://[^:\s]+:)([^@\s]+)(@)"), r"\1<REDACTED_PW>\3"),
    (re.compile(r"(mysql://[^:\s]+:)([^@\s]+)(@)"), r"\1<REDACTED_PW>\3"),
    (
        re.compile(
            r"((?:API_KEY|SECRET|PASSWORD|TOKEN)\s*[:=]\s*['\"]?)([A-Za-z0-9._\-/+=]{16,})(['\"]?)",
            re.I,
        ),
        r"\1<REDACTED>\3",
    ),
]


def redact(text: str) -> str:
    for pat, repl in SECRET_PATTERNS:
        text = pat.sub(repl, text)
    return text


def find_brain_logs_dir(cid: str, brain_root: str = "") -> str:
    if brain_root:
        d = os.path.join(brain_root, cid, ".system_generated", "logs")
        if os.path.isfile(os.path.join(d, "transcript.jsonl")):
            return d
        return ""
    for prod in ("antigravity", "antigravity-ide", "antigravity-cli"):
        d = os.path.expanduser(f"~/.gemini/{prod}/brain/{cid}/.system_generated/logs")
        if os.path.isfile(os.path.join(d, "transcript.jsonl")):
            return d
    return ""


def read_specific_full_lines(full_path: str, wanted_indices: set) -> dict:
    out = {}
    if not wanted_indices or not os.path.isfile(full_path):
        return out
    max_idx = max(wanted_indices)
    with open(full_path, "r", encoding="utf-8", errors="replace") as f:
        for idx, line in enumerate(f):
            if idx in wanted_indices:
                try:
                    out[idx] = json.loads(line)
                except Exception:
                    pass
            if idx >= max_idx:
                break
    return out


def _unquote_json_scalar(val) -> str:
    """Unwrap double-JSON-encoded scalar strings stored in Antigravity transcript args (e.g. '\"add\"')."""
    s = str(val or "").strip()
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        try:
            unwrapped = json.loads(s)
            if isinstance(unwrapped, str):
                return unwrapped.strip()
        except Exception:
            pass
    return s.strip("\"'")


def _is_swarm_add(args_val) -> bool:
    if isinstance(args_val, dict):
        return _unquote_json_scalar(args_val.get("action")).lower() == "add"
    s = str(args_val or "")
    return bool(re.search(r"['\"]action['\"]\s*:\s*['\"]\\?\"?add\\?\"?['\"]", s, re.I))


def summarize_conversation(cid: str, include_children: bool = True, brain_root: str = "") -> dict:
    logs_dir = find_brain_logs_dir(cid, brain_root=brain_root)
    if not logs_dir:
        return {"conversationId": cid, "found": False}

    compact_path = os.path.join(logs_dir, "transcript.jsonl")
    full_path = os.path.join(logs_dir, "transcript_full.jsonl")

    total_lines = 0
    planner_turns = 0
    start_ctx = 0
    peak_ctx = 0
    latest_ctx = 0
    models_seen = []
    tool_counts = {}
    failed_steps = []
    truncated_error_lines = set()
    subagent_calls = []
    swarm_add_calls = []
    pending_child_outputs = 0
    discovered_child_cids = []

    with open(compact_path, "r", encoding="utf-8", errors="replace") as f:
        for idx, raw in enumerate(f):
            total_lines += 1
            try:
                obj = json.loads(raw)
            except Exception:
                continue

            stype = obj.get("type") or ""
            if stype == "PLANNER_RESPONSE":
                planner_turns += 1
                ctx = int(obj.get("input_tokens") or 0) + int(obj.get("cache_read_tokens") or 0)
                if ctx > 0:
                    if start_ctx == 0:
                        start_ctx = ctx
                    peak_ctx = max(peak_ctx, ctx)
                    latest_ctx = ctx
                m = str(obj.get("model") or "").strip()
                if m and (not models_seen or models_seen[-1] != m):
                    models_seen.append(m)

                for tc in obj.get("tool_calls") or []:
                    if not isinstance(tc, dict):
                        continue
                    tname = str(tc.get("name") or "").strip()
                    if tname:
                        tool_counts[tname] = tool_counts.get(tname, 0) + 1
                    if tname == "invoke_subagent":
                        pending_child_outputs += 1
                        subagent_calls.append(
                            {
                                "line": idx,
                                "step_index": obj.get("step_index"),
                                "args_preview": redact(str(tc.get("args") or ""))[:180],
                            }
                        )
                    elif tname == "swarm" and _is_swarm_add(tc.get("args")):
                        pending_child_outputs += 1
                        swarm_add_calls.append(
                            {
                                "line": idx,
                                "step_index": obj.get("step_index"),
                                "args_preview": redact(str(tc.get("args") or ""))[:180],
                            }
                        )

            content_str = str(obj.get("content") or "")
            if stype == "GENERIC" and (
                pending_child_outputs > 0
                or "conversationId" in content_str
                or "conversation_id" in content_str
            ):
                found_here = False
                for match in UUID_RE.findall(content_str):
                    if match != cid and match not in discovered_child_cids:
                        discovered_child_cids.append(match)
                        found_here = True
                if found_here and pending_child_outputs > 0:
                    pending_child_outputs -= 1

            status = str(obj.get("status") or "").upper()
            is_cmd_fail = "Command exited with code " in content_str and "Command exited with code 0." not in content_str
            if "ERROR" in status or obj.get("error") or is_cmd_fail:
                if obj.get("truncated_fields"):
                    truncated_error_lines.add(idx)
                failed_steps.append(
                    {
                        "line": idx,
                        "step_index": obj.get("step_index"),
                        "type": stype,
                        "status": status,
                        "preview": redact(str(obj.get("error") or content_str))[:260],
                        "had_truncated_fields": bool(obj.get("truncated_fields")),
                    }
                )

    if truncated_error_lines:
        full_rows = read_specific_full_lines(full_path, truncated_error_lines)
        for item in failed_steps:
            full_obj = full_rows.get(item["line"])
            if full_obj:
                item["preview"] = redact(str(full_obj.get("error") or full_obj.get("content") or item["preview"]))[:420]

    children = []
    if include_children:
        for scid in discovered_child_cids:
            child_rep = summarize_conversation(scid, include_children=False, brain_root=brain_root)
            if child_rep.get("found"):
                children.append(child_rep)

    return {
        "conversationId": cid,
        "found": True,
        "transcriptLines": total_lines,
        "plannerTurns": planner_turns,
        "contextTokens": {"start": start_ctx, "peak": peak_ctx, "latest": latest_ctx},
        "modelsSequence": models_seen,
        "toolCallCounts": dict(sorted(tool_counts.items(), key=lambda kv: -kv[1])),
        "failedStepsCount": len(failed_steps),
        "failedSteps": failed_steps[:15],
        "subagentInvocationsCount": len(subagent_calls),
        "swarmWorkerAddCount": len(swarm_add_calls),
        "discoveredChildIds": discovered_child_cids,
        "childSummaries": children,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Analyze Antigravity transcript.jsonl for /agy-retro")
    parser.add_argument(
        "--cid",
        default=os.environ.get("ANTIGRAVITY_CONVERSATION_ID", ""),
        help="Conversation ID (defaults to $ANTIGRAVITY_CONVERSATION_ID)",
    )
    parser.add_argument(
        "--brain-root",
        default="",
        help="Optional override for brain directory (used in tests)",
    )
    args = parser.parse_args()
    cid = (args.cid or "").strip()
    if not cid:
        print(json.dumps({"ok": False, "error": "Missing --cid and $ANTIGRAVITY_CONVERSATION_ID"}))
        return 1
    report = summarize_conversation(cid, include_children=True, brain_root=args.brain_root)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
