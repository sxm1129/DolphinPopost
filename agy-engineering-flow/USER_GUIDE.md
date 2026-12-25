# Antigravity / Codex / Grok 工程技能套件 (`v2.10.0`) 完整调用与使用指南

- **适用版本**：`v2.10.0`（2026-12-21 收官定稿 — 瘦身与硬拦截闭环：`<=3.2KB` 精简全局路由 + Mode E 渐进式拆分参考文件 + `PreToolUse` 封堵 `>150KB` `<=300` 行窗口与任意 `>500KB` 文本 `edit_file` 绕过 + BullMQ/NestJS `@OnEvent`/i18n 点路径跨层调用追踪 + `--live-smoke` 真实仓库端到端基准 + 48 项扫描单测 & 12 项行为契约 Eval）
- **三端同构入口**：
  - **Google Antigravity**：`/agy-*`（插件目录：`~/.gemini/config/plugins/agy-engineering-flow/`）
  - **OpenAI Codex**：`$codex-*`（技能目录：`~/.codex/skills/codex-*/`、`~/.codex/AGENTS.md`）
  - **Grok Builder / Cursor**：`/grok-*`（技能与代理目录：`~/.cursor/skills/grok-*/`、`~/.cursor/agents/grok-*.md`、`~/.cursor/rules/grok-engineering-flow.mdc`）

---

## 一、三端 9 大命令一页速查表

所有命令均支持**零参数直接回车**（自动继承当前对话闭合集与冻结残留，或按 `git status` 识别目标），也支持传入路径、分支或模式参数：

| 技能职责 | Antigravity | OpenAI Codex | Grok / Cursor | 零参数 / 常用模式 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 一站式自主闭环** | `/agy-plus` | `$codex-plus` | `/grok-plus` | 三轮单调收敛漏斗（`R1 → R2 → R3` + 1 次 `<=10` 行 R3 微修快道）+ **Mode E `deep`/`audit-loop`**（1 次深审 → 四桶分诊 → `max_batches=3` 新 worker 批收敛 → 可选 `include-opt` 1-shot 自动回滚）；默认 **`exit=p1`**（严格零 P2 传 `exit=p2`） |
| **2. 代码与方案审查** | `/agy-codereview` | `$codex-codereview` | `/grok-codereview` | Model-C 工作区基线；默认 `exit=p1` + `[Hard Violation]`/`[Opt]` 封顶；首屏 `结论：STOP\|FIX\|OPTIONAL` + 4 态 **`提交判定`** + 覆盖诚实度 + `反例：`；支持 `milestone` / `deep all` 2 轮交叉反证 |
| **3. 排障与批量热修** | `/agy-bugfix` | `$codex-bugfix` | `/grok-bugfix` | 修改前先列 3–5 行 `PATCH_PLAN`（建议单批 `<=10` 文件 / `<=500` 行 diff）；有界相邻清理（`>2` 额外文件入 `已接受残留`）；强制真实路径非 mock 测试；0 改动直接停 |
| **4. 垂直切片开发** | `/agy-dev` | `$codex-dev` | `/grok-dev` | 承接方案；先跑全仓 `State Flow git grep` 扫平行入口，按本仓规范公共接缝 TDD，输出 `Plan vs Implementation` 与 `提交闭合集` |
| **5. 按栈原生验证** | `/agy-test` | `$codex-test` | `/grok-test` | 仅跑本仓真实工具链（Go/三库/Bun/pnpm/npm）+ **Real-Path Coverage Check** + 4 态 **`提交判定`**；双通过直接 `闭环：停止迭代` |
| **6. 设计与路线图** | `/agy-design` | `$codex-design` | `/grok-design` | 支持 `quick`（1 轮）、`deep`（自适应 `2–3` 轮 × `3–5` 不可逆分歧）、`ideate`（干净工作区三轴 ROI 探索）与 `wayfinder` 多期路标 |
| **7. 深模块保绿重构** | `/agy-refact` | `$codex-refact` | `/grok-refact` | 扫描高频变更浅模块热点，仓外生成 Before/After HTML 对比卡，Design-It-Twice 双接口保绿重构 |
| **8. 护栏复盘与交接** | `/agy-retro` | `$codex-retro` | `/grok-retro` | 无参 `retro` 只读提炼静态契约护栏提案；上下文 `>=350K` 跑 `handoff` 同模型指针交接 |
| **9. 分支与 Worktree 清理** | `/agy-git-hygiene` | `$codex-git-hygiene` | `/grok-git-hygiene` | Phase 1 只读审计本地分支与 worktree（未合并分支先做语义 superseded 核验）；用户确认后 Phase 2 安全清理 |

---

## 二、4 态「提交判定」与 3 档「交叉比对」速查

