# Popost Video Workbench (Local BYOK)

Local single-user web workbench for running the Popost video replication pipeline with your own OpenAI-compatible MaaS API key (Bring Your Own Key). It runs strictly on loopback (`127.0.0.1`) against a full checkout of this repository — hosted accounts, credits, and cloud projects remain on popost.ai.

## Requirements

- **Node.js `>= 22.13.0`** (uses built-in `node:sqlite` and `--experimental-strip-types`)
- **FFmpeg** available in `PATH` (or set `POPOST_FFMPEG=/path/to/ffmpeg`)
- **Chrome / Chromium** (required for video rendering / Studio; override with `POPOST_CHROME` or `PLAYWRIGHT_CHROMIUM`, and inspect readiness in the `Settings` drawer)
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

## Optional Local ASR, OCR & Vision

Workbench auto-detects isolated Python virtual environments under `$HOME/.local/share/`:

- **ASR (speech transcription)**: `~/.local/share/popost-asr/venv/bin/python` (Windows: `venv\Scripts\python.exe`) with `skills/popost/tools/video/asr-faster-whisper/asr.py`
- **OCR (on-screen text)**: `~/.local/share/popost-ocr/venv/bin/python` (Windows: `venv\Scripts\python.exe`) with `skills/popost/tools/video/ocr-rapidocr/ocr.py`
- **Local Vision (quality review, subject tracking & portrait compositing)**: `~/.local/share/popost-vision/venv/bin/python` (or active Conda `python`; override via `POPOST_VISION_PYTHON`). Requires `opencv-python`, `numpy`, `pillow`, `torch`, and `transformers`.
  - Optional offline local weights (never auto-downloaded by Workbench; missing or corrupt files degrade gracefully):
    - CLIP model cache (`POPOST_VISION_MODEL` pointing to a local directory containing `model.safetensors`, or local HuggingFace cache for `sentence-transformers/clip-ViT-B-32`)
    - `~/.cache/popost/object_detection_yolox_2022nov.onnx` (local subject detection/tracking)
    - `~/.cache/popost/sam2-tiny/` (optional local segmentation masks)
    - `~/.cache/popost/lama_fp32.onnx` (optional local background plate synthesis via `onnxruntime`)
    - `~/.cache/popost/face_detection_yunet_2023mar.onnx` & `face_recognition_sface_2021dec.onnx` (optional portrait identity check)

You can also override ASR/OCR commands via `POPOST_ASR_CMD` and `POPOST_OCR_CMD`.

## Workflows & Model Selection

Workbench supports 5 unified entry scenarios across the Welcome screen, sidebar `+ New` menu, and Step 1 selector against any OpenAI-compatible MaaS gateway:

1. **Shot-by-shot Video Replication (up to 60s)**: Local trim, OCR/ASR breakdown, optional LLM script rewrite, anchor image, parallel video generation, optional voice cloning / split-screen B-roll, and Popost Studio refinement.
2. **One-Click Portrait Swap / Product Swap / Multi-Subject Swap (4–15s single-window; 4–60s via Wave 3 hybrid planning)**: Preserves original audio and background while replacing a person, handheld product, static prop, or screen/billboard. Supports 1–3 product reference angles, `layered_mux` (with 2× feathered `muxLayers` and Z-Order conflict resolution) or `joint_single_call`, per-layer preflight quotes, and single-layer local redo (`joint_single_call` single-window multi-layer mode does not support per-layer `redoLayerIds` and returns HTTP 400; hybrid multi-window unit redo remains supported). Product-region OCR text-preservation scoring (`evaluateProductTextPreservation` in `server/product-edit.ts`) is not yet wired into the production pipeline.
3. **Overseas Dubbing & Hard-Caption Erase (`overseas_dub`)**: Separates and preserves background music via optional local Demucs venv (`POPOST_AUDIO_PYTHON`), custom separator (`POPOST_AUDIO_SEP_CMD`), or automatic FFmpeg sidechain-duck fallback; imports `ref/text.json` roles to erase burned captions/watermarks while protecting `in-picture` signage (CPU-budgeted ROI LaMa via ONNX Runtime `CPUExecutionProvider`, falling back to OpenCV `INPAINT_TELEA` when `lama_fp32.onnx` is missing/invalid or inference fails); supports post-QC re-encoded end-card CTA append (`libx264` concat with 48kHz stereo resample; requires Pillow and a CJK system font) and 3-way lip-sync routing advisories (advisory only; does not drive lip movement; gateway `edit.audios` is not yet populated in production).
4. **Shot-Level Hybrid Planning & Deliverable Relay (Wave 3)**: `shared/hybrid-plan.ts`, `server/shot-hybrid-planner.ts`, and `server/hybrid-window-orchestrator.ts` cluster consecutive `local_edit` shots into cut-aligned `WindowGroup`s (`4–15s`, up to `60s`), symmetrically context-padding isolated `<4s` shots and trimming them back before assembly; `ShotStrategyMatrix` persists per-shot strategies (`keep_original` / `local_edit` / `ai_reshoot` / `user_broll_replace`) and zero-fee `broll_video` uploads in Step 2, wired through `pipeline.ts`, `maas-client.ts`, and `edit-contract.ts` with per-unit preflight quotes, `resumeOnly` sidecar recovery, and `ai_reshoot` I2V support (single-layer or `joint_single_call`; `layered_mux` multi-window fails closed pending per-window layer muxing; per-window `muxEdit` portrait refinement is not yet enabled in hybrid window mode, and cross-window character consistency relies on prompt text constraints only). Step 4 provides **`POST /api/jobs/:id/derive`** (`JobRelayBar`) to fork a new draft relay job from a completed `final.mp4` without modifying the parent job.

