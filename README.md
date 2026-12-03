# chunks-q-factual · 教材/陈述性文献的知识驱动问题生成器（chunks-q 的 factual 专版）

chunks-q-factual 是 [chunks-q](../chunks-q) 按 research / factual 拆分后的 **factual（教材/陈述性著作）专版**，采用**知识驱动（knowledge-driven）四阶段管线**：读取上游 [md-chunks](../md-chunks) 的分块产物，先做**科学内容分析与知识提取**（Stage 1，按「每 N 字符约 1 个知识点」的引导配额产出知识清单），再对每个知识目标在**三个统一问题视角**中动态规划（Stage 2：descriptive 描述与概念 / relational 关系与解释 / integrative 整合与综合），然后只执行被推荐的规划项生成问题（Stage 3），最后**暂停等待人工审阅**（Stage 4：接受 / 拒绝 / 编辑，默认不自动运行重合度检查）。research 科研文献的差异化角色策略在 chunks-q 项目中，本工具不涉及。

**LLM 走 OpenAI 兼容直连**（本地 llama-server / DeepSeek 等）。

流水线位置：

```
… → md-chunks(research 版，切分) → 【chunks-q-factual】→ q-a(答案生成)
```

架构总览（旧「chunk → 多个 GA pair 各自生成 → 重合度自查」管线已被本管线替换，不再是默认执行路径）：

```
Chunk
  |
  v
Stage 1: 科学内容分析与知识提取（字符→知识点配额，guidance 而非硬性）
  |
  v
Scientific Knowledge Inventory（知识命题/类型/价值/定量地位 + 关系）
  |
  v
Stage 2: 问题视角规划（三视角动态选择；低价值目标直接排除）
  |
  v
Question Perspective Plan
  |
  v
Stage 3: 知识驱动问题生成（只执行被推荐的视角）
  |
  v
Candidate Question Pool
  |
  v
Stage 4: 人工审阅（awaiting_manual_review）
  |
  +----> 接受 / 拒绝 / 编辑（浏览区逐问操作）
  |
  +----> 可选：重合度复核（浏览区「只检查」，手动触发）
  |
  v
Final QA Dataset（finalized）
```

## 启动

```bash
cd "/mnt/d/git project/chunks-q-factual" && npm start    # http://localhost:3218（PORT=xxxx 可换）
```

本地 llama-server 在外部自行启动，接口地址填入设置页 primary 模型。运行队列前会自动**预检模型服务**（先探 `/health`，失败降级为一次极小补全；失败即中止并给出诊断，不再盲跑）。
注意显存预算：llama-server 的 `--ctx-size` 决定 KV 池**启动即预分配**的显存，请按最大分块设置（本工具单次调用峰值 ≈ 最大分块字符数/3.5 + 8K 输出 token），显示器与推理同卡时再为桌面预留 ≥6GB——否则首次计算就可能触发驱动级黑屏。

## 文件夹扫盘（成对产物约定，区别于 research 版）

指定一个文件夹（如 `/mnt/d/try/md-q`）后做**次级递归扫描**：凡某个文件夹下**同时**存在
`<stem>-chunks.md` 与 `<stem>-chunks.jsonl`（上游 md-chunks 的成对产物），即把该 **-chunks.jsonl 加入任务队列**；
**输出保存在 chunks 文件夹下的 `<stem>-q/` 子文件夹**（全部产物落在子文件夹中）。

- 只扫到不成对的 jsonl（缺 `-chunks.md`）不入队；
- **输入/输出路径均可弹窗选择**（与 qa-r / q-a-factual 同款交互）；输出目录留空 = 各输入旁的 `<stem>-q/`；
- **Chunk 级试跑选择**：文件模式下可点「选择要处理的 chunks…」读取当前单个 `-chunks.jsonl` 的块结构；复选框默认全部未勾选，**未勾选任何块 = 默认处理全部**；勾选后仅处理选中的 chunk index，适合大文献先试跑。当前选择仅支持单个输入文件；部分处理时输出只包含选中块，建议单独指定输出目录，避免覆盖全量结果。`-q-meta.json` 记录 `totalChunks` 与 `selectedChunks`。
- **浏览结果位置**：同一 `-chunks.jsonl` 可能有多处产物；浏览页按 `createdAt`/mtime 自动选**最新**，并提供「结果位置」下拉切换；
- 本项目自身产物（`-q.jsonl` / `-q-all.jsonl`）不能作为输入。

