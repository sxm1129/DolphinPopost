#!/usr/bin/env python3
"""
Antigravity PreInvocation Hook: Model-Aware High-Watermark Context & Cache Guard (v2.3)

- Tuned for Gemini 1M+ long-context workflows: stays silent during normal work (<350K tokens)
  so warm Prompt Cache and continuous multi-file reasoning are never interrupted prematurely.
- High-watermark gentle notice at 350K, strong notice at 500K+ (every 150K step); automatically
  uses 150K/180K thresholds for non-Gemini / <=200K-window models (Claude, GPT, o-series, DeepSeek, etc.).
- Pre-turn >=200K model-switch alert: prioritizes incoming `payload.modelName` over prior transcript
  `latest_model` so warnings fire BEFORE the new model wastes a turn / misses Prompt Cache.
- Adaptive tail-window scan (256KB -> 1MB -> 4MB) so giant tool outputs never blind the guard.
- Gated on invocationNum == 0 (or every 6th sub-step) + atomic last_checked_turn deduplication.
"""

import json
import os
import sys
import tempfile
import time

GEMINI_SOFT_TOKENS = 350_000
GEMINI_STRONG_TOKENS = 500_000
GEMINI_STEP_TOKENS = 150_000
GEMINI_RESET_TOKENS = 220_000

SHORT_WIN_SOFT_TOKENS = 150_000
SHORT_WIN_STRONG_TOKENS = 180_000
SHORT_WIN_STEP_TOKENS = 30_000
SHORT_WIN_RESET_TOKENS = 110_000

MODEL_SWITCH_WARN_TOKENS = 200_000
TAIL_READ_WINDOWS = (262_144, 1_048_576, 4_194_304)  # 256 KB -> 1 MB -> 4 MB adaptive tail

LONG_WINDOW_HINTS = ("gemini", "neon", "helium", "carbon", "hydrogen")
SHORT_WINDOW_HINTS = (
    "claude", "sonnet", "opus", "haiku",
    "gpt-", "o1", "o3", "o4", "codex",
    "deepseek", "qwen", "llama", "mistral", "grok",
)

STATE_DIR = os.path.join(tempfile.gettempdir(), "agy-context-guard")


def is_short_window_model(model_name: str) -> bool:
    m = (model_name or "").strip().lower()
    if not m or m == "auto":
        return False
    if any(k in m for k in LONG_WINDOW_HINTS):
        return False
    if any(k in m for k in SHORT_WINDOW_HINTS):
        return True
    # Fail-safe: unknown non-Gemini models default to conservative short-window thresholds.
    return True


def resolve_transcript_path(payload: dict) -> str:
    tp = payload.get("transcriptPath") or ""
    if tp and os.path.isfile(tp):
        return tp
    cid = payload.get("conversationId") or ""
    if cid:
        for prod_dir in ("antigravity", "antigravity-ide", "antigravity-cli"):
            fallback = os.path.expanduser(
                f"~/.gemini/{prod_dir}/brain/{cid}/.system_generated/logs/transcript.jsonl"
            )
            if os.path.isfile(fallback):
                return fallback
    return ""


def _scan_tail_for_planner(transcript_path: str, size: int, window_bytes: int):
    with open(transcript_path, "rb") as f:
        if size > window_bytes:
            f.seek(size - window_bytes)
            f.readline()
        raw_lines = f.readlines()

    for raw in reversed(raw_lines):
        if b'"PLANNER_RESPONSE"' not in raw:
            continue
        try:
            obj = json.loads(raw.decode("utf-8", errors="ignore"))
        except Exception:
            continue
        if obj.get("type") != "PLANNER_RESPONSE":
            continue
        inp = int(obj.get("input_tokens") or 0)
        cache_read = int(obj.get("cache_read_tokens") or 0)
        ctx = inp + cache_read
        if ctx <= 0:
            continue
        model = str(obj.get("model") or "").strip()
        return ctx, model
    return 0, ""


def read_latest_planner_metrics(transcript_path: str):
    """Return (context_tokens, latest_model) using adaptive tail windows."""
    size = os.path.getsize(transcript_path)
    for win in TAIL_READ_WINDOWS:
        ctx, model = _scan_tail_for_planner(transcript_path, size, win)
        if ctx > 0 or size <= win:
            return ctx, model
    return 0, ""


def load_state(cid: str) -> dict:
    if not cid:
        return {}
    path = os.path.join(STATE_DIR, f"{cid}.json")
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def save_state_atomic(cid: str, state: dict) -> None:
    if not cid:
        return
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        target = os.path.join(STATE_DIR, f"{cid}.json")
        fd, tmp_path = tempfile.mkstemp(prefix=f".{cid}.", suffix=".tmp", dir=STATE_DIR)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(state, f, ensure_ascii=False)
            os.replace(tmp_path, target)
        finally:
            if os.path.exists(tmp_path):
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass
    except Exception:
        pass


