/**
 * refresh.test.ts:refresh 一次性轮换的"绝不重放"规矩。
 *
 * 背景:refresh 是一次性轮换,服务端把旧值再次出现当泄露信号 → 吊销该用户全部会话。
 * 所以"提交过但结果未知"(超时/断链)之后,客户端宁可要求重新登录,也不能把同一个值再发一次。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { ImtreeClient, RefreshReplayedError } from "../src/client.ts";
import { MemoryCredentials } from "../src/credentials.ts";
import { Type } from "../src/frame.ts";
import { FakeServer } from "./fake.ts";
import type { AuthOk } from "../src/client.ts";

interface Harness {
  client: ImtreeClient;
  creds: MemoryCredentials;
  authTokens: string[];
  setReply: (reply: boolean) => void;
}

function harness(initialRefresh?: string): Harness {
  const creds = new MemoryCredentials(
    initialRefresh ? { deviceId: "dev-1", refreshToken: initialRefresh } : undefined,
  );
  const authTokens: string[] = [];
  let reply = true;
  let round = 0;

  const server = (): FakeServer =>
    new FakeServer((frame, reply_) => {
      if (frame.header.type !== Type.AUTH) return;
      const payload = JSON.parse(new TextDecoder().decode(frame.payload)) as { token?: string; method: string };
      if (payload.method === "access_token" && payload.token) authTokens.push(payload.token);
      if (!reply) return; // 模拟"响应丢了"
      round++;
      reply_(Type.AUTH_OK, {
        session_id: `sess-${round}`,
        user_id: "user:u-alice",
        access_token: `access-${round}`,
        refresh_token: `refresh-${round}`,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        server_time: Date.now(),
        max_frame_bytes: 1 << 24,
        heartbeat_interval: 15,
      } satisfies AuthOk);
    });

  const client = new ImtreeClient({
    deviceId: "dev-1",
    credentials: creds,
    transport: async () => server(),
    ackTimeoutMs: 300,
  });
  return { client, creds, authTokens, setReply: (v) => (reply = v) };
}

test("用 refresh 换新凭证:只提交一次,并把新值落盘", async () => {
  const h = harness("refresh-A");
  await h.client.connect();
  const ok = await h.client.authenticate();
  assert.equal(ok.access_token, "access-1");
  assert.deepEqual(h.authTokens, ["refresh-A"]);
  assert.equal((await h.creds.load())?.refreshToken, "refresh-1", "新 refresh 必须落盘");
  h.client.close();
});

test("响应丢失后不重放同一个 refresh(宁可要重登,不触发全端吊销)", async () => {
  const h = harness("refresh-A");
  h.setReply(false);
  await h.client.connect();
  await assert.rejects(() => h.client.authenticate(), /超时/);
  assert.deepEqual(h.authTokens, ["refresh-A"], "第一次提交了");

  // 结果未知:再鉴权绝不能把这个值发第二次
  h.setReply(true);
  await assert.rejects(
    () => h.client.authenticate(),
    (e: unknown) => e instanceof RefreshReplayedError,
    "第二次必须抛 RefreshReplayedError,而不是重发",
  );
  assert.deepEqual(h.authTokens, ["refresh-A"], "服务端只应见过一次这个 refresh");
  h.client.close();
});

test("盘上已是轮换后的新值时,用新值而不是重放旧值", async () => {
  const h = harness("refresh-A");
  // 模拟"另一处(另一个标签页/上一次进程)已经轮换成功并落了盘"
  await h.creds.save({ deviceId: "dev-1", refreshToken: "refresh-B" });
  await h.client.connect();
  const ok = await h.client.authenticate();
  assert.equal(ok.access_token, "access-1");
  assert.deepEqual(h.authTokens, ["refresh-B"]);
  h.client.close();
});
