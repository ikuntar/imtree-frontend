/**
 * service.test.ts:ChatService 门面(登录装配 / 会话列表 / 发送 / 补拉 / 续期 / 401 兜底)。
 *
 * 用 FakeServer(帧面)+ 假 fetch(HTTP 面):测的是门面的编排语义,
 * 真链行为由 scripts/e2e-core.py 覆盖。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { ChatService } from "../src/service.ts";
import { MemoryKv } from "../src/kv.ts";
import { FakeServer } from "./fake.ts";
import { Type } from "../src/frame.ts";
import type { FetchLike } from "../src/http.ts";

interface Harness {
  svc: ChatService;
  auths: Array<Record<string, unknown>>;
  kv: MemoryKv;
  httpCalls: string[];
  conns: FakeServer[];
}

const HOUR = 3600_000;

/** 造一个服务:帧面用 FakeServer(每次连新建),HTTP 面用按脚本作答的假 fetch。 */
async function harness(fetchImpl: FetchLike, opts: { deviceName?: string } = {}): Promise<Harness> {
  const kv = new MemoryKv();
  const auths: Array<Record<string, unknown>> = [];
  const conns: FakeServer[] = [];
  const httpCalls: string[] = [];

  const wrappedFetch: FetchLike = async (url, init) => {
    httpCalls.push(url);
    return fetchImpl(url, init);
  };

  const transport = async (): Promise<FakeServer> => {
    const server: FakeServer = new FakeServer((frame, reply) => {
      const payload = JSON.parse(new TextDecoder().decode(frame.payload)) as Record<string, unknown>;
      if (frame.header.type === Type.AUTH) {
        auths.push(payload);
        reply(Type.AUTH_OK, {
          session_id: `sess-${auths.length}`,
          user_id: "user:u-alice",
          access_token: `access-${auths.length}`,
          refresh_token: `refresh-${auths.length}`,
          expires_at: new Date(Date.now() + 2 * HOUR).toISOString(),
          server_time: Date.now(),
          max_frame_bytes: 16 * 1024 * 1024,
          heartbeat_interval: 15,
        });
        return;
      }
      if (frame.header.type === Type.PULL) {
        reply(Type.PULL_RESP, {
          conv_id: payload.conv_id,
          messages: [
            { conv_id: payload.conv_id, seq: 1, kind: "text", body: "拉到的第 1 条", sender_id: "user:u-bob", msg_ts: 1000 },
          ],
          max_seq: 1,
          has_more: false,
          last_read_seq: 0,
          members: ["u-alice", "u-bob"],
        });
        return;
      }
      if (frame.header.type === Type.MSG) {
        reply(Type.MSG_ACK, { client_msg_id: payload.client_msg_id, seq: 7, status: "ok", msg_ts: 7000 });
        return;
      }
      if (frame.header.type === Type.NOTE || frame.header.type === Type.GRP_ADD) {
        reply(Type.ACK, { status: "ok" });
        return;
      }
      reply(Type.PONG, { nonce: payload.nonce ?? "" });
    });
    conns.push(server);
    return server;
  };

  const svc = await ChatService.open({
    transport,
    httpBaseUrl: "https://h",
    deviceId: "dev-test",
    deviceName: opts.deviceName,
    kv,
    fetchImpl: wrappedFetch,
  });
  return { svc, auths, kv, httpCalls, conns };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** 标准 HTTP 面:/v1/me、/v1/convs、/v1/users。 */
const stdApi: FetchLike = async (url) => {
  if (url.endsWith("/v1/me")) return json({ user_id: "u-alice", name: "alice", role: "member", device_id: "dev-test" });
  if (url.includes("/v1/convs")) {
    return json({
      convs: [
        {
          conv_id: "c-1",
          type: "p2p",
          name: "",
          members: ["u-alice", "u-bob"],
          members_read: { "u-alice": 0, "u-bob": 3 },
          max_seq: 5,
          last_read_seq: 0,
          updated_ts: 1000,
          rev: 5,
          my_role: "member",
          frozen: false,
        },
      ],
      has_more: false,
    });
  }
  if (url.includes("/v1/users")) return json({ users: [{ user_id: "u-bob", name: "bob" }] });
  if (url.endsWith("/v1/token/refresh")) {
    return json({
      access_token: "access-http",
      refresh_token: "refresh-http",
      expires_at: new Date(Date.now() + 2 * HOUR).toISOString(),
    });
  }
  return json({ error: { code: "ERR_BAD_REQUEST", message: "unexpected " + url } }, 400);
};

test("登录后装配身份 + 会话列表(未读/对端已读/用户名)", async () => {
  const { svc } = await harness(stdApi);
  await svc.login("alice", "alicepw");
  assert.equal(svc.self?.userId, "u-alice");
  assert.equal(svc.self?.role, "member");
  const list = svc.listConvs();
  assert.equal(list.length, 1);
  assert.equal(list[0]!.convId, "c-1");
  assert.equal(list[0]!.unread, 5, "未读 = max_seq − last_read_seq");
  assert.equal(list[0]!.peerReadSeq, 3);
  assert.equal(svc.userName("u-bob"), "bob");
  await svc.dispose();
});

test("AUTH 带 client_caps.device_name(后端 #7 未落地时被忽略)", async () => {
  const { svc, auths } = await harness(stdApi, { deviceName: "Web · Chrome · Windows" });
  await svc.login("alice", "alicepw");
  assert.deepEqual(auths[0]!.client_caps, { device_name: "Web · Chrome · Windows" });
  await svc.dispose();
});

test("发送走 outbox:ACK 后落库并进消息列表", async () => {
  const { svc } = await harness(stdApi);
  await svc.login("alice", "alicepw");
  const r = await svc.sendText("c-1", "你好");
  assert.equal(r.seq, 7);
  const rows = svc.messages("c-1");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.body, "你好");
  assert.equal(svc.pendingSends, 0, "发送成功后队列应清空");
  await svc.dispose();
});

