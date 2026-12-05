# chunks-q-factual · 教材/陈述性文献的知识驱动问题生成器（chunks-q 的 factual 专版）

chunks-q-factual 是 [chunks-q](../chunks-q) 按 research / factual 拆分后的 **factual（教材/陈述性著作）专版**，当前采用**复杂度驱动（complexity-driven）十步架构**：知识提取 → 个体问题价值评估 → 确定性配对候选 → LLM 成对关系验证 → 确定性多知识组发现 → LLM 整合验证 → Level 1/2/3 三个独立问题生成分支 → 仅问题格式检查 → 人工审阅。旧三视角不再控制生成；`perspective/gaPair` 仅保留为下游兼容别名（L1→descriptive、L2→relational、L3→integrative）。
**LLM 走 OpenAI 兼容直连**（本地 llama-server / DeepSeek 等）。

流水线位置：

```
… → md-chunks(research 版，切分) → 【chunks-q-factual】→ q-a(答案生成)
```

## 十步架构与依赖

```text
Step 1 Knowledge Extraction
  → Step 2 Individual Value Assessment
      ├─→ Step 7 Individual Generation（Step 2 完成即启动）
      └─→ Step 3 Pairwise Candidate Screening（确定性）
             → Step 4 Pairwise Relationship Validation（LLM 批处理）
                 ├─→ Step 8 Pairwise Generation
                 └─→ Step 5 Multi-knowledge Candidate Discovery（关系图，确定性）
                        → Step 6 Multi-knowledge Integration Validation（LLM 批处理）
                             → Step 9 Multi-knowledge Generation

Step 7 + 8 + 9 → Step 10 Question-only Format Check → Manual Review
```

Level 1 = 一个知识目标；Level 2 = 两个知识目标 + 一条已验证关系；Level 3 = 至少三个连通目标。三个生成分支独立：L3 失败不删除 L1/L2；Step 4 单批失败不牵连其他批；Step 10 只接收问题文本。

## 十步架构执行要点

- **Step 1 科学知识提取**：保留原有知识提取质量；新增 `source_evidence`、`key_entities`、`key_variables`、`key_processes` 与关系 `relation_type` / `direction` / `evidence`；配额只作软引导。
- **Step 2 个体价值评估**：逐知识点输出独立可问性、问题价值与 `relationship_role`（core / supporting_only / exclude）；个体资格与关系参与分开判断。
- **Step 3 配对候选（确定性）**：无论知识点多少都穷举全部两两组合（不设 12 节点门槛）；按显式关系（1.0）、共享科学锚点、词法相似度客观打分，排序后保留最多 **知识点数 × 4** 个候选对；不调用 LLM，不把词汇相似当作关系证明。
- **Step 4 成对关系验证**：每批 8 对验证关系存在、方向、描述、原文证据、图资格与成对问题资格；LLM 通过后按 `value + Step3 客观分` 再排序，最多保留 **知识点数 × 2** 个候选对进入关系图；单批失败不影响其他批。
- **Step 5 多知识组发现（确定性）**：从验证关系图发现 3–5 节点连通路径/汇聚/发散结构，最多保留 **知识点数 × 1** 个候选组；节点必须参与验证边。
- **Step 6 整合验证**：批量（默认 4 组/批，可配 2–4）判断整合必要性、目标必要性、结构与证据；不足 3 个目标不降级为 L2。
- **Step 7/8/9 三分支生成**：独立提示词、独立 plan、独立失败隔离；本地默认并发 1，Level 1 优先启动；每 plan 一题。
- **Step 10 格式检查**：确定性规则 + 可选 `FORMAT_CHECK_PROMPT`；只接收问题文本，不读取 chunk/知识/关系图。
- **缓存/部分成功**：按 chunk 内容哈希 + 缓存版本缓存；存在失败/部分分支的块不写“完整”缓存，重跑会重试失败分支；L3 失败保留 L1/L2。
- **异步处理任务**：网页端「开始处理」以后台 job 运行（`/api/process` 立即返回 `jobId`，前端轮询 `/api/job-status` 流式显示日志），长跑不再出现 Failed to fetch；job 启动前应用设置页当前模型配置，并在日志中记录生效的 max_tokens。

## 配额：字符 → 知识点