def main() -> int:
    try:
        raw_stdin = sys.stdin.read()
        if not raw_stdin.strip():
            print("{}")
            return 0
        payload = json.loads(raw_stdin)
    except Exception:
        print("{}")
        return 0

    inv_num = int(payload.get("invocationNum") or 0)
    if inv_num != 0 and (inv_num % 6) != 0:
        print("{}")
        return 0

    cid = str(payload.get("conversationId") or "").strip()
    if not cid:
        print("{}")
        return 0

    init_steps = int(payload.get("initialNumSteps") or 0)
    turn_key = f"{init_steps}:{inv_num}"

    state = load_state(cid)
    if state.get("last_checked_turn") == turn_key:
        print("{}")
        return 0

    transcript_path = resolve_transcript_path(payload)
    if not transcript_path:
        print("{}")
        return 0

    try:
        ctx_tokens, latest_model = read_latest_planner_metrics(transcript_path)
    except Exception:
        print("{}")
        return 0

    if ctx_tokens <= 0:
        print("{}")
        return 0

    warned_level = int(state.get("warned_level") or 0)
    prev_model = str(state.get("last_model") or "") or latest_model
    warned_model_pair = str(state.get("warned_model_pair") or "")
    incoming_model = str(payload.get("modelName") or "").strip()
    # Prioritize incoming payload.modelName (when explicit) so model-switch alerts fire BEFORE
    # the new model executes its first turn and suffers a 100% Prompt Cache miss or 200K overflow.
    effective_model = (
        incoming_model
        if incoming_model and incoming_model.lower() != "auto"
        else (latest_model or prev_model)
    )

    short_win = is_short_window_model(effective_model)
    prev_short_win = state.get("last_short_win")
    # Reset warned_level when switching window classes (e.g., Gemini 355K -> Claude 150K/30K step)
    # so short-window high-watermark alerts are never suppressed by an incompatible prior milestone!
    if prev_short_win is not None and bool(prev_short_win) != short_win:
        warned_level = 0
    soft_tokens = SHORT_WIN_SOFT_TOKENS if short_win else GEMINI_SOFT_TOKENS
    strong_tokens = SHORT_WIN_STRONG_TOKENS if short_win else GEMINI_STRONG_TOKENS
    step_tokens = SHORT_WIN_STEP_TOKENS if short_win else GEMINI_STEP_TOKENS
    reset_tokens = SHORT_WIN_RESET_TOKENS if short_win else GEMINI_RESET_TOKENS

    messages = []

    if ctx_tokens < reset_tokens:
        warned_level = 0
        warned_model_pair = ""
    elif ctx_tokens >= soft_tokens:
        base_k = soft_tokens // 1000
        step_k = step_tokens // 1000
        milestone_k = base_k + ((ctx_tokens - soft_tokens) // step_tokens) * step_k
        if milestone_k > warned_level:
            ctx_k = ctx_tokens / 1000.0
            if ctx_tokens >= strong_tokens:
                messages.append(
                    f"🔴 **上下文已达 {ctx_k:.0f}K tokens（高水位）**：如已完成当前大阶段或积累了较多过期排错记录，"
                    f"建议执行 `/compact` 压缩，或输入 `/agy-retro` 一键落盘并开启同模型新会话。"
                )
            else:
                messages.append(
                    f"⚠️ **上下文已达 {ctx_k:.0f}K tokens**：当前处于长上下文区间（Prompt Cache 仍有效）；"
                    f"若即将切换独立新任务，可按需 `/compact` 或 `/agy-retro` 交接。"
                )
            warned_level = milestone_k

    # Independent >=200K pre-turn model-switch cache-invalidation / 200K-overflow guard
    if (
        ctx_tokens >= MODEL_SWITCH_WARN_TOKENS
        and prev_model
        and effective_model
        and effective_model != prev_model
    ):
        pair = f"{prev_model}->{effective_model}@{ctx_tokens // 50_000}"
        if pair != warned_model_pair:
            messages.append(
                f"⚡ **大上下文切模型提醒（{ctx_tokens / 1000.0:.0f}K）**：检测到模型切换（`{prev_model}` → `{effective_model}`），"
                f"将导致原模型 Prompt Cache 100% 失效重算（若切至 200K 窗口模型还可能超窗）；如需换模型建议先 `/compact` 或新开会话。"
            )
            warned_model_pair = pair

    save_state_atomic(
        cid,
        {
            "warned_level": warned_level,
            "last_model": effective_model or prev_model,
            "last_short_win": short_win,
            "last_ctx": ctx_tokens,
            "last_checked_turn": turn_key,
            "warned_model_pair": warned_model_pair,
            "updated_at": int(time.time()),
        },
    )

    if not messages:
        print("{}")
        return 0

    out = {
        "injectSteps": [
            {
                "systemMessage": {
                    "systemMessage": "",
                    "metadata": {
                        "user_markdown": "\n\n".join(messages),
                    },
                }
            }
        ],
        "terminationBehavior": "",
    }
    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