## 知识驱动管线（四阶段）

- **Stage 1 科学内容分析与知识提取**：每块一次调用。角色为 Scientific Content Analysis and Knowledge Mapping Expert——不是摘要：产出结构化**知识清单**（`chunk_overview` + `knowledge_inventory`：命题/知识类型/科学价值/普适性/定量地位/独立价值 + `knowledge_relations` 显式关系）。严格区分一般科学原理、典型经验范围、研究专属发现、研究专属拟合参数与附带数值细节；不做过度碎片化，也不把无关概念合并成一条命题。**不打视角标签、不生成问题**；输出 JSON 经代码校验（唯一 ID、合法枚举、关系引用有效 ID），无效输出报错重试，重试仍失败则该块标记失败、**不得静默进入 Stage 2**。
- **Stage 2 问题视角规划**：每块一次调用。角色为 Scientific Question Perspective Planning Expert——对每个知识目标做**视角选择**（descriptive / relational / integrative，定义见 `server/ga.js`），允许多视角（当它们产生真正不同的问题）、允许零视角（低价值/不可考目标进入 `excluded_knowledge_targets`）；视角竞争时优先科学深度、推理价值、可迁移性与更低重合风险。**本阶段不生成最终问题**；引用不存在的知识 ID、无效/停用视角在代码侧剔除。
- **Stage 3 知识驱动问题生成**：每块一次调用，输入 = 原文 + 知识清单 + 视角规划。**只执行被推荐的规划项**（未选视角不执行、不跑三次全文扫描）；输出 `{perspective, knowledge_targets, question}`，代码侧校验视角必须被规划推荐、知识 ID 必须存在、问题文本去重。来源忠实 + 问题自包含 + 文献引用控制（去书目信息、保留冠名术语）；同一知识目标可在测试**真正不同方面**时产出多个问题；integrative 必须整合至少两个知识目标且整合必要。
- **Stage 4 人工审阅**：Stage 3 完成即落盘并把工作流置为 `awaiting_manual_review`。**默认不自动运行重合度检查**（`pipeline.qOverlap.enabled` 默认 false）；在浏览区逐问**接受 / 拒绝 / 编辑**（写回 q/q-all/stats/review/status，`manualReview` = accepted/rejected/edited，人工结论覆盖自动剔除标记），完成后点「**完成审阅**」→ `finalized`。重合度复核是**可选步骤**（浏览区「只检查」，块内/跨块可选），审阅完成不依赖它。

**GA = question perspective**：GA 不再是独立生成器，不逐块分配、没有 always/trigger 分配方式；GA 标签保留在每个问题的主视角上（`perspective` 字段，`gaPair` 字段镜像它以兼容下游 q-a/浏览/统计契约）。公式类知识由 relational 视角覆盖（数学结构/参数含义/假设/适用条件），不再有独立 formula GA。

## 配额：字符 → 知识点

- 旧「每 N 字符 1 个问题」已替换为「**每 N 字符提取约 1 个知识点**」（`taskConfig.knowledgePointLength`，默认 2000；旧 `questionGenerationLength` 自动迁移）。配额**只引导 Stage 1**，最终问题数由 Stage 2 视角规划与科学价值决定——知识点少可以少提、内容密集可以多提，不为凑数拆分概念、不为凑数合并概念；
- 任务区「**知识点数量预览**」按当前设置给出每块 Stage 1 的引导配额（零 LLM 调用）。

