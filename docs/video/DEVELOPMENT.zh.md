# 视频引擎：开发规范

写给所有要改视频引擎的人和 Agent：引擎在 `skills/popost/src/video/`（下文写作 `src/`），测试在 `skills/popost/tests/video/`（下文写作 `tests/`）。英文版：`DEVELOPMENT.md`（已与本文件同步）。
进度记录、真实数据集和台账由维护者放在本仓库之外；评测代码位于 `skills/popost/src/video/eval/`。

## 1. 这个包是什么

它是视频复刻和模板生成视频背后的引擎，分成两半，加一个把两半连起来的循环：

| 部分 | 做什么 | 目录 |
|---|---|---|
| 制作 | `video.json` -> 检查过的工程 -> 解析后的时间轴 -> 一个能显示任意一帧的 HTML 页面 -> MP4 | `src/project` `src/timeline` `src/presets` `src/page` `src/compile` `src/render` |
| 读取 | 任意视频文件 -> 一份测量结果（切点、转场、运镜、动效事件、颜色）-> 和另一份测量结果比出分数 | `src/media` `src/measure` `src/score` |
| 循环 | 带真值的随机工程、不用模型的草稿、评测运行及其台账 | `src/synth` `src/draft` `src/eval` |

它需要 ffmpeg 和 Chromium（读 `video.json` 还用到 zod）。它属于 popost Skill：命令是 `popost video …`（`src/commands/`，含 `popost video draft targets | export` 经由 `src/video/draft/` 检测并导出剪映专业版 / CapCut 原生桌面草稿），Agent 按 `skills/popost/references/video.md` 使用它。当前已合入 `refact_main` 分支（包基线 `4.6.35`），还没有进入已发布的 `popost` 版本。

## 2. 约定

`src/types.ts` 是两半之间的约定：工程、解析后的时间轴、测量结果、分数。它的文件头规定了帧的约定。改任何东西之前先记住这五条：

1. 所有时间都是**整数帧**。只有比较两条帧率不同的视频时才出现秒。
2. 所有位置都是**画布的比例**（`[x, y, width, height]`，原点在左上角）。
3. 第 k 段从 S_k 开始，S_k 是它之前各段长度之和。**转场不改变视频的长度。** F 帧的转场在第 a 到 a+F-1 帧上混合两个画面，a = S_k - floor(F / 2)。
4. 测得的边界是 `{ start, end, frame }`：最后一个纯旧画面的帧、第一个纯新画面的帧、新镜头接管的位置。硬切是 `{ frame - 1, frame, frame }`。
5. 说出来的内容按**字词而不是帧**定位。字词文件给出一个音频素材的 token（与 `src/align` 写出的相同），帧数从文件开头算起；短语锚点把元素放在它那个短语的 token 上，所以措辞、配音或语言变了，它跟着字词一起移动。凡是属于所说内容的东西，都锚定到短语上。

改 `types.ts` 就是同时改两半。要在一次提交里连同两边的代码和测试一起改，并在提交说明里写明。

## 3. 代码规则

- **页面运行时是帧号的纯函数。** `applyFrame(n)` 只根据 `n` 设置所有样式：没有定时器，没有 `requestAnimationFrame`，没有 CSS transition 或 animation，不保留上一次调用的状态，没有不带种子的随机数。跳转到某一帧和播放到同一帧，结果必须逐字节相同。导出能并行、预览和导出能共用一个页面，靠的就是这一点。需要加载的图片（视频素材的帧）在 `applyFrame(n)` 之后、截取这一帧或报告它已显示之前，用 `settle()` 等待；`settle()` 只等待，从不改变显示的内容。
- **预设是数据加纯函数**，放在 `src/presets`。同一批函数既在 Node 里跑（测试、真值），也在页面里跑。预设从不碰 DOM。
- **测量是确定的。** 同一个文件得到同一份 `Measure`，序列化成 JSON 后逐字节相同。
- **没有"兜底类型"。** 没有任何转场模型拟合得上时，测量返回最可能的猜测并给低置信度，不默认成"叠化"。低置信度是信息，悄悄给一个默认值不是。
- **改编其他项目的代码**，只在许可证允许时进行，并在 `NOTICE` 和每个改编文件的开头写明项目、版权和许可证。
- **不加新依赖**，除非提交说明里写了理由；如果它会进入构建产物，还要在 `NOTICE` 里加一行。不允许：Remotion（许可证原因），以及在这个包里做任何模型推理。GSAP 只作为不打包的 npm 依赖使用：`popost video scene library` 把它未经修改的文件复制进工程，`NOTICE` 写明它的许可证。
- 代码、测试、样例和日志里**不出现密钥、供应商名字和私有地址**。外部服务通过接口访问，接口的实现放在服务端。
- **Runtime**：`src/` 下的代码不导入 `node:fs`、`node:child_process`、`node:http`、`node:net`、`node:os`，也不读 `process`；读写文件、运行程序、打开浏览器或读环境变量的函数，第一个参数是 `Runtime`（`skills/popost/src/runtime.ts`）。`FileSystem` 另提供可选的 `lstat?`（不跟随末级符号链接，用于识别悬空符号链接）和 `readRange?`（按偏移读取片段，避免整文件载入），经由 `src/core/util.ts` 的 `canonicalPath` 与 `readRangeOrSlice` 调用。ESLint 会检查导入规则。命令只打印一份 JSON；可预期的失败是 `{ "ok": false, "error" }`，退出码 2。
- **Skill 的 TypeScript**：本地导入不写扩展名；不用 enum、namespace 和构造函数参数属性；只导入类型时用 `import type`。
- **风格**：严格类型，不用 `any`；用 `const` 箭头函数；文件最多约 400 行，函数约 50 行以内，嵌套最多 4 层。注释只写代码表达不了的东西：单位、约定、某个阈值为什么是这个值。
- **错误信息**要写明位置、允许的取值和一个修法（`Problem` 类型）。它们是写给弱模型看的，弱模型会读了再试。

