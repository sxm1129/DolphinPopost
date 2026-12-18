# An OpenAI-compatible speaker (and voice-cloner) for the development loop

Not part of the engine. The engine speaks lines through the `POPOST_TTS_CMD` contract (`src/video/voice/index.ts`, `Speaker`). This directory is a reference adapter for any OpenAI-compatible MaaS gateway exposing `POST /v1/audio/speech` with `response_format: "wav"`, including asynchronous zero-shot voice-cloning tasks polled via `GET /v1/audio/jobs/{id}` and downloaded via `GET /v1/audio/jobs/{id}/result`.

No vendor URLs, model names or keys are hard-coded; configure them through environment variables:

```bash
export MAAS_BASE_URL="https://your-maas.example"
export MAAS_API_KEY="YOUR_API_KEY"
export MAAS_TTS_MODEL="YOUR_TTS_OR_CLONE_MODEL"
export MAAS_TTS_VOICE="alloy"   # fallback voice when no reference audio is configured
export POPOST_TTS_CMD="node <repo>/skills/popost/tools/video/tts-openai-compatible/tts.mjs"
```

Optional zero-shot voice cloning:

- `MAAS_TTS_REF_AUDIO`: local audio file path (encoded as a `data:` URI) or URL; sent as `ref_audio`
- `MAAS_TTS_REF_TEXT`: optional transcript of `MAAS_TTS_REF_AUDIO`; when set, sends `prompt_audio` + `prompt_text` together
- `MAAS_POLL_INTERVAL_MS` (default `1500`), `MAAS_POLL_TIMEOUT_MS` (default `180000`)
