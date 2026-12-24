/**
 * store.test.ts:本地存储语义(幂等写入 / 消息不可编辑 / 墓碑 / 快照 / 落盘重启)。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryStore } from "../src/store.ts";
import { FileBackedStore } from "../src/store-node.ts";

const m = (seq: number, body: string, extra: Record<string, unknown> = {}) => ({
  conv_id: "c1",
  seq,
  kind: "text",
  body,
  msg_ts: 1000 + seq,
  ...extra,
});

test("同 seq 重复投递幂等:不产生第二行,也不覆盖正文", () => {
  const s = new MemoryStore();
  s.putMessages("c1", [m(1, "原文")]);
  s.putMessages("c1", [m(1, "重复投递(应被忽略)")]);
  const rows = s.messages("c1");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.body, "原文");
});

test("消息不可编辑:同 seq 的重复投递即便内容不同也不得覆盖正文", () => {
  const s = new MemoryStore();
  s.putMessages("c1", [{ ...m(3, "原文"), head: { reply: 1 } }]);
  s.putMessages("c1", [{ ...m(3, "改后"), head: { edited_at: 1792660000000 } }]);
  const rows = s.messages("c1");
  assert.equal(rows.length, 1, "不得新增行");
  assert.equal(rows[0]!.body, "原文", "消息不可变:非墓碑更新一律忽略");
  assert.equal(rows[0]!.kind, "text");
  assert.equal((rows[0]!.head as Record<string, unknown>).reply, 1, "原有 head 保留");
  assert.equal((rows[0]!.head as Record<string, unknown>).edited_at, undefined, "不接受 edit 补丁");
});

test("撤回 = 墓碑:清正文,保留 seq 与发送者,游标可越过", () => {
  const s = new MemoryStore();
  s.putMessages("c1", [m(2, "秘密"), m(3, "下一条")]);
  s.putMessages("c1", [{ conv_id: "c1", seq: 2, kind: "revoke", tombstone: true }]);
  const rows = s.messages("c1");
  assert.equal(rows.length, 2, "撤回不删行(否则补拉空洞检测会崩)");
  assert.equal(rows[0]!.kind, "revoke");
  assert.equal(rows[0]!.tombstone, true);
  assert.equal(rows[0]!.body, undefined);
  assert.deepEqual(rows.map((r) => r.seq), [2, 3], "seq 保持连续");
});

test("会话排序按最后一条消息的毫秒时间戳,而不是服务端 updated_ts", () => {
  const s = new MemoryStore();
  s.putConv({ conv_id: "a", cursor: 1, lastReadSeq: 0, maxSeq: 1 });
  s.putConv({ conv_id: "b", cursor: 1, lastReadSeq: 0, maxSeq: 1 });
  s.putMessages("a", [{ conv_id: "a", seq: 1, kind: "text", body: "旧", msg_ts: 1000 }]);
  s.putMessages("b", [{ conv_id: "b", seq: 1, kind: "text", body: "新", msg_ts: 2000 }]);
  assert.deepEqual(s.convOrder(), ["b", "a"]);
  // b 被撤回后仍以它的时间戳参与排序(墓碑不改变"最近活动时间")
  s.putMessages("b", [{ conv_id: "b", seq: 1, kind: "revoke", tombstone: true }]);
  assert.deepEqual(s.convOrder(), ["b", "a"]);
});

test("快照往返:恢复后消息/游标一致", () => {
  const s = new MemoryStore();
  s.putConv({ conv_id: "c1", cursor: 5, lastReadSeq: 4, maxSeq: 9 });
  s.putMessages("c1", [m(5, "五"), m(6, "六")]);
  const snap = s.snapshot();
  const s2 = new MemoryStore();
  s2.restore(snap);
  assert.deepEqual(s2.getConv("c1"), s.getConv("c1"));
  assert.deepEqual(s2.messages("c1").map((x) => x.body), ["五", "六"]);
});

test("历史 edited_at 字段不产生覆盖语义(编辑已移除)", () => {
  const s = new MemoryStore();
  s.putMessages("c1", [m(1, "原文", { head: {} })]);
  s.putMessages("c1", [m(1, "旧实现里的改后", { head: { edited_at: 1792660000000, edit_count: 1 } })]);
  const rows = s.messages("c1");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.body, "原文", "没有墓碑语义的同 seq 行一律忽略");
});

test("墓碑是终态:之后到达的旧正文不得让消息复活", () => {
  const s = new MemoryStore();
  s.putMessages("c1", [m(1, "秘密")]);
  s.putMessages("c1", [{ conv_id: "c1", seq: 1, kind: "revoke", tombstone: true }]);
  s.putMessages("c1", [m(1, "秘密")]); // 迟到的旧行
  const row = s.messages("c1")[0]!;
  assert.equal(row.kind, "revoke");
  assert.equal(row.body, undefined, "撤回后不许旧正文复活");
});

test("落盘存储在重启后仍保有消息与游标(原子写)", () => {
  const dir = mkdtempSync(join(tmpdir(), "imtree-store-"));
  const file = join(dir, "chat.json");
  try {
    const s1 = FileBackedStore.open(file);
    s1.putConv({ conv_id: "c1", cursor: 2, lastReadSeq: 1, maxSeq: 6 });
    s1.putMessages("c1", [m(1, "一"), m(2, "二")]);
    s1.close();
    assert.equal(s1.lastError, null);

    const s2 = FileBackedStore.open(file);
    assert.equal(s2.getConv("c1")?.cursor, 2, "游标应恢复");
    assert.deepEqual(s2.messages("c1").map((x) => x.body), ["一", "二"], "消息应恢复");
    s2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
