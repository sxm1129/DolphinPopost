# Popost 视频工作台「多维一键复刻与混合编排」产品与技术架构方案（v2 · 交叉审计施工版）

- **修订日期**：2026-12-26
- **审查基线**：分支 `refact_main` @ `2f2b09e86bcb922470bef89b21217736e4631e5d`（工作区含未提交遗留测试 `packages/workbench/web/src/tests/wave4-confirm-dialog.test.ts` 与本地样例 `examples/`，本次审计严格只读，未修改任何代码或原稿）
- **原稿参照**：[replication-platform-plan-20261226-v1.md](./replication-platform-plan-20261226-v1.md)
- **适用范围**：开源单机本地工作台 `packages/workbench/`（BYOK，仅监听 `127.0.0.1`）及底层 `skills/popost/src/video/` 复刻/渲染引擎；严格不涉及 `popost-server` 账号、云端算力、计费与社区能力
- **文档状态**：`v2 终稿（已拍板）— 4 项 P0 / 5 项 P1 已融合，5 项 [待决策] 已全部锁定，可直接进入 Wave 0→3 施工`
- **证据边界**：本文全部文件路径、行号、路由、Schema 与模型预算均经 2026-12-26 实时源码穿透核验及只读 Git 校验确认；涉及目标 MaaS 网关对多图/音驱字段的支持度与可选本地 Demucs 环境的耗时表现标为待环境实测验证。

---

## 版本修订记录 (Changelog: v1 → v2)

| 编号 | 级别 | 修订点摘要 | 代码实证依据 |
|---|---|---|---|
| **C1** | **P0 修正** | 补齐 `muxLayers` 三项前置改造：透传每层 `portraitEdit` 与风险点、将 `384×216` 二值 `flags=neighbor` 升级为软羽化/2× 精细通道合成、并限定按 `<=15s` 分段合成 | `layer-edit.ts:105,144,163`、`instance-guard.ts:183-195,224`、`subject-mask.ts:3-4` |
| **C2** | **P0 修正** | 补齐 `edit-contract.ts` 多图与音驱契约改造：解除 `max_images: 1` 硬编码与仅查 `images[0]` 限制、新增多图本地预缩放、将 `reference_audios`/`generate_audio` 纳入 `editWireBody`/`editFingerprint`/`editGeneratorReqHash`、修正非人物目标的 `assessDirectEdit` 豁免 | `edit-contract.ts:40,73,90,106-122,246,253`、`gen.mjs:247,826,886` |
| **C3** | **P0 修正** | 修正硬字幕 LaMa 擦除执行策略（从笼统逐帧改为「ROI 裁剪 + 镜头关键帧 `<=24` 次 / `<=60s` 预算 + 仿射传播」），并明确尾帧 CTA 须在主片质检之后无损拼接，防破坏 `fidelity.ts` 切点/时长门槛 | `neural_plate.py:13-29,121`、`fidelity.ts:53-70` |
| **C4** | **P0 修正** | 新增 Wave 3「孤立 `<4s` 局部编辑镜头」上下文补齐再裁剪算法（解决 `validEditDuration` 4–15s 硬下限），并更正 v1 中误写的 HTTP 路由名（`/confirm`→`/produce`、`/approve`→`/quality/approve`）与补全 `VALID_UPLOAD_ROLES` 改造点 | `source-edit.ts:10-14`、`router.ts:158,2411,2802,2994` |
| **C5** | **P1 优化** | 补齐漏列的 2 处前端平行新建入口（`App.tsx` 空态欢迎页 + `SidebarJobs.tsx` `+ 新建` 下拉菜单），统一收口至共享 `SCENARIO_PRESETS` | `App.tsx:637,1015-1058`、`SidebarJobs.tsx:39,129-158` |
| **C6** | **P1 优化** | 精确锚定 Wave 0 两项 P2 修复点（`pipeline.ts:3333-3338` 预期无字幕提示降级 + `Step4Deliver.tsx`/`QualityReview.tsx` 去重参数 `hideFooterActions`） | `pipeline.ts:3333-3338`、`Step4Deliver.tsx:1213-1233`、`QualityReview.tsx:329-335` |
| **C7** | **P1 优化** | 高 ROI 复用：S08 直接消费 `skills/popost` 已生成的 `ref/text.json`（原生已含 `role: caption\|title\|label\|watermark\|in-picture` 与精确帧区间/坐标），替代自研 OCR 聚类器 | `skills/popost/src/video/text/types.ts:16-39`、`pipeline.ts:1990` |
| **C8** | **P1 优化** | 明确 Wave 2 克隆配音与分离原 BGM 的最终合流点（在 `fill --speak` 产出 `voice.m4a` 后本地响度归一化混音再封装，不侵入 `skills/popost` 渲染内核），并在正文醒目标注全部 `[待决策]` 业务分歧 | `pipeline.ts:3311-3355` |

---

## 0. 核心产品与架构拍板结论（需求对齐摘要）

经过两轮需求对齐与全链路源码交叉审计，本方案锁定以下 7 项核心决策：

| 决策维度 | 最终拍板方案 | 架构意义 |
|---|---|---|
| **产品定位** | **混合复刻工作台（Hybrid Replication Workbench）**：打通「原片局部保真替换」与「改文案/配音/B-roll 重组」，支持按需自由叠加多项替换 | 彻底结束现有「全片重拍」与「4–15s 单目标局部编辑」二选一割裂 |
| **核心能力范围** | 全面覆盖 5 项高价值能力：① 多主体联合替换（升级版 `muxLayers`）② 原片编辑 × 改文案/换声音/保 BGM ③ 一键换品专属流 ④ 硬字幕/贴片 LaMa 关键帧擦除与新花字/CTA ⑤ 突破 15s 切点分段 + 按镜头混合编排 | 覆盖电商带货、品牌广告、个人 IP、出海翻译等全场景高频复刻诉求 |
| **交互形态** | **「场景入口卡片 + 替换清单（Slot Checklist）」两层交互**：统一收敛空态欢迎页、侧栏 `+ 新建` 菜单与步骤①配置区；专家参数与分镜矩阵折叠于专业模式 | 兼顾新手 3 步出片的极简体验与专业用户的细粒度操控，消除多入口心智分裂 |
| **多主体策略** | **智能双策略 + 透明分层报价**：非重叠 / 换头+换手持物默认走升级版 `muxLayers` 独立分层并行合成（保留 2× 精细发丝与 Z-Order 遮挡、支持单层重跑）；强紧贴交互或预算敏感场景支持用户切换「单次多图联合编辑（1 份费用）」 | 在商业级像素保真度与 MaaS 成本之间给出可控、透明的平衡 |
| **音频与口型策略** | **三级渐进音频分离 + 网关口型自适应**：本地可选独立 venv 声源分离保留原 BGM（缺省平滑降级 FFmpeg 侧链闪避）；改词配音按镜头露脸状态与网关 `reference_audios` 能力自适应分流 | 不绑死私有模型、零新增强制付费依赖、杜绝「静默口型穿帮」事故 |
| **技术与安全边界** | **通用 BYOK OpenAI-compatible MaaS + 本地合成/分离/质检兜底**；本地权重遵循离线手动放置、缺失优雅降级原则；全部付费调用必须经预检报价与用户显式确认 | 严格守住开源仓库 `AGENTS.md` 安全红线与本地工作台隐私承诺 |
| **交付节奏** | **Wave 0（实测缺陷清零 + 数据底座）→ Wave 1（场景统一入口 + 一键换品 + 升级版 `muxLayers` 多主体）→ Wave 2（本地音频分离 + 改文案/配音 + 硬字幕 LaMa 擦除/CTA）→ Wave 3（突破 15s + 按镜头混合编排）** | 每个 Wave 都是可独立验收、可回滚的端到端垂直闭环 |

---

## 1. 爆款视频可替换要素全景矩阵与现状代码实证

### 1.1 六大可替换维度全景分析

一条具备传播力的短视频，本质上由 **视觉前景（人/物）× 视觉环境（景/广告位）× 信息层（文案/花字/CTA）× 听觉层（人声/BGM/音效）× 剪辑结构（切点/B-roll/节奏）** 叠加而成。下表逐一给出每一层的替换粒度、代码实证与本方案落地路径：

