/**
 * email-auth.test.ts:多方式登录/改密/改邮箱契约(客户端 AUTH 帧 + HTTP 端点 + 策略表)。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { ImtreeClient } from "../src/client.ts";
import { HttpError, ImtreeHttp } from "../src/http.ts";
import type { FetchLike } from "../src/http.ts";
import { MemoryCredentials } from "../src/credentials.ts";
import { HTTP_ERRORS, policyFor } from "../src/errors.ts";
import { ChatService } from "../src/service.ts";
import { MemoryKv } from "../src/kv.ts";
import { Type } from "../src/frame.ts";
import { isReservedUserIdName } from "../src/user.ts";
import { FakeServer } from "./fake.ts";

const HOUR = 3600_000;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

test("client.authPassword 同时上送 username 与 identifier", async () => {
  const payloads: Array<Record<string, unknown>> = [];
  const server = new FakeServer((frame, reply) => {
    if (frame.header.type !== Type.AUTH) return;
    payloads.push(JSON.parse(new TextDecoder().decode(frame.payload)) as Record<string, unknown>);
    reply(Type.AUTH_OK, {
      session_id: "s1",
      user_id: "user:u-alice",
      access_token: "acc-1",
      refresh_token: "ref-1",
      expires_at: new Date(Date.now() + HOUR).toISOString(),
      server_time: Date.now(),
      max_frame_bytes: 16 * 1024 * 1024,
      heartbeat_interval: 15,
    });
  });
  const creds = new MemoryCredentials();
  const client = new ImtreeClient({
    deviceId: "dev-auth",
    transport: async () => server,
    credentials: creds,
  });
  await client.connect();
  await client.authPassword("alice@example.com", "pw");
  assert.deepEqual(payloads[0], {
    proto_version: 1,
    method: "password",
    username: "alice@example.com",
    identifier: "alice@example.com",
    password: "pw",
    device_id: "dev-auth",
  });
  assert.equal(client.currentState, "online");
  assert.equal((await creds.load())?.refreshToken, "ref-1");
  client.close();
});

test("client.authEmailCode 发 email_code 帧并落盘 refresh;重连用 refresh 不复用验证码", async () => {
  const creds = new MemoryCredentials();
  const firstPayloads: Array<Record<string, unknown>> = [];
  const firstServer = new FakeServer((frame, reply) => {
    if (frame.header.type !== Type.AUTH) return;
    firstPayloads.push(JSON.parse(new TextDecoder().decode(frame.payload)) as Record<string, unknown>);
    reply(Type.AUTH_OK, {
      session_id: "s1",
      user_id: "user:u-alice",
      access_token: "acc-mail",
      refresh_token: "ref-mail",
      expires_at: new Date(Date.now() + HOUR).toISOString(),
      server_time: Date.now(),
      max_frame_bytes: 16 * 1024 * 1024,
      heartbeat_interval: 15,
    });
  });
  const c1 = new ImtreeClient({ deviceId: "dev-email", transport: async () => firstServer, credentials: creds });
  await c1.connect();
  const ok = await c1.authEmailCode("  Alice@Example.COM ", " 123456 ");
  assert.equal(ok.refresh_token, "ref-mail");
  assert.deepEqual(firstPayloads[0], {
    proto_version: 1,
    method: "email_code",
    email: "alice@example.com",
    code: "123456",
    device_id: "dev-email",
  });
  assert.equal(c1.currentState, "online", "email_code 鉴权成功后应进入 online");
  assert.equal((await creds.load())?.refreshToken, "ref-mail", "refresh_token 必须先落盘");
  c1.close();

  // 一次性验证码不缓存:新客户端重连只拿盘上的 refresh 换 access_token,不会再发 email_code。
  const secondPayloads: Array<Record<string, unknown>> = [];
  const secondServer = new FakeServer((frame, reply) => {
    if (frame.header.type !== Type.AUTH) return;
    secondPayloads.push(JSON.parse(new TextDecoder().decode(frame.payload)) as Record<string, unknown>);
    reply(Type.AUTH_OK, {
      session_id: "s2",
      user_id: "user:u-alice",
      access_token: "acc-2",
      refresh_token: "ref-2",
      expires_at: new Date(Date.now() + HOUR).toISOString(),
      server_time: Date.now(),
      max_frame_bytes: 16 * 1024 * 1024,
      heartbeat_interval: 15,
    });
  });
  const c2 = new ImtreeClient({ deviceId: "dev-email", transport: async () => secondServer, credentials: creds });
  await c2.connect();
  await c2.authenticate();
  assert.equal(secondPayloads[0]?.method, "access_token");
  assert.equal(secondPayloads[0]?.token, "ref-mail");
  assert.equal(secondPayloads.some((p) => p.method === "email_code"), false);
  c2.close();
});

test("HTTP 新增邮箱登录/改密/改邮箱端点:路径、方法与载荷", async () => {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
  const fetched: FetchLike = async (url, init) => {
    calls.push({
      url,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    return json({
      email_code_enabled: true,
      email_login_enabled: true,
      status: "ok",
      cooldown_secs: 60,
      user_id: "u1",
      email: "new@example.com",
      revoked_others: true,
    });
  };
  const http = new ImtreeHttp({ baseUrl: "https://h", accessToken: () => "tok", fetchImpl: fetched });

  const caps = await http.authCapabilities();
  assert.equal(caps.email_code_enabled, true);
  assert.equal(caps.email_login_enabled, true);
  assert.equal(calls[0]!.method, "GET");
  assert.equal(calls[0]!.url, "https://h/v1/auth/capabilities");

  await http.sendLoginEmailCode("  Alice@Example.COM ");
  await http.sendRegisterEmailCode(" Bob@Example.COM ", "INV-1");
  await http.sendAccountEmailCode("change_password");
  await http.sendAccountEmailCode("change_email_old");
  await http.sendAccountEmailCode("change_email_new", "new@example.com");
  await http.sendAccountEmailCode("bind_email", "bind@example.com");
  await http.sendAccountEmailCode("bind_email");
  await http.changePasswordByEmailCode(" 654321 ", "newpw");
  const changedByPw = await http.changeEmail({
    new_email: "new@example.com",
    new_email_code: "111111",
    password: "pw",
  });
  const changedByCode = await http.changeEmail({
    new_email: "new2@example.com",
    new_email_code: "222222",
    old_email_code: "333333",
  });

  assert.equal(changedByPw.email, "new@example.com");
  assert.equal(changedByCode.revoked_others, true);

  const bodies = calls.map((c) => (c.body ? (JSON.parse(c.body) as Record<string, unknown>) : undefined));
  assert.equal(calls[1]!.method, "POST");
  assert.equal(calls[1]!.url, "https://h/v1/auth/email-code");
  assert.deepEqual(bodies[1], { email: "alice@example.com", purpose: "login" });
  assert.deepEqual(bodies[2], { email: "bob@example.com", purpose: "register", invite_code: "INV-1" });
  assert.equal(calls[3]!.url, "https://h/v1/account/email-code");
  assert.deepEqual(bodies[3], { purpose: "change_password" });
  assert.deepEqual(bodies[4], { purpose: "change_email_old" });
  assert.deepEqual(bodies[5], { purpose: "change_email_new", new_email: "new@example.com" });
  assert.deepEqual(bodies[6], { purpose: "bind_email", new_email: "bind@example.com" });
  assert.deepEqual(bodies[7], { purpose: "bind_email" });
  assert.equal(calls[8]!.url, "https://h/v1/password");
  assert.deepEqual(bodies[8], { email_code: "654321", new_password: "newpw" });
  assert.equal(calls[9]!.url, "https://h/v1/email");
  assert.deepEqual(bodies[9], {
    new_email: "new@example.com",
    new_email_code: "111111",
    password: "pw",
  });
  assert.deepEqual(bodies[10], {
    new_email: "new2@example.com",
    new_email_code: "222222",
    old_email_code: "333333",
  });
  assert.equal(calls[1]!.headers.Authorization, "Bearer tok");
});

test("redeemInvite 带/不带邮箱与 adminCreateUser 的 email 字段", async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const fetched: FetchLike = async (url, init) => {
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    return json({ status: "redeemed", user_id: "u9" });
  };
  const http = new ImtreeHttp({ baseUrl: "https://h", accessToken: () => undefined, fetchImpl: fetched });

  await http.redeemInvite("ABC-DEF", "carol2", "pw");
  await http.redeemInvite("ABC-DEF", "carol2", "pw", { email: "carol@example.com", emailCode: "123456" });
  await http.adminCreateUser({ name: "dave", password: "pw", email: "dave@example.com" });

  assert.equal(calls[0]!.method, "POST");
  assert.equal(calls[0]!.url, "https://h/v1/invites/redeem");
  assert.deepEqual(JSON.parse(calls[0]!.body!), {
    invite_code: "ABC-DEF",
    username: "carol2",
    password: "pw",
  });
  assert.deepEqual(JSON.parse(calls[1]!.body!), {
    invite_code: "ABC-DEF",
    username: "carol2",
    password: "pw",
    email: "carol@example.com",
    email_code: "123456",
  });
  assert.equal(calls[2]!.url, "https://h/v1/admin/users");
  assert.deepEqual(JSON.parse(calls[2]!.body!), {
    name: "dave",
    password: "pw",
    email: "dave@example.com",
  });
});

test("邮箱验证码/改密/改邮箱等写端点不做内置重试", async () => {
  let calls = 0;
  const http = new ImtreeHttp({
    baseUrl: "https://h",
    accessToken: () => "tok",
    maxAttempts: 3,
    fetchImpl: async () => {
      calls++;
      return json({ error: { code: "ERR_RATE_LIMITED", message: "太频繁", retryable: true } }, 429);
    },
  });
  const attempts: Array<() => Promise<unknown>> = [
    () => http.sendLoginEmailCode("a@b.c"),
    () => http.sendRegisterEmailCode("a@b.c", "inv"),
    () => http.sendAccountEmailCode("change_password"),
    () => http.changePasswordByEmailCode("123456", "newpw"),
    () => http.changeEmail({ new_email: "n@b.c", new_email_code: "123456", password: "pw" }),
  ];
  for (const call of attempts) {
    calls = 0;
    await assert.rejects(call, (e: unknown) => e instanceof HttpError && e.code === "ERR_RATE_LIMITED");
    assert.equal(calls, 1, "写端点不得内置重试");
  }
});

test("ERR_MAIL_UNAVAILABLE 按 fail_human 处理且不重试", () => {
  assert.deepEqual(HTTP_ERRORS.ERR_MAIL_UNAVAILABLE, { retryable: false, action: "fail_human" });
  assert.deepEqual(policyFor("ERR_MAIL_UNAVAILABLE", "http"), { retryable: false, action: "fail_human" });
});

function makeService(api: (url: string, body: Record<string, unknown>) => unknown) {
  const kv = new MemoryKv();
  const auths: Array<Record<string, unknown>> = [];
  const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];

  const transport = async (): Promise<FakeServer> =>
    new FakeServer((frame, reply) => {
      if (frame.header.type !== Type.AUTH) return;
      const payload = JSON.parse(new TextDecoder().decode(frame.payload)) as Record<string, unknown>;
      auths.push(payload);
      reply(Type.AUTH_OK, {
        session_id: `sess-${auths.length}`,
        user_id: "user:u-alice",
        access_token: `access-${auths.length}`,
        refresh_token: `refresh-${auths.length}`,
        expires_at: new Date(Date.now() + HOUR).toISOString(),
        server_time: Date.now(),
        max_frame_bytes: 16 * 1024 * 1024,
        heartbeat_interval: 15,
      });
    });

  const fetchImpl: FetchLike = async (url, init) => {
    const body =
      typeof init?.body === "string" && init.body
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};
    calls.push({ url, method: init?.method ?? "GET", body });
    if (url.endsWith("/v1/me")) {
      return json({ user_id: "u-alice", name: "alice", role: "member", device_id: "dev-s", email: "alice@example.com" });
    }
    if (url.includes("/v1/convs")) return json({ convs: [], has_more: false });
    if (url.includes("/v1/users")) return json({ users: [] });
    return json(api(url, body));
  };

  return ChatService.open({
    transport,
    httpBaseUrl: "https://h",
    deviceId: "dev-s",
    kv,
    fetchImpl,
  }).then((svc) => ({ svc, auths, calls }));
}

test("service.loginWithEmailCode 走 email_code 鉴权并 bootstrap 出 email", async () => {
  const { svc, auths } = await makeService(() => ({ status: "unexpected" }));
  await svc.loginWithEmailCode(" Alice@Example.com ", " 123456 ");
  assert.deepEqual(auths[0], {
    proto_version: 1,
    method: "email_code",
    email: "alice@example.com",
    code: "123456",
    device_id: "dev-s",
  });
  assert.equal(svc.self?.email, "alice@example.com");
  assert.equal(svc.online, true);
  await svc.dispose();
});

test("service.register 透传 email/emailCode;账号邮箱端点与 changeEmail 更新身份", async () => {
  const { svc, auths, calls } = await makeService((url) => {
    if (url.endsWith("/v1/invites/redeem")) return { status: "redeemed", user_id: "u-alice" };
    if (url.endsWith("/v1/account/email-code")) return { status: "sent", cooldown_secs: 60 };
    if (url.endsWith("/v1/password")) return { user_id: "u-alice", status: "ok" };
    if (url.endsWith("/v1/email")) {
      return { user_id: "u-alice", email: "new@example.com", status: "changed", revoked_others: true };
    }
    if (url.endsWith("/v1/admin/users")) return { user_id: "u-carol" };
    return { status: "unexpected" };
  });

  await svc.register("INV-1", " newbie ", "pw", { email: "newbie@example.com", emailCode: "888888" });
  const redeem = calls.find((c) => c.url.endsWith("/v1/invites/redeem"));
  assert.deepEqual(redeem?.body, {
    invite_code: "INV-1",
    username: "newbie",
    password: "pw",
    email: "newbie@example.com",
    email_code: "888888",
  });
  assert.equal(auths.at(-1)?.username, "newbie");
  assert.equal(auths.at(-1)?.identifier, "newbie");
  assert.equal(svc.self?.email, "alice@example.com");

  await svc.sendAccountEmailCode("change_email_new", "new@example.com");
  const codeCall = calls.find((c) => c.url.endsWith("/v1/account/email-code"));
  assert.deepEqual(codeCall?.body, { purpose: "change_email_new", new_email: "new@example.com" });

  await svc.changePasswordByEmailCode(" 123456 ", "newpw");
  const pwCall = calls.find((c) => c.url.endsWith("/v1/password"));
  assert.deepEqual(pwCall?.body, { email_code: "123456", new_password: "newpw" });

  const changed = await svc.changeEmail({
    new_email: "new@example.com",
    new_email_code: "654321",
    old_email_code: "111111",
  });
  assert.equal(changed.email, "new@example.com");
  assert.equal(svc.self?.email, "new@example.com", "changeEmail 成功后应同步本地 self.email");

  await svc.adminCreateUser("carol", "pw", "member", "carol@example.com");
  const adminCall = calls.find((c) => c.url.endsWith("/v1/admin/users"));
  assert.deepEqual(adminCall?.body, {
    name: "carol",
    password: "pw",
    role: "member",
    email: "carol@example.com",
  });

  await svc.dispose();
});

test("保留给用户 ID 的用户名:32 位十六进制(大小写均拒),其余允许", () => {
  assert.equal(isReservedUserIdName("a".repeat(32)), true);
  assert.equal(isReservedUserIdName("0123456789abcdef".repeat(2)), true);
  assert.equal(isReservedUserIdName("0123456789ABCDEF".repeat(2)), true);
  assert.equal(isReservedUserIdName("  " + "f".repeat(32) + "  "), true, "去首尾空白后判定");
  assert.equal(isReservedUserIdName("a".repeat(31)), false);
  assert.equal(isReservedUserIdName("a".repeat(33)), false);
  assert.equal(isReservedUserIdName("g".repeat(32)), false);
  assert.equal(isReservedUserIdName("alice"), false);
});