### CPU 预算

引擎里没有任何地方去问机器有多少个处理器。在共享主机上，或在有 CPU 配额限制的容器里，这个数是宿主机的，按它决定的
工作量会超出进程真正能用的处理器（一个文字识别库就是这样定线程数，两次把机器卡死）。改为由一个数，预算，来决定：

- **从哪里来**：设了 `POPOST_CPUS` 且是不小于 1 的整数时用它；否则取进程的处理器亲和性和它所在控制组的 CPU 配额
  （cgroup v2 `cpu.max`，v1 `cpu.cfs_quota_us` / `cpu.cfs_period_us`，本组及其所有上级组）中较小的一个，向上取整，
  至少为 1。规则在 `src/cpu-budget.ts`；`src/node-runtime.ts` 读一次这些文件，把预算报告为
  `LocalPrograms.parallelism`；引擎代码通过 `cpuBudgetOf(rt)`（`src/video/host.ts`）取用。Node 的
  `availableParallelism()` 只算亲和性；Node 24（libuv 1.52）也会套用 cgroup v2 配额，但向下取整（1.5 个处理器得 1）；
  Node 双矩阵：根仓库 `package.json` 要求 **Node `>=22.13.0`**（`@popost/workbench` 需要 `node:sqlite` 与 `--experimental-strip-types`），独立发版包 `skills/popost/package.json` 保持兼容 **Node `^20.19.0 || >=22.12.0`**（CI 的 `skill-node20` 任务在 Node `20.19` 上验证核心子集）。因 Node 20/22 下的 cgroup 配额读取与取整行为仍需自行保障，运行时统一使用 `src/cpu-budget.ts`。`popost video doctor` 输出 `cpus: { budget, from }`。
- **由它决定的**：每个 ffmpeg 的 `-threads`（每个输入和输出）和 `-filter_threads` / `-filter_complex_threads`，都由
  `media/ffmpeg.ts` 的 `withThreads` 给出，ffmpeg 只从这一处启动。渲染时每四个处理器开一个 Chrome 页面（八个以下
  只开一个），最多四个，每个页面的 `--num-raster-threads` 也取自预算（1 到 4，Chrome 的范围；`src/render/browser.ts` 的
  `chromiumArgs`）。工具拿到 `POPOST_TOOL_THREADS`，等于预算但最多为四，用户自己设了就用用户的；
  `POPOST_OCR_JOBS` 份数乘以线程数不超过预算。describe 的三个部分和 readback 的两个部分，预算有四个处理器起并行，
  不到四个就依次运行（两种方式结果逐字节相同）；在别处识别的转写（`Transcriber.remote`，即 popost.ai 的）和
  describe 的声音分析不占处理器，任何预算下都立即开始，和本机的部分同时进行。成批的 ffmpeg（draft 的图片、synth 的图片、素材探测、测量的两次解码）
  每两个处理器跑一个（`heavyJobs`、`mapLimit`）。
- **优先级**：在 Linux 和 macOS 上，ffmpeg 和工具通过 `nice -n 10` 启动（在 Linux 上，事后降低一个正在运行的进程
  只影响它的第一个线程）；在 Windows 上降为 BELOW_NORMAL（`os.setPriority`）。Chrome 由 Playwright 以 CLI 的
  优先级启动，所以消费它画面的编码器（render、capture）保持同一优先级：把编码器降到 Chrome 之下时，单处理器渲染
  showcase 用了 218 秒，而不是 50 秒。
- **新增的重活**从 `cpuBudgetOf(rt)` 取线程数或并行数，并有一个测试在预算为 1 时跑它。

2026-11-21 在一台 16 处理器的 arm64 机器上测量，每次运行都绑定到与预算相同数量的处理器：对一段合成的 30 秒
960x720 视频（十行字幕和一个音调）做 describe，带 RapidOCR 文字识别和 faster-whisper 转写（`--language zh`）；
渲染 `references/video-examples/showcase`（1080x1920，330 帧）。内存：最大的单个进程，以及整个进程树含文件缓存的
峰值（cgroup `memory.peak`）。