test("openConv 从本地游标补拉,返回落地消息", async () => {
  const { svc } = await harness(stdApi);
  await svc.login("alice", "alicepw");
  const rows = await svc.openConv("c-1");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.body, "拉到的第 1 条");
  assert.equal(svc.store.getConv("c-1")?.cursor, 1, "游标前进到 max_seq");
  await svc.dispose();
});

test("续期走 HTTP /v1/token/refresh:不重连、不二次 AUTH、新值先落盘", async () => {
  const bank: string[] = [];
  const base = stdApi;
  const withRefresh: FetchLike = async (url, init) => {
    if (url.endsWith("/v1/token/refresh")) {
      bank.push(String(init?.body ?? ""));
      const body = JSON.parse(String(init?.body ?? "{}")) as { refresh_token?: string };
      assert.equal(body.refresh_token, "refresh-1", "必须用第一轮拿到的 refresh 去换");
      return json({
        access_token: "access-http",
        refresh_token: "refresh-http",
        expires_at: new Date(Date.now() + 2 * HOUR).toISOString(),
      });
    }
    return base(url, init);
  };
  const { svc, auths, kv } = await harness(withRefresh);
  await svc.login("alice", "alicepw");
  assert.equal(auths.length, 1, "登录只做一次 AUTH");

  const renewed: string[] = [];
  svc.subscribe((ev) => {
    if (ev.kind === "renewed") renewed.push(ev.expiresAt);
  });
  await svc.renew("测试续期");

  assert.equal(bank.length, 1, "续期打了一次 HTTP 端点");
  assert.equal(auths.length, 1, "**不得**为此重连/重发 AUTH(那会顶号)");
  assert.equal(svc.client.auth?.access_token, "access-http", "内存里的 access 要同步");
  const stored = await new (await import("../src/credentials.ts")).KvCredentials(kv).load();
  assert.equal(stored?.refreshToken, "refresh-http", "新 refresh 必须先落盘");
  assert.equal(renewed.length, 1);
  await svc.dispose();
});

