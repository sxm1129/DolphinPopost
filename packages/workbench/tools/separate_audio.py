"""Optional local offline Demucs stem splitter. Never downloads model weights."""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

SAFE_MODEL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
MODEL_CKPT_PREFIXES = {
    "htdemucs": ("955717e8",),
}
MIN_CKPT_BYTES = 1_000_000
INCOMPLETE_SUFFIXES = (".part", ".tmp", ".download", ".partial")


def _emit(payload):
    print(json.dumps(payload, separators=(",", ":"), ensure_ascii=False))


def main():
    try:
        req = json.loads(sys.argv[1])
        src = Path(req["input"]).resolve()
        vocals_out = Path(req["vocals"]).resolve()
        bgm_out = Path(req["bgm"]).resolve()
        model = str(req.get("model") or "htdemucs")
    except Exception:
        _emit({"ok": False, "error": "invalid"})
        return 0

    if not SAFE_MODEL_RE.fullmatch(model):
        _emit({"ok": False, "error": "invalid_model"})
        return 0

    if not src.is_file():
        _emit({"ok": False, "error": "missing_input"})
        return 0

    # Strict offline guard: never auto-fetch weights over the network.
    # Demucs uses torch.hub (urllib), which ignores HF_HUB_OFFLINE, so check
    # TORCH_HOME/hub/checkpoints before invoking demucs.separate.
    try:
        import demucs  # noqa: F401
    except ImportError:
        _emit({"ok": False, "error": "unavailable"})
        return 0

    torch_home = Path(os.environ.get("TORCH_HOME", str(Path.home() / ".cache/torch")))
    ckpt_dir = torch_home / "hub" / "checkpoints"
    required_prefixes = MODEL_CKPT_PREFIXES.get(model)
    if not required_prefixes:
        _emit({"ok": False, "error": "unavailable"})
        return 0

    def _has_prefix_ckpt(prefix, entries):
        for p in entries:
            try:
                name_lower = p.name.lower()
                if (
                    p.is_file()
                    and name_lower.endswith(".th")
                    and not name_lower.endswith(INCOMPLETE_SUFFIXES)
                    and p.name.startswith(prefix)
                    and p.stat().st_size >= MIN_CKPT_BYTES
                ):
                    return True
            except OSError:
                continue
        return False

    try:
        entries = list(ckpt_dir.iterdir()) if ckpt_dir.is_dir() else []
    except OSError:
        entries = []
    has_local_ckpt = bool(entries) and all(_has_prefix_ckpt(prefix, entries) for prefix in required_prefixes)
    if not has_local_ckpt:
        _emit({"ok": False, "error": "unavailable"})
        return 0

    env = {
        **os.environ,
        "HF_HUB_OFFLINE": "1",
        "HF_HUB_DISABLE_TELEMETRY": "1",
        "TORCH_HOME": str(torch_home),
    }
    try:
        with tempfile.TemporaryDirectory(prefix="popost-demucs-") as tmp:
            proc = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "demucs.separate",
                    "--two-stems=vocals",
                    "-n",
                    model,
                    "-o",
                    tmp,
                    str(src),
                ],
                env=env,
                capture_output=True,
                text=True,
                timeout=300,
            )
            if proc.returncode != 0:
                _emit({"ok": False, "error": "demucs_failed", "detail": (proc.stderr or proc.stdout)[-240:]})
                return 0
            stems = list(Path(tmp).rglob("vocals.wav"))
            no_vocals = list(Path(tmp).rglob("no_vocals.wav"))
            if not stems or not no_vocals:
                _emit({"ok": False, "error": "missing_stems"})
                return 0
            vocals_out.parent.mkdir(parents=True, exist_ok=True)
            bgm_out.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(stems[0], vocals_out)
            shutil.copyfile(no_vocals[0], bgm_out)
    except subprocess.TimeoutExpired:
        _emit({"ok": False, "error": "timeout"})
        return 0
    except Exception as exc:
        _emit({"ok": False, "error": "failed", "detail": str(exc)[:200]})
        return 0

    _emit({"ok": True, "engine": "local_demucs", "vocals": str(vocals_out), "bgm": str(bgm_out)})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
