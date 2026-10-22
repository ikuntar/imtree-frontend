/**
 * errors.test.ts:错误码表与 conformance/errors.json 逐条对拍(防止实现与契约漂移)。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { FRAME_ERRORS, HTTP_ERRORS, policyFor } from "../src/errors.ts";

const here = dirname(fileURLToPath(import.meta.url));
const raw = JSON.parse(readFileSync(join(here, "../../../conformance/errors.json"), "utf8")) as {
  frame: Record<string, Record<string, unknown>>;
  http: Record<string, Record<string, unknown>>;
};

test("帧层码表与夹具逐条相等", () => {
  assert.deepEqual(Object.keys(FRAME_ERRORS).sort(), Object.keys(raw.frame).sort(), "码集合必须一致");
  for (const [code, want] of Object.entries(raw.frame)) {
    const got = FRAME_ERRORS[code]!;
    assert.equal(got.retryable, Boolean(want.retryable), `${code}.retryable`);
    assert.equal(got.action, want.action, `${code}.action`);
    if ("disconnect" in want) assert.equal(Boolean(got.disconnect), Boolean(want.disconnect), `${code}.disconnect`);
    if ("max_attempts" in want) assert.equal(got.max_attempts, want.max_attempts, `${code}.max_attempts`);
  }
});

test("HTTP 层码表与夹具逐条相等", () => {
  assert.deepEqual(Object.keys(HTTP_ERRORS).sort(), Object.keys(raw.http).sort());
  for (const [code, want] of Object.entries(raw.http)) {
    const got = HTTP_ERRORS[code]!;
    assert.equal(got.retryable, Boolean(want.retryable), `${code}.retryable`);
    assert.equal(got.action, want.action, `${code}.action`);
  }
});

test("契约要点抽查(易错项)", () => {
  // 帧层可重试只有这几个
  const retryableFrame = Object.entries(FRAME_ERRORS).filter(([, p]) => p.retryable).map(([c]) => c).sort();
  assert.deepEqual(retryableFrame, ["ERR_FILE_NOT_READY", "ERR_INTERNAL", "ERR_NODE_OFFLINE", "ERR_QUEUE_FULL", "ERR_RATE_LIMITED"]);
  // 断连码
  const disconnect = Object.entries(FRAME_ERRORS).filter(([, p]) => p.disconnect).map(([c]) => c).sort();
  assert.deepEqual(disconnect, [
    "ERR_BAD_FRAME",
    "ERR_FRAME_TOO_LARGE",
    "ERR_SESSION_SUPERSEDED",
    "ERR_STREAM_TIMEOUT",
    "ERR_VERSION_MISMATCH",
  ]);
  // 同码两层口径不同:ERR_INTERNAL 帧层可重试、HTTP 层不可
  assert.equal(FRAME_ERRORS.ERR_INTERNAL!.retryable, true);
  assert.equal(HTTP_ERRORS.ERR_INTERNAL!.retryable, false);
  // 未知码通则
  assert.deepEqual(policyFor("ERR_SOMETHING_NEW", "frame"), { retryable: false, action: "fail_human" });
});