## 问题策略（保留的生成约束）

- **知识驱动的提问**：一次调用只输入一个 chunk，**supplied text 是完整来源边界**；不得假设能看到其他 chunk、不得用外部知识补全；跨块关系只能来自原文显式建立的联系（前提包 premise 随 chunks.jsonl 到达时注入 Stage 3，仅供理解、答案仍须出自本块）；
- **问题自包含与负担**：问题需 context-independent、target-identified；计算题需 computational completeness；多个组成部分只有科学上相互依赖时才可同题；
- **语言选项**：保留 `language=zh-CN` 选项，但提示词统一英文；
- **问题格式自查（双重）**：规则式（零 LLM）命中 "in the passage / the text states / as mentioned above / Figure 2.1 / 文中 / 本章" 等已知来源指向表述即剔除（`excludedBy="format"`）；LLM 轮（judge，可关）按核心原则判定**能否脱离来源文本独立成立**（`excludedBy="formatLlm"`）。不能把 source / passage / material 当全局禁词——carbon source、Drake Passage 等科学表达保留；
- **科学知识优先于书目引用**：不携带作者-年份引用；保留 Redfield ratio / Monod kinetics / Droop equation 等标准冠名术语；
- **Q 检查 / 抽样对比**：保留（judge 打分低于阈值剔除；抽样对比只记录不剔除，参考问题使用遗留通用模板）；
- **多轮追问**：保留（数学轨——知识目标定量地位为 quantitative/formula_based——或证据句实际调用文献引用的问题成链；同证据问题按 descriptive→relational→integrative 深入顺序合并为系列链）；
- **独立重合度复核按钮**（浏览区，可选块内/跨块）：只对已有 q-all 重查一次，更新剔除标记，**不重跑问题生成**；运行后工作流状态推进为 `overlap_audit_completed`；块内报告 `<stem>-q-within-chunk-check.md`，跨块报告 `<stem>-q-cross-chunk-check.md`；
- **自查修正（self-check correction）**：保留为手动/可选工具（`pipeline.selfCorrect.enabled` 默认关闭；浏览区「自查纠错」可独立运行）；对格式拒绝的 chunk+视角用**遗留逐 GA 模板**整块重跑一次再自查，不再继续修正；
- **提示词库**（设置页，零 LLM 调用）：下拉集中预览全部运行时提示词——Stage 1 知识提取、Stage 2 视角规划、Stage 3 问题生成、多轮追问、块内/跨块重合度（可选）、格式自查、Q 检查、抽样对比，以及 **GA 视角库当前启用视角定义的统一预览**。三阶段提示词为内置模板（单一事实源 `server/prompts.js`，预览与执行同源）；旧逐 GA 基础模板已降级为遗留模板（仅供自查修正 / 抽样对比参考问题在后台使用），不再作为活动生成提示词列出，亦不再提供编辑入口。

## 产物（在 -chunks.jsonl 同目录的 `<stem>-q/` 子文件夹中）

