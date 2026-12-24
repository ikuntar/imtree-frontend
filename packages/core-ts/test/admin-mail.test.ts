/**
 * admin-mail.test.ts:管理面邮件配置端点(API §1.41/§1.42)的路径/方法/载荷。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { ImtreeHttp } from "../src/http.ts";
import type { FetchLike } from "../src/http.ts";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

test("admin mail:GET/PUT/DELETE /v1/admin/mail 与 POST /v1/admin/mail/test", async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const cfg = {
    source: "db",
    enabled: true,
    provider: "smtp",
    host: "smtp.example.com",
    port: 465,
    tls_mode: "implicit",
    username: "noreply@example.com",
    password_set: true,
    password_decrypt_error: false,
    from: "noreply@example.com",
    from_name: "imtree",
    timeout_secs: 10,
    daily_limit: 200,
    daily_soft_ratio_pct: 80,
    per_email_daily_limit: 10,
    per_invite_send_limit: 5,
    mx_check: true,
    login_code_enabled: true,
    usage: {
      day_utc: "2026-12-21",
      sent_today: 12,
      failed_today: 1,
      daily_limit: 200,
      remaining_today: 188,
      soft_degraded: false,
    },
  };
  const fetched: FetchLike = async (url, init) => {
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    if (url.endsWith("/v1/admin/mail/test")) {
      return json({ ok: true, to: "admin@example.com", provider: "smtp", elapsed_ms: 128 });
    }
    return json(cfg);
  };
  const http = new ImtreeHttp({ baseUrl: "https://h", accessToken: () => "tok", fetchImpl: fetched });

  const got = await http.adminMail();
  assert.equal(got.provider, "smtp");
  assert.equal(got.usage?.remaining_today, 188);

  const saved = await http.adminPutMail({
    provider: "smtp",
    host: "smtp.example.com",
    port: 587,
    tls_mode: "starttls",
    username: "noreply@example.com",
    password: "secret",
    from: "noreply@example.com",
    from_name: "imtree",
    timeout_secs: 10,
    daily_limit: 200,
    daily_soft_ratio_pct: 80,
    per_email_daily_limit: 10,
    per_invite_send_limit: 5,
    mx_check: true,
    login_code_enabled: false,
  });
  assert.equal(saved.enabled, true);

  await http.adminResetMail();

  const testRes = await http.adminTestMail("  admin@example.com ");
  assert.equal(testRes.ok, true);
  const testNoTo = await http.adminTestMail();
  assert.equal(testNoTo.elapsed_ms, 128);

  assert.equal(calls[0]!.method, "GET");
  assert.equal(calls[0]!.url, "https://h/v1/admin/mail");
  assert.equal(calls[1]!.method, "PUT");
  assert.equal(calls[1]!.url, "https://h/v1/admin/mail");
  const putBody = JSON.parse(calls[1]!.body ?? "{}") as Record<string, unknown>;
  assert.equal(putBody.provider, "smtp");
  assert.equal(putBody.password, "secret");
  assert.equal(putBody.login_code_enabled, false);
  assert.equal(calls[2]!.method, "DELETE");
  assert.equal(calls[2]!.url, "https://h/v1/admin/mail");
  assert.equal(calls[2]!.body, undefined, "DELETE 不带 body");
  assert.equal(calls[3]!.method, "POST");
  assert.equal(calls[3]!.url, "https://h/v1/admin/mail/test");
  assert.deepEqual(JSON.parse(calls[3]!.body ?? "{}"), { to: "  admin@example.com " });
  assert.deepEqual(JSON.parse(calls[4]!.body ?? "{}"), {}, "省略 to 时发空对象(服务端取管理员邮箱)");
});
