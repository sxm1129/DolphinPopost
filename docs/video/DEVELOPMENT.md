# Video engine: development rules

For everyone, person or agent, who changes the video engine: `skills/popost/src/video/`, here called `src/`, and its
tests in `skills/popost/tests/video/`, here called `tests/`. Chinese version: `DEVELOPMENT.zh.md` (same content).
The maintainers keep the progress notes, the evaluation tools and the ledger outside this repository.

## 1. What this package is

The engine behind video re-creation and template-based video generation. It has two halves and a loop that joins them:

| Half | Does | Directories |
|---|---|---|
| Making | `video.json` -> checked project -> resolved timeline -> one HTML page that shows any frame -> MP4 | `src/project` `src/timeline` `src/presets` `src/page` `src/compile` `src/render` |
| Reading | Any video file -> a measurement (cuts, transitions, camera, motion events, colour) -> a score against another measurement | `src/media` `src/measure` `src/score` |
| Loop | Random projects with known truth, the model-free draft, evaluation runs and their ledger | `src/synth` `src/draft` `src/eval` `eval/` |

It needs ffmpeg and Chromium (and zod, which reads `video.json`). It is part of the popost Skill: its commands are
`popost video …` (`src/commands/`, including `popost video draft targets | export` for Jianying Pro / CapCut native
desktop drafts via `src/video/draft/`), and an agent uses them as `skills/popost/references/video.md` says. It is on
branch `refact_main` (package baseline `4.6.35`) and is not in a published `popost` release yet.

## 2. The contract

`src/types.ts` is the contract between the halves: the project, the resolved timeline, the measurement, the score.
Its header fixes the frame conventions. Learn these five before changing anything:

1. Every time is an **integer frame**. Seconds appear only when two videos of different frame rates are compared.
2. Every position is a **fraction of the canvas** (`[x, y, width, height]`, origin top left).
3. Segment k starts at S_k, the sum of the lengths before it. **Transitions never change the length of the video.** A
   transition of F frames mixes the pictures on frames a .. a+F-1 with a = S_k - floor(F / 2).
4. A measured boundary is `{ start, end, frame }`: the last purely old frame, the first purely new frame, and where
   the new shot takes over. A hard cut is `{ frame - 1, frame, frame }`.
5. What is said is placed by **words, not frames**. A words file gives an audio material's tokens (as `src/align`
   writes them) in frames from the start of the file; a phrase span puts an item on its phrase's tokens, so it moves
   when the wording, the voice or the language changes. Anchor to a phrase whatever belongs to what is said.

A change to `types.ts` is a change to both halves. Make it in one commit with the code and the tests of both sides,
and say so in the commit message.

## 3. Rules of the code

- **The page runtime is a pure function of the frame number.** `applyFrame(n)` sets every style from `n` alone: no
  timers, no `requestAnimationFrame`, no CSS transitions or animations, no state kept from the previous call, no
  unseeded randomness. A frame reached by jumping and the same frame reached by playing must be byte-identical. This
  is what lets export run in parallel and lets preview and export share one page. A picture that has to load (a frame
  of video footage) is awaited with `settle()` after `applyFrame(n)` and before the frame is captured or reported as
  shown; `settle()` only waits and never changes what is shown.
- **Presets are data plus pure functions** in `src/presets`. The same functions run in Node (tests, truth) and in the
  page. A preset never touches the DOM.
- **Measurement is deterministic.** The same file gives the same `Measure`, byte for byte as JSON.
- **Nothing is a fallback kind.** When no transition model fits, the measurement returns its best guess with a low
  confidence; it does not default to "dissolve". Low confidence is information; a silent default is not.
- **Code adapted from another project** only under a licence that allows it, with the project, its copyright and its
  licence named in `NOTICE` and at the top of each adapted file.
- **No new dependency** without a reason in the commit message and, if it ships in a build, a line in `NOTICE`.
  Not allowed: Remotion (licence) and any model inference inside this package. GSAP is used only as an npm dependency
  that is not bundled: `popost video scene library` copies its unchanged file into a project, and `NOTICE` names its
  licence.
- **No secrets, no vendor names, no private addresses** in code, tests, fixtures or logs. A service is reached through
  an interface whose implementation lives on the server.