| 替换维度 | 可替换子要素 | 典型业务场景 | 仓库现状代码实证（`file:line`） | 核心断层 / 痛点 | 本方案扩展策略 |
|---|---|---|---|---|---|
| **1. 人物形象** | ① 仅换头/脸/发型/眼镜（保原装）<br>② 换整人含服装体态<br>③ 换多位同框人物 | 达人 IP 替身、素人口播换老板形象、多角色广告 | 局部换人：[source-edit.ts](../../packages/workbench/server/source-edit.ts#L45-L67)、[director.ts](../../packages/workbench/server/director.ts#L155-L170)、[instance-guard.ts](../../packages/workbench/server/instance-guard.ts#L102-L266)、[edit-review.ts](../../packages/workbench/server/edit-review.ts#L78-L115)；长片定妆照重拍：[pipeline.ts](../../packages/workbench/server/pipeline.ts#L2265-L2370) | ① 受 `MAX_SINGLE_CLIP_SEC = 15` 限制；② [edit-intent.ts](../../packages/workbench/server/edit-intent.ts#L27-L30) 旁观人物保护误报导致 AI 导演观察被丢弃且预检 400；③ 无法显式切「仅换头 vs 含服装换整人」 | Wave 0 修复旁观者误报；Wave 1 增加「替换范围（头脸/整人）」开关与多人物图层支持（升级 `muxLayers` 保留 `portraitEdit` 精修）；Wave 3 突破 15s |
| **2. 产品 / 道具 / 广告位** | ① 手持商品（礼盒/瓶罐/数码）<br>② 桌面/特写静物<br>③ 画面内灯箱/大屏/电子屏幕贴片 | 电商爆款换自家新品、礼盒/包装定制、地铁/门店广告屏替换 | 已有 `editTarget: 'object'`（[types.ts](../../packages/workbench/shared/types.ts#L24-L31)）及 2–8 层无冲突合成引擎 [layer-edit.ts](../../packages/workbench/server/layer-edit.ts#L103-L185) (`muxLayers`) | ① `muxLayers` 仅是命令行工具且使用 `384×216` 二值 `flags=neighbor` 掩码、无 Z-Order、未接 UI；② `edit-contract.ts:122` 硬编码 `max_images: 1`；③ 换品无专属提示词与包装文字/Logo 保真质检 | Wave 1 推出「一键换品」专属流、升级 `edit-contract.ts` 多图契约与 `muxLayers` 软羽化/Z-Order 合成、补充商品 OCR/比例质检 |
| **3. 场景 / 背景 / 视觉风格** | ① 保留前景人物仅换背景<br>② 局部广告牌/屏幕平面替换<br>③ 全片调色/滤镜氛围 | 实拍口播换高端门店/演播室背景、品牌色统一 | 重拍模式支持 `faithful_bg` / `creative`；CLI 已有 `skills/popost/src/video/look/` | 局部编辑未提供「仅换背景」反向遮罩模式与统一调色预设 | Wave 1 将「大屏/广告位」纳入多主体图层；Wave 3 支持按镜切背景重拍或统一 Look 调色 |
| **4. 口播文案 & 画面字幕** | ① 改写口播脚本（同语种改卖点 / 跨语种出海）<br>② 擦除原片烧录硬字幕/角标贴片<br>③ 重绘同节奏新花字 + 尾帧 CTA 卡片 | 借鉴爆款结构卖不同产品、中译英出海带货、替换原片固定字幕条 | 重拍模式有成熟 OCR/ASR → 字数容量改写（`maxCjk`/`maxLatin`，[maas-client.ts](../../packages/workbench/server/maas-client.ts#L118-L130)）→ `skills/popost/src/video/retarget/`；`ref/text.json` 已自带 `TextRole` 角色与 `box`（[text/types.ts](../../skills/popost/src/video/text/types.ts#L16-L39)）；本地已有 `lama_fp32.onnx`（[neural_plate.py](../../packages/workbench/tools/neural_plate.py#L13-L29)） | ① [source-edit.ts](../../packages/workbench/server/source-edit.ts#L63-L64) 强制 `beats: []`，与局部编辑割裂；② 原片硬字幕无法擦除导致双字幕重影；③ 直接拼尾帧 CTA 会破坏 `fidelity.ts` 切点与时长质检 | Wave 2 直接消费 `ref/text.json` 角色框 → 人工勾选擦除区 → 本地 ROI 关键帧 LaMa + 仿射传播零费擦除 → 重绘新花字；尾帧 CTA 在主片质检后无损追加 |
| **5. 声音 / 音色 / BGM / 口型** | ① 换人声保留原 BGM 与环境音<br>② 克隆指定音色 / TTS 配音<br>③ 替换或混入新 BGM / 音效<br>④ 改词后出镜口型同步（Lip-Sync） | 达人声音复刻、出海换外语配音、热歌 BGM 保留或避版权替换 | 已有 `native_host` / `clone_narration` + ASR `speech_check`（[pipeline.ts](../../packages/workbench/server/pipeline.ts#L2485-L2630)）；[gen.mjs:247,826](../../skills/popost/tools/video/gen-openai-compatible/gen.mjs#L247) 已支持 `reference_audios`；注意 `skills/popost/src/video/music/separate.ts` 为托管云端能力，**尚未本地化接入 Workbench** | ① [source-edit.ts](../../packages/workbench/server/source-edit.ts#L17) 禁止原片编辑开启克隆配音；② 开启克隆配音会 `stripHostAudio` 误删原 BGM；③ `edit-contract.ts` 硬编码 `audios: null` 与 `generate_audio: false` | Wave 2 解除互斥限制、接入本地可选 Demucs 分离 + FFmpeg 侧链闪避、明确 `voice.m4a + bgm.wav` 本地混音合流点、升级 `edit-contract.ts` 支持网关 `reference_audios` |
| **6. 镜头结构 & B-roll 混剪** | ① 突破 15s 限制按切点分段编辑<br>② 逐镜自选策略：保原片 / 局部换 / AI 重拍 / 替换实拍产品视频素材<br>③ 分屏 / 画中画 / 切镜叠加 | 30–60s 完整带货短视频复刻（如镜 1 换达人、镜 2 插实拍产品微距、镜 3 换礼盒、镜 4 尾帧 CTA） | [storyboard.ts](../../packages/workbench/server/storyboard.ts#L3-L7)（`MAX_TOTAL_DURATION_SEC = 60`）、[composer.ts](../../packages/workbench/server/composer.ts#L62-L119)（`cutaway`/`overlay`/`split_screen`）、[studio-pool.ts](../../packages/workbench/server/studio-pool.ts) | 仅支持整片二选一；且单镜 `<4s` 孤立做局部编辑会触发 `validEditDuration` 4–15s 限制 | Wave 3 升级按切点分段窗口组 + `<4s` 上下文补齐再裁剪算法 + 镜头级 4 策略编排器，打通实拍 B-roll 零费替换与 60s 长片局部编辑 |

### 1.2 现状代码 State-Flow 精确锚点与平行入口清单

经源码全链路核验，所有读写入口、校验闸门与前端平行入口如下（已更正 v1 中不准确的路由名称，并补全遗漏的前端新建入口）：

- **HTTP 写入与执行路由（Producers / Writers，[router.ts](../../packages/workbench/server/router.ts)）**：
  - 任务与草稿：`POST /api/jobs`（`router.ts:2030`）、`PATCH /api/jobs/:id`、`PATCH /api/jobs/:id/plan`（`router.ts:2683`）
  - 素材上传：`POST /api/jobs/:id/upload`（`router.ts:2402`，当前白名单 `VALID_UPLOAD_ROLES = ['ref_video', 'person_image', 'ref_audio']`，`router.ts:158,2411`）
  - 语音试听与拆解：`POST /api/jobs/:id/voice/preview`（`router.ts:2549`）、`POST /api/jobs/:id/analyze`（`router.ts:2594`）、`POST /api/jobs/:id/anchor/regenerate`（`router.ts:2731`）
  - 预检与正式生产：`POST /api/jobs/:id/edit-preflight`（`router.ts:2802`）、`POST /api/jobs/:id/produce`（`router.ts:2802`，同时承接确认执行与 `redoClipIds` 重做）、`POST /api/jobs/:id/cancel`（`router.ts:2922`）
  - 质检与 Studio 联动：`POST /api/jobs/:id/quality/recheck` & `POST /api/jobs/:id/quality/approve`（`router.ts:2994`）、`POST/DELETE /api/jobs/:id/studio` & `POST /api/jobs/:id/studio/sync`（`router.ts:2939-3038`）
- **持久化存储与执行管线**：
  - `WorkbenchDb`（[db.ts](../../packages/workbench/server/db.ts#L226-L310)，SQLite `PRAGMA user_version = 3`，`jobs` / `job_assets` / `job_events`，单槽角色由内存 `SINGLE_SLOT_ROLES` 控制，`db.ts:101-110`）
  - `ReplicationPipeline`（[pipeline.ts](../../packages/workbench/server/pipeline.ts)）、`EditTickets`（[edit-contract.ts](../../packages/workbench/server/edit-contract.ts#L188-L277)）、`muxEdit`（[instance-guard.ts](../../packages/workbench/server/instance-guard.ts#L197-L266)）、`muxLayers`（[layer-edit.ts](../../packages/workbench/server/layer-edit.ts#L103-L185)）
- **核心不可变绑定与质检闸门（Consumers / Gates）**：
  - 报价与请求哈希：`productionQuoteKey()`（[types.ts](../../packages/workbench/shared/types.ts#L211-L227)）、`editInputKey()`（[source-edit.ts](../../packages/workbench/server/source-edit.ts#L28-L43)）、`editFingerprint()` & `editGeneratorReqHash()`（[edit-contract.ts](../../packages/workbench/server/edit-contract.ts#L28-L77)）
  - 语义与冲突校验：`editIntent()` & `editConflict()`（[edit-intent.ts](../../packages/workbench/server/edit-intent.ts#L36-L87)）
  - 质检放行：`fidelity.ts`（`complete()` 严检切点与镜头数）、`visual-review.ts`、`edit-review.ts`、`quality.ts`
- **前端平行入口（极易漏改的 3 处并行创建/切换源）**：
  1. 空态欢迎页三卡片：[App.tsx:1015-1058](../../packages/workbench/web/src/App.tsx#L1015-L1058)（当前 `handleCreateJob('remake' | 'portrait' | 'source_edit')`，`App.tsx:637`）
  2. 左侧任务栏 `+ 新建` 下拉菜单：[SidebarJobs.tsx:39,129-158](../../packages/workbench/web/src/components/SidebarJobs.tsx#L129-L158)
  3. 步骤①内部模式切换：`Step1Inputs.tsx` + `DirectorStart.tsx`（以及 `Step2ReviewPlan.tsx` / `DirectorPlan.tsx` / `Step4Deliver.tsx` / `DirectorDelivery.tsx` / `QualityReview.tsx`）
- **单体体量红线（实测 `wc -l`）**：
  - `pipeline.ts`（3,454 行）、`router.ts`（3,253 行）、`maas-client.ts`（2,124 行）、`Step2ReviewPlan.tsx`（2,109 行）、`Step1Inputs.tsx`（1,966 行）、`Step4Deliver.tsx`（1,284 行）。
  - **强约束（Strangler Extraction Law）**：本方案所有新增能力**严禁**向上述 6 个大文件堆砌核心逻辑——必须以独立模块/组件实现，上述大文件内单切片净增量严格控制在 `<= 60` 行。

### 1.3 实测已暴露的高优缺陷与精确施工修复点（Wave 0 前置清零）

1. **[P1] 旁观人物保护误报冲突**（[edit-intent.ts:18-32](../../packages/workbench/server/edit-intent.ts#L18-L32) + [director.ts:155-167](../../packages/workbench/server/director.ts#L155-L167)）：
   - 根因：`collectProtected` 仅豁免字面 `^(?:其他|其余|其它)(?:人物|人|行人|演员|骑手)$`，导致自然写法（如「保持原片广告牌人物、白西装女生、背景行人不变」）误将 `'person'` 加入 `excluded`，令 `director.ts:160` 丢弃全部 AI 导演观察且 `POST /edit-preflight` 400 拦截。
   - 修复：升级 `collectProtected` 识别带空间/载体/角色限定词的旁观保护短语，仅记为旁观保护而不污染主替换目标 `excluded`；同时保留对直接矛盾指令（如「不要替换主角/不要换人」）的严格拦截。
2. **[P2] 无新字幕模式 `fill` 日志警报噪音**（[pipeline.ts:3333-3338](../../packages/workbench/server/pipeline.ts#L3333-L3338)）：
   - 根因：`parsedFill?.problems` 中 `level === 'warning'` 无条件以 `warn` 写入并推进 `runLimitations`。当 `editing && plan.beats.length === 0` 时，CLI 输出的 2 条英文提示（`The fill has 0 caption lines...` / `The plan has 0 caption lines...`）属于预期行为。
   - 修复：在 `pipeline.ts:3333-3338` 对 `editing && plan.beats.length === 0` 且匹配无字幕预期正则的条目降级为 `info` 日志、不推入 `runLimitations`。
3. **[P2] 步骤④展开高级选项后操作按钮重复**（[Step4Deliver.tsx:1213-1233](../../packages/workbench/web/src/components/Step4Deliver.tsx#L1213-L1233) + [QualityReview.tsx:329-335](../../packages/workbench/web/src/components/QualityReview.tsx#L329-L335)）：
   - 根因：`DirectorDelivery` 已在播放区下方渲染 `actions`（含「返回②修改整段编辑指令」与「人工验收通过」），展开高级选项后 `QualityReview` 底部再次渲染相同按钮。
   - 修复：为 `QualityReview` 增加 `hideFooterActions?: boolean`，在 `Step4Deliver.tsx` 当存在 `director` 视图时传 `hideFooterActions={true}` 完成去重。

---

## 2. 产品信息架构与「场景卡片 + 替换清单」两层交互设计

### 2.1 三入口统一收口与两层渐进交互

为了避免功能扩展后用户面对十几个孤立开关或新旧两套入口分裂，所有创建入口（**空态欢迎页 `App.tsx`、左侧 `+ 新建` 下拉菜单 `SidebarJobs.tsx`、步骤①场景切换器 `ScenarioLauncher.tsx`**）统一消费同一份共享配置 `SCENARIO_PRESETS`（位于 `packages/workbench/shared/recipe.ts`），构成 **「第 1 层场景入口卡片 + 第 2 层替换清单（Slot Checklist）」** 的渐进交互：

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ 步骤 ① 素材与替换配置                                [切换专业/分镜模式]  │
├─────────────────────────────────────────────────────────────────────────┤
│ 【第 1 层：高频场景快速入口（单选预设，随时可微调下方清单）】              │
│  ┌─────────────┐  ┌─────────────┐  ┌───────────────┐  ┌───────────────┐ │
│  │ 👤 一键换人  │  │ 📦 一键换品  │  │ 👤+📦 换人+换品│  │ 🎬 爆款二创    │ │
│  │ 换脸/发型   │  │ 换商品/大屏 │  │ 同片双目标    │  │ 改文案+配音   │ │
│  │ 保原声原装  │  │ 保人手与构图│  │ 独立分层合成  │  │ +B-roll ≤60s │ │
│  └─────────────┘  └─────────────┘  └───────────────┘  └───────────────┘ │
├────────────────────────────────────┬────────────────────────────────────┤
│ 【第 2 层：素材上传与画幅选段】      │ 【替换清单（Slot Checklist）】      │
│  • 原视频（支持 4–60s，自动识别切点）│  [x] 替换人物（主图层 #1）          │
│  • 选段裁切条（默认全段/按镜提示）   │      范围：◉ 仅头/脸/眼镜 ○ 含服装  │
│                                    │  [x] 替换物品/广告位（图层 #2）     │
│  ── 按右侧勾选动态展开槽位 ──       │      类型：◉ 手持商品 ○ 大屏/贴片   │
│  [图层 #1 人物] 目标头像 + 框选主角 │  [ ] 替换背景/画面风格（可选）      │
│  [图层 #2 商品] 多角度商品图 + 框选 │  [ ] 改口播文案 & 新字幕            │
│  [声音槽位]     保留原声 / 克隆试听 │  [ ] 擦除原片硬字幕/角标（免费）    │
│  [实拍素材]     按镜替换的 B-roll   │  [ ] 换声音 / BGM（保原背景乐）     │
│                                    │  ───────────────────────────────── │
│                                    │  ⓘ 预计本地免费分析；生成前统一报价 │
└────────────────────────────────────┴────────────────────────────────────┘
```

> ✅ **[已拍板 #1]** 首页高频场景入口数量：**Wave 1 先上线 4 张核心卡片**（`一键换人`、`一键换品`、`换人+换品`、`爆款二创`），保持单行视觉平衡；**Wave 2 落地本地音频分离与硬字幕擦除后再上线第 5 张「出海翻译换声」卡片**。

### 2.2 替换清单组合合法性与智能引导规则

自由勾选必须配套**前置状态推导与非阻塞解释**（由共享纯函数 `evaluateSlotCompatibility(recipe, videoDurationSec, modelCapabilities)` 统一计算，前后端共用）：

| 勾选组合 | 系统处理策略 | 用户可见提示（非阻塞 / 可理解） |
|---|---|---|
| **仅换人** 或 **仅换品** | 单层 `source_edit`（≤15s 单次；>15s 自动按切点分段） | 「保留原声与非目标区域，支持逐镜精修与风险点复核」 |
| **换人 + 换品/大屏**（2–8 个图层） | 分析阶段计算掩码帧级 IoU：非重叠或「仅换头 + 换手持物」默认走升级版 `muxLayers` 并行分层；强重叠且网关 `max_images >= 图层数` 时在步骤②开放「单次联合编辑（1 份费用）」切换 | 「检测到 2 个替换主体：默认独立分层生成以保最高清晰度（预检页可切换单次联合模式以省费）」 |
| **局部换人/换品 + 换声音（保原 BGM）** | 解除 `source-edit.ts:17` 禁音轨限制；本地音频分离保留原 BGM + 混入克隆/TTS 人声 | 非露脸/旁白镜头直接生效；正面出镜口播镜头若网关无 `reference_audios` / Lip-Sync 能力，高亮提示可选「该镜保原声 / 切该镜 AI 重拍 / 知情叠加配音」 |
| **改文案/新字幕 + 原片含 OCR 硬字幕** | 基于 `ref/text.json` 的 `TextRole` 自动建议勾选「擦除原片硬字幕（本地 LaMa 免费）」，默认保护 `in-picture` 画面内广告字/包装字 | 「检测到原片含烧录字幕/角标，建议先本地擦除旧字幕再叠新花字，避免双字幕重影」 |
| **原片 > 15s + 勾选局部替换** | Wave 3 启用切点自动分组 `WindowGroup`（每组 4–15s）与逐镜策略矩阵，支持将无需编辑的镜头设为「原样保留（0 费）」或「替换实拍素材（0 费）」 | 「原片 32s 共 6 镜，已按切点分为 3 个编辑段；可将纯产品特写镜直接替换为你的实拍视频以省费」 |

### 2.3 四步向导体验升级与失败模式防御矩阵

- **步骤 ①（素材与替换配置）**：场景预设一键初始化清单；每个勾选槽位支持 1–3 张参考图与带色标的**多主体框选器**（图层 #1 蓝色人物框、图层 #2 橙色商品框、图层 #3 绿色广告位框，支持标签与遮挡层级标注）。
- **步骤 ②（方案、分层预览与透明预算）**：
  - 展示 **SAM 2 多主体彩色叠层跟踪预览**（可切换单层/全层叠加预览）+ **基于 `ref/text.json` 的硬字幕擦除框勾选层** + **分镜策略卡**（Wave 3）。
  - 费用预检卡（`EditPreflightReview`）升级为**分层/分段明细表**：明确列出每一层/每一段的模型、时长、预估与预留金额，并提供「分层并行 vs 单次联合」实时费用对比。
- **步骤 ③（分层并发进度与断点保护）**：按图层/分段展示并行进度；每层独立写入收据侧车（`layers/<layerId>.mp4.maas-job.json` + `.workbench-req.sha256`），任意一层失败或取消时，**已完成图层 100% 复用绝不重复扣费**。
- **步骤 ④（并排复核、局部重跑与接力交付）**：
  - 保留双屏同步播放与逐帧快捷键，风险点列表扩展为 5 类标签：`发际线`、`遮挡`、`人脸身份`、`商品文字/纹理`、`字幕擦除边界`。
  - 支持 **单层/单镜局部重生成**（如人脸完美但礼盒略糊，仅重跑商品层后本地秒级重合成）与 **交付页一键接力**（「基于当前成片创建派生任务继续换品/改配音」或「进入 Popost Studio 精修」）。

| UX 与边界维度 | 明确行为规范（零退化守门） |
|---|---|
| **空态 / 加载 / 报错解锁** | 任意本地工具缺失（Demucs / `lama_fp32.onnx` / OCR）均在对应槽位给出「原因 + 自动降级策略 + 离线配置路径」非阻塞提示；任意接口失败时完整保留框选坐标、文案和模型选择并立刻解锁按钮 |
| **切任务与改素材重置** | 切换左侧任务 `job.id` 必须彻底重置槽位状态、多主体框选缓冲与擦除框选择；替换原视频/调整裁切区间时沿用 `ConfirmDialog` 明确列出受影响的图层、音轨、擦除底片与已有成片 |
| **前进后退对称性** | 勾选/取消任意替换槽位互逆无死锁（取消「换商品」不销毁已上传头像与人物框选；取消「擦硬字幕」即时还原原片预览底片） |
| **预览与扣费单据一致性** | `productionQuoteKey` 与 `EditTickets` 绑定哈希必须覆盖全部启用槽位、全部图层参考图 SHA-256、合成模式（分层/联合）、音轨/口型音频 SHA-256 与分段列表——任一参数改动即令旧票据失效并强制重新预检 |
| **本地隐私与安全边界** | 仅监听 `127.0.0.1`、校验 Origin；发送给视觉导演的关键帧延续脱敏声明（不含原声与个人头像，除非用户显式确认）；所有新路由复用 `safePath` 与上传白名单，严禁透传或落盘 API Key |

---

## 3. 核心技术架构与 5 大扩展子系统设计

### 3.1 总体分层架构与零破坏数据模型演进（`PRAGMA user_version = 4`）

```mermaid
flowchart TD
  UI["三入口统一场景卡片 + 替换清单 (Slot Checklist)"] --> Recipe["ReplicationRecipe v1 (jobs.recipe_json)"]
  Recipe --> Stage1["Stage 1 本地免费拆解与规划"]
  Stage1 --> Desc["FFmpeg 切点 + ASR + OCR (ref/text.json TextRole)"]
  Stage1 --> Track["SAM 2 多主体独立跟踪 + AI 导演分镜"]
  Stage1 --> AudioSep["可选本地声源分离 (Demucs / FFmpeg 闪避降级)"]
  Stage1 --> CaptionErase["可选本地 ROI 关键帧 LaMa 硬字幕擦除底片"]
  Track & AudioSep & CaptionErase --> Gate["Stage 2 分层/分段预检报价 (EditTickets v2)"]
  Gate -->|"用户显式确认"| Exec["Stage 3 混合执行调度器"]
  Exec --> M1["局部多主体层 (升级版 muxLayers 软羽化 / 单次联合)"]
  Exec --> M2["I2V 定妆重拍段 (storyboard)"]
  Exec --> M3["零费实拍 B-roll / 原样保留段"]
  M1 & M2 & M3 --> Comp["Stage 4 统一时钟合成 + 双轨混音 + 新花字渲染"]
  Comp --> QC["主片本地多维质检 (fidelity + 人脸/商品OCR/边缘遮挡)"]
  QC --> CTA["可选片尾 CTA 卡片无损拼接 (不干扰主片质检)"]
  CTA --> Deliver["步骤④ 双屏复核 + 单层局部重跑 + Popost Studio"]
```

#### SQLite、上传白名单与类型契约升级（100% 向后兼容）
1. **数据库迁移（[db.ts:281-300](../../packages/workbench/server/db.ts#L281-L300)）**：升级至 `PRAGMA user_version = 4`，仅在 `jobs` 表新增可空列 `recipe_json TEXT`；所有既有列（`anchor_strategy`、`edit_target`、`edit_box_json`、`voice_mode`、`topic`、`plan_json`）持续双向同步写入，历史任务与旧版回滚零破坏。
2. **多槽位素材角色与上传路由扩展（[db.ts:101-110](../../packages/workbench/server/db.ts#L101-L110) + [router.ts:146-162,2402-2465](../../packages/workbench/server/router.ts#L146-L162)）**：
   - `job_assets` 表原生支持同 `role` 多行，仅扩展 `AssetRole` 枚举并保持 `SINGLE_SLOT_ROLES` 仅限旧单槽角色；
   - **新增多槽角色**：`layer_ref_image`（支持 `POST /api/jobs/:id/upload?role=layer_ref_image&layerId=<id>`，扩展 `VALID_UPLOAD_ROLES` 与 `ALLOWED_UPLOAD_EXTS`）、`broll_video`（支持 `.mp4/.mov/.webm/.mkv/.m4v` 并复用 `validateVideoUpload` 完整解码校验）、`bgm_audio`（音频格式白名单）、`layer_edited_clip`、`window_edited_clip`；
   - **新增单槽派生角色**：`separated_vocals`、`separated_bgm`、`caption_erased_clip`、`mixed_audio`。
3. **核心契约 `ReplicationRecipe`（新文件 `packages/workbench/shared/recipe.ts`）**：
   ```ts
   export type ScenarioPreset = 'portrait_swap' | 'product_swap' | 'portrait_and_product' | 'viral_remake' | 'overseas_dub' | 'custom';
   export type LayerKind = 'person_head' | 'person_full' | 'product_handheld' | 'product_static' | 'screen_billboard';
   export type LayerStrategy = 'auto' | 'layered_mux' | 'joint_single_call';
   export type ConflictPolicy = 'source_wins' | 'z_order';
   export type AudioMixMode = 'keep_original' | 'replace_voice_keep_bgm' | 'full_narration_replace' | 'custom_bgm';
   export type ShotPolicy = 'keep_original' | 'local_edit' | 'ai_reshoot' | 'user_broll_replace';

   export interface ReplacementLayerSpec {
     id: string;                      // 如 'layer-person-1', 'layer-product-1'
     kind: LayerKind;
     label: string;                   // 面向用户的清晰标签
     zOrder: number;                  // 显式遮挡优先级（数值越大越靠前）
     refAssetIds: string[];           // 1-3 张目标参考图（人物正脸或商品多角度）
     editBox?: EditBox;               // 复用现有多帧框选结构（最多 12 帧）
     instruction: string;             // 该层专属修改说明
     protectNote?: string;            // 该层显式保留对象（旁观保护不触发 editConflict）
   }

   export interface ReplicationRecipe {
     version: 1;
     preset: ScenarioPreset;
     multiLayerStrategy: LayerStrategy;
     conflictPolicy: ConflictPolicy;
     layers: ReplacementLayerSpec[];
     audioMix: {
       mode: AudioMixMode;
       separationEngine: 'auto' | 'local_demucs' | 'ffmpeg_duck' | 'off';
       bgmGainDb: number;
       lipSyncMode: 'auto' | 'off';
       customBgmAssetId?: string;
     };
     captionErase: {
       enabled: boolean;
       /** 直接映射自 ref/text.json 的 TextCue，默认 role !== 'in-picture' 勾选擦除 */
       boxes: Array<{ id: string; role: string; startFrame: number; endFrame: number; rect: EditRect; text: string; erase: boolean }>;
       endCardCta?: { enabled: boolean; title: string; subtitle: string; imageAssetId?: string; durationSec: number };
     };
     shotPolicies?: Array<{
       shotIndex: number;
       policy: ShotPolicy;
       activeLayerIds?: string[];
       brollAssetId?: string;
     }>;
   }
   ```
4. **旧任务兼容推导**：提供纯函数 `deriveRecipeFromLegacyJob(job)`，当 `recipe_json === null` 时无损推导为等价 `ReplicationRecipe`（单目标 `source_edit` 映射为 `layers[0]`，旧重拍任务映射为 `viral_remake`）。

---

### 3.2 子系统 A：一键换品 & 多主体联合替换（`muxLayers` 底层升级 + `edit-contract` 多图契约）

1. **Wave 0 旁观者保护误报根治（[edit-intent.ts:18-32](../../packages/workbench/server/edit-intent.ts#L18-L32)）**：
   - 将 `collectProtected` 旁观者豁免升级为限定词语义识别：凡带空间/载体/外貌限定词的保护短语（如 `原片/背景/后景/大屏/广告牌/灯箱/画中/旁边/左侧/右侧/白西装/其余/其他/路人/观众` + 人物/物品名词）只记为旁观保护，**不再把主替换类别写入 `excluded`**；保留对直接矛盾语句（如「不要换人/保留指定主角不变」）的严格拦截。
2. **「一键换品」专属工作流（新模块 `packages/workbench/server/product-edit.ts`）**：
   - 专属提示词模板按 `LayerKind` 细分：`product_handheld`（强调手指抓握遮挡层次、比例透视、包装文字/Logo 清晰不镜像畸变）、`product_static`（桌面阴影与反光贴合）、`screen_billboard`（平面透视、边缘边框与环境反光匹配）。
   - **多角度参考图预处理与 `edit-contract.ts` 契约改造（P0 修正项）**：
     - 解除 [edit-contract.ts:122](../../packages/workbench/server/edit-contract.ts#L122) 的 `max_images: 1` 硬编码，改为校验 `max_images: editInput.images.length`；
     - 解除 [edit-contract.ts:253](../../packages/workbench/server/edit-contract.ts#L253) 仅查 `editInput.images[0]` 的限制，改为逐张校验 `max_image_bytes` 并计算全部图片 + 视频的 base64 总字节数；超过单图 2MB 或长边 > 1536px 时，本地先归一化为等比 JPEG/WebP（对齐 `edit-reference.ts` 对视频的 `1280×720` 预适配），防止多张 PNG 撞穿 `120MB` 限制（`edit-contract.ts:90`）；
     - 网关 `max_images === 1` 但用户上传了 2–3 张商品角度图时，自动本地拼接为带标签的多视角参考图（1 张图直通网关，零兼容阻断）；
     - 修正 [edit-contract.ts:246](../../packages/workbench/server/edit-contract.ts#L246) 的 `assessDirectEdit` 豁免条件：所有 `product_*` 与 `screen_billboard` 图层均豁免 `supportsRealPersonAssets` 检查。
   - **商品质检增强**（扩展 [edit-review.ts](../../packages/workbench/server/edit-review.ts) + `tools/instance_check.py`）：对商品框内新增 **参考图 vs 成片商品区 OCR 关键文字对比**、**宽高比畸变检测**与**手部遮挡边缘风险点**。

> ✅ **[已拍板 #2]** 单图层商品参考图上限：**`1–3 张`**（正面 + 侧面 + 细节特写），兼顾包装细节清晰度与多图上传/拼图预算。

3. **升级版 `muxLayers` 软羽化/Z-Order 合成与智能双策略（P0 修正项 — [layer-edit.ts](../../packages/workbench/server/layer-edit.ts) + [instance-guard.ts](../../packages/workbench/server/instance-guard.ts) + 新模块 `multi-layer-orchestrator.ts`）**：
   - **解决 P0-1a（人物层保真度退化）**：扩展 `layer-edit.ts` 的 `Layer` 结构新增 `portraitEdit?: boolean` 与 `zOrder: number`，调用 `muxEdit()` 时按层透传 `portraitEdit`，并完整收集返回各层的 `PortraitRisk[]` 汇总至最终质检报告。
   - **解决 P0-1b（`384×216` 二值 `flags=neighbor` 锯齿退化）**：改造 `instance-guard.ts:183-195,224`：
     - 取消 `!req.onLayer` 对 `detailAlpha` 的强制关闭；
     - `onLayer` 回调改为输出 **两份平面**：① `conflict.gray`（`384×216` 占用掩码，用于 `separate()` 冲突裁决）② `matte.gray`（软羽化透明通道；人物层为 `768×432` 2× 精细通道，物品层为 `384×216` 羽化通道）；
     - 冲突裁决后，仅对发生冲突被剥夺所有权的像素置零，再以**双线性缩放（`flags=bilinear`）合成软羽化通道**（同时用受保护区硬掩码 `veto` 裁剪防止色彩外溢），彻底消除 1080p 下的 `5×5` 锯齿阶梯！
   - **解决 P0-1c（重叠区 Z-Order 与 15s 限制）**：`separate()` 新增 `conflictPolicy: 'source_wins' | 'z_order'`——在 `z_order` 模式下，冲突像素归 `zOrder` 更高的图层所有（仅相同 `zOrder` 冲突时才回退 `source_wins`）；且 `muxLayers` 按 `WindowGroup`（每段严格 `<=15s`）独立执行合成，不破坏单段帧时钟校验。
   - **智能双策略与单层独立收据**：
     - 分析阶段基于 SAM 2 掩码计算帧级 `overlapRatio`：`person_head + product_handheld`（如 `source.mp4` 换男生头脸 + 换手中橙色礼盒）`overlapRatio ≈ 0`，自动推荐 **`layered_mux`（并行独立分层，每层独立 `EditTickets` 与 `layers/<layerId>.mp4.maas-job.json` 收据，失败绝不重付成功层）**；
     - 强接触场景（如 `person_full + product_handheld` 且 `overlapRatio > 0.08`）在步骤②明示两种可选路径：① `layered_mux` + `z_order` 遮挡优先；② `joint_single_call`（单次多图联合编辑，仅需 1 份费用，前提是网关 `max_images >= 所需参考图总数`；若质检报串扰可一键转分层重跑）。

> ✅ **[已拍板 #3]** 多主体像素重叠默认策略：**默认 `z_order` 预设前景优先**（`手持商品 z=30 > 人物 z=20 > 静物道具 z=15 > 广告大屏/背景贴片 z=10`），支持用户在步骤①调序、在步骤②一键切回保守模式 `source_wins`。

---

### 3.3 子系统 B：本地音频分离保 BGM × 原片改文案/换声音 × 三级口型适配

1. **解除原片编辑与配音的硬编码互斥（[source-edit.ts:17-24,63-64](../../packages/workbench/server/source-edit.ts#L17-L24)）**：
   - 仅当 `audioMix.mode === 'keep_original'` 时强制直通原声与 `beats: []`；当用户勾选 `replace_voice_keep_bgm` / `full_narration_replace` / `custom_bgm` 时，允许 `source_edit` 与 `beats[]` 文案改写、克隆/TTS 配音协同运行。
2. **三级渐进音频分离与确定性混音合流点（P1 修正 — 新模块 `packages/workbench/server/audio-separation.ts`）**：
   - **Tier 1（本地开源精分离 — 零 MaaS 费）**：沿用 [config.ts](../../packages/workbench/server/config.ts) 对 `popost-asr`/`popost-ocr`/`popost-vision` 的独立 venv 探测模式，检测 `~/.local/share/popost-audio/venv/bin/python`（或 `POPOST_AUDIO_PYTHON`）调用 `packages/workbench/tools/separate_audio.py`（兼容 Demucs），将 `inputs/ref-clip.mp4` 拆出 `inputs/vocals.wav` + `inputs/bgm.wav`（严禁自动联网下载权重，缺失则平滑降级）。
   - **Tier 2（可选用户自定义命令适配器）**：支持通过 `POPOST_AUDIO_SEP_CMD` 接入自定义本地/兼容音频分离命令。
   - **Tier 3（零依赖 FFmpeg 保底降级）**：无本地分离环境时提供两种保底路径：① 若上传了 `bgm_audio` 则直接用自定义 BGM；② 否则用 FFmpeg 中心声道衰减 + `sidechaincompress` 侧链闪避（新配音出现时原底音压低 `-14 dB`），并在 UI 显式标注「当前为 FFmpeg 闪避模式，安装本地音频分离 venv 可获得纯净原 BGM」。
   - **确定性合流点（解决 P1-3，不侵入 `skills/popost` 渲染内核）**：[pipeline.ts:3311-3355](../../packages/workbench/server/pipeline.ts#L3311-L3355) 中 `popost video template fill --speak` 仍按既有契约生成纯人声 `voice.m4a` 并完成 `speech_check` ASR 质检；**随后在 `popost video render` 产出无损成片后，由 `audio-separation.ts` 执行一次局部 `-c:v copy` 音轨混音封装**：把 `voice.m4a`（响度归一化 `-16 LUFS`）与 `inputs/bgm.wav`（按 `bgmGainDb` 调节，默认 `-12 dB`，并在配音段自动微闪避 `-4 dB`）混为最终 `48kHz stereo AAC` 封装回 `final.mp4`。零视频重编码、耗时 `< 2s`、完全不破坏 `skills/popost` 既有字幕/渲染管线。
3. **改词配音与口型同步自适应 + `edit-contract.ts` 音频契约升级（P0 修正项）**：
   - 拆解阶段结合现有 `YuNet` 人脸检测与 ASR 时间戳，为每个镜头自动标记 **`speakingOnCamera: boolean`**（说话期间目标主角是否正面露脸讲话）。
   - **非露脸 / 背影 / 商品特写 / 旁白镜头**：直接走「局部替换画面 + 分离原 BGM + 新克隆/TTS 配音 + 重绘字幕」，**零额外口型视频费用**。
   - **正面出镜口播镜头**：读取 `/v1/video/integration-profile` 判断模型是否接受 `reference_audios`（[gen.mjs:247,826,886](../../skills/popost/tools/video/gen-openai-compatible/gen.mjs#L247) 底层已原生支持）：
     - 若支持 → 同步升级 [edit-contract.ts:40,73,106-111](../../packages/workbench/server/edit-contract.ts#L40)：将 `audios` 路径列表与 `refAudioSha256`、`generate_audio` 完整纳入 `editWireBody`、`editFingerprint` 与 `editGeneratorReqHash`，经步骤②预检确认后送入音驱视频编辑；
     - 若当前网关不支持 → 在步骤②高亮标注该镜为正面口播，引导用户三选一：① 仅将该镜切为 `ai_reshoot`（Wave 3 原生无缝衔接）② 该镜保留原声不改词、其余旁白镜改词配音 ③ 知情确认纯配音叠加。

---

### 3.4 子系统 C：原片硬字幕本地 ROI 关键帧 LaMa 擦除 + 新花字与后置 CTA

1. **直接复用 `ref/text.json` 零重复造轮子（P1 修正项）**：
   - `skills/popost` 的 `describe` 阶段在开启 OCR 后已持久化 `ref/text.json`（[text/types.ts:16-39](../../skills/popost/src/video/text/types.ts#L16-L39)），每个 `TextCue` 原生包含 `text`、`start`/`end`（源视频精确帧号）、`box: [x, y, w, h]` 与 **`role: 'caption' | 'title' | 'label' | 'watermark' | 'in-picture'`**！
   - S08 无需重写 OCR 聚类与分类器，直接读取 `ref/text.json` 映射为 `captionErase.boxes[]`：**默认 `erase = (cue.role !== 'in-picture')`**，天然把画面固有的地铁灯箱广告字与商品包装字设为保留，把叠加字幕/角标设为擦除，同时允许用户在步骤②预览帧上逐框点选覆盖。
2. **CPU 预算受控的 ROI 关键帧 LaMa 修复管线（P0 修正项 — `hard-caption-erase.ts` + `tools/erase_captions.py`）**：
   - 严禁对 375–1500 帧执行逐帧 `lama_fp32.onnx`（`neural_plate.py:13-29,121` 实证单模型为 208MB `512×512` CPU ONNX）。
   - 采用 **「局部 ROI 裁剪 + 关键帧推理 + 仿射传播」** 管线：
     1. 按时间重叠合并擦除框，向外扩充上下文边距裁剪为局部正方形 ROI（缩放至 `<=512×512`，保持字幕区超高局部像素清晰度而非整帧 1080p 压扁）；
     2. 静态字幕镜头仅做 **1 次关键帧 LaMa 推理**，动态/运镜镜头每 `0.5–1.0s` 采 1 关键帧，**全片硬预算上限 `<= 24` 次推理 / `<= 60s` CPU 耗时**；
     3. 非关键帧直接复用 [neural_plate.py:98-115](../../packages/workbench/tools/neural_plate.py#L98-L115) 同款 `register()` 仿射变换（`warpAffine`）与相邻帧时域中值平滑，羽化贴回原 1080p 底片产出 `inputs/ref-clip-clean.mp4`；缺失 `lama_fp32.onnx` 时自动降级 OpenCV Navier-Stokes `inpaint` 并提示用户；
     4. 当同时启用局部换人/换品时，擦除后的 `ref-clip-clean.mp4` 自动作为局部合成底图（并把其 SHA-256 纳入 `editInputKey`）。
3. **新花字重绘与「质检后无损拼接」尾帧 CTA（P0 修正项）**：
   - 新文案花字继续通过 `skills/popost/src/video/retarget/` 与 `popost video template fill` 按原片字数容量与时间轴渲染；
   - **保护 `fidelity.ts` 切点与时长质检（[fidelity.ts:53-70](../../packages/workbench/server/fidelity.ts#L53-L70)）**：若用户开启 1–3 秒品牌尾帧 CTA 卡片（纯本地 HTML/Chrome 渲染，零 MaaS 费），**必须先对与原片等长的主片 `project/out/main.mp4` 执行完整的 `fidelity` + 本地视觉质检，再无损 `concat` 拼接尾帧 CTA 生成最终交付 `project/out/final.mp4`**，并在 `QualityReport.basis` 记录 `ctaTailSec`，彻底杜绝尾帧多出 1 个切点导致质检误报失败。

---

### 3.5 子系统 D：突破 15s 限制与按镜头混合编排（Shot-Level Hybrid Orchestrator）

1. **按切点聚类 `WindowGroup` + 孤立 `<4s` 镜头「上下文补齐再裁剪」算法（P0 修正项 — `shot-hybrid-planner.ts`）**：
   - 针对 `15s < duration <= 60s` 视频，按实测切点 `referenceShots` 将连续的 `local_edit` 镜头贪心聚合成多个 `WindowGroup`（每组严格 `4s <= dur <= 15s`，永不在镜头中间切断）。
   - **孤立 `<4s` 镜头边界处理**（例如 `examples/source.mp4` 镜 2 仅 `3.12s`，或爆款短镜 1.5–3s，若其前后镜头被设为 `user_broll_replace`/`ai_reshoot` 导致无法直接满足 [source-edit.ts:10-14](../../packages/workbench/server/source-edit.ts#L10-L14) 的 `4s` 下限）：
     - **算法（Context-Padded Edit Window）**：只要原片总长 `>= 4s`，系统自动向该镜头的原片前/后对称借用原片上下文帧凑足 `4.0s` 送入 MaaS 编辑（借用帧的跟踪掩码置为空保护区，且在步骤②向用户透明说明「本镜 3.12s 已自动借用原片 0.88s 上下文凑足模型最低 4s 时长，回片后自动裁回 3.12s」）；本地合成阶段先 `muxEdit`/`muxLayers`，再精确裁切回 `[shot.fromSec, shot.toSec]` 参与总片拼装！
     - 若单个连续长镜头本身 `> 15s`，在步骤②高亮提示：允许用户在静音点/动作停顿帧插入逻辑分割点，或将该单镜切为 `ai_reshoot`。

> ✅ **[已拍板 #4]** 孤立 `<4s` 局部编辑镜头行为：**自动借用原片前后上下文补齐至 `4.0s`** 送入编辑并在回片后精确裁回原镜区间，同时在步骤②预检明细中透明标注具体补齐秒数（用户仍可随时改选「保留原镜」或「替换实拍 B-roll」）。

2. **逐镜 4 策略自由混排与零费实拍素材替换**：
   - `keep_original`（原样保留，0 MaaS 费）；
   - `local_edit`（单/多主体局部编辑，走 `source_edit` / 升级版 `muxLayers`）；
   - `ai_reshoot`（定妆照 + I2V 重拍，适配改场景或无 Lip-Sync 网关下的正面改词口播镜）；
   - `user_broll_replace`（上传本地实拍产品/细节视频 `broll_video`，经 `validateVideoUpload` 校验后由 `composer.ts` 自动对齐镜头帧数与画幅，**0 MaaS 费**）。
3. **跨段一致性与统一帧时钟拼装**：
   - 全部 `local_edit` 窗口共享同一套参考图、全局视觉导演一致性约束与分段 `EditTickets` 报价；
   - 渲染阶段由 [composer.ts](../../packages/workbench/server/composer.ts) 按原片精确 `templateClock` 拼接各窗口/重拍/实拍段 → 合入 `AudioMixPlan` 双轨混音 → 渲染新花字 → 主片统一质检 → 可选拼接尾帧 CTA。

---

### 3.6 单体治理（Strangler Extraction）与安全红线清单

- **新增独立后端模块（`packages/workbench/server/`）**：`replacement-slots.ts`、`product-edit.ts`、`multi-layer-orchestrator.ts`、`audio-separation.ts`、`hard-caption-erase.ts`、`shot-hybrid-planner.ts`（外加共享契约 `shared/recipe.ts`）。
- **新增独立前端组件（`packages/workbench/web/src/components/`）**：`ScenarioLauncher.tsx`、`ReplacementSlotChecklist.tsx`、`MultiTargetSelection.tsx`、`AudioMixCard.tsx`、`CaptionEraseControl.tsx`、`ShotStrategyMatrix.tsx`。
- **单体净增红线**：`pipeline.ts`（3454L）、`router.ts`（3253L）、`maas-client.ts`（2124L）、`Step1Inputs.tsx`（1966L）、`Step2ReviewPlan.tsx`（2109L）、`Step4Deliver.tsx`（1284L）仅做薄分发与插槽挂载，单切片每文件净增严控 `<= 60` 行。
- **开源仓库红线守卫**：所有本地工具路径与模型命名遵循开源通用约定；禁止引入任何密钥、私有网关地址、上游私有模型名或 `popost-server` 账户/计费能力；所有文件读写与上传严格复用 `safePath`、`VALID_UPLOAD_ROLES` 白名单与 `validateVideoUpload` 完整解码校验。

---

## 4. 公共测试接缝（Pre-Agreed Testing Seams）

| 测试接缝 | 公共接口 / 契约边界 | 锁定的核心行为与高危陷阱 | 验证方式 |
|---|---|---|---|
| **语义冲突与导演保护** | `editIntent()` / `editConflict()` / `directPortrait()` | 「保持广告牌人物、白西装女生、背景行人不变」不再误报；直接矛盾语句严格拦截；AI 导演 3 镜观察零丢失 | Vitest (`edit-intent.test.ts` + `director.test.ts`) |
| **SQLite v4、多槽上传与旧任务兼容** | `WorkbenchDb` (`user_version=4`) + `deriveRecipeFromLegacyJob()` + `POST /api/jobs/:id/upload` | 老库无缝升级；`recipe_json=null` 推导无损；`layer_ref_image`/`broll_video`/`bgm_audio` 多槽读写、白名单校验与级联删除干净 | Vitest (`db.test.ts` + `recipe.test.ts` + `router.test.ts`) |
| **升级版 `muxLayers` 软羽化与 Z-Order** | `muxLayers()` + `muxEdit()` (`onLayer` 双平面) + `multi-layer-orchestrator.ts` | 人物层透传 `portraitEdit` 并保留 `768×432` 2× 软羽化与风险点；`z_order` vs `source_wins` 准确；单层失败重跑跳过已完成层（0 重复扣费） | Vitest (`layer-edit.test.ts` + `instance-guard.test.ts` + `multi-layer.test.ts`) |
| **多图与音驱预检契约** | `EditTickets.prepare/take()` + `checkEditProfile()` + `editWireBody()` + `productionQuoteKey()` | 动态校验 `max_images: images.length` 与全部图字节；多图超限自动预缩放；`reference_audios`/`generate_audio` 进入哈希与报价；任意参数改动旧票据强制失效 | Vitest (`edit-contract.test.ts` + `router.test.ts`) |
| **音频分离、合流混音与口型降级** | `audio-separation.ts` + `source-edit.ts` + `pipeline.ts` 渲染后混音 | 本地 venv 走 Demucs、缺失降级 FFmpeg 闪避；`voice.m4a + bgm.wav` 无损混音不重编码视频；正面口播无音驱网关时步骤②清晰分流 | Vitest (`audio-separation.test.ts`) |
| **`ref/text.json` 擦字幕预算与后置 CTA** | `hard-caption-erase.ts` + `erase_captions.py` + `fidelity.ts` | 默认仅擦除 `role !== 'in-picture'`；ROI 关键帧推理 `<=24` 次 / `<=60s` 预算受控；尾帧 CTA 在主片 `fidelity` 质检后无损拼接，零误伤切点评分 | Vitest + Python 单测 (`hard-caption-erase.test.ts`) |
| **60s 切点分段与 `<4s` 上下文补齐** | `shot-hybrid-planner.ts` + `composer.ts` | 永不在单镜中间切断；孤立 `<4s` 局部编辑镜自动上下文补齐至 `4s` 并在合成前裁回原镜头精确帧区间；实拍 B-roll 0 费且总时长误差 `<=1 帧` | Vitest (`shot-hybrid-planner.test.ts`) |
| **三入口统一与状态对称性** | `App.tsx` + `SidebarJobs.tsx` + `ScenarioLauncher` + `ReplacementSlotChecklist` + `MultiTargetSelection` | 欢迎页/侧栏/步骤①预设一致；勾/消槽位可逆；切任务 ID 彻底重置；失败保留表单并解锁按钮；步骤④无重复操作按钮 | Vitest (`jsdom`) + Chrome 实测 |

---

## 5. Wave 0–3 垂直切片施工 DAG（`S00..S12`）

| 切片 | Wave | 端到端施工目标 | 前置依赖 | 可并行组 | 涉及文件域（新建 / 薄接入 `<=60L`） | 验收标准（DoD） |
|---|---|---|---|---|---|---|
| **S00** | Wave 0 | 实测缺陷清零：修复 `edit-intent` 旁观者误报 + 降级无字幕 `fill` 英文警告 + 去重步骤④按钮 | 无 | P0-A | `edit-intent.ts`, `director.ts`, `pipeline.ts`(薄), `Step4Deliver.tsx`(薄), `QualityReview.tsx` | 真实 15s 样例 AI 导演 0 观察丢失、预检一次通过；步骤④无重复按钮；`npm run check` 全绿 |
| **S01** | Wave 0 | 数据与上传底座：`ReplicationRecipe` 契约 + SQLite `user_version=4` + 多槽 `AssetRole` & `VALID_UPLOAD_ROLES` 扩展 + 旧任务推导 | 无 | P0-B | `shared/recipe.ts`, `shared/types.ts`, `db.ts`, `router.ts`(薄) | 老任务读取/执行零回归；新 `recipe_json` 与多槽上传校验测试全绿 |
| **S02** | Wave 1 | 三入口统一与两层交互 UI：欢迎页/侧栏/步骤①共享 `SCENARIO_PRESETS` + 替换清单 + 多色标框选器 | S01 | P1-A | `ScenarioLauncher.tsx`, `ReplacementSlotChecklist.tsx`, `MultiTargetSelection.tsx`, `App.tsx`(薄), `SidebarJobs.tsx`(薄), `Step1Inputs.tsx`(薄) | 三入口预设一致；4 场景一键初始化；切任务/失败态零脏状态 |
| **S03** | Wave 1 | 「一键换品」专属流与 `edit-contract` 多图升级：多角度参考图预缩放/拼图、手持与大屏提示词、商品 OCR/比例质检 | S01, S02 | P1-B | `product-edit.ts`, `edit-contract.ts`, `edit-review.ts`, `tools/instance_check.py` | 解除 `max_images: 1` 硬编码；单换商品/大屏全链路跑通，商品文字与遮挡风险可见 |
| **S04** | Wave 1 | 升级版 `muxLayers` 多主体工业化：透传 `portraitEdit` + 2× 软羽化双平面 + Z-Order 裁决 + 智能双策略 + 分层预检/独立收据 | S01, S03 | P1-C | `multi-layer-orchestrator.ts`, `layer-edit.ts`, `instance-guard.ts`, `edit-contract.ts`, `EditPreflightReview.tsx` | 同片「换人 + 换礼盒」发丝无锯齿、Z-Order 遮挡自然；预检逐层列清费用；单层失败不重付成功层 |
| **S05** | Wave 1 | 步骤④分层复核与单层局部重生成（仅重跑指定图层后秒级本地重合成） | S04 | P1-D | `DirectorDelivery.tsx`, `QualityReview.tsx`, `Step4Deliver.tsx`(薄), `router.ts`(薄) | 步骤④按层展示风险点；仅重跑商品层时不重付人物层并原子刷新 `final.mp4` |
| **S06** | Wave 2 | 本地音频分离保 BGM（可选 Demucs venv + 自定义命令 + FFmpeg 闪避兜底）与渲染后无损双轨混音器 | S01 | P2-A | `audio-separation.ts`, `tools/separate_audio.py`, `config.ts`, `AudioMixCard.tsx` | 有/无 Demucs 环境均跑通；克隆配音后原片 BGM 清晰保留、零视频重编码 |
| **S07** | Wave 2 | 原片编辑 × 改文案/换声音打通 + `speakingOnCamera` 识别 + `edit-contract` 音频驱动契约升级与三级口型分流 | S02, S06 | P2-B | `source-edit.ts`, `edit-contract.ts`, `pipeline.ts`(薄), `Step2ReviewPlan.tsx`(薄) | 解除 `source_edit` 禁克隆限制；旁白镜直接换声保 BGM；正面口播镜按网关能力精准分流 |
| **S08** | Wave 2 | 硬字幕本地 ROI 关键帧 LaMa 擦除（直消费 `ref/text.json`）+ 擦除框点选 + 同节奏新花字 + 质检后无损拼接尾帧 CTA | S01, S07 | P2-C | `hard-caption-erase.ts`, `tools/erase_captions.py`, `CaptionEraseControl.tsx`, `fidelity.ts`(薄) | 擦除角标不伤 `in-picture` 广告字；CPU 推理 `<=60s` 受控；尾帧 CTA 不触发 `fidelity` 切点误报 |
| **S09** | Wave 3 | 突破 15s：切点窗口聚类 `WindowGroup`（≤60s）+ 孤立 `<4s` 上下文补齐再裁剪 + 分段 `EditTickets` 断点续跑 | S04 | P3-A | `shot-hybrid-planner.ts`, `edit-contract.ts`, `pipeline.ts`(薄) | 30–60s 长片按切点分段编辑，孤立短镜补齐再裁回无穿帮，跨段时钟零漂移 |
| **S10** | Wave 3 | 按镜头混合策略矩阵 UI 与 `user_broll_replace` 零费实拍产品素材替换 | S02, S09 | P3-B | `ShotStrategyMatrix.tsx`, `composer.ts`, `Step2ReviewPlan.tsx`(薄) | 同任务内混用「镜1换人 + 镜2实拍素材 + 镜3换礼盒 + 镜4重拍」，全片帧率/时长精确对齐 |
| **S11** | Wave 3 | 跨镜一致性锁定与步骤④交付页一键接力（「基于当前成片创建派生任务继续换品/改配音」） | S05, S08, S10 | P3-C | `director.ts`, `router.ts`(薄), `DirectorDelivery.tsx` | 跨段主体形象连贯；接力任务继承时钟与质检基线，原任务成果不被破坏 |
| **S12** | Wave 3 | 全链路真片回归验收与文档收口（15s 换人+换礼盒+擦字幕换声 & 30s+ 混合编排） | S00–S11 | P3-D | `packages/workbench/README.md`, 集成测试套件 | `npm run check` 全绿 + Chrome 多分辨率 0 报错 + 真实素材端到端验收通过 |

> ✅ **[已拍板 #5]** Wave 1 里程碑验收：**Wave 0 + Wave 1 完成后即刻先行真片验收**——使用本地 [source.mp4](../../examples/source.mp4) 跑通「同片把前景男生换成 [image.png](../../examples/image.png) + 把手中橙色礼盒换成新品图」端到端闭环，确认升级版 `muxLayers` 软羽化与 Z-Order 画质及费用体验后再推进 Wave 2。

---

## 6. 显式 Non-Goals（范围边界）与兼容回滚预案

### 6.1 显式不做（Non-Goals）
1. **不引入云端账号、算力钱包、支付订单与社区模板库**（严格属于私有 `popost-server` 范畴，本仓库坚持本地 BYOK 单机模式）。
2. **不自动联网下载大型本地权重文件**（Demucs / LaMa / SAM 2 / CLIP 均坚持离线手动放置 + 自动探测 + 缺失优雅降级）。
3. **不提供跳过预检与人工确认的无人值守批量扣费模式**（任何新增图层、分段、上下文补齐或音驱调用均须在步骤②明示估算与预留上限）。
4. **不做实时直播流换脸或 4K 超长电影级剪辑**（聚焦 4–60s 商业短视频爆款复刻核心场景）。
5. **不侵入改动 `skills/popost` 核心字幕/渲染协议，不破坏既有 Popost Studio 导出同步接口**。

### 6.2 向后兼容与快速回滚预案
- **存储向前向后兼容**：`jobs.recipe_json` 为可空新增列，所有老列持续双写；若需要代码回退，旧版本直接忽略 `recipe_json` 仍可正常读取、播放与导出全部历史任务。
- **按能力零耦合隔离**：每个 Wave 均以纯函数能力门控隔离（如 `recipe.layers.length > 1`、`recipe.audioMix.mode !== 'keep_original'`、`recipe.captionErase.enabled`、`recipe.shotPolicies?.length`）。单目标一键换人与传统按镜头爆款复刻走原稳定路径，任意新切片出现异常时可单切片独立回滚。

---

## 7. 业务决策锁定汇总表（已全部拍板）

| 编号 | 所在章节 | 核心业务/产品取舍 | 最终锁定结论 |
|---|---|---|---|
| **#1** | §2.1 | 首页场景卡数量 | **Wave 1 先上 4 张、Wave 2 补第 5 张「出海翻译换声」** |
| **#2** | §3.2 | 单图层商品参考图上限 | **`1–3 张`** |
| **#3** | §3.2 | 多主体像素重叠默认策略 | **默认 `z_order`（手持商品 > 人物 > 大屏），支持切回 `source_wins`** |
| **#4** | §3.5 | 孤立 `<4s` 局部编辑镜头 | **自动借上下文补齐至 `4s` 并在预检标出补齐秒数** |
| **#5** | §5 | Wave 1 里程碑验收 | **Wave 0+1 完成后立即用 `source.mp4` 跑「换人 + 换礼盒」先行真片验收** |