- 旧「每 N 字符 1 个问题」已替换为「**每 N 字符提取约 1 个知识点**」（`taskConfig.knowledgePointLength`，默认 1000，每块上限 20；旧 `questionGenerationLength` 自动迁移）。配额**只引导 Step 1**，最终问题数由个体评估、关系验证与科学价值决定——知识点少可以少提、内容密集可以多提，不为凑数拆分/合并概念；
- 任务区「**知识点数量预览**」按当前设置给出每块 Step 1 的引导配额（零 LLM 调用）。

## 问题策略（保留的生成约束）

- **知识驱动的提问**：一次调用只输入一个 chunk，**supplied text 是完整来源边界**；不得假设能看到其他 chunk、不得用外部知识补全；跨块关系只能来自原文显式建立的联系（前提包 premise 随 chunks.jsonl 到达时注入 Step 7/8/9，仅供理解、答案仍须出自本块）；
- **问题自包含与负担**：问题需 context-independent、target-identified；计算题需 computational completeness；多个组成部分只有科学上相互依赖时才可同题；
- **语言选项**：保留 `language=zh-CN` 选项，但提示词统一英文；
- **问题格式自查（双重）**：规则式（零 LLM）命中 "in the passage / the text states / as mentioned above / Figure 2.1 / 文中 / 本章" 等已知来源指向表述即剔除（`excludedBy="format"`）；LLM 轮（judge，可关）按核心原则判定**能否脱离来源文本独立成立**（`excludedBy="formatLlm"`）。不能把 source / passage / material 当全局禁词——carbon source、Drake Passage 等科学表达保留；
- **科学知识优先于书目引用**：不携带作者-年份引用；保留 Redfield ratio / Monod kinetics / Droop equation 等标准冠名术语；
- **Q 检查 / 抽样对比**：保留（judge 打分低于阈值剔除；抽样对比只记录不剔除，参考问题使用遗留通用模板）；
- **多轮追问**：保留（数学轨——知识目标定量地位为 quantitative/formula_based——或证据句实际调用文献引用的问题成链；同证据问题按 Level 1→2→3 深入顺序合并为系列链）；
- **独立重合度复核按钮**（浏览区，可选块内/跨块）：只对已有 q-all 重查一次，更新剔除标记，**不重跑问题生成**；运行后工作流状态推进为 `overlap_audit_completed`；块内报告 `<stem>-q-within-chunk-check.md`，跨块报告 `<stem>-q-cross-chunk-check.md`；
- **自查修正（self-check correction）**：保留为手动/可选工具（`pipeline.selfCorrect.enabled` 默认关闭；浏览区「自查纠错」可独立运行）；对格式拒绝的 chunk+视角用**遗留逐 GA 模板**整块重跑一次再自查，不再继续修正；
- **提示词库**（设置页，零 LLM 调用）：下拉集中预览 Step 1 知识提取、Step 2 个体评估、Step 4 成对关系验证、Step 6 多知识整合验证、Step 7/8/9 三分支生成，以及多轮追问、重合度（可选）、格式、Q 检查、抽样对比。Step 3/5/10 为确定性代码，不列为 LLM 提示词；全部内容来自 `server/prompts.js`。

## 产物（在 -chunks.jsonl 同目录的 `<stem>-q/` 子文件夹中）