| 预算 | describe | render |
|---|---|---|
| 1（`POPOST_CPUS=1`，1 个处理器） | 52.7 秒，96% CPU；656 MB，进程树 1.17 GB | 49.6 秒，每秒 6.7 帧，1 个页面；468 MB，进程树 875 MB |
| 2 | 37.1 秒，167%；654 MB，进程树 1.14 GB | 24.3 秒，每秒 13.8 帧，1 个页面；527 MB，进程树 885 MB |
| 4 | 27.1 秒，313%；651 MB，进程树 918 MB | 15.0 秒，每秒 22.4 帧，1 个页面；578 MB，进程树 941 MB |
| 配额给出的 1（`CPUQuota=100%`，8 个处理器） | 54.7 秒，96%；654 MB，进程树 1.17 GB | 74.7 秒，每秒 4.4 帧，1 个页面；484 MB，进程树 876 MB |

一个处理器时，describe 约是四个处理器时的两倍时间，渲染约是三倍；每种预算下 2 GB 内存都够。describe 的输出在每种
预算下逐字节相同，也和不设预算时相同。

在配额下，引擎自己只用一个处理器的量（doctor：`cgroup v2 cpu.max: 1 processor`），但有两样不按预算定：Chrome 自己的
线程池（它的一个进程里最多 29 个线程，按机器的处理器数定）和 ffmpeg 7 每个阶段的线程（一次运行约 10 个；`-threads`
只决定编解码器的线程）。它们分散在进程可用的 8 个处理器上，被配额节流：这次渲染 Chrome 用了 33 秒 CPU，绑定一个
处理器时是 22.5 秒。没有别的程序在跑时，配额下渲染用了 75 到 78 秒；旁边跑着一个小的采样循环时，四次都是 55 秒
（可能是空闲的虚拟处理器被唤醒得更快）。`--num-raster-threads` 取自预算（现在默认如此）后，Chrome 用 28.6 秒 CPU，渲染单独跑 61 秒，旁边有采样循环时
49.6 秒；绑定一个处理器时不变（51 秒）。

### 缓存的寿命

凡是能重新生成的东西，都必须有上限：工程里的帧缓存曾在一台机器上涨到 46 GB。规则在 `src/cache/`：

- `.cache/video/<key>/`（`compile/footage.ts` 抽出的素材帧，以及 `"resample": "interpolate"` 的用法插帧生成的序列，按素材、in、speed 和画布帧率各一个目录）：每个目录有一个标记 `.used`（来自哪个素材文件、上次被构建使用的时间，时间写在内容里，不依赖文件系统的日期）。每次构建结束时（`sweepFrames`）删掉工程已不再有的素材的目录、一天没人用的目录，超过上限（2 GB，`POPOST_VIDEO_CACHE_MAX_MB`）时按最久未用删掉这次构建不显示的目录；当前时间轴需要的帧自己就超过上限时保留，并给出一条 `warning`。整段渲染写出 MP4 后删掉它抽出的帧（`renderVideo` 的 `framesFreedBytes`）。
- 谁正在显示帧：预览服务和每个渲染页面在 `.cache/video/.holds/` 里各有一个文件（`cache/holds.ts`），列出自己显示的目录，每 30 秒重写一次，2 分钟没重写就视为进程已被杀掉。别的进程不删这些目录，也不删在自己开始之后被别人用过的目录、经过符号链接的目录、名字或内容不是我们写的目录。
- `.cache/render-chunks/<set>/`：一次渲染只保留它用到的镜头（`render/chunked.ts` 的 `prune`）；一天没被渲染用过的整组由 `ageProjectCaches` 删除，每个带工程目录的命令结束时都会运行它（`commands/shared.ts`）。
- `popost video clean` 和 `popost video doctor` 的 `cache` 在 `cache/project.ts`；`.studio/drafts/` 只由 `clean` 删除。
- 新加一种缓存时，在同一次提交里写明它的上限，并加进 `cache/project.ts` 文件头的清单和 `references/video-tools.md` 的表。

## 4. 测试

- 测试文件按部分命名：`tests/make-*.test.ts`、`tests/read-*.test.ts`、`tests/loop-*.test.ts`。
- 测试的 runtime 来自 `createDiskRuntime()`；需要 ffmpeg 或 Chrome 的测试，在缺少它们时自己跳过（`hasFfmpeg(rt)`；Chrome 通过 `POPOST_CHROME` / `PLAYWRIGHT_CHROMIUM` 或常见路径查找）。
- **git 里不放二进制文件。** 测试用的媒体在测试时生成（ffmpeg 的 lavfi 源、我们自己的渲染器），放在临时目录，用完删除。
- 又小又短：画布 180x320 左右，片段 1 到 4 秒。
- 准确率测试断言的是代码实际达到的阈值，并把表格打印出来，这样一次运行就能看到数字。
- 不为了通过而削弱失败的测试。要么改代码，要么把测试标成 `it.fails` / `it.skip` 并写明原因，同时在提交说明里写明。

