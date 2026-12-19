# An OpenAI-compatible generator for the development loop

Not part of the engine. The engine generates video clips and pictures through the `POPOST_GEN_CMD` contract (`src/video/generate/index.ts`, `Generator`). This directory is a reference adapter for any OpenAI-compatible MaaS gateway exposing:

- `POST /v1/images/generations` (synchronous `data[].url` or `data[].b64_json`; local reference images encoded as `data:` URIs)
- `POST /v1/videos/generations` and `GET /v1/videos/generations/{id}` (asynchronous task returning `job_id` / `task_id` / `id` / `data.id` and `video_url`, `content.video_url`, `output.video_url`, `result.video_url`, `data[0].url`, or `url`)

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
- `MAAS_VIDEO_REF_IMAGES_FIELD` (default `reference_images`; set to `first_frame_image` for single-image I2V gateways — cannot be combined with `reference_videos` or `reference_audios`)
- `MAAS_VIDEO_REF_VIDEOS_FIELD` (default `reference_videos`)
- `MAAS_VIDEO_REF_AUDIOS_FIELD` (default `reference_audios`)
- `MAAS_REQUEST_TIMEOUT_MS` (default `120000`), `MAAS_POLL_INTERVAL_MS` (default `5000`), `MAAS_POLL_TIMEOUT_MS` (default `900000`)
- `MAAS_404_GRACE_MS` (default `30000`, max `300000`): grace window from the first poll `404` (`firstMissAt`) — `<out>.maas-job.json` is deleted only after at least `3` consecutive `404`s AND `MAAS_404_GRACE_MS` has elapsed since `firstMissAt` (`410 Gone` deletes immediately)
- `MAAS_SEND_IDEMPOTENCY_KEY`: set `"1"` to send `Idempotency-Key: <reqHash>` on both video and image `POST` submits
- `MAAS_RETRY_MAX_ATTEMPTS` (default `4`), `MAAS_RETRY_BASE_DELAY_MS` (default `min(500, pollIntervalMs)`)
- `MAAS_MAX_JSON_BYTES` (default `2097152`), `POPOST_MEDIA_MAX_TOTAL_UPLOAD_BYTES` (default `125829120` encoded bytes across all refs)

When `POPOST_GEN_NO_WAIT=1` is set by `popost video materials --no-wait`, the adapter persists the submitted job state beside the target output (`<out>.maas-job.json`, guarded by `<out>.maas-job.json.lock`) and exits with code `4` (`pending`), so re-running the same command resumes polling without submitting a second job. `credits` is omitted from stdout when the upstream response does not report a numeric cost. Cross-origin media downloads and redirects block private, loopback, link-local, and metadata hosts while keeping the configured `MAAS_BASE_URL` origin allowed.
