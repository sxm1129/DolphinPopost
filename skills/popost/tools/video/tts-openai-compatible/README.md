# An OpenAI-compatible speaker (and voice-cloner) for the development loop

Not part of the engine. The engine speaks lines through the `POPOST_TTS_CMD` contract (`src/video/voice/index.ts`, `Speaker`). This directory is a reference adapter for any OpenAI-compatible MaaS gateway exposing `POST /v1/audio/speech` with `response_format` derived dynamically from the output file extension (`.mp3`, `.m4a`, `.flac`, `.ogg`, `.aac`, `.opus`, `.wav`; default `"wav"`), including asynchronous zero-shot voice-cloning tasks returning `job_id` / `task_id` / `id` / `data.id`, polled via `GET /v1/audio/jobs/{id}` (accepting `audio_url`, `content.audio_url`, `output.audio_url`, `result.audio_url`, `data[0].url`, `url`, or `b64_json`), and falling back to `GET /v1/audio/jobs/{id}/result`.

No vendor URLs, model names or keys are hard-coded; configure them through environment variables:

```bash
export MAAS_BASE_URL="https://your-maas.example"
export MAAS_API_KEY="YOUR_API_KEY"
export MAAS_TTS_MODEL="YOUR_TTS_OR_CLONE_MODEL"
export MAAS_TTS_VOICE="alloy"   # fallback voice when no reference audio is configured
export POPOST_TTS_CMD="node <repo>/skills/popost/tools/video/tts-openai-compatible/tts.mjs"
```

Optional zero-shot voice cloning and tuning:

- `MAAS_TTS_REF_AUDIO`: local audio file path (encoded as a `data:` URI) or URL; sent as `ref_audio`
- `MAAS_TTS_REF_TEXT`: optional transcript of `MAAS_TTS_REF_AUDIO`; when set, sends `prompt_audio` + `prompt_text` together
- `MAAS_REQUEST_TIMEOUT_MS` (default `60000`), `MAAS_POLL_INTERVAL_MS` (default `1500`), `MAAS_POLL_TIMEOUT_MS` (default `180000`)
- `MAAS_404_GRACE_MS` (default `30000`, max `300000`): grace window from the first poll `404` (`firstMissAt`) — `<out>.maas-job.json` is deleted only after at least `3` consecutive `404`s AND `MAAS_404_GRACE_MS` has elapsed since `firstMissAt` (`410 Gone` deletes immediately)
- `MAAS_SEND_IDEMPOTENCY_KEY`: set `"1"` to send `Idempotency-Key: <reqHash>` on `POST` submits
- `MAAS_RETRY_MAX_ATTEMPTS` (default `4`), `MAAS_RETRY_BASE_DELAY_MS` (default `min(500, pollIntervalMs)`)
- `MAAS_MAX_JSON_BYTES` (default `2097152`), `POPOST_MEDIA_MAX_TOTAL_UPLOAD_BYTES` (default `125829120`)

Async job state is persisted in `<out>.maas-job.json` (guarded by `<out>.maas-job.json.lock`). Cross-origin media downloads and redirects block private, loopback, link-local, and metadata hosts while keeping the configured `MAAS_BASE_URL` origin allowed.