命令，在仓库根目录执行：

```bash
npx tsc -p skills/popost/tsconfig.json                     # 整个 Skill 的类型检查
(cd skills/popost && npx vitest run --config vitest.config.ts tests/video --maxWorkers=2) # 视频部分的测试
(cd skills/popost && npx vitest run --config vitest.config.ts tests/video/loop-plan.test.ts) # 只跑一个文件
npx eslint skills/popost/src/video skills/popost/tests/video --max-warnings 0
npm run check:video -w popost                             # 页面包与源码一致（build:video 重新生成）
npx vite-node skills/popost/src/cli.ts video --help  # 从源码运行 popost video
```

- 在 `skills/popost` 里带上 `--config vitest.config.ts` 运行 vitest（`npm run test:skill` 跑 Skill 的全部测试）。不带配置时超时只有 5 秒，机器忙的时候所有要启动 Chrome 的测试都会失败。
- 能不能提交，看检查命令的**退出码**。不要在同一条会提交的命令里把检查接到 `tail` 或 `grep` 后面：管道会把失败盖住。（第一晚就有两次这样把失败的测试提交了上去。）
- 引擎、测试和本机读取器都把临时文件写在 `TMPDIR` 下。如果 `/tmp` 是很小的内存盘（有的机器上只有 2 GB），把它指到磁盘上的目录：`export TMPDIR=<仓库>/.video-work/tmp`。

机器和别的工作共用时，重任务一次只跑一个，并降低优先级，例如
`flock <锁文件> nice -n 10 npm run test:skill`。

连接 popost.ai 账户（`popost auth login`）后，配音和转写默认在平台上完成，音乐计划里有生成的背景音乐时也在平台上生成（`popost video music`，`src/video/music/`），像图片一样按积分计费：付费命令先报价，没有 `--confirm --max-credits N`（这条视频唯一预算的剩余额度）就以退出码 3 停下、不扣费，完成后输出 `chargedCredits`；不在已同意清单里的生成视频片段要 `--approve-unplanned <key>`（`production/approved-clips.json`）。片段、图片和音乐都可以不等结果发出（`--no-wait`；`materials` 总是这样发）：命令以退出码 4 返回 `pending`，之后再运行同一条命令取回文件，不会重复扣费（`src/video/generate/cloud.ts`、`cloud-image.ts`；图片走生图任务接口，`src/providers/popost-async.ts`）。在工程里发出的每个 Open API 请求都带上工程的任务（`x-popost-task`、`x-popost-task-title`、`x-popost-agent-session`；`src/providers/task.ts`），`popost usage --dir P` 读出平台记在它名下的费用（`--title TEXT` 先给任务起名）。环境变量，全部可选：`POPOST_FFMPEG`、`POPOST_CHROME`、`PLAYWRIGHT_CHROMIUM`、`POPOST_HOME`（覆盖 `~/.popost` 凭证与本机缓存目录）；`POPOST_OCR_CMD`、`POPOST_ASR_CMD`、`POPOST_TTS_CMD`、`POPOST_TTS_MODEL`（本机读取器和自己的合成器，见 `tools/`；设置后，转写器和合成器优先于账户）；`POPOST_LLM_URL`、`POPOST_LLM_KEY`、`POPOST_LLM_MODEL`、`POPOST_LLM_JSON`（模型环节用的模型，见 `src/plan/model.ts`；密钥不写进任何文件、日志或测试）；`POPOST_RENDER_PAGES`、`POPOST_VIDEO_CACHE`（设 `off` 关闭缓存）、`POPOST_VIDEO_CACHE_MAX_MB`；`POPOST_VIDEO_DATA`、`POPOST_VIDEO_WORK`、`POPOST_VIDEO_LEDGER`。使用本地单机工作台 `@popost/workbench` 时，还会涉及 `POPOST_AUDIO_PYTHON`、`POPOST_AUDIO_SEP_CMD`、`POPOST_VISION_PYTHON`、`POPOST_VISION_MODEL`（见 `packages/workbench/README.md`）。

账号级云端同步与付费导出门禁（2026-12-02 起）：连接 popost.ai 账号后，Skill 与 Studio 读取公开接口 `GET /me` 的 `cloudSync.enabled`（旧服务端无该字段时视为开启；每个服务最多 30 秒读一次）。关闭时同步模式为 `paused`，`POST /projects/sync` 会返回 `CLOUD_SYNC_OFF`（409）；传 `--cloud off` 可关闭整套云端同步与 `/me` 请求。本地付费导出项（图文画布 1× 以上 / SVG / PSD / PDF 与视频 Studio 的 `2K` / `4K`）只读 `GET /me` 的 `plan.premiumExport`（旧服务端无该字段时，档位不是 `free` 即包含），本机状态在 `skills/popost/src/cloud/entitlement.ts`（`GET /api/export-options`、`POST /api/open-pricing`），前端共用状态机 `PaidGate` 在 `skills/popost/src/cloud/paid-gate.ts`。

