# An OpenAI-compatible speaker for the development loop

Not part of the engine. The engine speaks lines through the `POPOST_TTS_CMD` contract (`src/video/voice/index.ts`, `Speaker`). This directory is a reference adapter for any OpenAI-compatible MaaS gateway exposing `POST /v1/audio/speech` with `response_format: "wav"`.

No vendor URLs, model names or keys are hard-coded; configure them through environment variables:

```bash
export MAAS_BASE_URL="https://your-maas.example"
export MAAS_API_KEY="YOUR_API_KEY"
export MAAS_TTS_MODEL="YOUR_TTS_MODEL"
export MAAS_TTS_VOICE="alloy"   # fallback voice when caller passes empty, "default", or "popost:*"
export POPOST_TTS_CMD="node <repo>/skills/popost/tools/video/tts-openai-compatible/tts.mjs"
```
