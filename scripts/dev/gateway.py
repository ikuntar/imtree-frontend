#!/usr/bin/env python3
"""开发期联调网关:起一个本机 imtreed(默认 8443/8444),种两个用户与一段对话,供界面真链联调。

会变的东西:后端仓库正在被另一个 agent 改,所以本脚本**只从当前工作区构建**(记录 HEAD 与脏文件),
结论只对这个状态成立;后端变了就重启一次。

用法:
    python3 workspace/dev-gateway.py start   # 构建 + 起网关 + 种子数据(幂等;已在跑就只报告)
    python3 workspace/dev-gateway.py stop    # 停掉
    python3 workspace/dev-gateway.py status
"""
import json
import os
import pathlib
import socket
import ssl
import struct
import subprocess
import sys
import time

REPO = pathlib.Path(__file__).resolve().parents[2]
BACKEND = pathlib.Path(os.environ.get("IMTREE_BACKEND", str(REPO.parent / "imtree")))
DATA = REPO / "workspace" / "dev-data"
PIDFILE = REPO / "workspace" / "dev-gateway.pid"
LOG = REPO / "workspace" / "dev-gateway.log"
HTTP_PORT, FRAME_PORT, NODE_PORT = 8443, 8444, 8445

USERS = [
    ("u-alice", "alice", "alicepw", "member"),
    ("u-bob", "bob", "bobpw", "member"),
    ("u-admin", "admin", "adminpw", "admin"),
]


def log(msg: str) -> None:
    print("[dev-gw]", msg, flush=True)


def port_open(port: int) -> bool:
    try:
        socket.create_connection(("127.0.0.1", port), 0.3).close()
        return True
    except OSError:
        return False


def backend_state() -> str:
    head = subprocess.run(["git", "-C", str(BACKEND), "log", "--oneline", "-1"],
                          capture_output=True, text=True).stdout.strip()
    dirty = subprocess.run(["git", "-C", str(BACKEND), "status", "--short"],
                           capture_output=True, text=True).stdout.strip().splitlines()
    return f"{head}" + (f" · 脏文件 {len(dirty)} 个" if dirty else " · 干净")


def build() -> pathlib.Path:
    out = DATA / "imtreed"
    out.parent.mkdir(parents=True, exist_ok=True)
    log("构建后端(当前工作区)…")
    subprocess.run(["go", "build", "-o", str(out), "./cmd/imtreed"], cwd=BACKEND, check=True)
    return out


def start_gateway(bin_path: pathlib.Path) -> None:
    # 可选:把 access TTL 压短(后端 2026-10-29 起 tokens.* 配置已接线),用来实测续期
    ttl = os.environ.get("IMTREE_DEV_ACCESS_TTL", "").strip()
    # 桌面壳(Wails)的页面来自 http://wails.localhost,不放进白名单会被 WS Origin 校验拒。
    origins = [
        "http://127.0.0.1:5273",
        "http://localhost:5273",
        "http://127.0.0.1:4173",
        "http://wails.localhost",
    ]
    cfg_path = DATA / "config.json"
    # 合并不覆盖:允许预先在 config.json 里放 tls(外部证书)等设置
    try:
        cfg = json.loads(cfg_path.read_text())
    except Exception:
        cfg = {}
    cfg["allowed_origins"] = origins
    if ttl:
        cfg["tokens"] = {"access_ttl": ttl}
    cfg_path.write_text(json.dumps(cfg, indent=2))
    log(f"config.json: allowed_origins={len(origins)} 项" + (f" · access_ttl={ttl}" if ttl else ""))
    env = os.environ.copy()
    env.update({
        "IMTREE_DATA_DIR": str(DATA),
        # IMTREE_LISTEN_ALL=1:绑 0.0.0.0,让 Windows 侧(桌面壳)能连进来做真机自动化
        "IMTREE_LISTEN_ADDR": f"{'0.0.0.0' if os.environ.get('IMTREE_LISTEN_ALL') else '127.0.0.1'}:{HTTP_PORT}",
        "IMTREE_FRAME_ADDR": f"{'0.0.0.0' if os.environ.get('IMTREE_LISTEN_ALL') else '127.0.0.1'}:{FRAME_PORT}",
        "IMTREE_NODE_ADDR": f"127.0.0.1:{NODE_PORT}",
        # 开发期把限速放宽:界面在 Vite 代理后面,所有请求源 IP 都是 127.0.0.1,
        # 默认的按 IP 登录配额(连错 5 次冷却 15 分钟)会被反复刷新页面的重登录打穿。
        "IMTREE_LIMIT_CONN": "1000",
        "IMTREE_LIMIT_MSG": "100000",
        "IMTREE_LIMIT_LOGIN": "1000",
        "IMTREE_LIMIT_HTTP": "100000",
    })
    logf = open(LOG, "w")
    p = subprocess.Popen([str(bin_path)], cwd=BACKEND, env=env, stdout=logf, stderr=subprocess.STDOUT)
    PIDFILE.write_text(str(p.pid))
    deadline = time.time() + 20
    while time.time() < deadline:
        if port_open(FRAME_PORT) and port_open(HTTP_PORT):
            log(f"网关就绪 pid={p.pid} · http={HTTP_PORT} frame={FRAME_PORT}")
            return
        time.sleep(0.2)
    raise RuntimeError("网关没起来,看 " + str(LOG))


