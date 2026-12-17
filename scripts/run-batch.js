"use strict";

/** 顺序补跑驱动：Coastal individual / Intro individual / Physics individual。 */
const { execFileSync } = require("child_process");
const fs = require("fs");

const KEY = fs.readFileSync("/tmp/.dskey", "utf8").trim();
const RUN = require("path").join(__dirname, "run-questions.js");
const TRY = "/Users/xsc/d/try/book";

const TASKS = [
  {
    name: "Coastal Dynamics individual",
    chunks: `${TRY}/Coastal Dynamics/Coastal Dynamics-processed-chunks/Coastal Dynamics-processed-chunks.jsonl`,
    knowledge: `${TRY}/Coastal Dynamics/Coastal Dynamics-processed-knowledge.jsonl`,
    out: `${TRY}/Coastal Dynamics/q/individual`,
    run: "Coastal-Dynamics-processed-individual",
    log: "/tmp/gen-cd-ind.log",
  },
  {
    name: "Intro Oceanography individual",
    chunks: `${TRY}/Intro Oceanography/Intro Oceanography-processed-chunks/Intro Oceanography-processed-chunks.jsonl`,
    knowledge: `${TRY}/Intro Oceanography/Intro Oceanography-processed-knowledge.jsonl`,
    out: `${TRY}/Intro Oceanography/q/individual`,
    run: "Intro-Oceanography-processed-individual",
    log: "/tmp/gen-io-ind.log",
  },
  {
    name: "Physics of Climate individual",
    chunks: `${TRY}/Physics of Climate/Physics of Climate-processed-chunks/Physics of Climate-processed-chunks.jsonl`,
    knowledge: `${TRY}/Physics of Climate/Physics of Climate-processed-knowledge.jsonl`,
    out: `${TRY}/Physics of Climate/q/individual`,
    run: "Physics-of-Climate-processed-individual",
    log: "/tmp/gen-pc-ind.log",
  },
];

for (const t of TASKS) {
  console.log(`===== ${t.name} =====`);
  fs.mkdirSync(t.out, { recursive: true });
  const logFd = fs.openSync(t.log, "w");
  try {
    execFileSync(
      process.execPath,
      [RUN, "--mode", "single", "--chunks", t.chunks, "--knowledge", t.knowledge, "--out", t.out, "--run", t.run, "--force"],
      { env: { ...process.env, DEEPSEEK_API_KEY: KEY }, stdio: ["ignore", logFd, logFd] }
    );
    console.log(`✔ ${t.name} 完成（日志 ${t.log}）`);
  } catch (e) {
    console.log(`✗ ${t.name} 失败: ${e.message.slice(0, 160)}（详见 ${t.log}）`);
    fs.closeSync(logFd);
    process.exitCode = 1;
    break;
  }
  fs.closeSync(logFd);
}
console.log("===== BATCH DONE =====");
