/**
 * pull.test.ts:会话层状态机单元测试(假服务端)。
 * 覆盖:补拉分批、空洞二次补拉后仍缺 → SeqGapError 且游标不动、发消息幂等重发、PING→PONG。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { ImtreeClient, SeqGapError } from "../src/client.ts";
import { Type, decodeJson } from "../src/frame.ts";

/** 取请求载荷(测试里比裸 f.payload 好读)。 */
function pl(f: { payload: Uint8Array }): Record<string, unknown> {
  return decodeJson({ header: { ver: 1, type: 0x10, flags: 0, rid: 0 }, payload: f.payload });
}
import { FakeServer } from "./fake.ts";

function mk(handler: ConstructorParameters<typeof FakeServer>[0], opts: { deviceId?: string } = {}) {
  const server = new FakeServer(handler);
  const client = new ImtreeClient({
    transport: async () => server,
    deviceId: opts.deviceId ?? "test-dev",
    ackTimeoutMs: 2000,
  });
  return { server, client };
}

const AUTH_OK = {
  session_id: "s1",
  user_id: "u-alice",
  expires_at: "2026-10-23T00:00:00Z",
  server_time: 1,
  max_frame_bytes: 16777216,
  heartbeat_interval: 15,
};

test("PING → PONG 回填 nonce 与 rid", async () => {
  const { server, client } = mk((f, reply) => {
    if (f.header.type === Type.AUTH) reply(Type.AUTH_OK, AUTH_OK);
  });
  await client.connect();
  await client.authPassword("alice", "pw");
  server.push(Type.PING, { nonce: "srv-1" }, 77);
  await new Promise((r) => setTimeout(r, 10));
  const pong = server.sent.find((s) => s.type === Type.PONG);
  assert.ok(pong, "必须回 PONG");
  assert.equal(pong!.rid, 77, "PONG 沿用 PING 的 rid");
  assert.deepEqual(pong!.payload, { nonce: "srv-1" });
  client.close();
});

test("补拉分批:has_more 逐批拉完,游标推进到 max_seq", async () => {
  const batches: Record<number, { seqs: number[]; has_more: boolean }> = {
    0: { seqs: [1, 2], has_more: true },
    2: { seqs: [3, 4, 5], has_more: false },
  };
  const { client } = mk((f, reply) => {
    if (f.header.type === Type.AUTH) return reply(Type.AUTH_OK, AUTH_OK);
    if (f.header.type === Type.PULL) {
      const since = Number(pl(f).since_seq ?? 0);
      const b = batches[since]!;
      reply(Type.PULL_RESP, {
        conv_id: "c1",
        since_seq: since,
        messages: b.seqs.map((s) => ({ conv_id: "c1", seq: s, kind: "text", body: `m${s}`, msg_ts: 1000 + s })),
        max_seq: 5,
        has_more: b.has_more,
        last_read_seq: 0,
        members: ["u-alice", "u-bob"],
      });
    }
  });
  await client.connect();
  await client.authPassword("alice", "pw");
  const res = await client.pull("c1", 0);
  assert.deepEqual(res.messages.map((m) => m.seq), [1, 2, 3, 4, 5]);
  assert.equal(res.hasMore, false);
  assert.equal(client.store.getConv("c1")?.cursor, 5, "游标应推进到 5");
  assert.deepEqual(client.store.convOrder(), ["c1"]);
  client.close();
});

test("空洞:二次补拉仍缺 → SeqGapError,游标停在最后连续处", async () => {
  let pullCount = 0;
  const { client } = mk((f, reply) => {
    if (f.header.type === Type.AUTH) return reply(Type.AUTH_OK, AUTH_OK);
    if (f.header.type === Type.PULL) {
      pullCount++;
      const since = Number(pl(f).since_seq ?? 0);
      // 第一次:1,2,4(缺 3);第二次从 2 再要:仍给 4
      const seqs = since === 0 ? [1, 2, 4] : [4];
      reply(Type.PULL_RESP, {
        conv_id: "c1",
        since_seq: since,
        messages: seqs.map((s) => ({ conv_id: "c1", seq: s, kind: "text", body: `m${s}`, msg_ts: 1000 + s })),
        max_seq: 4,
        has_more: false,
        last_read_seq: 0,
      });
    }
  });
  await client.connect();
  await client.authPassword("alice", "pw");
  await assert.rejects(() => client.pull("c1", 0), (e: unknown) => {
    return e instanceof SeqGapError && e.expectedAt === 3 && e.got === 4;
  });
  assert.equal(pullCount, 2, "必须先二次补拉");
  assert.equal(client.store.getConv("c1")?.cursor, 2, "游标不得跨过空洞");
  assert.deepEqual(client.store.messages("c1").map((m) => m.seq), [1, 2], "空洞外消息不入库");
  client.close();
});

test("发消息:限速 ERR 后同 client_msg_id 重发;duplicate 视为成功", async () => {
  let msgCount = 0;
  const { server, client } = mk((f, reply) => {
    if (f.header.type === Type.AUTH) return reply(Type.AUTH_OK, AUTH_OK);
    if (f.header.type === Type.MSG) {
      msgCount++;
      if (msgCount === 1) {
        return reply(Type.ERR, { code: "ERR_RATE_LIMITED", message: "慢点", retryable: true, after_ms: 1, rid_ref: f.header.rid });
      }
      return reply(Type.MSG_ACK, { client_msg_id: pl(f).client_msg_id, seq: 42, conv_id: "c1", status: msgCount === 2 ? "ok" : "duplicate", msg_ts: 1792659000000 });
    }
  });
  await client.connect();
  await client.authPassword("alice", "pw");
  const first = await client.sendText("c1", "hi");
  assert.equal(first.seq, 42);
  const ids = server.sent.filter((s) => s.type === Type.MSG).map((s) => s.payload.client_msg_id);
  assert.equal(ids.length, 2, "应重发一次");
  assert.equal(ids[0], ids[1], "重发必须同一个 client_msg_id(唯一合法重试路径)");
  // 第二条消息走 duplicate 分支:仍返回同 seq
  const second = await client.sendText("c1", "hi again");
  assert.equal(second.seq, 42);
  assert.equal(second.status, "duplicate");
  client.close();
});

test("发消息:不可重试错误立即失败,不重发", async () => {
  let msgCount = 0;
  const { server, client } = mk((f, reply) => {
    if (f.header.type === Type.AUTH) return reply(Type.AUTH_OK, AUTH_OK);
    if (f.header.type === Type.MSG) {
      msgCount++;
      return reply(Type.ERR, { code: "ERR_MSG_TOO_LARGE", message: "太长", retryable: false, rid_ref: f.header.rid });
    }
  });
  await client.connect();
  await client.authPassword("alice", "pw");
  await assert.rejects(() => client.sendText("c1", "x"), (e: unknown) => {
    return e instanceof Error && (e as { code?: string }).code === "ERR_MSG_TOO_LARGE";
  });
  assert.equal(msgCount, 1, "不可重试码不得重发");
  client.close();
  void server;
});
