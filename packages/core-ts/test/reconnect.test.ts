/**
 * reconnect.test.ts:自动重连 / 发送队列 / 续期串行 三块的状态机测试(假服务端)。
 *
 * 这几条是"手机上切后台再回来"的命门:
 *  - 断线时在途消息不得丢,重连后用同一 client_msg_id 补发;
 *  - 同一时刻只能有一个 refresh 在飞(并发会导致旧值重放 → 全端吊销);
 *  - 新 refresh 落盘失败时禁止继续用(宁可断开)。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { ImtreeClient } from "../src/client.ts";
import { MemoryCredentials } from "../src/credentials.ts";
import { Type, decodeJson } from "../src/frame.ts";
import type { Frame } from "../src/frame.ts";
import { FakeServer } from "./fake.ts";

const AUTH_OK = (refresh = "r-1") => ({
  session_id: "s1",
  user_id: "user:u-alice",
  access_token: "a-1",
  refresh_token: refresh,
  expires_at: "2026-10-23T00:00:00Z",
  server_time: 1,
  max_frame_bytes: 16777216,
  heartbeat_interval: 15,
});

function pl(f: Frame): Record<string, unknown> {
  return decodeJson(f);
}

test("断线重连:在途消息退回队列,重连后用同一 client_msg_id 补发成功", async () => {
  const states: string[] = [];
  const msgs: Array<Record<string, unknown>> = [];
  let conn = 0;

  // 第一连接:鉴权成功后立刻"掉线";第二连接:正常收消息
  const makeServer = (): FakeServer => {
    conn++;
    const mine = conn;
    return new FakeServer((f, reply) => {
      if (f.header.type === Type.AUTH) return reply(Type.AUTH_OK, AUTH_OK(`r-${mine}`));
      if (f.header.type === Type.MSG) {
        msgs.push(pl(f));
        if (mine === 1) {
          // 模拟发到一半连接断:不回 ACK,直接摧毁传输
          transport.destroy();
          return;
        }
        return reply(Type.MSG_ACK, {
          client_msg_id: pl(f).client_msg_id,
          seq: 7,
          conv_id: "c1",
          status: "ok",
          msg_ts: 1792660000000,
        });
      }
    });
  };

  let transport: FakeServer;
  const client = new ImtreeClient({
    deviceId: "d1",
    credentials: new MemoryCredentials(),
    reconnectMinMs: 5,
    reconnectMaxMs: 20,
    ackTimeoutMs: 300,
    transport: async () => {
      transport = makeServer();
      return transport;
    },
    onEvent: (ev) => {
      if (ev.kind === "state" && ev.state) states.push(ev.state);
    },
  });

  void client.start({ username: "alice", password: "pw" });
  await new Promise((r) => setTimeout(r, 50)); // 等第一次上线
  const result = await client.sendText("c1", "断线期间的消息");
  assert.equal(result.seq, 7, "重连后应拿到 ACK");
  assert.equal(msgs.length, 2, "应发两次(第一次断在半路)");
  assert.equal(msgs[0]!.client_msg_id, msgs[1]!.client_msg_id, "补发必须同 client_msg_id");
  assert.ok(states.includes("online") && states.includes("offline"), `状态序列: ${states.join(">")}`);
  assert.ok(conn >= 2, "应发生重连");
  client.stop();
});

test("续期串行:并发 authenticate 只提交一次 refresh", async () => {
  let authFrames = 0;
  const client = new ImtreeClient({
    deviceId: "d1",
    credentials: new MemoryCredentials({ refreshToken: "r-old" }),
    transport: async () =>
      new FakeServer((f, reply) => {
        if (f.header.type === Type.AUTH) {
          authFrames++;
          return reply(Type.AUTH_OK, AUTH_OK("r-new"));
        }
      }),
    ackTimeoutMs: 500,
  });
  await client.connect();
  const [a, b, c] = await Promise.all([client.authenticate(), client.authenticate(), client.authenticate()]);
  assert.equal(authFrames, 1, "三个并发调用只允许一次 AUTH");
  assert.equal(a.session_id, b.session_id);
  assert.equal(c.expires_at, a.expires_at);
  client.close();
});

test("refresh 先落盘后用:落盘失败则鉴权失败,不进入在线", async () => {
  const failing = {
    async load() {
      return { refreshToken: "r-old" };
    },
    async save() {
      throw new Error("磁盘满");
    },
  };
  const states: string[] = [];
  const client = new ImtreeClient({
    deviceId: "d1",
    credentials: failing,
    transport: async () =>
      new FakeServer((f, reply) => {
        if (f.header.type === Type.AUTH) return reply(Type.AUTH_OK, AUTH_OK("r-new"));
      }),
    onEvent: (ev) => {
      if (ev.kind === "state" && ev.state) states.push(ev.state);
    },
    ackTimeoutMs: 500,
  });
  await client.connect();
  await assert.rejects(() => client.authenticate(), /磁盘满/);
  assert.ok(!states.includes("online"), `不得上线: ${states.join(">")}`);
  assert.equal(client.auth, null);
  client.close();
});

test("吊销类错误不再重试:start 进入 auth_failed 并停止", async () => {
  const states: string[] = [];
  let conns = 0;
  const client = new ImtreeClient({
    deviceId: "d1",
    credentials: new MemoryCredentials({ refreshToken: "r-stolen" }),
    reconnectMinMs: 5,
    reconnectMaxMs: 10,
    transport: async () => {
      conns++;
      return new FakeServer((f, reply) => {
        if (f.header.type === Type.AUTH) {
          return reply(Type.ERR, {
            code: "ERR_TOKEN_REVOKED",
            message: "凭证已吊销",
            retryable: false,
            rid_ref: f.header.rid,
          });
        }
      });
    },
    onEvent: (ev) => {
      if (ev.kind === "state" && ev.state) states.push(ev.state);
    },
    ackTimeoutMs: 500,
  });
  await client.start();
  assert.equal(conns, 1, "吊销后禁止重连重试");
  assert.ok(states.includes("auth_failed"), `状态: ${states.join(">")}`);
});

test("发送队列保序:连发 3 条按入队顺序发出", async () => {
  const order: string[] = [];
  const client = new ImtreeClient({
    deviceId: "d1",
    credentials: new MemoryCredentials(),
    transport: async () =>
      new FakeServer((f, reply) => {
        if (f.header.type === Type.AUTH) return reply(Type.AUTH_OK, AUTH_OK());
        if (f.header.type === Type.MSG) {
          order.push(String(pl(f).body));
          reply(Type.MSG_ACK, {
            client_msg_id: pl(f).client_msg_id,
            seq: order.length,
            conv_id: "c1",
            status: "ok",
            msg_ts: 1792660000000 + order.length,
          });
        }
      }),
    ackTimeoutMs: 500,
  });
  await client.connect();
  await client.authPassword("alice", "pw"); // 口令登录后凭证进入内存,队列可发
  const all = await Promise.all([client.sendText("c1", "一"), client.sendText("c1", "二"), client.sendText("c1", "三")]);
  assert.deepEqual(order, ["一", "二", "三"]);
  assert.deepEqual(all.map((r) => r.seq), [1, 2, 3]);
  client.close();
});
