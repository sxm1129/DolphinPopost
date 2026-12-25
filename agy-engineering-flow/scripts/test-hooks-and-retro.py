#!/usr/bin/env python3
"""
Unit & regression tests for:
1. context-guard-hook.py (v2.2): pre-turn model switch warning, short-window classification,
   adaptive tail-window scan (>256KB tool output), and reset below watermark.
2. analyze-transcript.py (v2.7.0): parallel invoke_subagent tracking, swarm(action="add")
   worker tracking, and secret redaction on failed step previews.
3. ~/.cursor/skills/grok-retro/scripts/analyze-git-friction.py: rework hotspot detection.
"""

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

BASE = Path(__file__).resolve().parent.parent
HOOK_SCRIPT = BASE / "scripts/context-guard-hook.py"
PRETOOL_GUARD_SCRIPT = BASE / "scripts/large-file-guard-hook.py"
RETRO_SCRIPT = BASE / "skills/agy-retro/scripts/analyze-transcript.py"
CODEX_RETRO_SCRIPT = Path.home() / ".codex/skills/codex-retro/scripts/analyze-codex-session.py"
GROK_FRICTION_SCRIPT = Path.home() / ".cursor/skills/grok-retro/scripts/analyze-git-friction.py"


def run_hook(payload: dict) -> dict:
    res = subprocess.run(
        [sys.executable, str(HOOK_SCRIPT)],
        input=json.dumps(payload),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=True,
    )
    return json.loads(res.stdout)


def test_context_guard_hook() -> None:
    with tempfile.TemporaryDirectory(prefix="agy-hook-test-") as td:
        tp = Path(td) / "transcript.jsonl"
        cid = f"test-cid-{os.getpid()}-hook"
        state_file = Path(tempfile.gettempdir()) / "agy-context-guard" / f"{cid}.json"
        if state_file.exists():
            state_file.unlink()

        try:
            # 1. Seed 220K context on Gemini Neon + >300KB giant tool output after PLANNER_RESPONSE
            rows = [
                json.dumps({
                    "type": "PLANNER_RESPONSE",
                    "model": "gemini-4-neon-xhigh",
                    "input_tokens": 20_000,
                    "cache_read_tokens": 200_000,
                }),
                json.dumps({
                    "type": "GENERIC",
                    "content": "X" * 320_000,  # exceeds 256KB initial tail window!
                }),
            ]
            tp.write_text("\n".join(rows) + "\n", encoding="utf-8")

            # Turn 0 on Gemini Neon at 220K: below Gemini 350K watermark -> silent, records last_model
            out0 = run_hook({
                "conversationId": cid,
                "invocationNum": 0,
                "initialNumSteps": 10,
                "modelName": "gemini-4-neon-xhigh",
                "transcriptPath": str(tp),
            })
            assert out0 == {}, f"Expected silent on 220K Gemini Neon, got: {out0}"
            saved0 = json.loads(state_file.read_text(encoding="utf-8"))
            assert saved0["last_ctx"] == 220_000, f"Adaptive tail read failed across >300KB output: {saved0}"
            assert saved0["last_model"] == "gemini-4-neon-xhigh", saved0

            # 2. Switch model to gpt-4o BEFORE next turn executes (transcript still has gemini-4-neon-xhigh!)
            # MUST fire BOTH pre-turn model-switch alert (>=200K) AND short-window strong alert (>=180K)!
            out1 = run_hook({
                "conversationId": cid,
                "invocationNum": 0,
                "initialNumSteps": 12,
                "modelName": "gpt-4o",
                "transcriptPath": str(tp),
            })
            steps1 = out1.get("injectSteps") or []
            assert steps1, f"Expected pre-turn switch + short-window warning, got: {out1}"
            md1 = steps1[0]["systemMessage"]["metadata"]["user_markdown"]
            assert "大上下文切模型提醒" in md1 and "gemini-4-neon-xhigh" in md1 and "gpt-4o" in md1, md1
            assert "高水位" in md1, f"Expected gpt-4o to use short-window 180K threshold: {md1}"

            # 3. Verify deduplication on identical turn_key
            out1_dup = run_hook({
                "conversationId": cid,
                "invocationNum": 0,
                "initialNumSteps": 12,
                "modelName": "gpt-4o",
                "transcriptPath": str(tp),
            })
            assert out1_dup == {}, f"Expected dedup on same turn_key, got: {out1_dup}"

            # 4. After /compact drops context to 40K, state resets cleanly
            tp.write_text(
                json.dumps({
                    "type": "PLANNER_RESPONSE",
                    "model": "gemini-helium-xhigh",
                    "input_tokens": 40_000,
                    "cache_read_tokens": 0,
                }) + "\n",
                encoding="utf-8",
            )
            out2 = run_hook({
                "conversationId": cid,
                "invocationNum": 0,
                "initialNumSteps": 15,
                "modelName": "gemini-helium-xhigh",
                "transcriptPath": str(tp),
            })
            assert out2 == {}, out2
            saved2 = json.loads(state_file.read_text(encoding="utf-8"))
            assert saved2["warned_level"] == 0 and saved2["warned_model_pair"] == "", saved2

            # 5. Window-class switch edge case (R2-H4): Gemini 355K (warned_level=350) -> Claude short-window
            # Claude milestone_k at 355K is 330 (< 350!); resetting warned_level on window-class switch MUST fire!
            tp.write_text(
                json.dumps({
                    "type": "PLANNER_RESPONSE",
                    "model": "gemini-4-neon-xhigh",
                    "input_tokens": 55_000,
                    "cache_read_tokens": 300_000,
                }) + "\n",
                encoding="utf-8",
            )
            out3 = run_hook({
                "conversationId": cid,
                "invocationNum": 0,
                "initialNumSteps": 20,
                "modelName": "gemini-4-neon-xhigh",
                "transcriptPath": str(tp),
            })
            assert out3.get("injectSteps"), f"Expected Gemini 355K soft alert: {out3}"
            saved3 = json.loads(state_file.read_text(encoding="utf-8"))
            assert saved3["warned_level"] == 350 and saved3["last_short_win"] is False, saved3

            out4 = run_hook({
                "conversationId": cid,
                "invocationNum": 0,
                "initialNumSteps": 22,
                "modelName": "claude-sonnet-4-6",
                "transcriptPath": str(tp),
            })
            md4 = out4["injectSteps"][0]["systemMessage"]["metadata"]["user_markdown"]
            assert "高水位" in md4 and "大上下文切模型提醒" in md4, (
                f"Expected short-window strong alert NOT suppressed by prior 350 milestone: {md4}"
            )
        finally:
            if state_file.exists():
                state_file.unlink()


