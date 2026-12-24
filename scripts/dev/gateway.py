#!/usr/bin/env python3
"""开发期联调网关:起一个本机 imtreed(默认 8443/8444),种两个用户与一段对话,供界面真链联调。

会变的东西:后端仓库正在被另一个 agent 改,所以本脚本**只从当前工作区构建**(记录 HEAD 与脏文件),
结论只对这个状态成立;后端变了就重启一次。

用法:
    python3 scripts/dev/gateway.py start              # 构建 + 起网关 + 种子数据(幂等;已在跑就只报告)
    python3 scripts/dev/gateway.py start --with-node  # 另构建并拉起本地 imtree-node(示例服务 + docs 共享目录)
    python3 scripts/dev/gateway.py stop               # 依次停 node → echo → 网关
    python3 scripts/dev/gateway.py status

--with-node(或环境变量 IMTREE_DEV_NODE=1)额外准备:
- mTLS 证书 CN=node-dev(已有 DATA/node-dev.* 或 DATA/pki/node-dev.* 就复用,缺失才签);
- 示例 HTTP 服务(127.0.0.1 随机空闲端口,目录 DATA/share-docs);
- 内置 WebDAV 共享目录 docs(归属 alice),示例服务 node:demo-http 一并注册。
node/echo 的 pid 与日志都在 workspace/ 下,stop/status 一并管理。
"""
import json
import os
import pathlib
import secrets
import socket
import ssl
import struct
import subprocess
import sys
import time

REPO = pathlib.Path(__file__).resolve().parents[2]
BACKEND = pathlib.Path(os.environ.get("IMTREE_BACKEND", str(REPO.parent / "imtree")))
WORKSPACE = REPO / "workspace"
DATA = WORKSPACE / "dev-data"
PIDFILE = WORKSPACE / "dev-gateway.pid"
LOG = WORKSPACE / "dev-gateway.log"
NODE_PIDFILE = WORKSPACE / "dev-node.pid"
NODE_LOG = WORKSPACE / "dev-node.log"
ECHO_PIDFILE = WORKSPACE / "dev-echo.pid"
ECHO_LOG = WORKSPACE / "dev-echo.log"
HTTP_PORT, FRAME_PORT, NODE_PORT = 8443, 8444, 8445

CREDS_FILE = DATA / "dev-creds.json"

USER_SPECS = [
    ("u-alice", "alice", "IMTREE_DEV_ALICE_PASS", "member"),
    ("u-bob", "bob", "IMTREE_DEV_BOB_PASS", "member"),
    ("u-admin", "admin", "IMTREE_DEV_ADMIN_PASS", "admin"),
]


def load_dev_creds() -> dict[str, str]:
    """从环境变量或 DATA/dev-creds.json(0600)加载开发口令,避免源码硬编码。"""
    creds: dict[str, str] = {}
    if CREDS_FILE.exists():
        try:
            creds = json.loads(CREDS_FILE.read_text())
        except Exception:
            creds = {}
    changed = False
    for _, name, env_key, _ in USER_SPECS:
        env_val = os.environ.get(env_key, "").strip()
        if env_val:
            creds[name] = env_val
        elif not creds.get(name):
            creds[name] = secrets.token_urlsafe(12)
            changed = True
    if changed or not CREDS_FILE.exists():
        DATA.mkdir(parents=True, exist_ok=True)
        CREDS_FILE.write_text(json.dumps(creds, indent=2))
        CREDS_FILE.chmod(0o600)
    return creds


def hash_argon2id(password: str) -> str:
    """用后端同款 argon2id 参数派生 pass_hash(通过 stdin 传递口令,不走命令行参数)。"""
    helper = REPO / "scripts" / "dev" / "argon2hash.go"
    res = subprocess.run(
        ["go", "run", str(helper)],
        cwd=BACKEND,
        input=password + "\n",
        text=True,
        capture_output=True,
        check=True,
    )
    return res.stdout.strip()

# 起 node 前清掉可能污染 -config 的进程环境变量(节点取值优先级:flag > env > 文件)。
NODE_ENV_KEYS = (
    "IMTREE_CLOUD_ADDR", "IMTREE_CA", "IMTREE_NODE_ID", "IMTREE_NODE_OWNER", "IMTREE_SVC_MAP",
    "IMTREE_SVC_LAN_MAP", "IMTREE_NODE_CERT", "IMTREE_NODE_KEY", "IMTREE_NODE_SHARES",
    "IMTREE_NODE_CONFIG", "IMTREE_SVC_BINDS", "IMTREE_WEBDAV_ROOT", "IMTREE_WEBDAV_ADDR",
    "IMTREE_WEBDAV_READONLY", "IMTREE_WEBDAV_ALLOW_NONLOOPBACK", "IMTREE_NODE_LAN",
)