语音和声音跟着参考视频走，没人要求的东西一律拒绝（报错并给出修正办法）：

- `describe` 写出 `speech.json`（`src/video/describe/speech-kind.ts`）：参考视频里语音的类型。程序能判定 `none`、`unknown`（跳过、失败、没有转写工具，各自如实说明）和 `fragments`（`FRAGMENT_SHARE`、`FRAGMENT_SYLLABLES`）；旁白（narration）、出镜说话（on-camera）、演唱（sung）要看画面按短语区间确认（`popost video speech-kind show|confirm`）。`template save` 保存这些类型；演唱和零碎词不成为 beat，出镜说话的 beat 是对白 beat。
- 只有参考视频有旁白，或用户亲口要求（`--voice-asked`，记在工程里），才配旁白：`src/video/template/speech-rules.ts`。fill 的 `"sound"` 以及由参考视频生成的工程里每条音轨，都必须有来源记录：`src/video/music/provenance.ts`、`src/video/project/check-sound.ts`。
- 生成片段里出镜说话的人：`speech.lines` 写明语言和每句对应的 beat，时间由程序从模板取，并由程序把对白段写进提示词（`src/video/generate/dialogue.ts`）。
- 一个片段跨填充的几个镜头：`"in": "continue"` 从上一镜停下的地方接着放，按片段自己的帧率、在任何重排之后计算（`src/video/retarget/runs.ts` 的 `sourceStarts`）。有台词的片段要完整地被听到：播放并发声它的那几个镜头至少持续到最后一个字说完（用 `speech-check` 实测的时间，没有就用请求的时段；由 `src/video/retarget/clips.ts` 读取），不够长时在配音重排之上再用一个映射把它们拉长（`speechHolds`、`stretchMap`）；切点落在字中间、有字听不到或被放两遍的填充会被拒绝。
- 时长跟着台词和参考视频走，付费前先算：说话片段的 `seconds` 不能比台词需要的多（`src/video/generate/speech-budget.ts`：每种语言一个默认语速，本工程里同一说话人已测得的语速会替换它，`speech-pace.ts`；用户要求慢速时写 `speech.pace` 和 `paceAsked`）；说话片段合计不能比参考视频给这些台词的时间多 10% 以上（`generate/reference-budget.ts`）；成片比参考视频长或短 10% 以上是错误（`project/check-length.ts`，`check`、`preflight`、`render`）。只有用户亲口要求的时长能改变这个标准（`--length-seconds` 加 `--length-asked`，`project/length-asked.ts`），时间映射表不能。提示词和参考读取里的两类提醒（图层式移动应合成而不是生成、片段里不要画进窗口和字幕）在 `generate/prompt-advice.ts`，只是警告。
- 同一个人连续说话的几个镜头只拍一条（`src/video/generate/takes.ts`，`popost video takes`）：清单里同一说话人、同一 cast、同一 sitting、beat 相连且参考视频中间停顿不超过 1 秒的说话片段合成一个请求，超过模型最长时长（`GET /videos/models` 的 `seconds`，读不到时用 `--max-seconds`）就在句子之间切开，优先切在参考视频的停顿或切点，从不切在一句台词里；从镜头中间开始的那一段写 `speech.start: "line"`（`dialogue.ts` 的 `clipZero`）。已生成或已同意的片段、带 `ownTake` 的片段不动，没有变化时返回原清单。`materials` 在读到模型上限时拒绝仍然分开下单的清单（`takeProblems`）。填充时同一条在相邻镜头的窗口里接着放：轨道写 `continues: true`（填充项写 `"in": "continue"` 或由 `retarget/speech-lengths.ts` 自动写），`timeline/follow.ts` 从上一段停下的源帧开始，不跳帧也不重复；`"show": false` 的填充项只出声不出画。
- 混音按已知时间分层，不做电平检测（`src/video/timeline/mix.ts`）：`resolve` 给需要避让语音的声音一个 `duck`（区间、分贝、过渡），渲染时写成 ffmpeg 的 volume 表达式（`render/encode.ts` 的 `duckFilter`），Studio 逐帧应用，草稿导出则直接烘进音频文件。

用户的商品（带货视频里商品必须和用户给的图是同一件）：

- 商品卡 `production/product.json`（`src/video/product/sheet.ts`）：用户给的全部商品图（原样复制，记 sha256）和每条事实
  （是什么、印字、形状、尺寸、相对手的大小、颜色、材质、部件、用法、数量、不变项），每条写明来源：`user`（带用户原话）、
  `picture`、`usage`。后两种是推断，`confirmLine` 生成给用户确认的一行，确认用 `inferredHash` 绑定到这些事实。
  `productBlock` 只由商品卡生成，同一张卡在每个片段里得到逐字节相同的文字。
