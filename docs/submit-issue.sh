#!/usr/bin/env bash
# 提交 GSP bug issue 到 NVIDIA/open-gpu-kernel-modules
# 用法：bash submit-issue.sh   （提示后粘贴你的 GitHub Personal Access Token）
# Token 要求：classic token 勾选 public_repo 权限；或 fine-grained token 允许公开仓库 Issues 写权限
# 生成 token：https://github.com/settings/tokens/new
set -euo pipefail

BODY_FILE="/mnt/d/git project/chunks-q-factual/docs/gsp-bug-report.md"
TITLE="GSP-RM hang (heartbeat/RPC timeouts, Xid 119/175/120) under or after sustained compute on RTX 4090; resolved by proprietary module with NVreg_EnableGpuFirmware=0"

read -rsp "GitHub Personal Access Token: " TOKEN; echo

python3 - "$TOKEN" "$TITLE" "$BODY_FILE" <<'PYEOF'
import json, sys, urllib.request
token, title, path = sys.argv[1], sys.argv[2], sys.argv[3]
body = open(path, encoding="utf-8").read()
lines = body.split("\n")
body = "\n".join(lines[1:]).lstrip("\n")   # 去掉首行 H1 标题（已放入 title 字段）
data = json.dumps({"title": title, "body": body}).encode()
req = urllib.request.Request(
    "https://api.github.com/repos/NVIDIA/open-gpu-kernel-modules/issues",
    data=data,
    headers={
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "User-Agent": "gsp-issue-submit",
    },
)
with urllib.request.urlopen(req) as r:
    out = json.load(r)
    print("✔ Issue 已创建:", out["html_url"])
PYEOF