def log(msg: str) -> None:
    print("[dev-gw]", msg, flush=True)


def port_open(port: int) -> bool:
    try:
        socket.create_connection(("127.0.0.1", port), 0.3).close()
        return True
    except OSError:
        return False


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def read_pid(pidfile: pathlib.Path) -> int:
    try:
        return int(pidfile.read_text().strip())
    except (OSError, ValueError):
        return 0


def pid_state(pidfile: pathlib.Path) -> tuple:
    """(pid 文本, 是否存活)。pid 文件缺失/内容非法时 pid 为空串。"""
    if not pidfile.exists():
        return "", False
    pid = pidfile.read_text().strip()
    try:
        os.kill(int(pid), 0)
        return pid, True
    except (OSError, ValueError):
        return pid, False


def stop_pidfile(pidfile: pathlib.Path, label: str) -> bool:
    """SIGTERM 一个 pid 文件记录的进程并清掉 pid 文件;不存在则跳过。"""
    if not pidfile.exists():
        return False
    pid = read_pid(pidfile)
    if pid:
        try:
            os.kill(pid, 15)
            print(f"已发 SIGTERM 给{label} {pid}")
        except OSError as e:
            print(f"{label}进程已不在: {e}")
    pidfile.unlink(missing_ok=True)
    return True


def tail(path: pathlib.Path, n: int = 20) -> str:
    try:
        lines = path.read_text(errors="replace").splitlines()
    except OSError as e:
        return f"(读不到日志: {e})"
    return "\n".join(lines[-n:]) if lines else "(日志为空)"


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
    import sqlite3

    creds = load_dev_creds()
    db = sqlite3.connect(DATA / "imtree.db")
    for uid, name, _, role in USER_SPECS:
        row = db.execute("SELECT id FROM users WHERE id=?", (uid,)).fetchone()
        if row:
            continue
        db.execute(
            "INSERT INTO users (id,name,pass_hash,role,quota_bytes,created_at) VALUES (?,?,?,?,NULL,1)",
            (uid, name, hash_argon2id(creds[name]), role),
        )
    db.commit()
    db.close()
    log(f"种子用户就绪(开发凭据见 {CREDS_FILE})")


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


def browser_https_context() -> ssl.SSLContext:
    """浏览器 HTTPS 口(:8443)每次启动生成一张 ECDSA 自签叶(Chromium 拒 Ed25519),
    未落盘、无法预知,所以开发探针只连 127.0.0.1 且不校验证书。
    帧口(:8444,Ed25519 + 根 CA 签叶)仍用 root_ca.crt 校验(见 FrameClient)。"""
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    return ctx


def seed_conversation() -> None:
    """种一段真对话:alice↔bob 的 p2p + 三条消息(幂等:已有会话就跳过)。"""
    import http.client

    creds = load_dev_creds()
    a = FrameClient("dev-seed-a")
    ok = a.auth("alice", creds["alice"])
    token = ok["access_token"]
    b = FrameClient("dev-seed-b")
    b.auth("bob", creds["bob"])

    ctx = browser_https_context()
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


def build_node_bins() -> tuple:
    """构建节点工具到 DATA;返回 (certgen, node) 绝对路径。"""
    DATA.mkdir(parents=True, exist_ok=True)
    certgen = DATA / "imtree-certgen"
    node = DATA / "imtree-node"
    log("构建节点工具(./cmd/imtree-certgen、./cmd/imtree-node)…")
    subprocess.run(["go", "build", "-o", str(certgen), "./cmd/imtree-certgen"],
                   cwd=BACKEND, check=True)
    subprocess.run(["go", "build", "-o", str(node), "./cmd/imtree-node"],
                   cwd=BACKEND, check=True)
    return certgen, node