def seed_users() -> None:
    import hashlib
    import sqlite3

    db = sqlite3.connect(DATA / "imtree.db")
    for uid, name, pw, role in USERS:
        row = db.execute("SELECT id FROM users WHERE id=?", (uid,)).fetchone()
        if row:
            continue
        db.execute(
            "INSERT INTO users (id,name,pass_hash,role,quota_bytes,created_at) VALUES (?,?,?,?,NULL,1)",
            (uid, name, hashlib.sha256(pw.encode()).hexdigest(), role),
        )
    db.commit()
    db.close()
    log("种子用户就绪(alice/alicepw、bob/bobpw)")


class FrameClient:
    def __init__(self, device: str):
        ctx = ssl.create_default_context(cafile=str(DATA / "pki" / "root_ca.crt"))
        ctx.check_hostname = False
        raw = socket.create_connection(("127.0.0.1", FRAME_PORT), timeout=8)
        self.s = ctx.wrap_socket(raw, server_hostname="localhost")
        self.s.sendall(b"\x49")
        assert self.s.recv(1) == b"\x49"
        self.rid = 0
        self.device = device

    def send(self, typ: int, payload: dict) -> int:
        self.rid += 1
        body = bytes([1, typ, 0, 0]) + self.rid.to_bytes(4, "big") + json.dumps(payload).encode()
        self.s.sendall(len(body).to_bytes(4, "big") + body)
        return self.rid

    def recv(self, timeout: float = 8.0):
        self.s.settimeout(timeout)
        head = self._read(4)
        if head is None:
            return None
        ln = struct.unpack(">I", head)[0]
        data = self._read(ln)
        return None if data is None else (data[1], data[8:])

    def _read(self, n: int):
        out = b""
        while len(out) < n:
            chunk = self.s.recv(n - len(out))
            if not chunk:
                return None
            out += chunk
        return out

    def auth(self, user: str, pw: str) -> dict:
        self.send(0x01, {"proto_version": 1, "method": "password", "username": user,
                         "password": pw, "device_id": self.device})
        typ, pl = self.recv()
        assert typ == 0x02, pl[:120]
        return json.loads(pl)


def seed_conversation() -> None:
    """种一段真对话:alice↔bob 的 p2p + 三条消息(幂等:已有会话就跳过)。"""
    import http.client

    a = FrameClient("dev-seed-a")
    ok = a.auth("alice", "alicepw")
    token = ok["access_token"]
    b = FrameClient("dev-seed-b")
    b.auth("bob", "bobpw")

    ctx = ssl.create_default_context(cafile=str(DATA / "pki" / "root_ca.crt"))
    ctx.check_hostname = False
    conn = http.client.HTTPSConnection("127.0.0.1", HTTP_PORT, context=ctx, timeout=8)
    conn.request("GET", "/v1/convs?limit=10", headers={"Authorization": "Bearer " + token})
    existing = json.loads(conn.getresponse().read().decode())
    conn.close()
    if existing.get("convs"):
        log(f"已有 {len(existing['convs'])} 个会话,跳过种子消息")
        return

    conn = http.client.HTTPSConnection("127.0.0.1", HTTP_PORT, context=ctx, timeout=8)
    body = json.dumps({"type": "p2p", "members": ["u-bob"]})
    conn.request("POST", "/v1/convs", body=body,
                 headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
    conv = json.loads(conn.getresponse().read().decode())
    conn.close()
    cid = conv["conv_id"]

    lines = [
        ("alice", "服务器我搬到 ECS 了,8443 那台,证书还是自签的。"),
        ("bob", "收到。网页那边要装根证书才能开吗?"),
        ("alice", "暂时是。等 IP 证书那条路走通,就零操作了。"),
    ]
    for who, text in lines:
        client = a if who == "alice" else b
        client.send(0x10, {"conv_id": cid, "client_msg_id": f"seed-{who}-{text[:6]}",
                           "kind": "text", "body": text, "ts_client": int(time.time() * 1000)})
        client.recv()
    log(f"种子会话就绪:{cid}(3 条消息)")


def status() -> None:
    pid = PIDFILE.read_text().strip() if PIDFILE.exists() else ""
    alive = False
    if pid:
        try:
            os.kill(int(pid), 0)
            alive = True
        except OSError:
            alive = False
    print(json.dumps({
        "pid": pid, "alive": alive,
        "ports": {"http": port_open(HTTP_PORT), "frame": port_open(FRAME_PORT)},
        "backend": backend_state(),
        "data": str(DATA),
    }, ensure_ascii=False, indent=1))


def stop() -> None:
    if not PIDFILE.exists():
        print("没有在跑")
        return
    pid = int(PIDFILE.read_text().strip())
    try:
        os.kill(pid, 15)
        print(f"已发 SIGTERM 给 {pid}")
    except OSError as e:
        print("进程已不在:", e)
    PIDFILE.unlink(missing_ok=True)


def main() -> None:
    cmd = sys.argv[1] if len(sys.argv) > 1 else "status"
    if cmd == "status":
        status()
        return
    if cmd == "stop":
        stop()
        return
    if cmd != "start":
        sys.exit("用法:dev-gateway.py [start|stop|status]")

    if port_open(FRAME_PORT):
        log(f"{FRAME_PORT} 已在监听,视为已在跑(要重启先 stop)")
        status()
        return
    log("后端状态:" + backend_state())
    bin_path = build()
    start_gateway(bin_path)
    seed_users()
    seed_conversation()
    status()


if __name__ == "__main__":
    main()
