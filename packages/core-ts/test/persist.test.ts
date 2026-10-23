/**
 * persist.test.ts:持久化(写穿存储 / 重启恢复 / 凭证 / 发送队列)。
 *
 * 用 MemoryKv 当后端:它与 IndexedDB 同构(异步、按分区、结构化克隆),
 * 所以这里测的是 PersistentStore/队列的语义,不是浏览器 API 本身
 * (真 IndexedDB 由 M2 的 Playwright 覆盖)。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { MemoryKv } from "../src/kv.ts";
import { PersistentStore } from "../src/store-persist.ts";
import { KvCredentials } from "../src/credentials.ts";
import { Outbox } from "../src/outbox.ts";
import { OutboxPersistence } from "../src/outbox-persist.ts";

test("写穿存储:关闭再打开,消息/游标/元数据都在", async () => {
  const kv = new MemoryKv();
  const s1 = await PersistentStore.open(kv);
  s1.putMeta({
    conv_id: "c1",
    type: "grp",
    name: "研发群",
    members: ["u-a", "u-b"],
    members_read: { "u-a": 2 },
    updated_ts: 1234,
  });
  s1.putConv({ conv_id: "c1", cursor: 2, lastReadSeq: 1, maxSeq: 2 });
  s1.putMessages("c1", [
    { conv_id: "c1", seq: 1, kind: "text", body: "一", msg_ts: 10 },
    { conv_id: "c1", seq: 2, kind: "text", body: "二", msg_ts: 20 },
  ]);
  await s1.close();

  const s2 = await PersistentStore.open(kv);
  assert.equal(s2.hydrated, true);
  assert.equal(s2.getMeta("c1")?.name, "研发群");
  assert.equal(s2.getConv("c1")?.cursor, 2);
  assert.deepEqual(s2.messages("c1").map((m) => m.body), ["一", "二"]);
  await s2.close();
});

test("写穿只写脏键:未被修改的会话不会被重复写", async () => {
  const kv = new MemoryKv();
  let writes = 0;
  const counting = Object.create(kv) as MemoryKv;
  // 代理 put,统计调用次数
  const origPut = kv.put.bind(kv);
  Object.defineProperty(counting, "put", {
    value: async (store: string, key: string, value: unknown) => {
      writes++;
      return origPut(store, key, value);
    },
  });

  const s = await PersistentStore.open(counting);
  s.putMessages("c1", [{ conv_id: "c1", seq: 1, kind: "text", body: "a", msg_ts: 1 }]);
  s.putMessages("c1", [{ conv_id: "c1", seq: 2, kind: "text", body: "b", msg_ts: 2 }]);
  await s.flush();
  assert.equal(writes, 2, "两条消息各写一次");
  await s.flush();
  assert.equal(writes, 2, "无脏数据时 flush 不再写");
  await s.close();
});

test("写穿后端失败:保留脏键并记 lastError,恢复后能补写", async () => {
  const kv = new MemoryKv();
  let broken = true;
  const flaky = Object.create(kv) as MemoryKv;
  const origPut = kv.put.bind(kv);
  Object.defineProperty(flaky, "put", {
    value: async (store: string, key: string, value: unknown) => {
      if (broken) throw new Error("QuotaExceededError");
      return origPut(store, key, value);
    },
  });

  const s = await PersistentStore.open(flaky);
  s.putMessages("c1", [{ conv_id: "c1", seq: 1, kind: "text", body: "a", msg_ts: 1 }]);
  assert.equal(await s.flush(), false);
  assert.match(s.lastError?.message ?? "", /Quota/);
  broken = false;
  assert.equal(await s.flush(), true, "恢复后应补写成功");
  assert.equal(s.lastError, null);
  await s.close();
});

test("凭证库:写入即可读回,clear 后为空", async () => {
  const kv = new MemoryKv();
  const creds = new KvCredentials(kv);
  assert.equal(await creds.load(), undefined);
  await creds.save({ deviceId: "d1", accessToken: "a", refreshToken: "r", expiresAt: "2026-01-01T00:00:00Z" });
  const back = await creds.load();
  assert.equal(back?.refreshToken, "r");
  await creds.clear();
  assert.equal(await creds.load(), undefined);
});

test("凭证库落盘失败必须抛错(refresh 先落盘后使用的硬规矩)", async () => {
  const kv = new MemoryKv();
  Object.defineProperty(kv, "put", {
    value: async () => {
      throw new Error("disk full");
    },
  });
  const creds = new KvCredentials(kv);
  await assert.rejects(() => creds.save({ refreshToken: "r" }), /disk full/);
});

test("发送队列持久化:刷新页面后待发消息按原 client_msg_id 恢复", async () => {
  const kv = new MemoryKv();
  const box1 = new Outbox();
  const persistence = new OutboxPersistence(kv);
  persistence.attach(box1);
  const p1 = box1.add("c1", "断网时发的");
  const id = box1.snapshot()[0]!.clientMsgId;
  assert.equal(box1.pending, 1);
  // 等一次落盘
  await new Promise((r) => setTimeout(r, 0));
  void p1.catch(() => {});

  // 「刷新页面」:新的 Outbox + 同一后端
  const box2 = new Outbox();
  const n = await persistence.restore(box2);
  assert.equal(n, 1);
  assert.equal(box2.pending, 1, "恢复后仍待发");
  assert.equal(box2.snapshot()[0]!.clientMsgId, id, "必须沿用原 client_msg_id(服务端靠它幂等)");
  box2.closeAll(new Error("test done"));
});

test("发送队列:ack 后持久化里被清掉", async () => {
  const kv = new MemoryKv();
  const box = new Outbox();
  const persistence = new OutboxPersistence(kv);
  persistence.attach(box);
  const p = box.add("c1", "会成功的");
  const entry = box.next()!; // 取真实条目(ack 需要它的 resolve)
  box.ack(entry, { seq: 1, status: "ok", msgTs: 1, clientMsgId: entry.clientMsgId });
  await p;
  await new Promise((r) => setTimeout(r, 0));
  const box2 = new Outbox();
  assert.equal(await persistence.restore(box2), 0, "已 ack 的条目不应再恢复");
});
