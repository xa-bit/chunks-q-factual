"use strict";
/** 剩余问题生成任务：3 教材内 within-group + 1 跨教材 cross-group。 */
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const KEY = fs.readFileSync("/tmp/.dskey", "utf8").trim();
const RUN = "/Users/xsc/d/git project/chunks-q-factual/scripts/run-questions.js";
const TRY = "/Users/xsc/d/try/book";

const TASKS = [
  {
    name: "Intro Oceanography within-group",
    args: ["--mode", "single",
      "--chunks", `${TRY}/Intro Oceanography/Intro Oceanography-processed-chunks/Intro Oceanography-processed-chunks.jsonl`,
      "--knowledge", `${TRY}/Intro Oceanography/Intro Oceanography-processed-knowledge.jsonl`,
      "--groups", `${TRY}/Intro Oceanography/Intro Oceanography-processed-kg/groups.jsonl`,
      "--out", `${TRY}/Intro Oceanography/q/within-group`,
      "--run", "Intro-Oceanography-processed-within-group",
      "--only", "within_document_group", "--force"],
    log: "/tmp/gen-io-wg.log",
  },
  {
    name: "Marine Carbon within-group",
    args: ["--mode", "single",
      "--chunks", `${TRY}/Marine Carbon/Marine Carbon-chunks/Marine Carbon-chunks.jsonl`,
      "--knowledge", `${TRY}/Marine Carbon/Marine Carbon-knowledge.jsonl`,
      "--groups", `${TRY}/Marine Carbon/Marine Carbon-kg/groups.jsonl`,
      "--out", `${TRY}/Marine Carbon/q/within-group`,
      "--run", "Marine-Carbon-within-group",
      "--only", "within_document_group", "--force"],
    log: "/tmp/gen-mc-wg.log",
  },
  {
    name: "Physics of Climate within-group",
    args: ["--mode", "single",
      "--chunks", `${TRY}/Physics of Climate/Physics of Climate-processed-chunks/Physics of Climate-processed-chunks.jsonl`,
      "--knowledge", `${TRY}/Physics of Climate/Physics of Climate-processed-knowledge.jsonl`,
      "--groups", `${TRY}/Physics of Climate/Physics of Climate-processed-kg/groups.jsonl`,
      "--out", `${TRY}/Physics of Climate/q/within-group`,
      "--run", "Physics-of-Climate-processed-within-group",
      "--only", "within_document_group", "--force"],
    log: "/tmp/gen-pc-wg.log",
  },
  {
    name: "CD×MC cross-document",
    args: ["--mode", "cross",
      "--doc", `${TRY}/Coastal Dynamics/Coastal Dynamics-processed-chunks/Coastal Dynamics-processed-chunks.jsonl:${TRY}/Coastal Dynamics/Coastal Dynamics-processed-knowledge.jsonl`,
      "--doc", `${TRY}/Marine Carbon/Marine Carbon-chunks/Marine Carbon-chunks.jsonl:${TRY}/Marine Carbon/Marine Carbon-knowledge.jsonl`,
      "--groups", `${TRY}/Coastal Dynamics/Coastal-Dynamics-processed__Marine-Carbon-kg/groups.jsonl`,
      "--relations", `${TRY}/Coastal Dynamics/Coastal-Dynamics-processed__Marine-Carbon-kg/relations.jsonl`,
      "--out", `${TRY}/q/cross-group`,
      "--run", "CD-MC-cross-group",
      "--only", "cross_document_group", "--force"],
    log: "/tmp/gen-cross.log",
  },
];

for (const t of TASKS) {
  console.log(`===== ${t.name} =====`);
  fs.mkdirSync(t.args[t.args.indexOf("--out") + 1], { recursive: true });
  const logFd = fs.openSync(t.log, "w");
  try {
    execFileSync(process.execPath, [RUN, ...t.args], {
      env: { ...process.env, DEEPSEEK_API_KEY: KEY },
      stdio: ["ignore", logFd, logFd],
    });
    console.log(`✔ ${t.name} 完成`);
  } catch (e) {
    console.log(`✗ ${t.name} 失败: ${e.message.slice(0, 120)}（详见 ${t.log}）`);
    process.exitCode = 1;
  } finally {
    fs.closeSync(logFd);
  }
}
console.log("===== ALL TASKS DONE =====");
