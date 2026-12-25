/**
 * audit-fixes.test.ts: 2026-12-18 安全与业务逻辑审计整改回归单测（BIZ-01, BIZ-03, BIZ-06, SEC-05, SEC-09）。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import test from "node:test";

import { ChatService } from "../src/service.ts";
import { ImtreeClient, RefreshReplayedError } from "../src/client.ts";
import { MemoryCredentials } from "../src/credentials.ts";
import { FrameReader, Type, encodeJson } from "../src/frame.ts";
import { MemoryKv } from "../src/kv.ts";
import { NodeTcpTransport } from "../src/transport.ts";
import type { FetchLike } from "../src/http.ts";
import { FakeServer } from "./fake.ts";

const HOUR = 3600_000;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeAuthServer(userId = "user:u-alice"): FakeServer {
  return new FakeServer((frame, reply) => {
    const payload = JSON.parse(new TextDecoder().decode(frame.payload)) as Record<string, unknown>;
    if (frame.header.type === Type.AUTH) {
      reply(Type.AUTH_OK, {
        session_id: "sess-1",
        user_id: userId,
        access_token: "acc-1",
        refresh_token: "ref-1",
        expires_at: new Date(Date.now() + 2 * HOUR).toISOString(),
        server_time: Date.now(),
        max_frame_bytes: 16 * 1024 * 1024,
        heartbeat_interval: 15,
      });
      return;
    }
    if (frame.header.type === Type.MSG) {
      reply(Type.MSG_ACK, {
        client_msg_id: payload.client_msg_id,
        seq: 1,
        conv_id: payload.conv_id,
        status: "ok",
        msg_ts: Date.now(),
      });
      return;
    }
    reply(Type.PONG, { nonce: payload.nonce ?? "" });
  });
}

test("BIZ-01: 桌面壳重启随机反代端口变化但 logicalServer 不变时保留本地缓存/outbox/续传账本", async () => {
  const kv = new MemoryKv();
  const api: FetchLike = async (url) => {
    if (url.endsWith("/v1/me")) return json({ user_id: "u-alice", name: "alice", role: "member", device_id: "dev-1" });
    if (url.includes("/v1/convs")) return json({ convs: [], has_more: false });
    return json({});
  };

  const svc1 = await ChatService.open({
    transport: async () => makeAuthServer(),
    httpBaseUrl: "http://127.0.0.1:50001",
    logicalServer: "https://cloud.example:8443",
    deviceId: "dev-1",
    kv,
    fetchImpl: api,
  });
  await svc1.login("alice", "pw");
  svc1.store.putMessages("c1", [{ conv_id: "c1", seq: 1, kind: "text", body: "keep-me", msg_ts: 1000 }]);
  await svc1.store.flush();
  await kv.put("kv", "outbox", [{ clientMsgId: "m-1", convId: "c1", kind: "text", body: "pending", attempts: 0 }]);
  await kv.put("kv", "upload:abc", { fileId: "f-1" });
  await svc1.dispose();

  // 重启后随机端口变为 59999，但 logicalServer 相同 → 缓存必须保留
  const svc2 = await ChatService.open({
    transport: async () => makeAuthServer(),
    httpBaseUrl: "http://127.0.0.1:59999",
    logicalServer: "https://cloud.example:8443",
    deviceId: "dev-1",
    kv,
    fetchImpl: api,
  });
  await svc2.login("alice", "pw");
  assert.equal(svc2.store.messages("c1").length, 1);
  assert.equal(svc2.store.messages("c1")[0]?.body, "keep-me");
  assert.ok(await kv.get("kv", "upload:abc"), "续传账本应保留");
  await svc2.dispose();
});

test("BIZ-03: spentRefreshHash 持久化防刷新后重放旧 refresh", async () => {
  const creds = new MemoryCredentials({ deviceId: "dev-1", refreshToken: "refresh-once" });
  let seen = 0;

  // 客户端 1 提交 refresh-once 但服务端无响应（超时）
  const c1 = new ImtreeClient({
    deviceId: "dev-1",
    credentials: creds,
    ackTimeoutMs: 120,
    transport: async () =>
      new FakeServer((frame) => {
        if (frame.header.type === Type.AUTH) seen++;
      }),
  });
  await c1.connect();
  await assert.rejects(() => c1.authenticate(), /超时/);
  assert.equal(seen, 1);
  c1.close();

  // 模拟 F5 刷新：新建客户端 2 共享同一凭证库，必须直接抛 RefreshReplayedError 且不再发送
  const c2 = new ImtreeClient({
    deviceId: "dev-1",
    credentials: creds,
    ackTimeoutMs: 120,
    transport: async () =>
      new FakeServer((frame) => {
        if (frame.header.type === Type.AUTH) seen++;
      }),
  });
  await c2.connect();
  await assert.rejects(
    () => c2.authenticate(),
    (e: unknown) => e instanceof RefreshReplayedError,
  );
  assert.equal(seen, 1, "刷新后绝不能二次提交同一 refresh");
  c2.close();
});

test("BIZ-06: sendText 复用 clientMsgId、纯云盘 uploadFile 传 expect_message=false、边界时间戳统一毫秒", async () => {
  const seenMsgIds: string[] = [];
  const initBodies: Array<Record<string, unknown>> = [];
  const api: FetchLike = async (url, init) => {
    if (url.endsWith("/v1/me")) return json({ user_id: "u-alice", name: "alice", role: "admin", device_id: "dev-1" });
    if (url.includes("/v1/convs")) return json({ convs: [], has_more: false });
    if (url.endsWith("/files") && init?.method === "POST") {
      initBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return json({ file_id: "f-1", upload_url: "/files/f-1/chunks/", chunk_size: 1024, chunk_total: 1, chunks: [] });
    }
    if (url.includes("/chunks/")) return json({ file_id: "f-1", idx: 0, size: 4, received: true });
    if (url.endsWith("/complete")) return json({ file_id: "f-1", status: "ready" });
    if (url.endsWith("/v1/auth/l1")) return json({ code: "CODE1234", expires_at: "2026-12-19T00:00:00Z" });
    if (url.endsWith("/v1/devices")) return json({ devices: [{ device_id: "d1", ua: "Web", last_seen: 1700000000 }] });
    if (url.endsWith("/v1/grants")) {
      return json({
        grants: [{ id: "g1", principal: "user:u-alice", resource: "svc:a", perm: "svc:connect", exp: 1700000100, revoked: false }],
        issued: [],
      });
    }
    if (url.includes("/v1/temp-shares")) {
      return json({
        shares: [{ id: "ts1", issuer_user_id: "u-alice", service_owner_user_id: "u-alice", service_id: "s1", mode: "both", expires_at: 1700000200, max_uses: 1, used_count: 0, revoked: false, created_at: 1700000000 }],
      });
    }
    if (url.includes("/v1/admin/audit")) {
      return json({
        entries: [{ seq: 1, ts: 1700000300, actor: "user:u-alice", action: "logout", target: "", is_security_event: false }],
        chain_ok: true,
        chain_broken_at: 0,
        chain_reason: "",
        since_ts: 0,
        limit: 100,
      });
    }
    return json({});
  };

  const svc = await ChatService.open({
    transport: async () =>
      new FakeServer((frame, reply) => {
        const payload = JSON.parse(new TextDecoder().decode(frame.payload)) as Record<string, unknown>;
        if (frame.header.type === Type.AUTH) {
          reply(Type.AUTH_OK, {
            session_id: "s1",
            user_id: "user:u-alice",
            access_token: "acc",
            refresh_token: "ref",
            expires_at: new Date(Date.now() + HOUR).toISOString(),
            server_time: Date.now(),
            max_frame_bytes: 16 * 1024 * 1024,
            heartbeat_interval: 15,
          });
          return;
        }
        if (frame.header.type === Type.MSG) {
          seenMsgIds.push(String(payload.client_msg_id));
          reply(Type.MSG_ACK, { client_msg_id: payload.client_msg_id, seq: seenMsgIds.length, conv_id: payload.conv_id, status: "ok", msg_ts: Date.now() });
          return;
        }
        reply(Type.PONG, { nonce: payload.nonce ?? "" });
      }),
    httpBaseUrl: "https://h",
    deviceId: "dev-1",
    kv: new MemoryKv(),
    fetchImpl: api,
  });
  await svc.login("alice", "pw");

  await svc.sendText("c1", "hello", { clientMsgId: "fixed-cid-1" });
  assert.equal(seenMsgIds[0], "fixed-cid-1");

  const blob = new Blob([new Uint8Array([1, 2, 3, 4])]);
  await svc.uploadFile({ name: "cloud.bin", size: 4, mime: "application/octet-stream", blob });
  assert.equal(initBodies[0]?.expect_message, false, "纯云盘上传应传 expect_message=false");

  await svc.sendAttachment("c1", { name: "att.bin", size: 4, mime: "application/octet-stream", blob });
  assert.equal(initBodies[1]?.expect_message, true, "会话附件上传应传 expect_message=true");

  const pair = await svc.issuePairCode(900);
  assert.equal(pair.expiresAt, Date.parse("2026-12-19T00:00:00Z"));
  const devs = await svc.listDevices();
  assert.equal(devs[0]?.last_seen, 1700000000 * 1000);
  const grants = await svc.listGrants();
  assert.equal(grants.held[0]?.exp, 1700000100 * 1000);
  const temps = await svc.listTempShares();
  assert.equal(temps[0]?.expires_at, 1700000200 * 1000);
  const audit = await svc.adminAudit({ sinceDays: 1 });
  assert.equal(audit.entries[0]?.ts, 1700000300 * 1000);
  await svc.dispose();
});

test("SEC-09: FrameReader 游标缓冲处理 1000 个小分片", () => {
  const reader = new FrameReader();
  const raw = encodeJson(Type.MSG, 42, { body: "x".repeat(16000) });
  const got = [];
  for (let i = 0; i < raw.length; i += 16) {
    got.push(...reader.push(raw.subarray(i, Math.min(i + 16, raw.length))));
  }
  assert.equal(got.length, 1);
  assert.equal(got[0]?.header.rid, 42);
});

test("SEC-05: NodeTcpTransport 默认严格校验 TLS 与 SAN（无 caPem 拒自签，SAN 不符默认拒，显式 skipHostnameVerify 放行）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "imtree-tls-"));
  try {
    const keyPath = join(dir, "key.pem");
    const certPath = join(dir, "cert.pem");
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", keyPath, "-out", certPath,
      "-days", "1", "-subj", "/CN=127.0.0.1",
      "-addext", "subjectAltName=IP:127.0.0.1",
    ], { stdio: "ignore" });
    const key = readFileSync(keyPath);
    const cert = readFileSync(certPath);

    const badKeyPath = join(dir, "bad-key.pem");
    const badCertPath = join(dir, "bad-cert.pem");
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", badKeyPath, "-out", badCertPath,
      "-days", "1", "-subj", "/CN=127.0.0.2",
      "-addext", "subjectAltName=IP:127.0.0.2",
    ], { stdio: "ignore" });
    const badKey = readFileSync(badKeyPath);
    const badCert = readFileSync(badCertPath);

    const srv = tls.createServer({ key, cert }, (sock) => {
      sock.once("data", () => sock.write(Buffer.from([0x49])));
    });
    const badSrv = tls.createServer({ key: badKey, cert: badCert }, (sock) => {
      sock.once("data", () => sock.write(Buffer.from([0x49])));
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => badSrv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as { port: number }).port;
    const badPort = (badSrv.address() as { port: number }).port;
    try {
      const tNoCa = await NodeTcpTransport.create({ host: "127.0.0.1", port });
      await assert.rejects(() => tNoCa.connect(), /self-signed|unable to verify|DEPTH_ZERO/i);
      tNoCa.close();

      const tWithCa = await NodeTcpTransport.create({ host: "127.0.0.1", port, caPem: new Uint8Array(cert) });
      await tWithCa.connect();
      tWithCa.close();

      const tBadSan = await NodeTcpTransport.create({ host: "127.0.0.1", port: badPort, caPem: new Uint8Array(badCert) });
      await assert.rejects(() => tBadSan.connect(), /IP|altname|ERR_TLS_CERT_ALTNAME_INVALID/i);
      tBadSan.close();

      const tSkipSan = await NodeTcpTransport.create({
        host: "127.0.0.1",
        port: badPort,
        caPem: new Uint8Array(badCert),
        skipHostnameVerify: true,
      });
      await tSkipSan.connect();
      tSkipSan.close();
    } finally {
      srv.close();
      badSrv.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