| 文件 | 内容 |
|---|---|
| `<stem>-q.jsonl` | **保留的**问题（q-a 只读这个）：每行 `{id, question, gaPair(=主视角), perspective, knowledgeTargets, manualReview, track, chunkIndex, chunkName, chunkContent, evidence, qCheck, qOverlap, sampleCheck, tokens, …}`；`evidence` 为代码自动回定位的可选字段 |
| `<stem>-q-all.jsonl` | 全部问题（含被剔除的，`excluded:true` + 原因，供浏览标红与人工审阅） |
| `<stem>-q-knowledge.jsonl` | **Stage 1 知识清单**（逐块：chunk_overview + knowledge_inventory + knowledge_relations + 配额与 tokens） |
| `<stem>-q-plan.jsonl` | **Stage 2 视角规划**（逐块：perspective_plan + excluded_knowledge_targets + tokens） |
| `<stem>-q-stats.json` | 统计表单（总数/各视角/manualReview 审阅计数/重合度/抽样/tokens 按阶段与按块归属） |
| `<stem>-q-review.md` | 分块 + 问题离线审阅文件（纯英文，剔除问题带 ❌，含审阅标记与知识目标） |
| `<stem>-q-audit.md` | **生成审计报告**（人读）：三阶段提示词快照与实例化记录、逐块知识清单与视角规划表、块内/跨块重合度提示词、全部生成问题、每问判定链（含人工审阅闸门）与最终保留/剔除原因 |
| `<stem>-q-pipeline-prompts.md` | **三阶段参考文件**：只含 Stage 1/2/3 流程介绍、每阶段当前提示词、三个问题视角（descriptive / relational / integrative）定义与启用状态；不含知识清单、问题、检查结果或日志 |
| `<stem>-q-audit.json` | 审计报告的结构化版本 |
| `<stem>-q-self-check-correction.md` | 自查修正报告（可选工具运行时写出） |
| `<stem>-q-cross-chunk-check.md` / `<stem>-q-within-chunk-check.md` | 手动重合度复核报告 |
| `<stem>-q-status.md` | 精简问题状态（ID / Chunk / 问题 / 保留或舍弃 / 剔除来源 / 说明 / 重合对象） |
| `<stem>-q-prompts-preview.md` | 重合度自查提示词预览（零 LLM；其余提示词见设置页「提示词库」） |
| `<stem>-q-refs.json` | 参考文献快照（自 md-chunks 的 `-refs.json` 转发，存在才写） |
| `<stem>-q-meta.json` | 运行元数据（`pipeline: "knowledge-driven"` + `workflow` 工作流状态 + 三阶段提示词 md5 + 配额口径） |
| `<stem>-q-parts/` | **分块缓存**（临时）：每块问题 `chunk-<块号>-<内容哈希>.jsonl` + Stage 1/2 `knowledge-<块号>-<内容哈希>.json`（Stage 2 完成即写，中断重跑可复用）；全部合并成功后自动清理 |

**工作流状态**（`-q-meta.json` 的 `workflow` 字段）：`awaiting_manual_review`（生成完成，等待人工审阅）→ 手动重合度复核后 `overlap_audit_completed` → 「完成审阅」后 `finalized`。**手动审阅是合法终点**——不运行重合度复核也可以直接完成审阅；各阶段（知识提取/视角规划/问题生成/人工审阅）的计数与状态同文件可查。

**下游兼容**：q-a 只消费 `question` 与 chunkContent 上下文；`perspective` / `knowledgeTargets` / `manualReview` 为新增元数据，不影响答案生成；旧版产物（无新字段）浏览/审阅/复核均兼容读取。

**审计报告**：报告以「三阶段提示词快照 → 逐块知识清单与视角规划 → 全部问题 → 逐项检查 → 最终判定」组织，可回答「这条问题为什么留下/被剔除」「这个知识目标为何没变成问题」，并支持提示词版本对比。

**断点续跑**：不勾选「覆盖已存在文件」时，已处理完的块直接载入缓存；**Stage 2 已完成但 Stage 3 中断的块**重跑时复用知识清单与规划缓存、只重跑 Stage 3。Q 检查 / 抽样对比在合并后统一执行。

产物内容统一纯英文；Web 界面与日志保持中文。

## CLI / 测试

```bash
node scripts/run-files.js <chunks.jsonl...> [--out <目录>]   # 缺省 --out 为各 jsonl 所在文件夹
npm test                                # 离线自测（176 项：三阶段校验/动态触发/审阅操作/迁移/兼容）
node scripts/e2e-mock-llm.js            # 端到端（mock LLM）：真实管线落盘 + 人工审阅 + 工作流推进 + 失败路径
```

## 端口约定（家族）

| 项目 | 端口 |
|---|---|
| md-chunks（research 切分） | 3216 |
| chunks-q（research 问题生成） | 3217 |
| **chunks-q-factual（本工具）** | **3218** |