test("HTTP 401 → 自动续期一次并用新 access 重试", async () => {
  let meCalls = 0;
  const flaky: FetchLike = async (url, init) => {
    if (url.endsWith("/v1/me")) {
      meCalls++;
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      if (meCalls === 1) return json({ error: { code: "ERR_NOT_AUTHENTICATED", message: "过期", retryable: false } }, 401);
      return auth === "Bearer access-2"
        ? json({ user_id: "u-alice", name: "alice", role: "member", device_id: "dev-test" })
        : json({ error: { code: "ERR_NOT_AUTHENTICATED", message: "仍旧无效" } }, 401);
    }
    if (url.endsWith("/v1/token/refresh")) {
      return json({
        access_token: "access-2",
        refresh_token: "refresh-2",
        expires_at: new Date(Date.now() + 2 * HOUR).toISOString(),
      });
    }
    if (url.includes("/v1/convs")) return json({ convs: [], has_more: false });
    if (url.includes("/v1/users")) return json({ users: [] });
    return json({ error: { code: "ERR_BAD_REQUEST", message: "unexpected" } }, 400);
  };
  const { svc, auths } = await harness(flaky);
  await svc.login("alice", "alicepw");
  assert.equal(meCalls, 2, "第一次 401,续期后重试成功");
  assert.equal(auths.length, 1, "401 续期走 HTTP,不应再发 AUTH(不重连)");
  assert.equal(svc.self?.userId, "u-alice");
  await svc.dispose();
});

test("刷新页面不丢待发消息(服务重启后队列按原 client_msg_id 恢复)", async () => {
  const kv = new MemoryKv();
  // 第一轮:只登录 + 入队,不让 ACK 回来(用不应答的帧面)
  const silent = async (): Promise<FakeServer> =>
    new FakeServer((frame, reply) => {
      if (frame.header.type === Type.AUTH) {
        reply(Type.AUTH_OK, {
          session_id: "s1",
          user_id: "user:u-alice",
          access_token: "a1",
          refresh_token: "r1",
          expires_at: new Date(Date.now() + HOUR).toISOString(),
          server_time: Date.now(),
          max_frame_bytes: 1 << 24,
          heartbeat_interval: 15,
        });
      }
      // MSG 不应答:模拟断网
    });

  const svc1 = await ChatService.open({
    transport: silent,
    httpBaseUrl: "https://h",
    deviceId: "dev-x",
    kv,
    fetchImpl: async () => json({ convs: [], has_more: false }),
  });
  await svc1.client.connect();
  await svc1.client.authPassword("alice", "alicepw");
  const pending = svc1.sendText("c-1", "断网时发的");
  pending.catch(() => {});
  const id = svc1.client.outbox.snapshot()[0]!.clientMsgId;
  await new Promise((r) => setTimeout(r, 10)); // 等写穿
  svc1.client.stop();

  // 第二轮(模拟刷新):同一 kv,队列应恢复
  const svc2 = await ChatService.open({
    transport: silent,
    httpBaseUrl: "https://h",
    deviceId: "dev-x",
    kv,
    fetchImpl: async () => json({ convs: [], has_more: false }),
  });
  assert.equal(svc2.pendingSends, 1, "刷新后待发消息不应丢");
  assert.equal(svc2.client.outbox.snapshot()[0]!.clientMsgId, id, "必须沿用原 client_msg_id");
  svc2.client.stop();
  await svc1.dispose();
  await svc2.dispose();
});

