# chunks-q-factual · 教材/陈述性文献的问题生成器（chunks-q 的 factual 专版）

chunks-q-factual 是 [chunks-q](../chunks-q) 按 research / factual 拆分后的 **factual（教材/陈述性著作）专版**：读取上游 [md-chunks](../md-chunks) 的分块产物，**所有块使用同一套提示词**（统一非数学 GA `fact`+`relation`，可配置；数学轨道仍按每块内容触发）逐块调 LLM 生成微调问题（每问绑定逐字证据），再经重合度自查 / Q 检查 / 抽样对比三道检查。research 科研文献的差异化角色策略（overview/intro/methods/results 各配不同 GA + 角色引导）在 chunks-q 项目中，本工具不涉及。

**LLM 走 OpenAI 兼容直连**（本地 llama-server / DeepSeek 等）。

流水线位置：

```
… → md-chunks(research 版，切分) → 【chunks-q-factual】→ q-a(答案生成)
```

## 启动

```bash
cd "/mnt/d/git project/chunks-q-factual" && npm start    # http://localhost:3218（PORT=xxxx 可换）
```

本地 llama-server 在外部自行启动，接口地址填入设置页 primary 模型。运行队列前会自动**预检模型服务**（先探 `/health`，失败降级为一次极小补全；失败即中止并给出诊断，不再盲跑）。
注意显存预算：llama-server 的 `--ctx-size` 决定 KV 池**启动即预分配**的显存，请按最大分块设置（本工具单次调用峰值 ≈ 最大分块字符数/3.5 + 8K 输出 token），显示器与推理同卡时再为桌面预留 ≥6GB——否则首次计算就可能触发驱动级黑屏。

## 文件夹扫盘（成对产物约定，区别于 research 版）

指定一个文件夹（如 `/mnt/d/try/md-q`）后做**次级递归扫描**：凡某个文件夹下**同时**存在
`<stem>-chunks.md` 与 `<stem>-chunks.jsonl`（上游 md-chunks 的成对产物，如
`Middleburg2019_book_marineCarbonBGC-chunks.md` + `.jsonl`），即把该 **-chunks.jsonl 加入任务队列**；
**输出保存在 chunks 文件夹下的 `<stem>-q/` 子文件夹**（`-q.jsonl` / `-q-all.jsonl` / `-q-stats.json` / `-q-review.md` / `-q-prompts-preview.md` 等全部落在子文件夹中）。

- 只扫到不成对的 jsonl（缺 `-chunks.md`）不入队；
- 文件模式手动给路径时输出目录默认同上，也可显式指定覆盖；
- 本项目自身产物（`-q.jsonl` / `-q-all.jsonl`）不能作为输入。

## 问题策略（factual 固定）

- GA 分配（逐 GA 设置）：默认 fact / relation / synthesize **每块必生成**，formula **扫描命中才生成**（其余 7 个 GA 默认停用；每个 GA 的启停与分配方式均在设置页 GA 定义库中调整，扫描由 detectMathGas 完成）；
- **问题格式自查（双重）**：规则式（零 LLM）命中 "in the passage / the text states / as mentioned above / Figure 2.1 / 文中 / 本章" 等已知来源指向表述即剔除（`excludedBy="format"`）；LLM 轮（judge，可关）按核心原则判定——**问题能否脱离来源文本独立成立**（显式来源引用、悬空来源动词、文档元信息一律否），兜底规则覆盖不到的未知表达（`excludedBy="formatLlm"`）；
- **重合度自查两轮**：每块生成后立即块内查一轮；全部块合并后统一再查一轮**跨块**雷同（分批调本地模型，可在设置页关闭/调批大小）；
- 不按角色差异化（无 roleGuide、无角色→GA 表）；
- **提示词预览**（零 LLM 调用，两个入口，构建路径与流水线完全同参）：
  - **设置页「按当前设置预览提示词」**：按当前表单参数（统一 GA 集 / 合并生成 / 语言 / 模板 / 问题密度 / GA 分配方式）+ 内置或自定义示例片段，即时构建将原样发给 LLM 的完整提示词（merged 与逐 GA 各出实例），改参数立即看实际效果，不落盘；预览直传表单当前值，无需等自动保存；
  - **任务区「问题数量预览」**：按当前「每 N 字符 1 问」设置直接扫描各任务的输入 -chunks.jsonl，给出每块将生成的问题数与全文献合计（单角度口径，四舍五入、每块至少 1 问，skipGen 块计 0），零 LLM 调用，用于跑批前估算产出量；
  - **浏览页「生成本文献提示词预览」**：对指定文献按真实分块构建全量预览，落盘 `<stem>-q-prompts-preview.md` 供人工查验后再批量生成。

## 产物（在 -chunks.jsonl 同目录的 `<stem>-q/` 子文件夹中）

| 文件 | 内容 |
|---|---|
| `<stem>-q.jsonl` | **保留的**问题（q-a 只读这个）：每行 `{id, question, gaPair, track, chunkIndex, chunkName, chunkContent, evidence, qCheck, qOverlap, sampleCheck, tokens, …}`；`tokens` = 生成该问的调用 usage 均摊（prompt+completion ÷ 该调用产出问题数） |
| `<stem>-q-all.jsonl` | 全部问题（含被剔除的，`excluded:true` + 原因，供浏览标红） |
| `<stem>-q-stats.json` | 统计表单（总数/各 GA/重合度/抽样/tokens；tokens 含按阶段 byStage 与按块 byChunk 归属，浏览页据此展示每问/每块/总计消耗） |
| `<stem>-q-review.md` | 分块 + 问题离线审阅文件（纯英文，剔除问题带 ❌） |
| `<stem>-q-prompts-preview.md` | 问题生成提示词预览（零 LLM，人工查验用） |
| `<stem>-q-refs.json` | 参考文献快照（自 md-chunks 的 `-refs.json` 转发，存在才写） |
| `<stem>-q-meta.json` | 运行元数据（`flow: "factual"`） |
| `<stem>-q-parts/` | **分块缓存**（断点续跑 + 运行中浏览用，临时）：每块问题处理完即写 `chunk-<块号>-<内容哈希>.jsonl`；全部合并成功后自动清理，中途停止/报错则保留。浏览页会以「运行中」标记展示其中尚未合并的问题 |

**断点续跑**：不勾选「覆盖已存在文件」时，运行前逐块扫描 `<stem>-q-parts/`，已有缓存（且上游分块内容未变，内容哈希一致）的块直接载入结果、跳过全部 LLM 调用，只生成缺失的块，最后统一合并走检查与落盘；勾选覆盖则忽略缓存全部重新生成。Q 检查 / 抽样对比在合并后统一执行，不受缓存影响。

产物内容统一纯英文；Web 界面与日志保持中文。

## CLI

```bash
node scripts/run-files.js <chunks.jsonl...> [--out <目录>]   # 缺省 --out 为各 jsonl 所在文件夹
npm test    # 离线自测
```

## 端口约定（家族）

| 项目 | 端口 |
|---|---|
| md-chunks（research 切分） | 3216 |
| chunks-q（research 问题生成） | 3217 |
| **chunks-q-factual（本工具）** | **3218** |