Before paid video submission, Workbench queries `/v1/video/integration-profile` and `/v1/video/generations/preflight` (falling back to compatibility mode when a gateway omits those endpoints) and requires explicit user confirmation.

Model groups (`llm`, `image`, `video`, `tts`) and optional default video model (`is_default` / `default` / `recommended`) are derived strictly from `/v1/models` metadata (with generic capability-keyword fallback when metadata is omitted).

## Configuration

Settings can be configured in the UI (`Settings` drawer) or via environment variables:

- `MAAS_BASE_URL` / `MAAS_API_KEY`
- `POPOST_LLM_MODEL`, `MAAS_IMAGE_MODEL`, `MAAS_VIDEO_MODEL`, `MAAS_VIDEO_RESOLUTION`, `MAAS_TTS_MODEL`
- `POPOST_WORKBENCH_HOME` (defaults to `~/.popost/workbench`)
- `WORKBENCH_PORT` (defaults to `4320`), `WORKBENCH_HOST` (defaults to `127.0.0.1`), `WORKBENCH_MAX_CONCURRENCY` (defaults to `2`)
- Optional overrides: `POPOST_LLM_URL`, `POPOST_LLM_KEY`, `POPOST_GEN_CMD`, `POPOST_GEN_FRAMES`, `POPOST_GEN_NO_WAIT`, `POPOST_TTS_CMD`, `POPOST_VIDEO_CACHE`, `POPOST_CHROME`, `PLAYWRIGHT_CHROMIUM`, `MAAS_TTS_REF_AUDIO`, `MAAS_TTS_REF_TEXT`, `POPOST_VISION_PYTHON`, `POPOST_VISION_MODEL`, `POPOST_AUDIO_PYTHON`, `POPOST_AUDIO_SEP_CMD`, `POPOST_MEDIA_MAX_UPLOAD_BYTES`, `POPOST_MEDIA_MAX_TOTAL_UPLOAD_BYTES`, `POPOST_HOME`, `POPOST_API_KEY`, `POPOST_BASE_URL`

The `Settings` drawer reports local readiness for FFmpeg, Popost CLI, adapters, Chrome / Chromium (set `POPOST_CHROME` or `PLAYWRIGHT_CHROMIUM` when auto-detection cannot locate a binary), ASR/OCR, local vision, audio separation, and LaMa weights.

## Studio Export Sync

When you open **Popost Studio** from a completed job, Studio launches with `--cloud off` and an isolated `POPOST_HOME` under the job directory (no personal `~/.popost` credentials or outbound `/me` calls).

Studio writes its exports to `project/.studio/exports/*.mp4` or `project/out.mp4`, separate from Workbench's `project/out/final.mp4`. After exporting inside Studio, call **`POST /api/jobs/:id/studio/sync`** (or click **Sync Studio export** in Step 4) to atomically copy the newest export to `project/out/final.mp4`, update duration, and refresh the Step 4 delivery player.

## Security Notes

- Binds to `127.0.0.1` by default and rejects non-loopback `Host` headers and cross-origin mutations.
- Do not expose the Workbench port directly to the public internet.
