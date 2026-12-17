# Individual Overview Evidence Visualization — Final Report

Target: `chunks-q-factual` Individual overview, chunks 16–20 / `overview2.md`
Date: 2026-12-16

## A. Root-cause diagnosis

The large-area shadow in the previous `overview2.md` had **multiple, independent causes**; the ranking below is supported by `docs/evidence-map-16-20.json` (full per-evidence records: K ID / Q ID, quote, length, provenance, match method, source offsets, occurrence count, highlighted chars, % of chunk).

1. **Genuinely long evidence passages (data-real).** The largest highlights are legitimate multi-sentence KP `sourceEvidence` (max 534 chars = 4.3 % of chunk-18; top-5 spans are 365–534 chars, all unique exact matches) plus the filled-background style applied to the 💡 note. These are correct locations; the *filled-background* presentation exaggerated their visual weight.
2. **Unreliable question evidence (data contract).** 233 of 236 question records carry only `evidence: {quote, auto: true}` produced by `autoEvidence()` (keyword-overlap sentence pick, truncated at 300 chars). Five records (q72/q73/q91/q187/q201) contain a **knowledge-point proposition** (`"Knowledge Point […chunk-016::K8]: …"`) captured from the packet context instead of source text — all exactly ~300 chars, i.e. truncated mid-word, and all FAIL to locate in the chunk. Three records have no evidence at all.
3. **Partial-prefix interval expansion (latent code bug).** Old `findQuote()` fell back to 120/60/30-char prefixes but then extended the highlight interval to the **full quote length** (`Math.min(nq.length, map.length - at)`). In the current chunks 16–20 data **no evidence actually triggers the prefix path** (K: 97 exact / 1 norm / 0 prefix; Q: 113 exact / 115 norm / 5 fail / 3 none, 0 prefix, 0 ambiguous multi-occurrence) — so this bug did not produce the visible shadows, but was a real over-highlight hazard and is now fixed.

Not observed: exporter treating `sourceContexts[].content` or whole `chunkContent` as evidence; span unbalance or cross-block leaks (395/395 spans balanced, none cross `\n\n` blocks); Markdown/HTML preview parsing leaks.

**Fix strategy.** (1) Evidence location is now conservative: only unique exact/whitespace-normalized matches are highlighted; ambiguous repeated quotes and prefix-only hits are reported but never highlighted, and no interval is ever extended beyond verified text. (2) Question evidence is now a first-class contract: the generation call returns verbatim `evidence_quotes` per `plan_id`, each quote is verified against the actual chunk content before storage, auto-selected evidence keeps its `auto` status and is never rendered as verified semantic evidence.

## B. Changes

| File | Change |
|---|---|
| `server/prompts.js` | `INDIVIDUAL_GENERATION_PROMPT_EN` / `INDIVIDUAL_BASIC_GENERATION_PROMPT_EN`: output now `[{plan_id, question, evidence_quotes[1–3]}]` — verbatim contiguous substrings of the Source Context, ≤300 chars each, never headers/propositions; empty array allowed. |
| `server/generation.js` | `normalizeGenerated()` passes through `evidence_quotes` (trimmed, non-empty, ≤4 per plan, ≤800 chars) per `plan_id` (no cross-plan assignment); `runIndividualGeneration()` carries them from parsed output into produced items (a first-pass omission here — quotes parsed but dropped before row construction — was caught by post-rerun data validation and fixed). |
| `server/qutil.js` | New `verifyQuote(content, quote)` → `{ok, method: exact|norm|null}` using the same whitespace normalization as the renderer, so "stored ⇒ locatable". `autoEvidence()` now excludes packet-injected metadata lines (`Knowledge Point […]`, `[chunkId:…]`, `--- Source Document …`, `[Premises…]`, truncation markers) — the exact pattern that previously put KP propositions into 7 question records. |
| `server/pipeline.js` | Row construction verifies every model quote against the primary chunk content and stores `evidenceQuotes: [{quote, verified, method}]` (unverified dropped, counted; KP `sourceEvidence` never copied; full context never substituted). `toQuestionRow()` persists `evidenceQuotes`. New `onlyChunks` option: targeted regeneration of individual/individual_basic plans for the listed chunks only — all other plans' rows are carried verbatim from `-q-all.jsonl` by `planId` (incl. manual-review and exclusion states); format re-exclusion and within-chunk basic dedup apply to new rows only; whole-book dedup skipped in partial mode; plan records merged with the existing plan file; `meta.json` records `partialRegen`. |
| `server/overview-md.js` | `findQuote()` rewritten to the conservative contract above (returns `{start,end,method,occurrences,verified,partial}`; ambiguous and prefix-only hits never yield a highlight interval). New `locateQuestionEvidence()` builds an independent question-evidence character mask (multi-span, deterministic early-start ownership). New single-pass `renderSegmented()` renders **KP evidence = thin border** (`1.5px solid <kp-fg>`), **question evidence = same-hue inset shadow** (`inset 0 -0.6em 0 <kp-bg>`), overlap = border+shadow on one span (no nested spans, no global string replacement). Question text uses the KP fg color; questions without locatable evidence keep their text and get a small `（原文依据未定位）` note — no fabricated shadow. Math blocks use K-dominant border and/or Q-dominant shadow. Legend explains border/shadow/same-color semantics. `writeOverviewMd()` gains `onlyPart` for targeted rebuild of one part without touching the others. |
| `scripts/run-questions.js` | `--only-chunks` flag passthrough. |
| `scripts/export-individual-overview.js` | `qByKp` entries carry verified `evidenceQuotes` (auto keyword evidence intentionally NOT passed to the renderer); new `--part N` targeted rebuild. |
| `scripts/selftest.js` | +16 regression tests (76 total, all passing). |
| `docs/evidence-map-16-20.json` | Diagnostic evidence-mapping records for chunks 16–20 (pre-fix data). |
| `docs/evidence-comparison-16-20.md` | K-vs-question evidence overlap comparison (post-rerun data). |

