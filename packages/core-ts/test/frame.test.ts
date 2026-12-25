/**
 * frame.test.ts:帧编解码对拍 conformance/frames.json + 半包/粘包/拒收。
 * 运行:node --experimental-strip-types --test packages/core-ts/test/
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  FrameError,
  FrameReader,
  MAX_FRAME_BYTES,
  Type,
  decodeJson,
  encodeFrame,
  encodeJson,
  fromHex,
  isBinaryType,
  isJsonType,
  toHex,
} from "../src/frame.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = JSON.parse(readFileSync(join(here, "../../../conformance/frames.json"), "utf8")) as {
  cases: Array<{
    name: string;
    hex?: string;
    expect?: { ver: number; type: number; flags: number; rid: number; json?: Record<string, unknown> };
    encoded_from?: { ver: number; type: number; flags: number; rid: number; json?: object; raw_hex?: string };
  }>;
  reject: Array<{ name: string; hex?: string; declared_total?: number; reason: string }>;
};

test("TV-11:字节级样本逐字节相等 + 可解析回来", () => {
  for (const c of fixtures.cases) {
    if (c.hex && c.expect) {
      const bytes = fromHex(c.hex);
      const frames = new FrameReader().push(bytes);
      assert.equal(frames.length, 1, c.name);
      const f = frames[0];
      assert.equal(f.header.ver, c.expect.ver, c.name);
      assert.equal(f.header.type, c.expect.type, c.name);
      assert.equal(f.header.flags, c.expect.flags, c.name);
      assert.equal(f.header.rid, c.expect.rid, c.name);
      if (c.expect.json) assert.deepEqual(decodeJson(f), c.expect.json, c.name);
      // 再编码回去必须与原字节一致(双向一致)
      assert.equal(toHex(encodeFrame(f.header, f.payload)), toHex(bytes), c.name + " 重新编码");
    }
  }
});

test("encodeJson 与样本载荷一致(长度前缀含头不含己)", () => {
  const bytes = encodeJson(Type.PING, 42, { nonce: "a" });
  assert.equal(toHex(bytes), "0000001501F000000000002A7B226E6F6E6365223A2261227D");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(dv.getUint32(0, false), bytes.length - 4, "前缀值 = 帧头+载荷");
});

test("半包:逐字节喂入也能解出整帧", () => {
  const full = encodeJson(Type.MSG, 9, { conv_id: "c1", client_msg_id: "u1", kind: "text", body: "你好" });
  const reader = new FrameReader();
  const got = [];
  for (const b of full) {
    got.push(...reader.push(new Uint8Array([b])));
  }
  assert.equal(got.length, 1);
  assert.equal(got[0].header.rid, 9);
  const payload = decodeJson(got[0]);
  assert.equal(payload.body, "你好");
});

test("粘包:一次喂两帧,顺序与内容正确", () => {
  const a = encodeJson(Type.PING, 1, { nonce: "a" });
  const b = encodeJson(Type.PONG, 1, { nonce: "a" });
  const both = new Uint8Array([...a, ...b]);
  const frames = new FrameReader().push(both);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames.map((f) => f.header.type), [Type.PING, Type.PONG]);
});

test("拒收:帧头不足 / 超限 / ver 不符", () => {
  // 帧头不足 8 字节
  assert.throws(() => new FrameReader().push(fromHex("0000000501000000")), (e: unknown) => {
    return e instanceof FrameError && e.code === "BAD_FRAME";
  });
  // 声明超 16MiB(只给前缀即可触发)
  const big = new Uint8Array(4);
  new DataView(big.buffer).setUint32(0, MAX_FRAME_BYTES + 1, false);
  assert.throws(() => new FrameReader().push(big), (e: unknown) => {
    return e instanceof FrameError && e.code === "FRAME_TOO_LARGE";
  });
  // ver=2
  assert.throws(() => new FrameReader().push(fromHex("00000009020000000000000100")), (e: unknown) => {
    return e instanceof FrameError && e.code === "VERSION_MISMATCH";
  });
});

test("JSON 帧带 BOM / 非对象 → BAD_FRAME", () => {
  const withBom = new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d]);
  assert.throws(() => decodeJson({ header: { ver: 1, type: Type.MSG, flags: 0, rid: 1 }, payload: withBom }),
    (e: unknown) => e instanceof FrameError && e.code === "BAD_FRAME");
  const arr = new TextEncoder().encode("[1,2]");
  assert.throws(() => decodeJson({ header: { ver: 1, type: Type.MSG, flags: 0, rid: 1 }, payload: arr }),
    (e: unknown) => e instanceof FrameError && e.code === "BAD_FRAME");
});

test("JSON/二进制帧型分类(0x90-0x93/0xF0/0xF1 是 JSON)", () => {
  for (const t of [0x01, 0x10, 0x20, 0x32, 0x3f, 0x90, 0x91, 0x92, 0x93, 0xf0, 0xf1]) {
    assert.ok(isJsonType(t), `0x${t.toString(16)} 应为 JSON`);
    assert.ok(!isBinaryType(t));
  }
  assert.ok(isBinaryType(0x80));
  assert.ok(!isJsonType(0x80));
  assert.ok(isBinaryType(0x85), "0x81-0x8F 预留二进制");
});
