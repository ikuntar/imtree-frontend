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