## C. Evidence comparison (chunks 16–20, after rerun)

See `docs/evidence-comparison-16-20.md` for the full per-question table. Headline numbers (location method identical to the renderer; per-question basis):

- 47 knowledge points, 240 kept questions; **226 questions have located verified evidence** (399 stored quotes: 368 exact + 31 whitespace-normalized; 1–3 non-contiguous quotes per question; exactly 1 model quote failed verification and was dropped at intake).
- Relationship to KP evidence: **10 identical (4.4 %), 121 partial overlap, 95 disjoint**. Question evidence is therefore genuinely selected independently — it is **not** a copy of `sourceEvidence` (near-total identity would have indicated copying). Identical cases are scientifically legitimate: the same single sentence genuinely supports both the proposition and its question (e.g. a definition asked directly).
- 14 questions have no reliable question evidence (model returned an empty array; 0 "returned but not locatable"). They keep their text with an `（原文依据未定位）` note and no fabricated shadow.
- Character totals (per-question basis): K evidence 80 628, Q evidence 45 846, overlap 22 189, K-unique 58 439, Q-unique 23 657.

## D. Targeted rerun

- Command: `scripts/run-questions.js … --only individual,basic --only-chunks 16,17,18,19,20` (same run name, same out dir).
- **Regenerated: exactly 250 plans** — 115 `individual` + 135 `individual_basic` belonging to chunks 16–20. All 250 produced new rows (0 fell back to old rows). Group questions, upstream knowledge extraction, and all other chunks were not rerun.
- **Preserved: 1 091 rows carried verbatim** from `-q-all.jsonl` by `planId`; verification against the pre-rerun backup shows **1 188 non-target kept rows with 0 question-text changes**; manual-review/exclusion states ride along with the carried rows. 445 plans had no pre-existing row and were skipped with a log line (upstream `knowledge.jsonl` now contains 384 KPs vs 368 at the last full run — pre-existing data drift, not an effect of this task).
- Within-chunk basic dedup ran on the 5 target chunks (15 exclusions, reasons stored in `-q-all`); chunk-016's dedup call failed once on deepseek-flash reasoning-token exhaustion and fell back to conservative keep-all. Whole-book dedup was skipped in partial mode by design (carried rows keep their previous dedup states).
- `overview2.md` (chunks 16–30) rebuilt via `export-individual-overview.js --part 2`; chunks 21–30 records reused unchanged; **`overview1.md` / `overview3.md` untouched** (mtime + md5 verified); `meta.json` records the `partialRegen` entry.
- Token usage of the rerun: see `-q-stats.json` (`stats.tokens.byStage`).

## E. Preview verification

The updated `overview2.md` (442 KB, chunks 16–30) passes all reliability checks:

- HTML balance: 1 495/1 495 `<span>`, 49/49 `<div>`; **0 spans cross blank-line block boundaries**; all math `div`s contain balanced `$$` pairs.
- Structure preserved: section-1 chunk table, 15 `ck-` anchors, chunk headings, 💡 notes, question ordering, and the source text are intact; `$$` delimiter count (229) is identical in the source chunks, the old overview and the new overview (a pre-existing odd count originates in the textbook text itself, not the renderer).
- New visualization: 319 border spans (KP evidence), 261 shadow spans (question evidence), 96 combined border+shadow spans (legitimate same-sentence overlap); **0 old-style filled evidence backgrounds** remain; legend line present.
- Honesty marks: 346 `（原文依据未定位）` notes = 14 questions in chunks 16–20 whose model returned no quotes + 332 legacy rows in chunks 21–30 that predate the evidence contract (auto keyword evidence is kept in data with its `auto` flag but never rendered as verified shadow).
- Regression suite: **76/76 passing** (`npm test`), including the 14 mandated cases (border/shadow styles, same-color four elements, partial/full overlap, multi-span, prefix-hazard, ambiguity, missing evidence, `sourceContexts` exclusion, tag balance, Markdown element readability, long-block leak, targeted part rebuild).