- 素材请求（`src/video/product/requests.ts`）：有商品卡的工程里每个请求都要写 `"products"`；`withProducts` 把该商品的
  全部原图加进参考图、把商品块加进提示词，并在片段旁写回执 `<clip>.product.json`。`productRequestProblems`
  在 `materials --check` 和每次运行前检查：没声明、模型不收参考图或收的张数少于商品图、首帧不是真商品图、商品卡有错、
  付费前推断项未确认。参考图的优先级：商品图、角色身份图、请求自带的图、锚定帧；放不下时只有锚定帧会被去掉并说明，
  其他情况报错，从不悄悄丢图。模型上限来自 `GET /videos/models`（`commands/product.ts` 的 `referenceLimits`），
  只在清单里有商品时读取。
- 商品检查（`src/video/product/review.ts`，`popost video product sheet|review|check --deliver`）：把用户的图和片段
  （或成片）开头、中间、结尾的帧拼在一张图上，结论绑定到被看的那份文件的字节（`production/product-review.json`）。
  只有 `passed` 能交付；`unseen`（看不了图的 Agent）不算通过，只有用户本人的结论才算。程序不判断像不像，这一步靠看。

视频声音的五条规则（R1 到 R5）写在 `skills/popost/references/video-sound.md`；各自落在哪里：

- R1，任一时刻只有一个主导人声：`timeline/mix.ts` 和 `resolve.ts` 的分层；`project/check-sound.ts` 的 `speechOverlap`。
- R2 和 R5，任一时刻只有一个音乐来源，并跟着参考视频的解读走：音乐计划 `music-plan.json`，从 `sound.json` 或模板提出
  （`src/video/music/plan.ts`、`commands/music-plan.ts`）；`musicOverlap` 拒绝两段音乐同时出现。生成音乐从不主动提出：
  计划、报价和下单都要有用户自己的要求（`departure`、`requestedMusic`、`MusicNotAsked`），请求带 `userRequested`，
  有了这个要求，AI 片段下面也可以铺这段音乐（`requestedSound`）。下单前用户还要对这个价格说过同意（`--agreed`，
  `commands/credits.ts` 的 `agreedWallet`），视频的总预算不算数。`music separate`（`music/separate.ts`）同样有这两道门槛：
  popost.ai 把已生成片段的声音拆开，除音乐外的部分配回原画面，写成新片段，沿用原片段的记录并去掉 `clipMusic`，
  背景音乐就能在它下面响。生成音乐需要账户；
  音乐报价返回 503 表示生成器关闭：不安排生成的背景音乐，只说明一次（`musicOffer`、`MusicUnavailable`）。`music make`
  从报价取档位和最长时长，超过时带着平台的 `maxSeconds` 拒绝，比视频长的音轨裁到视频长度并淡出（`fitTrack`）。多要
  4 秒不加价时（按整首计价的档位）就多要（`orderLength`，操作键仍按所要的长度）；回答给出文件实测的长度，比视频短时
  带 `short`。构建步骤和渲染在音乐比视频早结束 1 秒以上时警告（`project/check-sound.ts` 的 `musicEnding`，长度取自
  回执），音乐计划记了 `silentEnd` 时不警告。音乐停顿（参考视频的音乐有意停一下）：听者听到音乐时，从测得的电平和静音
  里找出（`sound/breaks.ts`，`facts.musicBreaks`），有背景音乐的计划把它们记进 `music-plan.json`（`breaks`；
  `--breaks none` 记为 `breaksOff`），`template fill` 写成音乐轨的 `gaps`（`gapsOf`，重排时间时按重排的映射移动），
  解析进 `Duck.gaps`（`withGaps`：静音，之前 80 ms、之后 40 ms 的线性淡变，渲染每 64 个采样取一次增益），
  `musicBreakGaps` 按计划检查。有语音时（听者听到语音，或确认的语音类型不是 none：`factsUnderSpeech`，describe、
  保存模板、音乐计划和填充都会用）只有静音算停顿；电平的下陷记进 `dipsUnderSpeech`，计划里说明原因。
- R3，片段声音的模式：`sound/modes.ts`（`types.ts` 的 `SOUND_MODES`；请求里的 `"sound"`、时间线里的 `"soundMode"`、
  片段旁的回执 `<clip>.mode.json`，由 `media/footage.ts` 读取），每次 materials 由 `generate/clip-sound.ts` 应用。
  静音片段只在模型的 `audioOptional` 为 true 时请求 `generateAudio: false`（`generate/cloud.ts`），否则去掉音轨。
- R4，片段自带音乐：例外连同依据和原话记在 `music-plan.json`；在这种片段和 exhibit 片段下背景音乐完全让开
  （`Duck.away`、`givingWay`：60 dB，0.5 s 过渡）；`clipMusicRecords` 按记录检查片段。