def existing_node_cert() -> tuple:
    """复用已有证书:优先 DATA/node-dev.*,兼容历史位置 DATA/pki/node-dev.*。"""
    candidates = [
        (DATA / "node-dev.crt", DATA / "node-dev.key"),
        (DATA / "pki" / "node-dev.crt", DATA / "pki" / "node-dev.key"),
    ]
    for crt, key in candidates:
        if crt.is_file() and key.is_file():
            return crt, key
    return ()


def ensure_node_cert(certgen: pathlib.Path) -> tuple:
    pair = existing_node_cert()
    if pair:
        log(f"复用节点证书 CN=node-dev:{pair[0]}")
        return pair
    out = DATA / "node-dev"
    log(f"签发节点证书 CN=node-dev → {out}.crt / {out}.key")
    subprocess.run([str(certgen), "-data", str(DATA), "-cn", "node-dev", "-out", str(out)],
                   check=True)
    return pathlib.Path(str(out) + ".crt"), pathlib.Path(str(out) + ".key")


def prepare_share_docs() -> pathlib.Path:
    root = DATA / "share-docs"
    (root / "sub").mkdir(parents=True, exist_ok=True)
    hello = root / "hello.txt"
    if not hello.exists():
        hello.write_text("hello from imtree-node demo http server\n")
    readme = root / "sub" / "readme.txt"
    if not readme.exists():
        readme.write_text("docs share demo: served by the node's built-in WebDAV\n")
    return root


def start_echo(share_root: pathlib.Path) -> int:
    """在随机回环端口起 python http.server 作为 node 的示例服务。"""
    port = free_port()
    logf = open(ECHO_LOG, "w")
    p = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(port), "--bind", "127.0.0.1"],
        cwd=str(share_root), stdout=logf, stderr=subprocess.STDOUT,
    )
    ECHO_PIDFILE.write_text(str(p.pid))
    deadline = time.time() + 10
    while time.time() < deadline:
        if port_open(port):
            log(f"示例 HTTP 服务就绪 pid={p.pid} · http://127.0.0.1:{port} · 根 {share_root}")
            return port
        if p.poll() is not None:
            break
        time.sleep(0.1)
    raise RuntimeError(f"示例 HTTP 服务没起来(pid={p.pid}),看日志 {ECHO_LOG}")


def write_node_config(echo_port: int, crt: pathlib.Path, key: pathlib.Path,
                      share_root: pathlib.Path) -> pathlib.Path:
    cfg = {
        "cloud_addr": f"127.0.0.1:{NODE_PORT}",
        "ca": str(DATA / "pki" / "root_ca.crt"),
        "node_id": "node-dev",
        # 节点身份 = mTLS 证书(CN=node-dev),资源属主 = 真实账号(2026-12-24 起不再有节点账号/口令)
        "owner": "alice",
        "cert": str(crt),
        "key": str(key),
        "svc_map": f"node:demo-http=127.0.0.1:{echo_port}",
        # 节点 cwd=BACKEND,root/path 必须绝对,否则会落到后端仓目录下。
        "webdav": {"root": str(share_root), "addr": "127.0.0.1:0"},
        "shares": [{"name": "docs", "path": str(share_root)}],
    }
    path = DATA / "node-dev.json"
    path.write_text(json.dumps(cfg, indent=2))
    path.chmod(0o600)
    log(f"节点配置:{path}")
    return path


def start_node_process(node_bin: pathlib.Path, cfg_path: pathlib.Path) -> None:
    env = os.environ.copy()
    for key in NODE_ENV_KEYS:
        env.pop(key, None)
    logf = open(NODE_LOG, "w")
    p = subprocess.Popen([str(node_bin), "-config", str(cfg_path)], cwd=BACKEND, env=env,
                         stdout=logf, stderr=subprocess.STDOUT)
    NODE_PIDFILE.write_text(str(p.pid))
    log(f"节点已启动 pid={p.pid} · 日志 {NODE_LOG}")


def http_get_json(path: str, token: str) -> dict:
    import http.client

    ctx = browser_https_context()
    conn = http.client.HTTPSConnection("127.0.0.1", HTTP_PORT, context=ctx, timeout=8)
    try:
        conn.request("GET", path, headers={"Authorization": "Bearer " + token})
        resp = conn.getresponse()
        body = resp.read().decode()
        if resp.status != 200:
            raise RuntimeError(f"GET {path} → HTTP {resp.status}: {body[:160]}")
        return json.loads(body)
    finally:
        conn.close()


