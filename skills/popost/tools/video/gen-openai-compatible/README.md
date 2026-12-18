# An OpenAI-compatible generator for the development loop

Not part of the engine. The engine generates video clips and pictures through the `POPOST_GEN_CMD` contract (`src/video/generate/index.ts`, `Generator`). This directory is a reference adapter for any OpenAI-compatible MaaS gateway exposing:

- `POST /v1/images/generations` (synchronous `data[].url` or `data[].b64_json`; local reference images encoded as `data:` URIs)
- `POST /v1/videos/generations` and `GET /v1/videos/generations/{id}` (asynchronous task returning `job_id` / `id` and `video_url` or `content.video_url`)

No vendor URLs, model names or keys are hard-coded; configure them through environment variables:

```bash
export MAAS_BASE_URL="https://your-maas.example"
export MAAS_API_KEY="YOUR_API_KEY"
export MAAS_IMAGE_MODEL="YOUR_IMAGE_MODEL"
export MAAS_VIDEO_MODEL="YOUR_VIDEO_MODEL"
export POPOST_GEN_CMD="node <repo>/skills/popost/tools/video/gen-openai-compatible/gen.mjs"
export POPOST_GEN_FRAMES="true"   # set "false" if your video model does not support first/last frame locking
```

Optional overrides:

- `MAAS_VIDEO_RESOLUTION` (default `720P`)
- `MAAS_VIDEO_REF_IMAGES_FIELD` (default `reference_images`; set to `first_frame_image` for single-image I2V gateways)
- `MAAS_VIDEO_REF_VIDEOS_FIELD` (default `reference_videos`)
- `MAAS_VIDEO_REF_AUDIOS_FIELD` (default `reference_audios`)
- `MAAS_REQUEST_TIMEOUT_MS` (default `120000`), `MAAS_POLL_INTERVAL_MS` (default `5000`), `MAAS_POLL_TIMEOUT_MS` (default `900000`)

When `POPOST_GEN_NO_WAIT=1` is set by `popost video materials --no-wait`, the adapter persists the submitted job id beside the target output (`<out>.maas-job.json`) and exits with code `4` (`pending`), so re-running the same command resumes polling without submitting a second job.
