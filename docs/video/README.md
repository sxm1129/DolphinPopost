# The video engine (`popost video`)

The engine behind popost's video re-creation and template-based video generation: a project file becomes a page that
shows any frame and an MP4; any video file becomes a measurement and a score. It is part of the popost Skill
(`skills/popost/src/video/`, commands `popost video …`), merged into the branch `refact_main` (package baseline
`4.6.35`, not in a published release yet).

- How an agent uses it: [skills/popost/references/video.md](../../skills/popost/references/video.md)
- Rules for changing it: [DEVELOPMENT.md](DEVELOPMENT.md) ([中文](DEVELOPMENT.zh.md))
- The contract between its parts: [skills/popost/src/video/types.ts](../../skills/popost/src/video/types.ts)
- The page runtime: [skills/popost/src/video/page/README.md](../../skills/popost/src/video/page/README.md)
