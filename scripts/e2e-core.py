#!/usr/bin/env python3
"""e2e-core.py:起真实 imtreed,跑 TS 协议核心的会话层集成测试。

同一套断言跑两种传输(M0-S2 的验收):裸 TCP 帧口 与 后端 /ws(WebSocket)。
用法:python3 scripts/e2e-core.py [tcp|ws|both(默认)]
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

CA_FILE = os.path.join(J.BASE, "data", "pki", "root_ca.crt")


def run_one(transport, env):
    print("\n=== 集成测试:传输 = %s ===" % transport, flush=True)
    rc = subprocess.run(
        ["node", "--experimental-strip-types", os.path.join(REPO, "packages/core-ts/test/integration.ts")],
        env=env, cwd=REPO, timeout=240,
    ).returncode
    return rc


def main():
    which = sys.argv[1] if len(sys.argv) > 1 else "both"
    if which not in ("tcp", "ws", "both"):
        sys.exit("参数只能是 tcp / ws / both")

    # imtreed 从 cwd 读 db/schema.sql,必须站在后端仓库根启动
    os.chdir(BACKEND)
    # 集成脚本会反复登录(每种传输一轮 + 门面 + 变更同步),必须**在起网关之前**放宽
    # 按 IP 的配额,否则第二轮(tcp 跑完接 ws)就被自己打出的 429 挡住。
    os.environ.update({
        "IMTREE_LIMIT_LOGIN": "1000",
        "IMTREE_LIMIT_HTTP": "100000",
        "IMTREE_LIMIT_CONN": "1000",
        "IMTREE_LIMIT_MSG": "100000",
    })
    J.build()
    J.start_gateway()
    J.seed_users()

    base_env = dict(os.environ)
    base_env.update({
        "IMTREE_FRAME": "127.0.0.1:%d" % J.PORTS["frame"],
        "IMTREE_HTTP": "127.0.0.1:%d" % J.PORTS["http"],
        "IMTREE_CA": CA_FILE,
    })

    rc = {}
    try:
        if which in ("tcp", "both"):
            rc["tcp"] = run_one("tcp", dict(base_env))
        if which in ("ws", "both"):
            ws_env = dict(base_env)
            ws_env.update({
                "IMTREE_TRANSPORT": "ws",
                "IMTREE_WS": "127.0.0.1:%d" % J.PORTS["http"],
                # 浏览器 HTTPS 口(:HTTPS)每次启动生成一张 ECDSA 自签叶(Chromium 拒 Ed25519),
                # 不在根 CA 证书链下;root CA 只签帧口/节点口的 Ed25519 叶。开发集成只连回环,
                # 故 ws 传输直接跳过证书校验(与 gateway.py 的 browser_https_context 同因)。
                "NODE_TLS_REJECT_UNAUTHORIZED": "0",
            })
            rc["ws"] = run_one("ws", ws_env)
    finally:
        for p in J.PROCS:
            try:
                p.terminate()
            except Exception:  # noqa: BLE001
                pass

    print("\n=== 汇总 ===")
    for k, v in rc.items():
        print("  %-4s %s" % (k, "PASS" if v == 0 else "FAIL(rc=%d)" % v))
    return 0 if all(v == 0 for v in rc.values()) else 1


if __name__ == "__main__":
    sys.exit(main())