test("变更同步:按 rev 拉 changes,把离线的编辑/撤回补回本地", async () => {
  const convId = "c-1";
  let changesCalls = 0;
  const withChanges: FetchLike = async (url, init) => {
    if (url.includes("/changes")) {
      changesCalls++;
      const since = Number(new URL(url).searchParams.get("since_rev"));
      if (since >= 7) return json({ conv_id: convId, rev: 7, has_more: false, changes: [] });
      return json({
        conv_id: convId,
        rev: 7,
        has_more: false,
        changes: [
          { seq: 1, rev: 6, kind: "revoke", sender_id: "u-bob", body: "", created_at: 1000, updated_at: 2000 },
          {
            seq: 2,
            rev: 7,
            kind: "text",
            sender_id: "u-bob",
            body: "改后正文",
            created_at: 1100,
            edited_at: 2100,
            edit_count: 1,
            updated_at: 2100,
          },
        ],
      });
    }
    return stdApi(url, init);
  };
  const { svc } = await harness(withChanges);
  await svc.login("alice", "alicepw"); // bootstrap → refreshConvs → 建立基线(revCursor=5)

  svc.store.putMessages(convId, [
    { conv_id: convId, seq: 1, kind: "text", body: "原文一", msg_ts: 1000 },
    { conv_id: convId, seq: 2, kind: "text", body: "原文二", msg_ts: 1100 },
  ]);
  const meta = svc.store.getMeta(convId)!;
  assert.equal(meta.rev, 5, "基线 rev 来自列表");
  svc.store.putMeta({ ...meta, rev: 7 });

  const applied = await svc.syncChanges(convId);
  assert.equal(applied, 2);
  const rows = svc.store.messages(convId);
  assert.equal(rows.find((r) => r.seq === 1)?.tombstone, true, "撤回变成墓碑");
  assert.equal(rows.find((r) => r.seq === 1)?.body, undefined);
  assert.equal(rows.find((r) => r.seq === 2)?.body, "改后正文", "编辑后的正文被覆盖");
  assert.equal(svc.store.getConv(convId)?.revCursor, 7, "游标推进到服务端 rev");

  const before = changesCalls;
  const again = await svc.syncChanges(convId);
  assert.equal(again, 0, "游标已对齐,不再应用");
  assert.equal(changesCalls, before, "游标已对齐,不再发请求");
  await svc.dispose();
});

test("logout 彻底清空 convs / metas / messages / kv(凭证、outbox、account_owner)", async () => {
  const { svc, kv } = await harness(stdApi);
  await svc.login("alice", "alicepw");

  svc.store.putMessages("c1", [{ conv_id: "c1", seq: 1, kind: "text", body: "alice 私密消息", msg_ts: 1000 }]);
  await svc.store.flush();
  await kv.put("kv", "outbox", [{ clientMsgId: "m-1", convId: "c1", kind: "text", body: "待发", attempts: 0 }]);

  assert.ok((await kv.entries("convs")).length > 0);
  assert.ok((await kv.entries("metas")).length > 0);
  assert.ok((await kv.entries("messages")).length > 0);
  assert.ok((await kv.entries("kv")).length > 0);

  await svc.logout();

  assert.equal((await kv.entries("convs")).length, 0, "convs 分区应被清空");
  assert.equal((await kv.entries("metas")).length, 0, "metas 分区应被清空");
  assert.equal((await kv.entries("messages")).length, 0, "messages 分区应被清空");
  assert.equal((await kv.entries("kv")).length, 0, "kv 分区(含凭证/outbox/account_owner)应被清空");
  assert.equal(svc.self, undefined);
  assert.equal(svc.listConvs().length, 0);
  assert.equal(svc.store.messages("c1").length, 0);
  await svc.dispose();
});