- 音效：角色为 `sfx` 的音轨，用 `at` 定位，有人说话时降 6 dB，`lead` 时不降（`SFX_DUCK_DB`）；文件旁有来源记录
  `<file>.sfx.json`（`writeEffectRecord`、`effectRecorded`）。音效目录（`assets/video/sfx/catalogue.json`、
  `src/video/sfx/catalogue.ts`）经由各工程共用的缓存获取，并按目录里的 sha256 校验（`sfx/cache.ts`、
  `popost video sfx list|get`）；素材用 `effect` 按 id 指定音效，构建时补上文件路径，渲染、预览和草稿导出时缺失就去获取
  （`sfx/project.ts`、`BuildOptions.fetchEffects`）；`sfx/levels.ts` 按人声检查音效（盖住说话、比人声响、十秒内超过十个）；
  `sfx/place.ts`（`popost video sfx place`）按场景的声音提示、没有提示的转场和字幕出现方式放置音效；
  `sfx/extract.ts` 从参考视频里切出候选音效，只供用户自己的同款使用（带回执，从不上传：云端保存会拒绝），
  `sfx/library.ts` 把用户想再用的音效保存在本机。
- 片段和旁白同一个声音：说话人的第一个片段确定他的声音（`generate/voice-clips.ts`）；目录里的声音只有用户点名时才用于
  AI 片段（`voice/profile.ts` 的 `chosenByUser`，`voice use --asked`）；混合视频的旁白用片段的声音，
  `"voice": "speaker:<id>"` 由 `voice/narration.ts` 解析和把关（template fill、retarget），由 `voice/narrator.ts`
  生成（`popost video voice narrator`：克隆片段里的语音或用户上传的声音，做不到时记录备用声音）。
- 每个角色一个声音：`voice/sample.ts`（`popost video voice sample`）。片段有没有说出台词：`sound/speech-check.ts`
  （`popost video speech-check`；遇到会自行恢复的失败（`speech/hosted.ts` 的 `passesBy`）自动重试该片段，不会重复付费）；
  测得的语音区间用于混音（`media/footage.ts`，并记下依据：实测、请求的时间段或整段片段），台词时间用于字幕
  （`template/speech-rules.ts` 的 `heardShifts`）。说话的片段之间用硬切（`speakingCuts`），剪切或源时间跳跃都不能
  吃掉语音（`nativeSpeechSplices`，除非时间完全未知，否则是错误）。最终渲染要等语音测完（`sound/speech-gate.ts`；
  `render --draft` 在 `render/record.ts` 里留标记，永不交付）。

## 5. 评测循环

有这个循环，是为了让一处改动因为数字变了才被留下，而不是因为看起来更好。

| 运行 | 命令 | 回答什么 |
|---|---|---|
| 往返测试 | `popost video eval roundtrip --seeds 1-20` | 测量能把渲染器画出来的东西读对多少？真值就是工程本身 |
| 下限 | `popost video eval floor <视频> …` | 在真实参考视频上，不用模型、只靠测量能走多远？ |
| 真实集上的下限 | `popost video eval floor --set dev` | 同上，跑 `POPOST_VIDEO_DATA` 所指数据集的开发部分；`--set heldout` 只打印平均值 |
| 预览 | `popost video preview <工程目录> --reference <视频>` | 工程在每一帧显示什么，和测量结果怎样对应？只读 |

规则（设计方案 13.6 节）：

1. 每轮一个假设、一处改动、一行台账。用 `--note "…"` 写明假设。失败的实验也要记录。
2. 先把基线跑三次，它的波动范围就是噪声带。改动只有超出噪声带才算数。
3. 接受条件：开发集的提升超出噪声，留出集不下降，耗时和成本不超限。
4. **受保护的路径**：`src/score/`、数据集和这些规则。对它们的改动不属于任何一轮迭代，要单独提交、由人来审，并且重置基线。
5. 每个失败案例都从固定清单里贴一个标签（读错、映射到错误的预设、版式、时间、素材、渲染），先处理最大的一类。
6. 循环里默认关闭付费生成，除非这次运行设了花费上限。

东西放在哪里：

- 台账是评测仓库的 `video/eval/ledger.jsonl`：每次运行一行，包含假设、提交号、数据、分数和决定。只追加，不修改。`popost video eval` 写入 `POPOST_VIDEO_LEDGER` 指定的文件；没有设置时写入检出目录里的 `docs/video/eval/ledger.jsonl`，git 会忽略它。
- 命令运行目录下的 `.popost/video/`（不在 git 里）：渲染结果、测量结果、每个案例的文件、测出的语速。可以用 `POPOST_VIDEO_WORK` 改位置。
- `popost video` 是 Skill 的命令行；在仓库里用 `npx vite-node skills/popost/src/cli.ts video …` 运行（或先 `npm run build:skill`，再 `node skills/popost/dist/cli.js video …`）。`eval` 只能在仓库的检出目录里运行。
- 真实集的参考视频从不提交，它们的文件名也不写进台账。数据集放在仓库之外，由 `POPOST_VIDEO_DATA` 指向（`cases.json`、`split.json`，见 `src/eval/dataset.ts`）。划分是固定的，谁也不在留出案例上调参。
- 工程旁边的测量文件用固定的名字，预览会按这些名字查找：渲染结果用 `measure.json` 或 `replica.measure.json`，参考视频用 `reference.measure.json` 或 `truth.json`。

