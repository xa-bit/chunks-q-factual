# chunks-q-factual · 下游问题生成器（消费上游知识点与知识群）

chunks-q-factual 是教材/陈述性文献问题生成流水线中的**问题生成环节**：消费上游产物，生成 Individual / 教材内知识群 / 跨教材知识群三类科学问题，经规则式格式自查与人工审阅后产出 q-a 可用的 Q 数据集。

**本项目不再负责知识发现**。上游已由两个项目完成：

| 上游项目 | 职责 | 产物 |
|---|---|---|
| md-chunks-factual | 教材清洗、切分 chunks、知识点提取、独立价值评估（individualAssessment.disposition） | `<stem>-chunks.jsonl`、`<stem>-knowledge.jsonl`（或 `-processed-` 命名变体） |
| chunks-knowledge | 教材内 / 跨教材知识点关系发现与知识群验证 | groups 文件（如 `groups.jsonl`）、relations 文件（如 `relations.jsonl`） |

**LLM 走 OpenAI 兼容直连**（本地 llama-server / DeepSeek 等）。

流水线位置：

```
md-clean → md-chunks-factual（chunks/知识点/评估） → chunks-knowledge（知识群）
                                                        ↓
                                        【chunks-q-factual 问题生成】 → q-a（答案生成）
```

## 两种工作模式

### Mode A · Single-document Question Generation

输入一本教材的 chunks + knowledge + 教材内知识群（groups 文件可选——不选则只跑 individual）：

- **Individual 问题**：每个上游知识点一题（上游评估 `disposition=eligible/conditional` 参与；`exclude` 跳过且不影响其知识群成员资格）。
- **Within-document group 问题**：每个上游知识群（`decision=accepted`、成员 ≥2）一题，综合上下文按 chunk 组织。

### Mode B · Cross-document Question Generation

输入 ≥2 本教材的 chunks + knowledge + 跨教材知识群文件：

- **Cross-document group 问题**：每个跨教材群一题；生成前构建 `Group → Knowledge Nodes → Documents → Chunks` 上下文包，按教材分节组织（来源边界清晰），跨教材问题必须真正需要整合多本教材的信息。
- 引用完整性强制：群引用的 nodeId 必须可解析、声明的教材必须已输入、每个知识点必须能回溯源 chunk——缺失则该群/该计划标记 invalid / incomplete，不静默忽略、不编造上下文。

## 上游输入契约（Adapter）

项目通过 `server/input/` 适配层消费上游文件，**文件名不写死**（界面/CLI 手动指定）。适配层通过字段别名解析容忍上游格式演进；未识别字段保留在 `raw` 中不丢弃。

| 数据 | 暂定契约（内部测试格式，非最终上游接口） | 关键字段映射 |
|---|---|---|
| chunks | 每行一个 chunk：`index/chunkId`、`summary/chapterPath`、`content`、`premise/premiseRefs` | chunkId 缺省补零为 `chunk-001` 形态 |
| knowledge | 每行一个 chunk 的知识清单：`documentId`、`chunkIndex/chunkId`、`knowledge[]`（`id`、`proposition`、`knowledgeType`、`sourceEvidence`、`keyEntities/Variables/Processes`、**`individualAssessment.disposition`**）、`relations[]` | 知识点 nodeId 规范化为全局 ID：`<documentId>::<chunkId>::<rawId>`（与 chunks-knowledge 的 groups.nodeIds 一致） |
| groups | 每行一个知识群：`groupId`、`scope`（within_document / cross_document）、`nodeIds[]`（全局 ID）、`relationIds[]`、`groupTitle`、`integratedExplanation`、`centralMechanism`、`nodeRoles[]`、`decision`（accepted / rejected / hypothesis）、`evidence` | decision=rejected 跳过；hypothesis 放行但提示词按假设表述 |
| relations（可选） | `relationId`、`nodeA/nodeB`、`relationType`、`direction`、`relationship`、`decision`、`evidenceA/B` | decision=rejected 的边不进入群上下文 |

**上下文预算**（`taskConfig.context`）：单 chunk 上限 / 整包上限 / 群成员 chunk 数上限；超限透明截断并记录，装不下 → 该计划 `context_overflow` 不生成（绝不静默丢成员）。

## 问题生成

- **单一事实源**：四个生成/评估提示词 + 检查类提示词全部在 `server/prompts.js`，提示词库预览与运行时同源。
- **每 plan 一题**；plan 失败只影响自身（失败隔离）；模型偶发产出不全时自动补齐重试（最多 2 轮）。
- **计划缓存**：输入内容/提示词/模型签名任一变化 → 缓存失效；重跑只补缺失计划；人工审阅状态不被普通重跑覆盖（按 planId 继承 manualReview 与人工编辑文本）。
- **问题约束**（继承原项目）：self-contained、明确 target、无来源指向表述、计算完整性、不机械拼接、不携带作者-年份引用、保留冠名术语；跨教材问题不把假设写成已验证结论；群问题必须真正需要整合成员知识（禁止多小问并列）。

## 质量管理（默认只执行生成 + 规则式格式自查）

