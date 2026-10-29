/**
 * http.test.ts:HTTP 客户端(信封解析 / Bearer / 两层 retryable / 401 续期 / 重试口径)。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { HttpError, ImtreeHttp, parseRetryAfter } from "../src/http.ts";
import type { FetchLike } from "../src/http.ts";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

/** 造一个按脚本作答的假 fetch,并记录每次调用。 */
function fakeFetch(responses: Array<() => Response>): { fetchImpl: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  let i = 0;
  const fetchImpl: FetchLike = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url,
      method: init?.method ?? "GET",
      headers,
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    const make = responses[Math.min(i, responses.length - 1)]!;
    i++;
    return make();
  };
  return { fetchImpl, calls };
}

const json = (body: unknown, status = 200): (() => Response) => () =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const err = (code: string, status: number, extra: Record<string, unknown> = {}): (() => Response) => () =>
  new Response(JSON.stringify({ error: { code, message: `${code} 说明`, ...extra } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });

test("带 Bearer 头、JSON 体、解析响应", async () => {
  const { fetchImpl, calls } = fakeFetch([json({ user_id: "u1", name: "alice", role: "member", device_id: "d1" })]);
  const http = new ImtreeHttp({ baseUrl: "https://h:8443/", accessToken: () => "tok-1", fetchImpl });
  const me = await http.me();
  assert.equal(me.user_id, "u1");
  assert.equal(calls[0]!.url, "https://h:8443/v1/me", "baseUrl 尾斜杠要被吃掉");
  assert.equal(calls[0]!.headers.Authorization, "Bearer tok-1");
});

test("POST 发 JSON 体并带 Content-Type", async () => {
  const { fetchImpl, calls } = fakeFetch([json({ conv_id: "c-1", type: "p2p", created: true })]);
  const http = new ImtreeHttp({ baseUrl: "https://h", accessToken: () => "t", fetchImpl });
  const r = await http.createConv("p2p", ["u2"]);
  assert.equal(r.conv_id, "c-1");
  assert.equal(calls[0]!.method, "POST");
  assert.equal(calls[0]!.headers["Content-Type"], "application/json; charset=utf-8");
  assert.deepEqual(JSON.parse(calls[0]!.body!), { type: "p2p", members: ["u2"] });
});

test("错误信封 → HttpError(code/retryable/附加字段平铺)", async () => {
  const { fetchImpl } = fakeFetch([err("ERR_FILE_TOO_LARGE", 413, { limit_bytes: 104857600 })]);
  const http = new ImtreeHttp({ baseUrl: "https://h", accessToken: () => "t", fetchImpl });
  await assert.rejects(
    () => http.post("/files", { name: "x" }),
    (e: unknown) => {
      assert.ok(e instanceof HttpError);
      assert.equal(e.code, "ERR_FILE_TOO_LARGE");
      assert.equal(e.status, 413);
      assert.equal(e.retryable, false);
      assert.equal(e.extra.limit_bytes, 104857600);
      assert.equal(e.policy.action, "fail_human");
      return true;
    },
  );
});

test("信封声明 retryable=true 且带 Retry-After → 重试后成功", async () => {
  const { fetchImpl, calls } = fakeFetch([
    err("ERR_RATE_LIMITED", 429, { retryable: true }),
    json({ ok: true }),
  ]);
  const http = new ImtreeHttp({ baseUrl: "https://h", accessToken: () => "t", fetchImpl, maxAttempts: 3 });
  // Retry-After 走秒;这里用 backoffFor 的 after_ms 兜底(假 fetch 没给头,故用指数退避)
  const r = await http.get("/v1/me");
  assert.deepEqual(r, { ok: true });
  assert.equal(calls.length, 2, "可重试错误应被重试一次");
});

test("5xx 非信封响应不自动重试(硬规矩)", async () => {
  const { fetchImpl, calls } = fakeFetch([
    () => new Response("internal error", { status: 500 }),
    json({ ok: true }),
  ]);
  const http = new ImtreeHttp({ baseUrl: "https://h", accessToken: () => "t", fetchImpl, maxAttempts: 3 });
  await assert.rejects(() => http.get("/v1/me"), (e: unknown) => {
    assert.ok(e instanceof HttpError);
    assert.equal(e.retryable, false, "信封缺失的 5xx 必须 fail_human");
    return true;
  });
  assert.equal(calls.length, 1, "不得因 5xx 自动重试");
});

test("401 → 续期一次并用新 access 重试", async () => {
  const { fetchImpl, calls } = fakeFetch([
    err("ERR_NOT_AUTHENTICATED", 401),
    json({ user_id: "u1", name: "alice", role: "member", device_id: "d1" }),
  ]);
  let token = "old";
  let renewed = 0;
  const http = new ImtreeHttp({
    baseUrl: "https://h",
    accessToken: () => token,
    onUnauthorized: async () => {
      renewed++;
      token = "new";
      return token;
    },
    fetchImpl,
  });
  await http.me();
  assert.equal(renewed, 1);
  assert.equal(calls[1]!.headers.Authorization, "Bearer new");
});

test("401 且续期失败 → 抛出(不无限循环)", async () => {
  const { fetchImpl, calls } = fakeFetch([err("ERR_NOT_AUTHENTICATED", 401)]);
  const http = new ImtreeHttp({
    baseUrl: "https://h",
    accessToken: () => "t",
    onUnauthorized: async () => undefined,
    fetchImpl,
  });
  await assert.rejects(() => http.me(), (e: unknown) => {
    assert.equal((e as HttpError).code, "ERR_NOT_AUTHENTICATED");
    assert.equal((e as HttpError).policy.action, "refresh");
    return true;
  });
  assert.equal(calls.length, 1);
});

test("users() 二选一拼 query(q 与 ids)", async () => {
  const { fetchImpl, calls } = fakeFetch([json({ users: [] }), json({ users: [] })]);
  const http = new ImtreeHttp({ baseUrl: "https://h", accessToken: () => "t", fetchImpl });
  await http.users({ q: "ali ce" });
  await http.users({ ids: ["u1", "u2"] });
  assert.equal(calls[0]!.url, "https://h/v1/users?q=ali%20ce");
  assert.equal(calls[1]!.url, "https://h/v1/users?ids=u1%2Cu2");
});

test("Retry-After 支持秒数与 HTTP 日期", () => {
  assert.equal(parseRetryAfter("3"), 3000);
  assert.equal(parseRetryAfter(null), undefined);
  const at = new Date(Date.now() + 5000).toUTCString();
  const ms = parseRetryAfter(at)!;
  assert.ok(ms > 3000 && ms <= 5000, `日期形态应换算成剩余毫秒,实际 ${ms}`);
});

test("核销邀请码用 invite_code 字段(API §1.1),不是 code", async () => {
  const { fetchImpl, calls } = fakeFetch([json({ status: "redeemed", user_id: "u9" })]);
  const http = new ImtreeHttp({ baseUrl: "https://h", accessToken: () => undefined, fetchImpl });
  const r = await http.redeemInvite("ABC-DEF", "carol2", "pw");
  assert.equal(r.status, "redeemed");
  assert.deepEqual(JSON.parse(calls[0]!.body!), {
    invite_code: "ABC-DEF",
    username: "carol2",
    password: "pw",
  });
  assert.equal(calls[0]!.headers.Authorization, undefined, "核销免鉴权,不该带 Authorization");
});

test("HTTP 续期端点:字段是 refresh_token(可选 device_id),且不做内置重试", async () => {
  const { fetchImpl, calls } = fakeFetch([
    json({ access_token: "a2", refresh_token: "r2", expires_at: "2026-10-29T00:00:00Z" }),
  ]);
  const http = new ImtreeHttp({ baseUrl: "https://h", accessToken: () => "expired", fetchImpl });
  const r = await http.refreshAccess("r1", "dev-9");
  assert.equal(r.access_token, "a2");
  assert.deepEqual(JSON.parse(calls[0]!.body!), { refresh_token: "r1", device_id: "dev-9" });
  assert.equal(calls.length, 1, "一次性凭证不得内置重试");
});

test("群主解散群 / 我的文件列表:路径与 query 正确", async () => {
  const { fetchImpl, calls } = fakeFetch([
    json({ conv_id: "c-1", dissolved: true, already: false }),
    json({ files: [], next_cursor: "" }),
    json({ id: "f1", status: "deleted", freed_bytes: 10 }),
  ]);
  const http = new ImtreeHttp({ baseUrl: "https://h", accessToken: () => "t", fetchImpl });
  await http.dissolveConv("c-1");
  await http.files({ status: "ready", limit: 20 });
  await http.deleteFile("f1");
  assert.equal(calls[0]!.url, "https://h/v1/convs/c-1/dissolve");
  assert.equal(calls[0]!.method, "POST");
  assert.equal(calls[1]!.url, "https://h/files?status=ready&limit=20");
  assert.equal(calls[2]!.method, "DELETE");
  assert.equal(calls[2]!.url, "https://h/files/f1");
});
