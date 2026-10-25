"use strict";

/**
 * LLM 输出解析工具。
 * 借用自 easy-dataset lib/llm/common/util.js（extractJsonFromLLMOutput / safeParseJSON /
 * extractThinkChain / extractAnswer）；上游依赖的 jsonrepair 包未随迁，
 * 对格式略乱的 JSON 回退为「括号配对截取 + 二次解析」，标准输出行为与上游一致。
 */

function tryJsonRepair(s) {
  // 轻量修复：补全字符串外的括号（应对模型截断），仅尽力而为
  let out = s;
  let inStr = false;
  let esc = false;
  const stack = [];
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{" || ch === "[") stack.push(ch);
    else if (ch === "}" || ch === "]") {
      const open = stack.pop();
      if (ch === "}" && open !== "{") out = out.slice(0, i) + out.slice(i + 1);
      if (ch === "]" && open !== "[") out = out.slice(0, i) + out.slice(i + 1);
    }
  }
  if (inStr) out += '"';
  while (stack.length) out += stack.pop() === "{" ? "}" : "]";
  try {
    return JSON.parse(out);
  } catch {
    return undefined;
  }
}

function extractJsonFromLLMOutput(output) {
  let text = String(output ?? "");
  if (text.trim().startsWith("<think")) {
    text = extractAnswer(text);
  }
  try {
    return JSON.parse(text);
  } catch {
    /* 继续 */
  }
  const jsonStart = text.indexOf("```json");
  const jsonEnd = text.lastIndexOf("```");
  if (jsonStart !== -1 && jsonEnd !== -1) {
    const match = /```json\s*([\s\S]*?)```/.exec(text);
    if (match) {
      const jsonString = match[1].trim();
      try {
        return JSON.parse(jsonString);
      } catch {
        return tryJsonRepair(jsonString);
      }
    }
  }
  // 无围栏：尝试括号配对截取后再解析
  const first = text.search(/[[{]/);
  const lastCurly = text.lastIndexOf("}");
  const lastSquare = text.lastIndexOf("]");
  const last = Math.max(lastCurly, lastSquare);
  if (first !== -1 && last > first) {
    const slice = text.slice(first, last + 1);
    try {
      return JSON.parse(slice);
    } catch {
      return tryJsonRepair(slice);
    }
  }
  return tryJsonRepair(text);
}

function safeParseJSON(output) {
  const parsed = extractJsonFromLLMOutput(output);
  if (parsed !== undefined) return parsed;
  return String(output ?? "");
}

function extractThinkChain(text) {
  const startTags = ["think", "thinking"].map((t) => "<" + t);
  const endTags = ["think", "thinking"].map((t) => "</" + t);
  const str = String(text ?? "");
  for (let i = 0; i < startTags.length; i++) {
    const startIndex = str.indexOf(startTags[i]);
    if (startIndex !== -1) {
      const endIndex = str.indexOf(endTags[i], startIndex + startTags[i].length);
      if (endIndex === -1) return "";
      return str.slice(startIndex + startTags[i].length, endIndex).trim();
    }
  }
  return "";
}

function extractAnswer(text) {
  const str = String(text ?? "");
  const startTags = ["think", "thinking"].map((t) => "<" + t);
  const endTags = ["think", "thinking"].map((t) => "</" + t);
  for (let i = 0; i < startTags.length; i++) {
    const start = startTags[i];
    const end = endTags[i];
    if (str.includes(start) && str.includes(end)) {
      const partsBefore = str.split(start);
      const partsAfter = partsBefore[1].split(end);
      return (partsBefore[0].trim() + " " + partsAfter[1].trim()).trim();
    }
  }
  return str;
}

/** 从多种可能的响应包裹结构中取出有效载荷 */
function unwrap(json) {
  if (json && typeof json === "object" && "data" in json && json.data !== null && json.data !== undefined) {
    if (json.code !== undefined && json.code !== 0) return json;
    return json.data;
  }
  return json;
}

module.exports = { extractJsonFromLLMOutput, safeParseJSON, extractThinkChain, extractAnswer, unwrap };
