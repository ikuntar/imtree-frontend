import { test } from "node:test";
import assert from "node:assert/strict";

import { ImtreeHttp } from "../src/http.ts";
import { ImtreeClient } from "../src/client.ts";
import { ChatService } from "../src/service.ts";
import { MemoryKv } from "../src/kv.ts";
import { MemoryStore } from "../src/store.ts";
import { Type } from "../src/frame.ts";
import { FakeServer } from "./fake.ts";

test("M-9: bindShare / unbindShare 对 shareId 做 encodeURIComponent", async () => {
  const paths: string[] = [];
  const http = new ImtreeHttp({
    baseUrl: "https://imtree.example",
    accessToken: () => "tok",
    fetchImpl: async (url) => {
      paths.push(new URL(url).pathname);
      return new Response(JSON.stringify({ id: "share:n1/a b", bind_conv: "c1" }), { status: 200 });
    },
  });
  await http.bindShare("share:n1/a b", "c1");
  await http.unbindShare("share:n1/a b");
  assert.deepEqual(paths, [
    "/v1/shares/share%3An1%2Fa%20b/bind",
    "/v1/shares/share%3An1%2Fa%20b/bind",
  ]);
});

test("D-6: 401 续期返回 undefined 或相同 token 时不得重放请求", async () => {
  let calls = 0;
  const http1 = new ImtreeHttp({
    baseUrl: "https://imtree.example",
    accessToken: () => "old-tok",
    onUnauthorized: async () => undefined,
    fetchImpl: async () => {
      calls++;
      return new Response(JSON.stringify({ error: { code: "ERR_NOT_AUTHENTICATED", message: "401" } }), { status: 401 });
    },
  });
  await assert.rejects(() => http1.me());
  assert.equal(calls, 1);

  let calls2 = 0;
  const http2 = new ImtreeHttp({
    baseUrl: "https://imtree.example",
    accessToken: () => "old-tok",
    onUnauthorized: async () => "old-tok",
    fetchImpl: async () => {
      calls2++;
      return new Response(JSON.stringify({ error: { code: "ERR_NOT_AUTHENTICATED", message: "401" } }), { status: 401 });
    },
  });
  await assert.rejects(() => http2.me());
  assert.equal(calls2, 1);
});

test("D-6: 实时 MSG 保留 revCursor，touchConv 不越过未拉取空洞，且登录后清内存口令", async () => {
  const store = new MemoryStore();
  store.putConv({ conv_id: "c1", cursor: 2, maxSeq: 2, lastReadSeq: 0, revCursor: 9 });

  const server = new FakeServer((frame, reply) => {
    if (frame.header.type === Type.AUTH) {
      reply(Type.AUTH_OK, {
        session_id: "s1",
        user_id: "user:alice",
        access_token: "acc-1",
        refresh_token: "ref-1",
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        heartbeat_interval: 15,
      });
    } else if (frame.header.type === Type.MSG) {
      reply(Type.MSG_ACK, {
        seq: 5,
        status: "ok",
        msg_ts: Date.now(),
        client_msg_id: "cm-5",
      });
    }
  });

  const client = new ImtreeClient({
    deviceId: "dev-p3",
    transport: async () => server,
    store,
  });
  await client.connect();
  await client.authPassword("alice", "super-secret-pw");
  assert.equal((client as unknown as { password?: string }).password, undefined, "authPassword 成功后应清内存明文口令");

  // Push real-time MSG seq=3: revCursor must remain 9
  server.push(Type.MSG, {
    conv_id: "c1",
    seq: 3,
    sender_id: "user:bob",
    kind: "text",
    body: "hi",
    msg_ts: Date.now(),
  });
  assert.equal(store.getConv("c1")?.revCursor, 9, "实时 MSG 不得抹掉 revCursor");

  // Send own message getting seq=5 while cursor=2 (gap at 4): touchConv must keep cursor=2
  await client.sendText("c1", "mine", "cm-5");
  assert.equal(store.getConv("c1")?.cursor, 2, "存在空洞时 touchConv 不得跳推 cursor");
  assert.equal(store.getConv("c1")?.maxSeq, 5);

  client.close();
});