| 文件 | 内容 |
|---|---|
| `<stem>-q.jsonl` | **保留的**问题（q-a 只读这个）：每行含 `question` / `chunkContent` 契约，以及 `complexityLevel`、`complexityType`、`planId`、`knowledgeTargets`、`relationIds`、`groupId`、`manualReview`、`perspective`/`gaPair` 兼容别名、检查字段、tokens |
| `<stem>-q-all.jsonl` | 全部问题（含被剔除的，`excluded:true` + 原因，供浏览标红与人工审阅） |
| `<stem>-q-knowledge.jsonl` | **Step 1 知识清单**（逐块：chunk_overview + knowledge_inventory（含 evidence/锚点）+ knowledge_relations（含类型/方向/证据）+ tokens） |
| `<stem>-q-plan.jsonl` | **Step 2–6 复杂度计划**（逐块：individual_assessments、individual_targets、pairwise_candidates、pairwise_relations、multi_group_candidates、integrated_groups、candidate_statistics、branch_status、tokens） |
| `<stem>-q-stats.json` | 统计表单（总数/`byComplexity` Level 1–3/`relationshipStatistics`/manualReview/重合度/抽样/tokens；`byGa` 仅兼容） |
| `<stem>-q-review.md` | 分块 + 问题离线审阅文件（纯英文，剔除问题带 ❌，含审阅标记与知识目标）；末尾附 **Token usage** 表（总计 + 分阶段 + 分块） |
| `<stem>-q-audit.md` | **生成审计报告**（人读）：Step 1/2/4/6/7/8/9 提示词快照与实例化记录、逐块知识清单与复杂度关系计划、候选/验证/生成决策、全部问题判定链与最终保留/剔除原因 |
| `<stem>-q-pipeline-prompts.md` | **十步架构参考**：流程与依赖、LLM/确定性步骤、Level 1/2/3 定义、Step 1/2/4/6/7/8/9 当前提示词；不含知识清单、问题、检查结果或日志 |
| `<stem>-q-audit.json` | 审计报告的结构化版本 |
| `<stem>-q-self-check-correction.md` | 自查修正报告（可选工具运行时写出） |
| `<stem>-q-cross-chunk-check.md` / `<stem>-q-within-chunk-check.md` | 手动重合度复核报告 |
| `<stem>-q-status.md` | 精简问题状态（ID / Chunk / 问题 / 保留或舍弃 / 剔除来源 / 说明 / 重合对象）；首部附 **Token 消耗** 汇总行 |
| `<stem>-q-prompts-preview.md` | 重合度自查提示词预览（零 LLM；其余提示词见设置页「提示词库」） |
| `<stem>-q-refs.json` | 参考文献快照（自 md-chunks 的 `-refs.json` 转发，存在才写） |
| `<stem>-q-meta.json` | 运行元数据（`pipeline: "complexity-driven"`、schema version、分支状态、复杂度/关系统计、各 LLM 步骤 prompt md5、模型、tokens、配额口径） |
| `<stem>-q-parts/` | **分块缓存**（临时）：每块问题 `chunk-<块号>-<内容哈希>-<缓存版本>.jsonl` 与知识/计划 `knowledge-<块号>-<内容哈希>-<缓存版本>.json`（版本段随管线升级变化，旧缓存自然失效）；存在失败/部分分支的块不写完整缓存，重跑会重试失败分支；全部合并成功后自动清理 |

**工作流状态**（`-q-meta.json` 的 `workflow` 字段）：`awaiting_manual_review`（生成完成，等待人工审阅）→ 手动重合度复核后 `overlap_audit_completed` → 「完成审阅」后 `finalized`。**手动审阅是合法终点**；各 Step（知识提取/个体评估/配对验证/多知识验证/三分支生成/格式检查/人工审阅）的状态与计数同文件可查。

**下游兼容**：q-a 只消费 `question` 与 chunkContent 上下文；`perspective` / `knowledgeTargets` / `manualReview` 为新增元数据，不影响答案生成；旧版产物（无新字段）浏览/审阅/复核均兼容读取。

**审计报告**：报告以「十步提示词快照 → 逐块知识清单与复杂度关系计划（个体评估/候选对/验证边/多知识组）→ 全部问题 → 逐项检查 → 最终判定」组织，可回答「这条问题为什么留下/被剔除」「这个知识目标为何没变成问题」「这对关系为何只作为图边而不生成 L2」，并支持提示词版本对比。

**断点续跑**：不勾选「覆盖已存在文件」时，已完整处理的块直接载入缓存；失败/部分分支的块不写完整缓存，重跑会重试失败分支。Q 检查 / 抽样对比在合并后统一执行。

产物内容统一纯英文；Web 界面与日志保持中文。

## CLI / 测试

```bash
node scripts/run-files.js <chunks.jsonl...> [--out <目录>]   # 缺省 --out 为各 jsonl 所在文件夹
node scripts/run-knowledge.js <chunks.jsonl> <输出目录> [--knowledge-point-length N] [--force]
                                        # CLI 单文件模式：仅十步生成（Step 1–10，检查类阶段关闭）+ 生成后规则式格式自查；
                                        # DeepSeek key 自动读取环境变量 DEEPSEEK_API_KEY 或 md-q 项目已存配置
npm test                                # 离线自测（191 项：复杂度 Step 2–9 校验/审阅操作/迁移/兼容）
node scripts/e2e-mock-llm.js            # 端到端（mock LLM）：真实管线落盘 + 人工审阅 + 工作流推进 + 失败路径
```

## 端口约定（家族）

| 项目 | 端口 |
|---|---|
| md-chunks（research 切分） | 3216 |
| chunks-q（research 问题生成） | 3217 |
| **chunks-q-factual（本工具）** | **3218** |
