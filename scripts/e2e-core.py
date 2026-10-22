#!/usr/bin/env python3
"""e2e-core.py:起真实 imtreed,跑 TS 协议核心的会话层集成测试。

用法:python3 scripts/e2e-core.py
后端仓库位置默认 ~/project/imtree,可用 IMTREE_BACKEND 覆盖(前端 CI 需 checkout 后端,见 E-1)。
"""
import os
import subprocess
import sys

REPO = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
BACKEND = os.environ.get("IMTREE_BACKEND", os.path.join(os.path.dirname(REPO), "imtree"))
sys.path.insert(0, os.path.join(BACKEND, "scripts", "e2e"))

if not os.path.isdir(os.path.join(BACKEND, "cmd", "imtreed")):
    sys.exit("找不到后端仓库(期望 %s);用 IMTREE_BACKEND=<path> 指定" % BACKEND)

import journeys as J  # noqa: E402


def main():
    # imtreed 从 cwd 读 db/schema.sql,必须站在后端仓库根启动
    os.chdir(BACKEND)
    J.build()
    J.start_gateway()
    J.seed_users()
    env = dict(os.environ)
    env.update({
        "IMTREE_FRAME": "127.0.0.1:%d" % J.PORTS["frame"],
        "IMTREE_HTTP": "127.0.0.1:%d" % J.PORTS["http"],
        "IMTREE_CA": os.path.join(J.BASE, "data", "pki", "root_ca.crt"),
    })
    try:
        rc = subprocess.run(
            ["node", "--experimental-strip-types", os.path.join(REPO, "packages/core-ts/test/integration.ts")],
            env=env, cwd=REPO, timeout=180,
        ).returncode
    finally:
        for p in J.PROCS:
            try:
                p.terminate()
            except Exception:  # noqa: BLE001
                pass
    return rc


if __name__ == "__main__":
    sys.exit(main())
