#!/usr/bin/env python3
"""bob 发一条消息给会话(直连帧口 8444),用来验证网页端能实时收到推送。

用法:python3 workspace/bob-send.py "消息正文"
"""
import json
import pathlib
import socket
import ssl
import sys
import time

REPO = pathlib.Path(__file__).resolve().parents[2]
DATA = REPO / "workspace" / "dev-data"
CONV = "c-e97c83de72a34027ae52b7cbbc849337"
FRAME_PORT = 8444


def main() -> None:
    text = sys.argv[1] if len(sys.argv) > 1 else "来自另一端的实时推送"
    ctx = ssl.create_default_context(cafile=str(DATA / "pki" / "root_ca.crt"))
    ctx.check_hostname = False
    raw = socket.create_connection(("127.0.0.1", FRAME_PORT), timeout=8)
    s = ctx.wrap_socket(raw, server_hostname="localhost")
    s.sendall(b"\x49")
    assert s.recv(1) == b"\x49"
    rid = 0

    def send(typ: int, payload: dict) -> int:
        nonlocal rid
        rid += 1
        body = bytes([1, typ, 0, 0]) + rid.to_bytes(4, "big") + json.dumps(payload).encode()
        s.sendall(len(body).to_bytes(4, "big") + body)
        return rid

    def recv():
        head = b""
        while len(head) < 4:
            chunk = s.recv(4 - len(head))
            if not chunk:
                return None
            head += chunk
        ln = int.from_bytes(head, "big")
        data = b""
        while len(data) < ln:
            chunk = s.recv(ln - len(data))
            if not chunk:
                return None
            data += chunk
        return data[1], data[8:]

    send(0x01, {"proto_version": 1, "method": "password", "username": "bob",
                "password": "bobpw", "device_id": "dev-bob-push"})
    typ, pl = recv()
    assert typ == 0x02, pl[:120]
    send(0x10, {"conv_id": CONV, "client_msg_id": f"push-{int(time.time())}",
                "kind": "text", "body": text, "ts_client": int(time.time() * 1000)})
    typ, pl = recv()
    print("ACK:", typ and hex(typ), pl[:120].decode(errors="replace"))


if __name__ == "__main__":
    main()