test("D-6: ChatService.renewByHttp 在续期失败时返回 undefined", async (t) => {
  const kv = new MemoryKv();
  const server = new FakeServer((frame, reply) => {
    if (frame.header.type === Type.AUTH) {
      reply(Type.AUTH_OK, {
        session_id: "s1",
        user_id: "user:alice",
        access_token: "acc-old",
        refresh_token: "ref-old",
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        heartbeat_interval: 15,
      });
    }
  });
  let failMe = false;
  let httpHits = 0;
  const svc = await ChatService.open({
    deviceId: "dev-svc",
    kv,
    httpBaseUrl: "https://imtree.example",
    transport: async () => server,
    fetchImpl: async (url) => {
      httpHits++;
      if (url.endsWith("/v1/token/refresh")) {
        return new Response(JSON.stringify({ error: { code: "ERR_TOKEN_REVOKED", message: "revoked" } }), { status: 401 });
      }
      if (url.endsWith("/v1/me")) {
        if (failMe) {
          return new Response(JSON.stringify({ error: { code: "ERR_NOT_AUTHENTICATED", message: "401" } }), { status: 401 });
        }
        return new Response(JSON.stringify({ user_id: "user:alice", name: "alice", role: "member", device_id: "dev-svc" }), { status: 200 });
      }
      return new Response(JSON.stringify({ convs: [], has_more: false }), { status: 200 });
    },
  });
  t.after(() => svc.dispose());
  await svc.login("alice", "pw-123456");
  failMe = true;
  const hitsBefore = httpHits;
  await assert.rejects(() => svc.http.me());
  // 1 call to /v1/me + 1 call to /v1/token/refresh (NO second /v1/me replay!)
  assert.equal(httpHits - hitsBefore, 2, "401 续期失败后不得用旧 token 重放 /v1/me");
});

test("离线冷启动: open 预载凭证，首屏 HTTP 带盘上 access 而不是发 401 抢 refresh", async (t) => {
  const kv = new MemoryKv();
  await kv.put("kv", "credentials", {
    deviceId: "dev-pre",
    accessToken: "acc-pre",
    refreshToken: "ref-pre",
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  const authHeaders: Array<string | undefined> = [];
  let refreshCalls = 0;
  const server = new FakeServer(() => {});
  const svc = await ChatService.open({
    deviceId: "dev-pre",
    kv,
    httpBaseUrl: "https://imtree.example",
    transport: async () => server,
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.endsWith("/v1/token/refresh")) {
        refreshCalls++;
        return new Response("{}", { status: 500 });
      }
      authHeaders.push((init?.headers as Record<string, string> | undefined)?.Authorization);
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    },
  });
  t.after(() => svc.dispose());
  await svc.thumbnail("file-1", 256);
  assert.equal(authHeaders[0], "Bearer acc-pre", "首屏 HTTP 必须带上盘上预载的 access");
  assert.equal(refreshCalls, 0, "有盘上 access 时不得触发续期/与 WS AUTH 抢 refresh");
});

test("HTTP 续期与 WS AUTH 续期互斥：并发时不误判 refresh 重放", async (t) => {
  const kv = new MemoryKv();
  await kv.put("kv", "credentials", {
    deviceId: "dev-gate",
    accessToken: "acc-pre",
    refreshToken: "ref-1",
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  let authCount = 0;
  const server = new FakeServer((frame, reply) => {
    if (frame.header.type === Type.AUTH) {
      authCount++;
      setTimeout(() => {
        reply(Type.AUTH_OK, {
          session_id: "s1",
          user_id: "user:alice",
          access_token: "acc-ws",
          refresh_token: "ref-ws",
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          heartbeat_interval: 15,
        });
      }, 30);
    }
  });
  const refreshBodies: string[] = [];
  const svc = await ChatService.open({
    deviceId: "dev-gate",
    kv,
    httpBaseUrl: "https://imtree.example",
    transport: async () => server,
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.endsWith("/v1/token/refresh")) {
        refreshBodies.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            access_token: "acc-http",
            refresh_token: "ref-http",
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/v1/me")) {
        return new Response(
          JSON.stringify({ user_id: "user:alice", name: "alice", role: "member", device_id: "dev-gate" }),
          { status: 200 },
        );
      }
      if (u.includes("/v1/convs")) return new Response(JSON.stringify({ convs: [], has_more: false }), { status: 200 });
      if (u.includes("/v1/users")) return new Response(JSON.stringify({ users: [] }), { status: 200 });
      return new Response(JSON.stringify({}), { status: 200 });
    },
  });
  t.after(() => svc.dispose());

  const started = svc.start().then(
    () => {},
    () => {},
  );
  for (let i = 0; i < 100 && authCount === 0; i++) await new Promise((r) => setTimeout(r, 2));
  assert.equal(authCount, 1, "WS AUTH 续期应已发出");
  // WS AUTH 正在飞(30ms 后才回 AUTH_OK)：此时并发触发 HTTP 续期，必须等 WS 轮换落盘再用新 refresh
  await svc.renew("并发续期");
  await started;

  assert.equal(refreshBodies.length, 1);
  assert.equal(
    JSON.parse(refreshBodies[0]!)["refresh_token"],
    "ref-ws",
    "HTTP 续期必须用 WS 轮换后的 ref-ws，不能重放已被 claim 的 ref-1",
  );
  assert.equal(svc.client.accessToken, "acc-http");
});
