#!/usr/bin/env python3
"""签发一张邀请码(开发用):帧口用 admin 登录换 access,再打 POST /v1/admin/invites。

用法:python3 scripts/dev/issue-invite.py [备注]
输出:邀请码明文(只出现这一次,服务端只存哈希)。
"""
import getpass
import http.client
import json
import os
import pathlib
import socket
import ssl
import sys
import time

REPO = pathlib.Path(__file__).resolve().parents[2]
DATA = REPO / "workspace" / "dev-data"
FRAME_PORT, HTTP_PORT = 8444, 8443


def main() -> None:
    note = sys.argv[1] if len(sys.argv) > 1 else "web 注册联调"
    ctx = ssl.create_default_context(cafile=str(DATA / "pki" / "root_ca.crt"))
    ctx.check_hostname = False
    raw = socket.create_connection(("127.0.0.1", FRAME_PORT), timeout=8)
    s = ctx.wrap_socket(raw, server_hostname="localhost")
    s.sendall(b"\x49")
    assert s.recv(1) == b"\x49"

    def send(typ: int, rid: int, payload: dict) -> None:
        body = bytes([1, typ, 0, 0]) + rid.to_bytes(4, "big") + json.dumps(payload).encode()
        s.sendall(len(body).to_bytes(4, "big") + body)

    admin_user = os.environ.get("IMTREE_ADMIN_USER", "admin").strip() or "admin"
    admin_pass = os.environ.get("IMTREE_ADMIN_PASS", "").strip()
    if not admin_pass:
        creds_path = DATA / "dev-creds.json"
        if creds_path.exists():
            try:
                admin_pass = str(json.loads(creds_path.read_text()).get(admin_user, "")).strip()
            except Exception:
                admin_pass = ""
    if not admin_pass:
        admin_pass = getpass.getpass(f"管理员 {admin_user} 口令: ")

    send(0x01, 1, {"proto_version": 1, "method": "password", "username": admin_user,
                   "password": admin_pass, "device_id": "dev-admin-cli"})
    head = b""
    while len(head) < 4:
        head += s.recv(4 - len(head))
    ln = int.from_bytes(head, "big")
    data = b""
    while len(data) < ln:
        data += s.recv(ln - len(data))
    assert data[1] == 0x02, data[8:][:120]
    token = json.loads(data[8:])["access_token"]

    conn = http.client.HTTPSConnection("127.0.0.1", HTTP_PORT, context=ctx, timeout=8)
    body = json.dumps({"note": note})
    conn.request("POST", "/v1/admin/invites", body=body,
                 headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
    res = conn.getresponse()
    payload = json.loads(res.read().decode())
    conn.close()
    if res.status != 200:
        print("签发失败:", res.status, payload)
        sys.exit(1)
    code = payload.get("code") or payload.get("invite_code") or ""
    print(json.dumps({**payload, "code": code, "issued_at": int(time.time())}, ensure_ascii=False))


if __name__ == "__main__":
    main()