- **规则式格式自查**（恒在，零 LLM）：命中 "in the passage / Figure 2.1 / 文中 / 本章" 等来源指向表述即剔除。模式集已收窄：不再以 "is given / is described" 等科学条件语言触发（避免假阳性）；语义级判定由 LLM 轮负责。
- 可选阶段（设置开关）：LLM 格式自查（judge）、Q 检查（judge 打分）、重合度自查（默认关，浏览区可手动复核含跨 generationType/跨教材查重）、多轮追问、自查纠错。
- **人工审阅**：生成完成 → `awaiting_manual_review` → 浏览区逐问接受/拒绝/编辑 → 完成审阅 `finalized`。人工结论覆盖自动剔除标记。

## 产物（`<run>-q*` 统一命名，保存在运行时指定的输出目录）

**统一目录约定**（`--out` / `outDir` 未指定时自动推导，见 `server/outdirs.js`）：

- **单教材**：`<教材文件夹>/chunks-q-factual/`（输入 -chunks.jsonl 位于 `md-chunks-factual/` 或旧版 `<stem>-chunks/` 内时取同级教材文件夹）；
- **跨教材**：`<公共父目录>/cross book/chunks-q-factual/<教材A__教材B>/`。

| 文件 | 内容 |
|---|---|
| `<run>-q.jsonl` | **保留的**问题（q-a 契约：`question` + `chunkContent`；多教材时 chunkContent 为按教材标注的合并上下文），并带 `generationType` / `scope` / `groupId` / `knowledgeTargets` / `documentIds` / `chunkRefs` / **`sourceContexts[]`**（每个来源教材+chunk+章节+原文）/ `manualReview` / 检查字段 / tokens |
| `<run>-q-all.jsonl` | 全部问题（含剔除：`excluded` / `excludedBy` / `exclusionReason`） |
| `<run>-q-plan.jsonl` | 生成计划记录（状态 / 产出数 / 失败与缺失 / 上下文字符与截断） |
| `<run>-q-stats.json` | 统计（输入教材/chunks/知识点/群、三类计划与产出、各剔除来源、逐文档贡献、manualReview、tokens、上下文失败） |
| `<run>-q-review.md` | 按 generationType 分节的离线审阅文件（每问带完整来源上下文） |
| `<run>-q-browse.md` | **浏览导出**（镜像 Web 浏览区合并预览）：Part 1 按 chunk 分组列出 chunk 内问题与知识点；Part 2 先列跨 chunk 问题，再列知识点与来源 chunks；原文/命题原样保留 LaTeX（`$...$`/`$$...$$`），预览可渲染公式 |
| `<run>-q-status.md` / `<run>-q-audit.md` / `<run>-q-audit.json` / `<run>-q-meta.json` | 精简状态 / 审计报告（提示词快照+计划记录+逐问判定链）/ 结构化审计 / 元数据（输入 hash、prompt md5、workflow 状态） |
| `<run>-q-parts/` | 计划缓存 `plans-cache.jsonl`（合并 JSONL，按计划缓存键索引；不再产生 `plan-<key>-<版本>.json` 单文件；旧单文件只读兼容；临时，全部成功后随目录自动清理） |

**q-a 兼容**：`question` / `chunkContent` / `id` 字段不变；`sourceContexts` 为新增字段供多来源定位；旧产物兼容读取。

## CLI

```bash
# 单教材（individual，可加 --groups 跑教材内群）；--out 缺省 → <教材文件夹>/chunks-q-factual/
node scripts/run-questions.js --mode single \
  --chunks "<...>-chunks.jsonl" --knowledge "<...>-knowledge.jsonl" \
  [--groups groups.jsonl] [--relations relations.jsonl] \
  [--out <输出目录>] --run <run名> [--only individual,within_document_group] [--force]

# 跨教材（上游跨教材群就绪后启用）；--out 缺省 → cross book/chunks-q-factual/<A__B>/
node scripts/run-questions.js --mode cross \
  --doc "<chunks>:<knowledge>" --doc "<chunks>:<knowledge>" \
  --groups cross-groups.jsonl [--out <输出目录>] --run <run名>

npm test                        # 离线自测
node scripts/e2e-mock-llm.js    # 端到端（mock LLM）

# individual 总览导出（仿 md-chunks 总览：分部 ≤15 块；每个知识点 💡 笔记后就地附基础问/单个问）
node scripts/export-individual-overview.js <q输出目录> [--run <run名>] [--chunks <…-chunks.jsonl>] [--max-per-part N]
```

模型：DeepSeek（key 读取 `DEEPSEEK_API_KEY` 或兄弟项目 md-q 已存配置）。

## Web 界面

`npm start` → http://localhost:3218 ：模式选择 → 输入文件选择（文件名不写死）→ 输入预览（零 LLM：完整性/计划数/预计调用）→ 后台 job（日志流式）→ 浏览（generationType 筛选、逐问多来源上下文查看、接受/拒绝/编辑、完成审阅）→ 设置（模型 / 上下文预算 / 检查阶段）→ 提示词库。

## 端口约定（家族）

| 项目 | 端口 |
|---|---|
| md-chunks-factual（chunks/知识点/评估） | — |
| chunks-knowledge（知识群发现） | — |
| **chunks-q-factual（本工具）** | **3218** |
| q-a（答案生成） | — |