def wait_node_ready(timeout: float = 20.0) -> None:
    """轮询 /v1/services 与 /v1/shares,直到 node:webdav 与 docs 都在线。"""
    deadline = time.time() + timeout
    token = ""
    last = "尚未收到响应"
    creds = load_dev_creds()
    while time.time() < deadline:
        try:
            if not token:
                fc = FrameClient("dev-verify")
                token = fc.auth("alice", creds["alice"])["access_token"]
            services = http_get_json("/v1/services", token).get("services", [])
            shares = http_get_json("/v1/shares", token).get("shares", [])
            webdav = [s for s in services
                      if s.get("service_id") == "node:webdav" and s.get("node_id") == "node-dev"]
            docs = [s for s in shares
                    if s.get("name") == "docs" and s.get("node_id") == "node-dev"]
            svc_ok = any(bool(s.get("node_online")) for s in webdav)
            share_ok = any(bool(s.get("online")) for s in docs)
            if svc_ok and share_ok:
                log("services 摘要:" + ", ".join(
                    f"{s.get('service_id')}(node={s.get('node_id')},online={s.get('node_online')})"
                    for s in services))
                log("shares 摘要:" + ", ".join(
                    f"{s.get('name')}(node={s.get('node_id')},online={s.get('online')})"
                    for s in shares))
                return
            last = (f"services={len(services)} 条(node:webdav {len(webdav)} 条,online={svc_ok});"
                    f"shares={len(shares)} 条(docs {len(docs)} 条,online={share_ok})")
        except Exception as e:  # 网关/令牌暂未就绪也继续轮询
            last = f"{type(e).__name__}: {e}"
            token = ""
        time.sleep(0.4)
    raise RuntimeError(
        f"节点 {timeout:.0f}s 内未就绪({last});日志 {NODE_LOG} 末 20 行:\n{tail(NODE_LOG)}")


def start_with_node() -> None:
    # 重启保证状态干净:与 stop 同序,先 node 后 echo(构建耗时也顺带等旧进程退出)。
    stop_pidfile(NODE_PIDFILE, "节点")
    stop_pidfile(ECHO_PIDFILE, "示例 HTTP 服务")
    certgen, node_bin = build_node_bins()
    crt, key = ensure_node_cert(certgen)
    share_root = prepare_share_docs()
    echo_port = start_echo(share_root)
    cfg_path = write_node_config(echo_port, crt, key, share_root)
    start_node_process(node_bin, cfg_path)
    wait_node_ready()


def status() -> None:
    pid, alive = pid_state(PIDFILE)
    node_pid, node_alive = pid_state(NODE_PIDFILE)
    echo_pid, echo_alive = pid_state(ECHO_PIDFILE)
    print(json.dumps({
        "pid": pid, "alive": alive,
        "node": {"pid": node_pid, "alive": node_alive},
        "echo": {"pid": echo_pid, "alive": echo_alive},
        "ports": {"http": port_open(HTTP_PORT), "frame": port_open(FRAME_PORT)},
        "backend": backend_state(),
        "data": str(DATA),
    }, ensure_ascii=False, indent=1))


def stop() -> None:
    stopped = False
    stopped |= stop_pidfile(NODE_PIDFILE, "节点")
    stopped |= stop_pidfile(ECHO_PIDFILE, "示例 HTTP 服务")
    stopped |= stop_pidfile(PIDFILE, "网关")
    if not stopped:
        print("没有在跑")


def main() -> None:
    args = sys.argv[1:]
    cmd = args[0] if args else "status"
    if cmd == "status":
        status()
        return
    if cmd == "stop":
        stop()
        return
    if cmd != "start":
        sys.exit("用法:gateway.py [start [--with-node]|stop|status]")

    want_node = "--with-node" in args[1:] or os.environ.get("IMTREE_DEV_NODE") == "1"

    if port_open(FRAME_PORT):
        log(f"{FRAME_PORT} 已在监听,视为已在跑(要重启先 stop)")
    else:
        log("后端状态:" + backend_state())
        bin_path = build()
        start_gateway(bin_path)
        seed_users()
        seed_conversation()

    if want_node:
        try:
            start_with_node()
        except Exception:
            # 失败别留半套进程;日志文件保留,错误信息里已带路径。
            stop_pidfile(NODE_PIDFILE, "节点")
            stop_pidfile(ECHO_PIDFILE, "示例 HTTP 服务")
            raise
    status()


if __name__ == "__main__":
    main()