def test_analyze_transcript() -> None:
    with tempfile.TemporaryDirectory(prefix="agy-retro-test-") as td:
        brain = Path(td)
        parent_cid = "11111111-1111-4111-8111-111111111111"
        sub1_cid = "22222222-2222-4222-8222-222222222222"
        sub2_cid = "33333333-3333-4333-8333-333333333333"
        swarm_cid = "44444444-4444-4444-8444-444444444444"

        for c in (parent_cid, sub1_cid, sub2_cid, swarm_cid):
            (brain / c / ".system_generated/logs").mkdir(parents=True)

        parent_rows = [
            {
                "type": "PLANNER_RESPONSE",
                "step_index": 1,
                "model": "gemini-4-neon-xhigh",
                "input_tokens": 50_000,
                "cache_read_tokens": 100_000,
                "tool_calls": [
                    {"name": "invoke_subagent", "args": {"Role": '"Shard 1"', "Prompt": '"check sk-1234567890abcdefghij"'}},
                    {"name": "invoke_subagent", "args": {"Role": '"Shard 2"', "Prompt": '"check"'}},
                    # Real Antigravity double-JSON-encoded string args (`'"models"'` & `'"add"'`)!
                    {"name": "swarm", "args": {"action": '"models"'}},
                    {"name": "swarm", "args": {"action": '"add"', "name": '"worker-1"', "brief": '"fix"'}},
                ],
            },
            {"type": "GENERIC", "content": f"Created subagent conversationId: {sub1_cid}"},
            {"type": "GENERIC", "content": f"Created subagent conversationId: {sub2_cid}"},
            {"type": "GENERIC", "content": json.dumps({"status": "added", "conversation_id": swarm_cid})},
            {
                "type": "GENERIC",
                "step_index": 5,
                "status": "ERROR",
                "content": "Command exited with code 1. postgres://admin:supersecretpw@db:5432/prod Bearer abcdefghijklmnopqrstuvwxyz12345",
            },
        ]
        (brain / parent_cid / ".system_generated/logs/transcript.jsonl").write_text(
            "\n".join(json.dumps(r) for r in parent_rows) + "\n",
            encoding="utf-8",
        )
        for child_c in (sub1_cid, sub2_cid, swarm_cid):
            (brain / child_c / ".system_generated/logs/transcript.jsonl").write_text(
                json.dumps({"type": "PLANNER_RESPONSE", "model": "gemini-4-neon-xhigh", "input_tokens": 5000}) + "\n",
                encoding="utf-8",
            )

        res = subprocess.run(
            [sys.executable, str(RETRO_SCRIPT), "--cid", parent_cid, "--brain-root", str(brain)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=True,
        )
        rep = json.loads(res.stdout)
        assert rep["subagentInvocationsCount"] == 2, rep
        assert rep["swarmWorkerAddCount"] == 1, rep
        assert set(rep["discoveredChildIds"]) == {sub1_cid, sub2_cid, swarm_cid}, rep["discoveredChildIds"]
        assert len(rep["childSummaries"]) == 3, rep["childSummaries"]
        fail_prev = rep["failedSteps"][0]["preview"]
        assert "supersecretpw" not in fail_prev and "<REDACTED_PW>" in fail_prev, fail_prev
        assert "abcdefghijklmnopqrstuvwxyz12345" not in fail_prev and "Bearer <REDACTED_TOKEN>" in fail_prev, fail_prev


def test_grok_git_friction() -> None:
    assert GROK_FRICTION_SCRIPT.is_file(), f"Missing {GROK_FRICTION_SCRIPT}"
    with tempfile.TemporaryDirectory(prefix="grok-friction-test-") as td:
        repo = Path(td)
        subprocess.run(["git", "-C", str(repo), "init", "-b", "main"], check=True, stdout=subprocess.PIPE)
        subprocess.run(["git", "-C", str(repo), "config", "user.email", "t@example.com"], check=True)
        subprocess.run(["git", "-C", str(repo), "config", "user.name", "T"], check=True)
        for idx, msg in enumerate(["feat: init", "fix(api): handle 404", "fix(api): retry guard"]):
            (repo / "hot.ts").write_text(f"export const v = {idx};\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo), "add", "."], check=True)
            subprocess.run(["git", "-C", str(repo), "commit", "-m", msg], check=True, stdout=subprocess.PIPE)
        res = subprocess.run(
            [sys.executable, str(GROK_FRICTION_SCRIPT), "--repo", str(repo)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=True,
        )
        rep = json.loads(res.stdout)
        assert rep["ok"] is True and rep["fixOrRevertCommits"] == 2, rep
        assert rep["topReworkFiles"] and rep["topReworkFiles"][0]["file"] == "hot.ts", rep


def test_codex_session_analyzer() -> None:
    assert CODEX_RETRO_SCRIPT.is_file(), f"Missing {CODEX_RETRO_SCRIPT}"
    with tempfile.TemporaryDirectory(prefix="codex-retro-test-") as td:
        logp = Path(td) / "rollout-2026-12-21.jsonl"
        rows = [
            {"type": "event_msg", "payload": {"type": "token_count", "info": {"last_token_usage": {"input_tokens": 142_000}}}},
            # Code dump inside function_call_output mentioning input_tokens must NOT pollute peak_input_tokens!
            {"type": "response_item", "payload": {"type": "function_call_output", "output": '{"input_tokens": 999999999}\nExit code: 0'}},
            # Non-1/2 exit code (64) WITH secret must be captured AND redacted!
            {
                "type": "response_item",
                "payload": {
                    "type": "function_call_output",
                    "output": "Exit code: 64\npostgres://admin:supersecretpw@db:5432/prod sk-1234567890abcdefghij",
                },
            },
        ]
        logp.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
        res = subprocess.run(
            [sys.executable, str(CODEX_RETRO_SCRIPT), "--path", str(logp)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=True,
        )
        rep = json.loads(res.stdout)
        assert rep["inputTokens"]["peak"] == 142_000, f"Code dump polluted input_tokens: {rep}"
        assert rep["errorOutputsCount"] == 1, f"Non-1/2 exit code 64 missed: {rep}"
        prev = rep["errorSamples"][0]["preview"]
        assert "supersecretpw" not in prev and "<REDACTED_PW>" in prev, prev
        assert "sk-1234567890abcdefghij" not in prev and "<REDACTED_KEY>" in prev, prev


def test_large_file_guard_hook() -> None:
    assert PRETOOL_GUARD_SCRIPT.is_file(), f"Missing {PRETOOL_GUARD_SCRIPT}"

    def run_pretool(payload: dict, host: str = "") -> dict:
        cmd = [sys.executable, str(PRETOOL_GUARD_SCRIPT)]
        if host:
            cmd.extend(["--host", host])
        res = subprocess.run(
            cmd,
            input=json.dumps(payload),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=True,
        )
        return json.loads(res.stdout)

    with tempfile.TemporaryDirectory(prefix="pretool-guard-test-") as td:
        ws = Path(td)
        (ws / "packages/ui-components/src/i18n").mkdir(parents=True)
        (ws / "openapi").mkdir(parents=True)
        (ws / "references/litellm").mkdir(parents=True)
        (ws / ".agents/references").mkdir(parents=True)
        (ws / "assets").mkdir(parents=True)

        big_en = ws / "packages/ui-components/src/i18n/en.json"
        big_en.write_text('{"k": "' + ("x" * 540_000) + '"}\n', encoding="utf-8")
        big_oa = ws / "openapi/openapi.yaml"
        big_oa.write_text("openapi: 3.1.0\n# " + ("y" * 540_000) + "\n", encoding="utf-8")
        small_ts = ws / "small.ts"
        small_ts.write_text("export const a = 1;\n", encoding="utf-8")
        ref_file = ws / "references/litellm/proxy.py"
        ref_file.write_text("x = 1\n", encoding="utf-8")
        agent_ref = ws / ".agents/references/db-schema-cheat-sheet.md"
        agent_ref.write_text("# schema\n", encoding="utf-8")
        big_png = ws / "assets/hero.png"
        big_png.write_bytes(b"\x89PNG" + b"\x00" * 540_000)
        med_prisma = ws / "schema.prisma"
        med_prisma.write_text("// " + ("p" * 220_000) + "\n", encoding="utf-8")
        big_doc = ws / "Docs_huge_architecture.md"
        big_doc.write_text("# Huge Doc\n" + ("d" * 540_000) + "\n", encoding="utf-8")
        big_ts = ws / "giant-monolith.ts"
        big_ts.write_text("export const x = 1;\n// " + ("t" * 540_000) + "\n", encoding="utf-8")
        small_plan = ws / "Docs_plan_v8.md"
        small_plan.write_text("# Plan\n" + ("m" * 92_000) + "\n", encoding="utf-8")
        snap_diff = Path(tempfile.gettempdir()) / "review-abc123456-deadbe.diff"
        snap_diff.write_text("# diff\n" + ("d" * 220_000) + "\n", encoding="utf-8")

        common = {"workspacePaths": [str(ws)], "cwd": str(ws), "hookEventName": "PreToolUse"}

        try:
            r1 = run_pretool({**common, "toolCall": {"name": "edit_file", "args": {"Path": str(big_en)}}})
            assert r1["decision"] == "deny" and "patch-i18n-locales.mjs" in r1["reason"], r1

            r2 = run_pretool({**common, "toolCall": {"name": "write_file", "args": {"Path": str(big_oa)}}})
            assert r2["decision"] == "deny" and "sync-openapi-mirrors.mjs" in r2["reason"], r2

            r3 = run_pretool({**common, "toolCall": {"name": "edit_file", "args": {"Path": str(small_ts)}}})
            assert r3["decision"] == "allow", r3

            r4 = run_pretool({**common, "toolCall": {"name": "edit_file", "args": {"Path": str(ref_file)}}})
            assert r4["decision"] == "deny" and "references/" in r4["reason"], r4

            r5 = run_pretool({**common, "toolCall": {"name": "edit_file", "args": {"Path": str(agent_ref)}}})
            assert r5["decision"] == "allow", r5

            r6 = run_pretool({**common, "toolCall": {"name": "read_file", "args": {"Path": str(big_oa)}}})
            assert r6["decision"] == "deny" and "StartLine" in r6["reason"], r6

            # 220KB schema.prisma (>150KB) unbounded read_file -> HARD DENY; windowed -> ALLOW
            r6b = run_pretool({**common, "toolCall": {"name": "read_file", "args": {"Path": str(med_prisma)}}})
            assert r6b["decision"] == "deny" and "150KB" in r6b["reason"], r6b
            r6c = run_pretool({**common, "toolCall": {"name": "read_file", "args": {"Path": str(med_prisma), "StartLine": 1, "EndLine": 80}}})
            assert r6c["decision"] == "allow", r6c

            # 92KB plan doc (<150KB) unbounded read_file -> ALLOW; TMPDIR review snapshot >150KB -> ALLOW
            r6d = run_pretool({**common, "toolCall": {"name": "read_file", "args": {"Path": str(small_plan)}}})
            assert r6d["decision"] == "allow", r6d
            r6e = run_pretool({**common, "toolCall": {"name": "read_file", "args": {"Path": str(snap_diff)}}})
            assert r6e["decision"] == "allow", r6e

            r7 = run_pretool({**common, "toolCall": {"name": "read_file", "args": {"Path": str(big_oa), "StartLine": 1, "EndLine": 120}}})
            assert r7["decision"] == "allow", r7
            r7b = run_pretool({**common, "toolCall": {"name": "read_file", "args": {"Path": str(big_oa), "ByteOffset": 46080}}})
            assert r7b["decision"] == "allow", r7b

            r8 = run_pretool({**common, "toolCall": {"name": "read_file", "args": {"Path": str(big_png)}}})
            assert r8["decision"] == "allow", r8

            # v2.10.0 Bypass A closure: StartLine-only OR >300-line span on >150KB file -> HARD DENY; <=300 -> ALLOW
            r9 = run_pretool({**common, "toolCall": {"name": "read_file", "args": {"Path": str(med_prisma), "StartLine": 1}}})
            assert r9["decision"] == "deny" and "EndLine" in r9["reason"], r9
            r10 = run_pretool({**common, "toolCall": {"name": "read_file", "args": {"Path": str(med_prisma), "StartLine": 1, "EndLine": 500}}})
            assert r10["decision"] == "deny" and "300" in r10["reason"], r10
            r11 = run_pretool({**common, "toolCall": {"name": "read_file", "args": {"Path": str(med_prisma), "StartLine": 100, "EndLine": 399}}})
            assert r11["decision"] == "allow", r11

            # Inverted line range (StartLine > EndLine) -> clear absolute-line correction on BOTH <150KB and >150KB files
            r11b = run_pretool({**common, "toolCall": {"name": "read_file", "args": {"Path": str(small_plan), "StartLine": 1100, "EndLine": 250}}})
            assert r11b["decision"] == "deny" and "absolute 1-based line number" in r11b["reason"] and "EndLine=1349" in r11b["reason"], r11b
            r11c = run_pretool({**common, "toolCall": {"name": "read_file", "args": {"Path": str(med_prisma), "StartLine": 2921, "EndLine": 250}}})
            assert r11c["decision"] == "deny" and "absolute 1-based line number" in r11c["reason"] and "EndLine=3170" in r11c["reason"], r11c

            # v2.10.0 Bypass B closure: ANY >500KB text/code/md file edit_file -> HARD DENY;
            # write_file(Append=True) allowed on .md for chunked writes, still denied on structured .json!
            r12 = run_pretool({**common, "toolCall": {"name": "edit_file", "args": {"Path": str(big_doc)}}})
            assert r12["decision"] == "deny" and "500KB" in r12["reason"], r12
            r13 = run_pretool({**common, "toolCall": {"name": "edit_file", "args": {"Path": str(big_ts)}}})
            assert r13["decision"] == "deny" and "500KB" in r13["reason"], r13
            r14 = run_pretool({**common, "toolCall": {"name": "write_file", "args": {"Path": str(big_doc), "Append": True}}})
            assert r14["decision"] == "allow", r14
            r15 = run_pretool({**common, "toolCall": {"name": "write_file", "args": {"Path": str(big_en), "Append": True}}})
            assert r15["decision"] == "deny" and "500KB" in r15["reason"], r15

            # Codex native PreToolUse protocol (`tool_name`/`tool_input` -> `hookSpecificOutput.permissionDecision`)
            cx_common = {"hook_event_name": "PreToolUse", "cwd": str(ws), "tool_use_id": "call_1"}
            cx1 = run_pretool({
                **cx_common,
                "tool_name": "apply_patch",
                "tool_input": {"patch": f"*** Begin Patch\n*** Update File: packages/ui-components/src/i18n/en.json\n@@\n-a\n+b\n*** End Patch"},
            }, host="codex")
            assert cx1["hookSpecificOutput"]["permissionDecision"] == "deny" and "patch-i18n-locales.mjs" in cx1["hookSpecificOutput"]["permissionDecisionReason"], cx1
            cx2 = run_pretool({
                **cx_common,
                "tool_name": "apply_patch",
                "tool_input": "*** Begin Patch\n*** Update File: references/litellm/proxy.py\n@@\n-x = 1\n+x = 2\n*** End Patch",
            }, host="codex")
            assert cx2["hookSpecificOutput"]["permissionDecision"] == "deny" and "references/" in cx2["hookSpecificOutput"]["permissionDecisionReason"], cx2
            cx3 = run_pretool({
                **cx_common,
                "tool_name": "Bash",
                "tool_input": {"command": "node scripts/patch-i18n-locales.mjs --patch-file /tmp/p.json"},
            }, host="codex")
            assert cx3 == {}, cx3
            cx4 = run_pretool({
                **cx_common,
                "tool_name": "Read",
                "tool_input": {"file_path": str(med_prisma), "offset": 1, "limit": 500},
            }, host="codex")
            assert cx4["hookSpecificOutput"]["permissionDecision"] == "deny" and "300" in cx4["hookSpecificOutput"]["permissionDecisionReason"], cx4
            cx5 = run_pretool({
                **cx_common,
                "tool_name": "Read",
                "tool_input": {"file_path": str(med_prisma), "offset": 1, "limit": 150},
            }, host="codex")
            assert cx5 == {}, cx5

            # Cursor native preToolUse protocol (`workspace_roots` + `tool_name`/`tool_input` -> `permission`/`agent_message`)
            cu_common = {"hook_event_name": "preToolUse", "workspace_roots": [str(ws)]}
            cu1 = run_pretool({
                **cu_common,
                "tool_name": "StrReplace",
                "tool_input": {"path": str(big_ts)},
            }, host="cursor")
            assert cu1["permission"] == "deny" and "500KB" in cu1["agent_message"], cu1
            cu2 = run_pretool({
                **cu_common,
                "tool_name": "Write",
                "tool_input": {"path": str(ref_file)},
            }, host="cursor")
            assert cu2["permission"] == "deny" and "references/" in cu2["user_message"], cu2
            cu3 = run_pretool({
                **cu_common,
                "tool_name": "Read",
                "tool_input": {"path": str(med_prisma)},
            }, host="cursor")
            assert cu3["permission"] == "deny" and "150KB" in cu3["agent_message"], cu3
            cu4 = run_pretool({
                **cu_common,
                "tool_name": "Read",
                "tool_input": {"path": str(med_prisma), "offset": 20, "limit": 200},
            }, host="cursor")
            assert cu4 == {"permission": "allow"}, cu4
        finally:
            if snap_diff.exists():
                snap_diff.unlink()


def main() -> int:
    test_context_guard_hook()
    test_large_file_guard_hook()
    test_analyze_transcript()
    test_codex_session_analyzer()
    test_grok_git_friction()
    print("ALL HOOK & RETRO v2.10.0 UNIT TESTS PASSED (context-guard-hook + large-file-guard-hook + analyze-transcript + codex-retro + grok-friction)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