test("bootstrap 检测到不同用户登录同一 KvBackend 时清掉旧缓存并保留新凭证", async () => {
  const kv = new MemoryKv();

  // 1) alice 登录后未调用 logout 即离开(留下会话、消息、outbox 与 account_owner)
  const svcAlice = await ChatService.open({
    transport: async () =>
      new FakeServer((frame, reply) => {
        const payload = JSON.parse(new TextDecoder().decode(frame.payload)) as Record<string, unknown>;
        if (frame.header.type === Type.AUTH) {
          reply(Type.AUTH_OK, {
            session_id: "sess-a",
            user_id: "user:u-alice",
            access_token: "alice-access",
            refresh_token: "alice-refresh",
            expires_at: new Date(Date.now() + 2 * HOUR).toISOString(),
            server_time: Date.now(),
            max_frame_bytes: 16 * 1024 * 1024,
            heartbeat_interval: 15,
          });
          return;
        }
        reply(Type.PONG, { nonce: payload.nonce ?? "" });
      }),
    httpBaseUrl: "https://h",
    deviceId: "dev-test",
    kv,
    fetchImpl: stdApi,
  });
  await svcAlice.login("alice", "alicepw");
  svcAlice.store.putMessages("c1", [{ conv_id: "c1", seq: 1, kind: "text", body: "alice 历史消息", msg_ts: 1000 }]);
  await svcAlice.store.flush();
  await kv.put("kv", "outbox", [{ clientMsgId: "m-old", convId: "c1", kind: "text", body: "旧待发", attempts: 0 }]);
  await kv.put("kv", "upload:old", { fileId: "f-old" });
  await svcAlice.dispose();

  // 2) bob 登录到同一个 kv:bootstrap 必须清掉 alice 的缓存与非凭证 kv,但保留 bob 的新凭证
  const bobApi: FetchLike = async (url) => {
    if (url.endsWith("/v1/me")) return json({ user_id: "u-bob", name: "bob", role: "member", device_id: "dev-test" });
    if (url.includes("/v1/convs")) {
      return json({
        convs: [
          {
            conv_id: "c-bob",
            type: "p2p",
            name: "",
            members: ["user:u-bob", "user:u-carol"],
            members_read: {},
            max_seq: 1,
            last_read_seq: 0,
            updated_ts: 2000,
          },
        ],
        has_more: false,
      });
    }
    if (url.includes("/v1/users")) return json({ users: [{ user_id: "u-carol", name: "carol" }] });
    return json({ ok: true });
  };
  const svcBob = await ChatService.open({
    transport: async () =>
      new FakeServer((frame, reply) => {
        const payload = JSON.parse(new TextDecoder().decode(frame.payload)) as Record<string, unknown>;
        if (frame.header.type === Type.AUTH) {
          reply(Type.AUTH_OK, {
            session_id: "sess-b",
            user_id: "user:u-bob",
            access_token: "bob-access",
            refresh_token: "bob-refresh",
            expires_at: new Date(Date.now() + 2 * HOUR).toISOString(),
            server_time: Date.now(),
            max_frame_bytes: 16 * 1024 * 1024,
            heartbeat_interval: 15,
          });
          return;
        }
        reply(Type.PONG, { nonce: payload.nonce ?? "" });
      }),
    httpBaseUrl: "https://h",
    deviceId: "dev-test",
    kv,
    fetchImpl: bobApi,
  });

  await svcBob.login("bob", "bobpw");

  assert.equal(svcBob.store.getConv("c1"), undefined, "旧用户的 conv 应被清空");
  assert.equal(svcBob.store.getMeta("c1"), undefined, "旧用户的 meta 应被清空");
  assert.equal(svcBob.store.messages("c1").length, 0, "旧用户的消息应被清空");
  assert.equal(await kv.get("kv", "outbox"), undefined, "旧用户的 outbox 应被清空");
  assert.equal(await kv.get("kv", "upload:old"), undefined, "旧用户的非凭证 kv 键应被清空");
  assert.equal(await kv.get("kv", "account_owner"), "https://h|u-bob", "account_owner 应更新为新用户");
  const creds = (await kv.get("kv", "credentials")) as { refreshToken?: string; accessToken?: string } | undefined;
  assert.equal(creds?.refreshToken, "bob-refresh", "新用户的 refreshToken 必须保留");
  assert.equal(creds?.accessToken, "bob-access", "新用户的 accessToken 必须保留");
  assert.deepEqual(
    svcBob.listConvs().map((c) => c.convId),
    ["c-bob"],
    "列表只应包含新用户的会话",
  );
  await svcBob.dispose();
});