- **The Runtime**: code under `src/` never imports `node:fs`, `node:child_process`, `node:http`, `node:net` or
  `node:os` and never reads `process`; a function that touches files, programs, the browser or the environment takes
  the `Runtime` (`skills/popost/src/runtime.ts`) as its first parameter. `FileSystem` also provides optional `lstat?`
  (to inspect symlinks, including dangling links, without following the final link) and `readRange?` (byte-slice reads
  without loading whole files), used via `canonicalPath` and `readRangeOrSlice` in `src/core/util.ts`. ESLint enforces
  the import rule. A command prints one JSON document; an expected failure is `{ "ok": false, "error" }` with exit code 2.
- **TypeScript of the Skill**: local imports have no extension; no enums, namespaces or constructor parameter
  properties; type-only imports use `import type`.
- **Style**: strict types and no `any`; `const` arrow functions; files of at most about 400 lines, functions under
  about 50, nesting at most 4 levels. A comment says what the code cannot: units, conventions, why a threshold has
  its value.
- **Error messages** name the location, the allowed values and one fix (the `Problem` type). They are written for a
  weak model that will read them and try again.

### The CPU budget

Nothing in the engine asks the machine how many processors it has. On a shared host or in a container limited by a
CPU quota that count is the host's, and work sized by it oversubscribes what the process may really use (a reader
library that sized its threads that way froze a machine twice). One number, the budget, decides instead:

- **Where it comes from**: `POPOST_CPUS` when it is a whole number from 1; else the smaller of the process's
  processor affinity and the CPU quota of its control group (cgroup v2 `cpu.max`, v1 `cpu.cfs_quota_us` /
  `cpu.cfs_period_us`, on its group and every group above it), rounded up, at least 1. The rule is
  `src/cpu-budget.ts`; `src/node-runtime.ts` reads the files once and reports the budget as
  `LocalPrograms.parallelism`; engine code asks `cpuBudgetOf(rt)` (`src/video/host.ts`). Node's
  `availableParallelism()` counts the affinity; Node 24 (libuv 1.52) also applies a cgroup v2 quota but rounds it
  down (1.5 processors gives 1). Dual Node matrix: root `package.json` requires **Node `>=22.13.0`**
  (`@popost/workbench` needs `node:sqlite` and `--experimental-strip-types`), while standalone
  `skills/popost/package.json` stays compatible with **Node `^20.19.0 || >=22.12.0`** (CI job `skill-node20` checks
  Node `20.19`). Because cgroup quota handling under Node 20/22 still needs its own guarantee, the runtime reads both
  via `src/cpu-budget.ts`.
  `popost video doctor` prints `cpus: { budget, from }`.