## 6. 怎样添加东西

| 要加什么 | 改哪里 | 然后 |
|---|---|---|
| 一种转场 | `types.ts` 的 `TRANSITION_KINDS`；`src/presets/transition.ts` 及其默认值（如果它只改变一个画面并且有强度：`ONE_SIDED_TRANSITIONS` 和 `EFFECTS` 里它的单侧样子）；`src/measure` 里的一种拟合；`src/score` 里的混淆表；`src/synth/generate.ts` | 预设测试（`make-presets`，单侧的种类再加 `make-transition-sides`）、确定性测试、带新类型的往返测试；记录召回率和类型准确率 |
| 一个动效预设 | `MOTION_PRESETS`；`src/presets/motion.ts`；`src/synth/truth.ts` 和 `src/draft/build.ts` 里的 `how` 映射 | 同上 |
| 一个循环预设 | `types.ts` 的 `LOOP_PRESETS`；`src/presets/loop.ts` 里的 `loopState`、`LOOP_DEFAULTS` 和 `LOOP_AMOUNT_RANGE`（j = 0 时必须是恒等状态，这样开始时不跳） | 在 `tests/make-loop.test.ts` 里加一个状态测试和一个确定性帧 |
| 元素的一种外观（如旋转、描边框、阴影） | `types.ts` 的 `ItemLook` 和 `ResolvedItem` 上对应的字段；`src/project/schema.ts` 的 `itemCommon`（以及 `issues.ts` 的 `KeyTable`）；`src/timeline/items.ts` 的 `lookOf`；`src/page/dom.ts` 里的静态 CSS，或经由 `src/timeline/frame.ts` 的 `itemStateAt` 逐帧设置 | 一个解码画面、检查可见结果的渲染测试 |
| 一项测量 | `src/measure` 里一个作用于解码缩略图的纯函数；`Measure` 里的一个字段 | 带真值的合成测试；在 `src/measure/README.md` 里加一条并写明准确率 |
| 一个评分维度 | `DIMENSIONS`；`src/score`（受保护的路径） | 设计方案 13.2 节的验证测试：自比、重新编码、逐级损坏、无关视频 |
| 一种轨道类型 | `types.ts`；schema、它在 `KeyTable` 里的一项和一个 `src/project/check-*.ts`；`src/timeline/items.ts`（一条轨道可以展开成多个元素，字幕轨道就是这样）；运行时；如果能测量，还有草稿生成器 | schema、时间轴和渲染测试 |
| 场景用的库、一个效果、一条效果目录 | 库：`src/scene/library.ts` 的 `LIBRARIES`（npm 包里的文件或 Skill 自带的文件）。动效助手里的效果：`assets/video/motion.js`（时间的纯函数，用 `declare(...)` 声明它的音效提示点，只在 `whenShown` 里测量页面）。示例场景：`assets/video/examples/` 下的一个 HTML 文件，带 `popost-params` 块（`about`、`class`、`seconds`、`params`、`values`），然后运行 `node skills/popost/tools/video/port-hyperframes.mjs --catalogue-only` 重新生成 `catalogue.json` 和 `references/video-effects.md`。移植来的条目（`examples/hf/`）不手改：改工具（通用改写在 `tools/video/hyperframes-rules.mjs`（及 `hyperframes-scripts.mjs`、`hyperframes-page-scripts.mjs`），单个条目的修补在 `tools/video/hyperframes-patches.mjs`；WebGPU 着色器条目来自 `tools/video/hyperframes-shaders.json`，由 `tools/video/capture-hyperframes-shaders.mjs` 用 naga 生成），对着 HyperFrames 的检出重新运行，再跑 `tools/video/verify-examples.ts` 和 `tools/video/check-cues.ts`（每个音效提示点是否落在画面开始变化的那一帧；它建议的实测提示点放进 `tools/video/hyperframes-cues.json`，移植工具会把它们写进场景） | `tests/video/motion-helper.test.ts`、`tests/video/scene-catalogue.test.ts`（每个条目的 lint 和参数、抽样的确定性）；效果带来新规则时同步 `references/video-motion.md` |

## 7. Git

- 分支 `refact_main`（包基线 `4.6.35`）。小步提交，每步都要通过类型检查、eslint 和视频部分的测试；CI 同时检查 `.node-version`（Node `>=22.13.0`）与 `skill-node20`（Node `20.19`）双矩阵及 `SOURCE-MANIFEST.sha256`。
- 提交说明沿用仓库的写法：`feat(video): …`、`fix(video): …`、`test(video): …`、`docs(video): …`，用英文，写明改了什么、为什么改。
- 到里程碑时，在提交说明里写明：哪些能用以及对应的数字、哪些不能用、下一步做什么。
- 提交前，`git diff --cached --numstat | awk '$1 == "-"'` 必须没有输出（没有二进制文件）。
- 改了 `skills/popost/` 下的文件，要重新生成 `skills/popost/SOURCE-MANIFEST.sha256`（见 `AGENTS.md`）。
