# Popost Video Workbench (Local BYOK)

Local single-user web workbench for running the Popost video replication pipeline with your own OpenAI-compatible MaaS API key (Bring Your Own Key). It runs strictly on loopback (`127.0.0.1`) against a full checkout of this repository — hosted accounts, credits, and cloud projects remain on popost.ai.

## Requirements

- **Node.js `>= 22.13.0`** (uses built-in `node:sqlite` and `--experimental-strip-types`)
- **FFmpeg** available in `PATH` (or set `POPOST_FFMPEG=/path/to/ffmpeg`)
- **Chrome / Chromium** (required for video rendering / Studio)
- **Full repository checkout** (Workbench invokes `skills/popost/tools/video/` adapters directly; global `npm i -g popost` does not include `tools/`)

## Quickstart

Run all commands from the **repository root**:

```bash
npm ci
npm run build:skill
npm run build:workbench
npm run start:workbench
```

Open `http://127.0.0.1:4320/` (override port with `WORKBENCH_PORT`).

### Development (hot-reload UI)

Terminal 1 (backend API server):
```bash
npm run dev:workbench
```

Terminal 2 (Vite dev server with proxy):
```bash
npm run dev:web -w @popost/workbench
```

## Optional Local ASR & OCR

Workbench auto-detects isolated Python virtual environments under `$HOME/.local/share/`:

- **ASR (speech transcription)**: `~/.local/share/popost-asr/venv/bin/python` (Windows: `venv\Scripts\python.exe`) with `skills/popost/tools/video/asr-faster-whisper/asr.py`
- **OCR (on-screen text)**: `~/.local/share/popost-ocr/venv/bin/python` (Windows: `venv\Scripts\python.exe`) with `skills/popost/tools/video/ocr-rapidocr/ocr.py`

You can also override them via `POPOST_ASR_CMD` and `POPOST_OCR_CMD`.

## Configuration

Settings can be configured in the UI (`Settings` drawer) or via environment variables:

- `MAAS_BASE_URL` / `MAAS_API_KEY`
- `POPOST_LLM_MODEL`, `MAAS_IMAGE_MODEL`, `MAAS_VIDEO_MODEL`, `MAAS_VIDEO_RESOLUTION`, `MAAS_TTS_MODEL`
- `POPOST_WORKBENCH_HOME` (defaults to `~/.popost/workbench`)
- `WORKBENCH_PORT` (defaults to `4320`), `WORKBENCH_HOST` (defaults to `127.0.0.1`), `WORKBENCH_MAX_CONCURRENCY` (defaults to `2`)
- Optional overrides: `POPOST_LLM_URL`, `POPOST_LLM_KEY`, `POPOST_GEN_CMD`, `POPOST_GEN_FRAMES`, `POPOST_GEN_NO_WAIT`, `POPOST_TTS_CMD`, `POPOST_VIDEO_CACHE`, `MAAS_TTS_REF_AUDIO`, `MAAS_TTS_REF_TEXT`, `POPOST_HOME`, `POPOST_API_KEY`, `POPOST_BASE_URL`

## Studio Export Sync

When you open **Popost Studio** from a completed job, Studio launches with `--cloud off` and an isolated `POPOST_HOME` under the job directory (no personal `~/.popost` credentials or outbound `/me` calls).

Studio writes its exports to `project/.studio/exports/*.mp4` or `project/out.mp4`, separate from Workbench's `project/out/final.mp4`. After exporting inside Studio, call **`POST /api/jobs/:id/studio/sync`** (or click **Sync Studio export** in Step 4) to atomically copy the newest export to `project/out/final.mp4`, update duration, and refresh the Step 4 delivery player.

## Security Notes

- Binds to `127.0.0.1` by default and rejects non-loopback `Host` headers and cross-origin mutations.
- Do not expose the Workbench port directly to the public internet.