### 1. 一眼看懂能不能提交（`提交判定`）
- **`✅ 可直接提交`**：`0 P0/P1/P2` + 范围审查与本仓测试**双通过** + `0 INFRA_BLOCKERS` → 按闭合集提交，push 后分支 `>3` 或有额外 worktree 跑 `/agy-git-hygiene`。
- **`✅ 建议先提交(P2/Opt另开批)`**：`0 P0/P1`（`exit=p1`）+ 审查与测试**双通过** + `0 INFRA_BLOCKERS` → **先落袋提交当前基线**，P2/Opt 另开批次。
- **`🟡 先修 P0/P1 再提交`**：存在可修 `P0/P1`、测试失败、或审查/测试**缺一项未跑** → 按底部唯一 1 条命令推进。
- **`🔴 阻断/待人工拍板`**：`🔴 ESCALATED`（R2 熔断 / `verify_retry>2` / 扫描失败）、`需业务确认`/`需迁移` 或 `INFRA_BLOCKERS` → 人工拍板后再继续。

### 2. 什么时候需要交叉比对？
- **Tier 1（日常单切片 `<=10` 文件）**：单通道 `/agy-codereview` + 对端源码证伪，无需 `/swarm`。
- **Tier 2（修复后复审 `R2_CLOSED_VERIFICATION`）**：**零交叉、零扩围**，仅验上轮清单与 `PATCH_PATHS` 回归。
- **Tier 3（里程碑 / 新子系统 / `>15` 文件 / 安全计费大改 / 合主干前）**：`/swarm /agy-codereview milestone`（2 轮正交视角：技术正确性 vs 产品/UX；严格隔离 `P0/P1` 缺陷与延期路线图，并按 `<=10` 文件拆分修复批次）。**严禁在修复循环内重跑 `deep all`。**

---

## 三、7 阶段黄金组合速查表（Golden Recipes）

*(Codex 把 `/agy-*` 换为 `$codex-*`，Cursor 换为 `/grok-*`)*

| 阶段 | 推荐组合 | 关键纪律 |
| :--- | :--- | :--- |
| **0. 想下一步做什么** | `/agy-design ideate` + `/agy-refact` | **务必先提交当前工作区**；三轴各 `≤3` 项高 ROI 候选 + `Non-Goals` |
| **1. 深度需求对齐** | `/agy-design deep <目标>`（小需求用默认 `quick`）或 `/grill-me` | 先给 `file:line` 锚点，自适应 `2–3` 轮 × `3–5` 不可逆分歧，收敛即停 |
| **2. 高风险方案审计** | `/plan-audit <plan.md>`（或 `/agy-codereview <plan.md>`） | 写代码前先穿透源码证伪，产出 `v+1` 施工版 |
| **3. 实施与闭环收敛** | **自动**：`/agy-plus`（长任务 `/goal /agy-plus`）<br>**手动**：`/agy-dev` → `/agy-test` → `/agy-codereview` ↔ `/agy-bugfix` | 单批 `≤10` 文件 / `≤500` 行；见 `✅` 立即停手提交 |
| **4. 提交与分支卫生** | 显式 `git add -- <closure_paths> && git commit` → `/agy-git-hygiene` | 严禁 `git add -A`；push 后及时清已合并分支与干净 worktree |
| **5. 里程碑全局大审与自动清零** | **只审**：`/swarm /agy-codereview deep all`<br>**审+自动修**：`/goal /agy-plus deep [exit=p2] [include-opt]` | 仅在里程碑跑 1 次 Stage 0；四桶隔离，只自动修 `AUTO_FIX`（`>=2` 批用独立 worktree），`HUMAN_DECISION`/`EXTERNAL_OP` 统一汇总拍板 |
| **6. 复盘与长对话交接** | `/agy-retro`；上下文 `>=350K` 跑 `/agy-retro handoff`（`<200K` 用 `/compact`） | `>=200K` 禁原地切模型 |

---

## 四、三端单源同步与安全边界

- **零未授权外部副作用**：所有技能均不会自动执行 `git commit`、`git push`、`git merge`、生产库写入、部署重启或付费探测。
- **扫描器硬阻断**：`capture-review-context.py` 对全文做 SHA-256 哈希、分离生产 `[EXTERNAL CALLER]` 与 `[TEST/FIXTURE CALLER]`、输出 `coverage` JSON；遇 Git 异常返回 `"ok": false` 立即停机。
- **一键同步与契约校验**（修改 `~/.gemini/config/plugins/agy-engineering-flow/` 后运行）：
  ```bash
  python3 ~/.gemini/config/plugins/agy-engineering-flow/scripts/sync-and-verify-harnesses.py
  ```