- **What derives from it**: every ffmpeg gets `-threads` (each input and the output) and `-filter_threads` /
  `-filter_complex_threads` from `withThreads` in `media/ffmpeg.ts`, the one place ffmpeg starts. A render draws
  with one Chrome page per four processors (one below eight), at most four, each with `--num-raster-threads` from
  the budget (1 to 4, Chrome's range; `chromiumArgs` in `src/render/browser.ts`). A tool gets `POPOST_TOOL_THREADS`, the
  budget but at most four, unless the user set it, and `POPOST_OCR_JOBS` copies times threads stay within the
  budget. Describe's three parts and readback's two run side by side from four processors and one after another
  below (the same bytes either way); a transcriber that works elsewhere (`Transcriber.remote`, popost.ai's) and
  describe's sound analysis take no processor and start at once at any budget, beside the local parts. Batches of ffmpeg runs (draft pictures, synth pictures, footage probes, the two
  decodes of a measurement) run one per two processors (`heavyJobs`, `mapLimit`).
- **Priority**: ffmpeg and the tools start through `nice -n 10` on Linux and macOS (lowering a running process
  reaches only its first thread on Linux) and at BELOW_NORMAL on Windows (`os.setPriority`). Chrome is started by
  Playwright at the CLI's priority, so the encoder that drains it (render, capture) stays at that priority: lowered
  below Chrome, a one-processor render of the showcase took 218 s instead of 50.
- **A new heavy step** takes its threads or how many run side by side from `cpuBudgetOf(rt)`, and a test runs it at
  budget 1.

Measured on 2026-11-21 on a 16-processor arm64 machine, each run pinned to as many processors as its budget: describe
of a synthetic 30 s 960x720 clip with ten caption lines and a tone, with the RapidOCR reader and the faster-whisper
transcriber (`--language zh`); a render of `references/video-examples/showcase` (1080x1920, 330 frames). Memory:
the largest process, and the whole tree's peak with its file cache (cgroup `memory.peak`).

| Budget | describe | render |
|---|---|---|
| 1 (`POPOST_CPUS=1`, 1 processor) | 52.7 s, 96% CPU; 656 MB, tree 1.17 GB | 49.6 s, 6.7 frames/s, 1 page; 468 MB, tree 875 MB |
| 2 | 37.1 s, 167%; 654 MB, tree 1.14 GB | 24.3 s, 13.8 frames/s, 1 page; 527 MB, tree 885 MB |
| 4 | 27.1 s, 313%; 651 MB, tree 918 MB | 15.0 s, 22.4 frames/s, 1 page; 578 MB, tree 941 MB |
| 1 from a quota (`CPUQuota=100%`, 8 processors) | 54.7 s, 96%; 654 MB, tree 1.17 GB | 74.7 s, 4.4 frames/s, 1 page; 484 MB, tree 876 MB |

One processor costs about twice the four-processor time for describe and three times for a render; 2 GB of memory
is enough at every budget. The describe files are byte-identical at every budget and to an unbudgeted run.

Under a quota the engine keeps to one processor's worth (doctor: `cgroup v2 cpu.max: 1 processor`), but two things
are not sized by the budget: Chrome's own thread pools (up to 29 threads in one of its processes, sized by the
machine's count) and ffmpeg 7's threads per stage (about 10 in a run; `-threads` sizes only the codec's). They spread
over the 8 processors the process may run on, and the quota throttles them: Chrome used 33 s of CPU for the render
against 22.5 s pinned. The quota render took 75 to 78 s when nothing else ran, and 55 s in four runs with a small
sampling loop running beside it (likely the idle virtual processors waking sooner). With `--num-raster-threads`
from the budget (now the default) Chrome used 28.6 s, and the render took 61 s alone and 49.6 s beside the loop;
pinned to one processor it is unchanged (51 s).

### The lifetime of caches

Everything that can be made again must be bounded: the frame cache of projects once grew to 46 GB on one machine. The
rules are in `src/cache/`:

- `.cache/video/<key>/` (the frames `compile/footage.ts` extracts, and the interpolated sequences of uses with
  `"resample": "interpolate"`, one directory per material, in, speed and canvas rate): each directory carries a mark, `.used` (the clip
  it came from and when a build last used it; the time is the mark's content, not the file's date). At the end of
  every build (`sweepFrames`) the directories of clips the project no longer has and the ones unused for a day are
  removed, and above the cap (2 GB, `POPOST_VIDEO_CACHE_MAX_MB`) the least recently used ones this build does not
  show; frames the current timeline needs stay even when they alone exceed the cap, with one `warning`. A whole
  render removes the frames it extracted once the MP4 is written (`framesFreedBytes` of `renderVideo`).
- Who shows frames right now: the preview server and every render page keep a file in `.cache/video/.holds/`
  (`cache/holds.ts`) that lists their directories and is rewritten every 30 seconds; one not rewritten for 2 minutes
  belongs to a killed process. Another process never removes those directories, nor one that somebody used after it
  started, one behind a symbolic link, or one whose name or content is not what the engine writes.
- `.cache/render-chunks/<set>/`: a render keeps only the shots it used (`prune` in `render/chunked.ts`); a whole set
  no render used for a day is removed by `ageProjectCaches`, which every command that takes a project directory runs
  on its way out (`commands/shared.ts`).
- `popost video clean` and the `cache` of `popost video doctor` are in `cache/project.ts`; `.studio/drafts/` is
  removed by `clean` only.
- A new cache states its bound in the commit that adds it, and joins the list at the head of `cache/project.ts` and
  the table in `references/video-tools.md`.

## 4. Tests

- Test files are named by half: `tests/make-*.test.ts`, `tests/read-*.test.ts`, `tests/loop-*.test.ts`.
- A test gets its runtime from `createDiskRuntime()` and skips itself when ffmpeg or Chrome is missing (`hasFfmpeg(rt)`; Chrome through
  `POPOST_CHROME` / `PLAYWRIGHT_CHROMIUM` or the usual locations).
- **No binary files in git.** Test media is made at test time (ffmpeg lavfi sources, our own renderer) in a temporary
  directory and removed afterwards.
- Small and short: canvases around 180x320, clips of 1 to 4 seconds.
- An accuracy test asserts a threshold the code actually meets and prints the table, so a run shows the numbers.
- A failing test is never weakened to pass. Fix the code, or mark the test `it.fails` / `it.skip` with the reason
  and say so in the commit message.

Commands, from the repository root:

```bash
npx tsc -p skills/popost/tsconfig.json                     # types of the whole Skill
(cd skills/popost && npx vitest run --config vitest.config.ts tests/video --maxWorkers=2) # the video tests
(cd skills/popost && npx vitest run --config vitest.config.ts tests/video/loop-plan.test.ts) # one file
npx eslint skills/popost/src/video skills/popost/tests/video --max-warnings 0
npm run check:video -w popost                             # the page bundle matches its sources (build:video rebuilds it)
npx vite-node skills/popost/src/cli.ts video --help  # popost video, run from the sources
```

- Run vitest with `--config vitest.config.ts` in `skills/popost` (`npm run test:skill` runs every test of the Skill). Without the config
  the timeout is 5 seconds and every test that starts Chrome fails on a busy machine.
- A check decides a commit by its **exit code**. Do not pipe it into `tail` or `grep` in the same command that
  commits: the pipe hides the failure. (This is how a failing test was committed twice in the first night.)
- The engine, the tests and the local readers write temporary files under `TMPDIR`. Where `/tmp` is a small RAM
  disk (on some machines it is 2 GB), point it at a directory on disk:
  `export TMPDIR=<repository>/.video-work/tmp`.

On a machine shared with other work, run heavy commands one at a time and at low priority, for example
`flock <a lock file> nice -n 10 npm run test:skill`.

With a connected popost.ai account (`popost auth login`), voice-over and transcription run there by default, and
a music bed can be generated there when the music plan has one (`popost video music`, `src/video/music/`), paid in
credits like images: a paid command prices its work and stops with exit code 3 unless it gets `--confirm --max-credits N`
(the rest of the video's one budget), and prints `chargedCredits`; generated clips outside the agreed list need
`--approve-unplanned <key>` (`production/approved-clips.json`). Clips, pictures and music can be sent without waiting
(`--no-wait`; `materials` always sends them so): the command answers `pending` with exit code 4, and the same command
later picks the file up without paying again (`src/video/generate/cloud.ts`, `cloud-image.ts`; pictures use the image
task endpoint, `src/providers/popost-async.ts`). Every Open API request made in a project carries the
project's task (`x-popost-task`, `x-popost-task-title`, `x-popost-agent-session`; `src/providers/task.ts`), and
`popost usage --dir P` reads what the platform booked under it (`--title TEXT` names the task first). Environment variables, all optional: `POPOST_FFMPEG`,
`POPOST_CHROME`, `PLAYWRIGHT_CHROMIUM`, `POPOST_HOME` (overrides `~/.popost` credentials and local cache directory);
`POPOST_OCR_CMD`, `POPOST_ASR_CMD`, `POPOST_TTS_CMD`, `POPOST_TTS_MODEL` (the local readers and a speaker
of your own, see `tools/`; when set, the transcriber and the speaker go before the account's); `POPOST_LLM_URL`,
`POPOST_LLM_MODEL`, `POPOST_LLM_KEY`, `POPOST_LLM_JSON` (the model of the plan step, see `src/plan/model.ts`; a key
is never written to a file, a log or a test); `POPOST_RENDER_PAGES`, `POPOST_VIDEO_CACHE` (`off` disables the cache),
`POPOST_VIDEO_CACHE_MAX_MB`; `POPOST_VIDEO_DATA`, `POPOST_VIDEO_WORK`, `POPOST_VIDEO_LEDGER`. When using the local
`@popost/workbench`, `POPOST_AUDIO_PYTHON`, `POPOST_AUDIO_SEP_CMD`, `POPOST_VISION_PYTHON`, and `POPOST_VISION_MODEL`
also apply (see `packages/workbench/README.md`).

Account-level CloudSync and PaidGate (since 2026-12-02): when connected to a popost.ai account, the Skill and Studio
read `cloudSync.enabled` from public `GET /me` (treated as enabled when absent on older servers; read at most once
every 30 s per service). When off, sync mode is `paused` and `POST /projects/sync` is rejected with `CLOUD_SYNC_OFF`
(409); `--cloud off` disables cloud sync and `/me` checks entirely. Local paid export options (above 1×, SVG / PSD /
PDF in the image canvas; `2K` / `4K` in video Studio) read only `plan.premiumExport` from `GET /me` (any tier other
than `free` when absent on older servers), backed locally by `skills/popost/src/cloud/entitlement.ts`
(`GET /api/export-options`, `POST /api/open-pricing`) and shared UI state machine `skills/popost/src/cloud/paid-gate.ts`.

Speech and sound follow what the reference has, and what was not asked for is refused, as an error with its fix:

- `describe` writes `speech.json` (`src/video/describe/speech-kind.ts`): the kind of the speech. A program decides
  `none`, `unknown` (skipped, failed or no transcriber, each said as it is) and `fragments` (`FRAGMENT_SHARE`,
  `FRAGMENT_SYLLABLES`); narration, on-camera and sung are confirmed per range of phrases from the frames
  (`popost video speech-kind show|confirm`). `template save` keeps the kinds; sung words and fragments make no beat,
  an on-camera beat is a dialogue beat.
- A voice-over needs narration in the reference or the user's own words (`--voice-asked`, kept in the project):
  `src/video/template/speech-rules.ts`. A fill's `"sound"` and every audio track of a project made from a reference
  need a record of where the sound came from: `src/video/music/provenance.ts`, `src/video/project/check-sound.ts`.
- A person who speaks in a generated clip: `speech.lines` with a language and the beat of each line; the program
  takes the times from the template and writes the dialogue block of the prompt (`src/video/generate/dialogue.ts`).
- A clip over several shots of a fill: `"in": "continue"` plays it on from where the shot before stopped, counted on
  the clip's own frame rate after any re-flow (`sourceStarts` in `src/video/retarget/runs.ts`). A clip with speech is
  heard whole: the shots that sound it last until its last word ends (what `speech-check` heard, else the asked
  slots; `src/video/retarget/clips.ts` reads them), lengthened by a map on top of the voice's re-flow when shorter
  (`speechHolds`, `stretchMap`), and a fill whose cut falls inside a word, leaves words unheard or plays them twice
  is refused.
- Lengths follow the lines and the reference, worked out before anything is paid: a speaking clip's `seconds` are
  not more than its lines need (`src/video/generate/speech-budget.ts`: a default rate per language, replaced by what
  the same speaker was heard to do in this project, `speech-pace.ts`; `speech.pace` with `paceAsked` when the user
  asked for a slow delivery); the speaking clips together are not over 10% more than the reference gives their lines
  (`generate/reference-budget.ts`); a finished video over 10% longer or shorter than its reference is an error
  (`project/check-length.ts`; `check`, `preflight`, `render`). Only a length the user asked for changes that
  (`--length-seconds` with `--length-asked`, `project/length-asked.ts`); a timing table does not. The two reminders
  read from prompts and from the reading of the reference (a layer move is composited, not generated; no windows or
  captions drawn into a clip) are in `generate/prompt-advice.ts`, as warnings only.
- A person who talks on through several shots is one take (`src/video/generate/takes.ts`, `popost video takes`): the speaking clips of a list with the same speaker, cast and sitting, consecutive beats and no silence of more than 1 s in the reference between them become one request; one longer than the model's longest clip (`seconds` of `GET /videos/models`, else `--max-seconds`) is cut between sentences, by preference at a pause or a cut of the reference, never inside a line; a part that begins in the middle of a shot says `speech.start: "line"` (`clipZero` in `dialogue.ts`). Clips that are made or agreed and clips with `ownTake` are left alone, and a list with nothing to change comes back as the same array. `materials` refuses a list that still orders such clips apart once the model's limit is read (`takeProblems`). In a fill, windows of one take in shots in a row play it on: the track says `continues: true` (an item's `"in": "continue"`, or written by `retarget/speech-lengths.ts`), and `timeline/follow.ts` starts it on the source frame where the segment before stopped, no frame skipped or repeated; an item with `"show": false` is heard and not drawn.
- The mix is layered from known times, no level detection (`src/video/timeline/mix.ts`): `resolve` gives a sound
  that gives way to speech a `duck` (spans, dB, ramp), the render writes it as an ffmpeg volume expression
  (`render/encode.ts`, `duckFilter`), the Studio applies it per frame, and a draft export bakes it into the audio file.

The user's product (in a selling video the product must be the one in the user's picture):

- The product sheet `production/product.json` (`src/video/product/sheet.ts`): every picture the user gave (copied
  unchanged, sha256 kept) and each fact (what it is, printed text, shape, size, size against a hand, colour,
  material, parts, use, quantity, what stays constant) with its source: `user` (with the user's words), `picture`
  or `usage`. The last two are inferred: `confirmLine` is the one line shown to the user, and the confirmation is
  bound to those facts by `inferredHash`. `productBlock` is built from the sheet alone, so one sheet gives the same
  text, byte for byte, in every clip.
- Material requests (`src/video/product/requests.ts`): in a project with a sheet every request says `"products"`;
  `withProducts` adds all the product's pictures to the reference pictures and the block to the prompt, and writes
  the receipt `<clip>.product.json` beside the clip. `productRequestProblems` runs in `materials --check` and before
  every run: a request that does not say, a model that takes no reference pictures or fewer than the product has, a
  first frame that is not the real product, a sheet with errors, and, before paying, inferred facts not confirmed.
  The order of reference pictures: the product's, the cast's identity pictures, the request's own, the anchor
  frame; only the anchor is left out when there is no room, with a note, and everything else is an error: no
  picture is dropped silently. The model's limit comes from `GET /videos/models` (`referenceLimits` in
  `commands/product.ts`), read only for a list that shows a product.
- The product check (`src/video/product/review.ts`, `popost video product sheet|review|check --deliver`): the
  user's picture beside frames from the opening, middle and end of a clip (or of the finished video) on one sheet,
  the verdict bound to the bytes that were looked at (`production/product-review.json`). Only `passed` delivers;
  `unseen` (an agent that cannot look at pictures) does not pass, only the user's own verdict does. The program
  does not judge likeness: this step is done by eye.

The rules of a video's sound (R1 to R5) are in `skills/popost/references/video-sound.md`; where each one lives:

- R1, one lead voice: the layers of `timeline/mix.ts` and `resolve.ts`; `speechOverlap` in `project/check-sound.ts`.
- R2 and R5, one music source, from the reading: the plan, `music-plan.json`, proposed from `sound.json` or the
  template (`src/video/music/plan.ts`, `commands/music-plan.ts`); `musicOverlap` refuses two at once. Generated music
  is never proposed: the plan, the quote and the order need the user's own request (`departure`, `requestedMusic`,
  `MusicNotAsked`), the requests carry `userRequested`, and with it the track may also lie under AI clips
  (`requestedSound`). An order is paid only with the user's yes to its price (`--agreed`, `agreedWallet` in
  `commands/credits.ts`): the budget of the video never covers it. `music separate` (`music/separate.ts`) has the same two
  gates: the sound of a generated clip is taken apart by popost.ai, everything but the music is put back under the copied
  picture as a new clip, with the records of the original for its bytes and no `clipMusic`, so the bed is heard under it.
  Generated music needs an account; a 503 of the music quote means the generator is off: no generated bed, said once
  (`musicOffer`, `MusicUnavailable`). `music make` takes the tier and the longest track from the quote, refuses
  more with the platform's `maxSeconds`, and cuts a longer track to the video with a fade-out (`fitTrack`). When 4 s
  more cost the same credits (a tier priced by the track) it orders them (`orderLength`, the key stays the asked
  length's); its answer gives the measured length of the file and `short` when it falls short of the video. The build
  step and the render warn when the music ends more than a second before the video (`musicEnding` in
  `project/check-sound.ts`, lengths from the receipt), unless the plan records `silentEnd`. Music breaks (the
  reference's music stops for a moment): found in the measured level and silences while a listener heard music
  (`sound/breaks.ts`, `facts.musicBreaks`), recorded with a bed in `music-plan.json` (`breaks`, or `breaksOff` from
  `--breaks none`), written by `template fill` as `gaps` of the music track (`gapsOf`, moved by the re-flow's map),
  resolved into `Duck.gaps` (`withGaps`: silence, linear fades of 80 ms before and 40 ms after, the render's gain
  taken every 64 samples) and held against the plan by `musicBreakGaps`. With speech (the listener's, or a confirmed
  speech kind other than none: `factsUnderSpeech`, applied by describe, template save, the music plan and the fill)
  only silences are breaks; the dips are counted in `dipsUnderSpeech` and the plan says why.
- R3, the mode of a clip's sound: `sound/modes.ts` (`SOUND_MODES` in `types.ts`; the request's `"sound"`, the
  timeline's `"soundMode"`, the receipt `<clip>.mode.json` read by `media/footage.ts`), applied per materials run by
  `generate/clip-sound.ts`. A silent clip asks for `generateAudio: false` only where the model's `audioOptional` is
  true (`generate/cloud.ts`), else its track is stripped.
- R4, music made by a clip: exceptions with their basis and words in `music-plan.json`; the bed gives way under such
  a clip and an exhibit (`Duck.away`, `givingWay`: 60 dB, ramps of 0.5 s); `clipMusicRecords` holds clips to them.
- Effects: an audio track of role `sfx`, placed by `at`, lowered 6 dB under speech unless `lead`
  (`SFX_DUCK_DB`); its file has a record `<file>.sfx.json` (`writeEffectRecord`, `effectRecorded`). The catalogue
  (`assets/video/sfx/catalogue.json`, `src/video/sfx/catalogue.ts`) is fetched through a cache every project shares,
  held to its sha256 (`sfx/cache.ts`, `popost video sfx list|get`); a material names a sound by `effect`, the build
  fills in its file and render, preview and draft export fetch it (`sfx/project.ts`, `BuildOptions.fetchEffects`);
  `sfx/levels.ts` holds effects to the speech (covering words, louder than the voice, more than ten in ten seconds);
  `sfx/place.ts` (`popost video sfx place`) places them from the scenes' cues, unmarked transitions and caption reveals;
  `sfx/extract.ts` cuts candidates out of a reference for the user's own re-make (receipts, never uploaded: cloud save
  refuses them) and `sfx/library.ts` keeps the ones the user wants again on the machine.
- One voice for clips and narration: the first clip of a speaker sets their voice (`generate/voice-clips.ts`); a
  catalog voice conditions AI clips only when the user named it (`chosenByUser` in `voice/profile.ts`, `voice use
  --asked`); the narration of a mixed video speaks with the clips' voice, `"voice": "speaker:<id>"` resolved and held
  by `voice/narration.ts` (template fill, retarget), made by `voice/narrator.ts` (`popost video voice narrator`: a
  clone of the clips' speech or of the upload, else a recorded fallback).
- One voice per character: `voice/sample.ts` (`popost video voice sample`). Did a clip say its lines:
  `sound/speech-check.ts` (`popost video speech-check`; a clip is tried again after a failure that passes by itself,
  `passesBy` in `speech/hosted.ts`, and never paid twice); its measured spans go to the mix (`media/footage.ts`, with
  their basis: measured, asked slots or the whole clip) and its lines' times to the captions (`heardShifts` in
  `template/speech-rules.ts`). Speaking clips join by hard cuts (`speakingCuts`), and no cut or jump of the source takes
  speech away (`nativeSpeechSplices`, an error unless no time is known). The final render waits for measured speech
  (`sound/speech-gate.ts`; `render --draft` is marked in `render/record.ts` and never delivered).

## 5. The evaluation loop

The loop exists so that a change is kept because a number moved, not because it looked better. `popost video` is the
Skill's command line; from the repository run it as `npx vite-node skills/popost/src/cli.ts video …` (or build it with
`npm run build:skill` and run `node skills/popost/dist/cli.js video …`). `eval` runs only inside a checkout.

| Run | Command | Answers |
|---|---|---|
| Round trip | `popost video eval roundtrip --seeds 1-20` | How well does the measurement read what the renderer drew? Truth = the project |
| Floor | `popost video eval floor <video> …` | How far does measurement alone get on a real reference, with no model? |
| Floor on the real set | `popost video eval floor --set dev` | The same over the development cases of the set in `POPOST_VIDEO_DATA`; `--set heldout` prints means only |
| Preview | `popost video preview <project-dir> --reference <video>` | What does the project show at each frame, and how does it line up with the measurements? Read-only |

Rules (design section 13.6):

1. One hypothesis, one change, one ledger line. Give the hypothesis with `--note "…"`. Failed experiments are
   recorded too.
2. Run the baseline three times first; its spread is the noise band. A change counts only beyond the band.
3. Accept a change when the development set improves beyond noise, the held-out set does not fall, and time and cost
   stay inside their limits.
4. **Protected paths**: `src/score/`, the datasets, and these rules. A change to them is never part of an iteration.
   It is its own commit, reviewed by a person, and it resets the baseline.
5. Label every failed case from the fixed list (read wrongly, mapped to the wrong preset, layout, timing, material,
   render) and work on the largest group.
6. Paid generation is off in the loop unless a run was given a spending limit.

Where things go:

- The ledger, `video/eval/ledger.jsonl` of the evaluation repository: one line per run with the hypothesis, the commit,
  the data, the scores, the decision. Lines are appended, never edited. `popost video eval` writes the file
  `POPOST_VIDEO_LEDGER` names, or else `docs/video/eval/ledger.jsonl` of the checkout, which git ignores.
- `.popost/video/` under the directory the command runs in (not in git): renders, measurements, per-case files, a
  voice's measured pace. Override with `POPOST_VIDEO_WORK`.
- Reference videos of the real set are never committed, and their file names do not go into the ledger. The set
  lives outside the repository; `POPOST_VIDEO_DATA` points to it (`cases.json`, `split.json`; see `src/eval/dataset.ts`).
  The split is fixed; nobody tunes on a held-out case.
- Measurement files next to a project have fixed names, which the preview looks for: `measure.json` or
  `replica.measure.json` for the render, `reference.measure.json` or `truth.json` for the reference.

## 6. How to add things

| Adding | Touch | Then |
|---|---|---|
| A transition kind | `TRANSITION_KINDS` in `types.ts`; `src/presets/transition.ts` and its defaults (if it changes one picture and has an amount: `ONE_SIDED_TRANSITIONS` and its one-sided look in `EFFECTS`); a fit in `src/measure`; the confusion table in `src/score`; `src/synth/generate.ts` | Preset test (`make-presets`, and `make-transition-sides` for a one-sided kind), determinism test, round trip with the new kind; record recall and kind accuracy |
| A motion preset | `MOTION_PRESETS`; `src/presets/motion.ts`; the `how` mapping in `src/synth/truth.ts` and `src/draft/build.ts` | The same |
| A loop preset | `LOOP_PRESETS` in `types.ts`; `loopState`, `LOOP_DEFAULTS` and `LOOP_AMOUNT_RANGE` in `src/presets/loop.ts` (the identity at j = 0, so it starts without a jump) | A state test and a determinism frame in `tests/make-loop.test.ts` |
| A look of items (like rotate, border, shadow) | `ItemLook` in `types.ts` and its resolved field on `ResolvedItem`; `itemCommon` in `src/project/schema.ts` (and the `KeyTable` of `issues.ts`); `lookOf` in `src/timeline/items.ts`; static CSS in `src/page/dom.ts`, or per frame through `itemStateAt` in `src/timeline/frame.ts` | A render test that decodes a frame and checks what is visible |
| A measurement | A pure function on decoded thumbnails in `src/measure`; a field in `Measure` | A synthetic test with truth; an entry in `src/measure/README.md` with its accuracy |
| A score dimension | `DIMENSIONS`; `src/score` (a protected path) | The validation tests of design section 13.2: self, re-encode, graded damage, unrelated |
| A track type | `types.ts`; schema, its `KeyTable` entry and a `src/project/check-*.ts`; `src/timeline/items.ts` (a track may expand into several items, as a caption track does); the runtime; the draft builder if it can be measured | Schema, timeline and render tests |
| A scene library, an effect, a catalogue entry | A library: `src/scene/library.ts` (`LIBRARIES`: an npm package's file or a file of the Skill). An effect of the motion helper: `assets/video/motion.js` (a function of the time that calls `declare(...)` for its sound cues and measures only inside `whenShown`). An example scene: one HTML file in `assets/video/examples/` with a `popost-params` block (`about`, `class`, `seconds`, `params`, `values`), then `node skills/popost/tools/video/port-hyperframes.mjs --catalogue-only` rewrites `catalogue.json` and `references/video-effects.md`. Ported entries (`examples/hf/`) are never edited by hand: change the tool (general rewrites in `tools/video/hyperframes-rules.mjs`, with `hyperframes-scripts.mjs` and `hyperframes-page-scripts.mjs`, fixes of one item in `tools/video/hyperframes-patches.mjs`; the WebGPU shader blocks come from `tools/video/hyperframes-shaders.json`, written by `tools/video/capture-hyperframes-shaders.mjs` with naga) and run it against a HyperFrames checkout, then `tools/video/verify-examples.ts` and `tools/video/check-cues.ts` (every sound cue on the frame where its picture changes; measured cues it proposes go in `tools/video/hyperframes-cues.json`, which the port writes into the scenes) | `tests/video/motion-helper.test.ts`, `tests/video/scene-catalogue.test.ts` (lint and parameters of every entry, determinism of a sample); the rule in `references/video-motion.md` when the effect adds one |

## 7. Git

- Branch `refact_main` (package baseline `4.6.35`). Commit in small steps that pass the type check, eslint and the video
  tests; CI also checks `.node-version` (Node `>=22.13.0`), `skill-node20` (Node `20.19`), and `SOURCE-MANIFEST.sha256`.
- Commit messages follow the repository: `feat(video): …`, `fix(video): …`, `test(video): …`, `docs(video): …`, in
  English, saying what changed and why.
- At a milestone, say in the commit message what works with its numbers, what does not, what is next.
- Before committing, `git diff --cached --numstat | awk '$1 == "-"'` must print nothing (no binary files).
- A change under `skills/popost/` also regenerates `skills/popost/SOURCE-MANIFEST.sha256` (see `AGENTS.md`).

Interactive Studio previews decode compatible source video in the browser, including paused seeks, without extracting a PNG for
all source frames before opening. `buildPage({ nativeFootage: true })` and the compiled page's matching flag are preview
only. Exports keep the default extracted-frame path so their frame selection and pixels remain deterministic.
