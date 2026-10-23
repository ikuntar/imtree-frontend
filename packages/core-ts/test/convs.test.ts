/**
 * convs.test.ts:会话同步(分页合并 / 本地排序 / 未读 / 对端已读 / 用户名缓存)。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { ConvDirectory } from "../src/convs.ts";
import { ImtreeHttp } from "../src/http.ts";
import { MemoryStore } from "../src/store.ts";
import type { FetchLike } from "../src/http.ts";

function httpWith(script: Array<() => Response>): { http: ImtreeHttp; urls: string[] } {
  const urls: string[] = [];
  let i = 0;
  const fetchImpl: FetchLike = async (url) => {
    urls.push(url);
    const make = script[Math.min(i, script.length - 1)]!;
    i++;
    return make();
  };
  return { http: new ImtreeHttp({ baseUrl: "https://h", accessToken: () => "t", fetchImpl }), urls };
}

const json = (body: unknown): (() => Response) => () =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

test("sync 分页合并:群名/成员/已读水位进元数据,本地补拉游标不动", async () => {
  const store = new MemoryStore();
  // 本地已有 cursor=5(补拉推进过),服务端水位 9
  store.putConv({ conv_id: "c-1", cursor: 5, lastReadSeq: 3, maxSeq: 5 });
  const { http, urls } = httpWith([
    json({
      convs: [
        {
          conv_id: "c-1",
          type: "grp",
          name: "研发群",
          members: ["u-alice", "u-bob"],
          members_read: { "user:u-alice": 8, "u-bob": 6 },
          max_seq: 9,
          last_read_seq: 8,
          updated_ts: 1760000000123,
        },
      ],
      has_more: true,
    }),
    json({
      convs: [
        {
          conv_id: "c-2",
          type: "p2p",
          name: "",
          members: ["u-alice", "u-carol"],
          members_read: {},
          max_seq: 2,
          last_read_seq: 2,
          updated_ts: 1760000000999,
        },
      ],
      has_more: false,
    }),
  ]);
  const dir = new ConvDirectory({ http, store, selfId: "u-alice" });
  const metas = await dir.sync();
  assert.equal(metas.length, 2);
  assert.equal(urls.length, 2, "has_more=true 应继续分页");
  assert.equal(urls[1]!.endsWith("offset=1"), true, `第二页 offset 应为 1,实际 ${urls[1]}`);

  const meta = store.getMeta("c-1")!;
  assert.equal(meta.name, "研发群");
  assert.deepEqual(meta.members, ["u-alice", "u-bob"]);
  assert.equal(meta.members_read["u-alice"], 8, "principal 形态的键要归一成裸 id");
  const state = store.getConv("c-1")!;
  assert.equal(state.cursor, 5, "同步不得回退补拉游标");
  assert.equal(state.maxSeq, 9);
  assert.equal(state.lastReadSeq, 8);
});

test("list 本地排序:按最后一条消息 msg_ts,不信服务端 updated_ts 顺序", async () => {
  const store = new MemoryStore();
  const { http } = httpWith([json({ convs: [], has_more: false })]);
  const dir = new ConvDirectory({ http, store, selfId: "u-alice" });

  // 服务端说 a 更新(updated_ts 大),但本地 b 有更晚的消息
  store.putMeta({ conv_id: "a", type: "grp", name: "A", members: ["u-alice"], members_read: {}, updated_ts: 9_000 });
  store.putMeta({ conv_id: "b", type: "grp", name: "B", members: ["u-alice"], members_read: {}, updated_ts: 1_000 });
  store.putConv({ conv_id: "a", cursor: 1, lastReadSeq: 0, maxSeq: 1 });
  store.putConv({ conv_id: "b", cursor: 1, lastReadSeq: 0, maxSeq: 1 });
  store.putMessages("a", [{ conv_id: "a", seq: 1, kind: "text", body: "旧", msg_ts: 1000 }]);
  store.putMessages("b", [{ conv_id: "b", seq: 1, kind: "text", body: "新", msg_ts: 5000 }]);

  assert.deepEqual(dir.list().map((x) => x.convId), ["b", "a"]);
});

test("只有元数据、尚无消息的会话也出现在列表里(新会话发现)", async () => {
  const store = new MemoryStore();
  const { http } = httpWith([json({ convs: [], has_more: false })]);
  const dir = new ConvDirectory({ http, store });
  store.putMeta({ conv_id: "c-new", type: "p2p", name: "", members: ["u-a", "u-b"], members_read: {}, updated_ts: 500 });
  const list = dir.list();
  assert.equal(list.length, 1);
  assert.equal(list[0]!.convId, "c-new");
  assert.equal(list[0]!.unread, 0);
});

test("未读 = max_seq − last_read_seq;p2p 对端已读取另一成员", async () => {
  const store = new MemoryStore();
  const { http } = httpWith([json({ convs: [], has_more: false })]);
  const dir = new ConvDirectory({ http, store, selfId: "u-alice" });
  store.putMeta({
    conv_id: "c-p2p",
    type: "p2p",
    name: "",
    members: ["u-alice", "u-bob"],
    members_read: { "u-alice": 2, "u-bob": 4 },
    updated_ts: 1,
  });
  store.putConv({ conv_id: "c-p2p", cursor: 6, lastReadSeq: 2, maxSeq: 6 });
  const item = dir.list()[0]!;
  assert.equal(item.unread, 4);
  assert.equal(item.peerReadSeq, 4);
  assert.equal(dir.unread("c-p2p"), 4);
});

test("用户名目录缓存:重复解析只请求一次,且按裸 id 归一", async () => {
  const store = new MemoryStore();
  const { http, urls } = httpWith([
    json({ users: [{ user_id: "u-alice", name: "alice" }, { user_id: "u-bob", name: "bob" }] }),
  ]);
  const dir = new ConvDirectory({ http, store, selfId: "u-alice" });
  const first = await dir.resolveNames(["user:u-alice", "u-bob"]);
  assert.deepEqual(first, { "u-alice": "alice", "u-bob": "bob" });
  assert.equal(urls.length, 1);
  const second = await dir.resolveNames(["u-alice", "u-bob", "user:u-alice"]);
  assert.deepEqual(second, {}, "全部命中缓存时不应再发请求");
  assert.equal(urls.length, 1);
  assert.equal(dir.nameOf("user:u-bob"), "bob");
});

test("resolveNames 超过 100 个 id 时按 100 分批", async () => {
  const store = new MemoryStore();
  const { http, urls } = httpWith([json({ users: [] }), json({ users: [] })]);
  const dir = new ConvDirectory({ http, store });
  const ids = Array.from({ length: 150 }, (_, i) => `u-${i}`);
  await dir.resolveNames(ids);
  assert.equal(urls.length, 2, "150 个 id 应分 2 批");
});
