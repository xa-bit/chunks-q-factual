"use strict";

// JSONL 合并缓存（统一目录约定）：同类型键值缓存合并为单一 JSONL 文件，
// 每行 = { [keyField]: 缓存键, ...载荷 }。读取时整文件载入并按键索引（坏行跳过）；
// 写入整文件原子替换（tmp + rename），不再新增逐条单文件。

const fs = require("fs");
const path = require("path");

/** 容错读取 JSONL 全部行（坏行跳过；文件不存在返回空数组） */
function readJsonlRecords(file) {
  const rows = [];
  try {
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      try {
        rows.push(JSON.parse(s));
      } catch { /* 坏行跳过 */ }
    }
  } catch { /* 文件不存在 */ }
  return rows;
}

/** 合并缓存句柄：get(键) / put(载荷)；put 后整文件原子重写 */
function createJsonlStore(filePath, keyField) {
  let map = null;
  const load = () => {
    // 文件被外部删除（如成功运行后清理 parts/）→ 内存索引失效，按空重建
    if (map && !fs.existsSync(filePath)) map = null;
    if (map) return map;
    map = new Map();
    for (const rec of readJsonlRecords(filePath)) {
      if (rec && rec[keyField] != null) map.set(String(rec[keyField]), rec);
    }
    return map;
  };
  return {
    file: filePath,
    get(key) {
      if (key == null) return null;
      return load().get(String(key)) || null;
    },
    put(record) {
      const m = load();
      m.set(String(record[keyField]), record);
      try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const tmp = filePath + ".tmp";
        fs.writeFileSync(tmp, [...m.values()].map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
        fs.renameSync(tmp, filePath);
      } catch {
        /* 缓存写失败不影响主流程 */
      }
    },
  };
}

/** 按目录记忆化的句柄池（同一目录复用同一份内存索引） */
function storePool() {
  const pool = new Map();
  return (dir, name, keyField) => {
    const d = path.resolve(String(dir || "."));
    const k = path.join(d, name);
    if (!pool.has(k)) pool.set(k, createJsonlStore(k, keyField));
    return pool.get(k);
  };
}

module.exports = { readJsonlRecords, createJsonlStore, storePool };
