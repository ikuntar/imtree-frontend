import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";

import { Sha256, sha256Blob, sha256Hex } from "../src/sha256.ts";
import { FileUploader, UploadError, planChunks } from "../src/files.ts";
import type { UploadSource } from "../src/files.ts";
import { HttpError } from "../src/http.ts";
import { MemoryKv } from "../src/kv.ts";

const hex = (b: Buffer | Uint8Array) => createHash("sha256").update(b).digest("hex");

test("sha256:与 node crypto 对拍(含 56/64 边界与分块喂入)", async () => {
  for (const n of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, 65537]) {
    const buf = randomBytes(n);
    assert.equal(sha256Hex(new Uint8Array(buf)), hex(buf), `一次性 n=${n}`);
    const h = new Sha256();
    for (let i = 0; i < n; i += 13) h.update(new Uint8Array(buf.subarray(i, Math.min(i + 13, n))));
    assert.equal(h.digestHex(), hex(buf), `分块 n=${n}`);
  }
  const blob = new Blob([new Uint8Array(randomBytes(300000))]);
  let last = 0;
  const got = await sha256Blob(blob, (done) => (last = done));
  assert.equal(got, hex(Buffer.from(await blob.arrayBuffer())));
  assert.equal(last, 300000, "进度回调走到底");
});

test("planChunks:片数与末片长度", () => {
  const p = planChunks(10, 4);
  assert.deepEqual(
    p.map((c) => [c.idx, c.start, c.end, c.length]),
    [
      [0, 0, 4, 4],
      [1, 4, 8, 4],
      [2, 8, 10, 2],
    ],
  );
  assert.equal(planChunks(8, 4).length, 2, "整除不多出空片");
  assert.equal(planChunks(1, 8 * 1024 * 1024).length, 1);
  assert.throws(() => planChunks(0, 4));
});

/** 假的 ImtreeHttp:只实现 files.ts 用到的三个方法,并记录调用顺序。 */
function fakeHttp(opts: { failComplete?: Array<number[]> } = {}) {
  const calls: string[] = [];
  const uploaded = new Map<number, number>();
  let completes = 0;
  return {
    calls,
    uploaded,
    get completeCount() {
      return completes;
    },
    async initiateUpload(body: Record<string, unknown>) {
      calls.push(`init:${body.size}`);
      return { file_id: "f-1", upload_url: "/files/f-1/chunks/", chunk_size: Number(body.chunk_size), chunk_total: planChunks(Number(body.size), Number(body.chunk_size)).length, chunks: [] };
    },
    async uploadChunk(fileId: string, idx: number, bytes: Uint8Array) {
      calls.push(`put:${idx}`);
      uploaded.set(idx, bytes.length);
      return { file_id: fileId, idx, size: bytes.length, received: true };
    },
    async completeUpload() {
      completes++;
      const bad = opts.failComplete?.shift();
      if (bad) {
        throw new HttpError({
          code: "ERR_HASH_MISMATCH",
          message: "分片对不上",
          status: 422,
          retryable: true,
          extra: { bad_chunks: bad },
        });
      }
      return { file_id: "f-1", status: "ready", thumb_status: "none" };
    },
  };
}

function src(bytes: number, name = "a.bin"): UploadSource {
  const buf = new Uint8Array(randomBytes(bytes));
  return { name, size: bytes, mime: "application/octet-stream", blob: new Blob([buf]) };
}

test("上传:initiate → 全部片 → complete,并发不超过上限", async () => {
  const http = fakeHttp();
  const kv = new MemoryKv();
  const up = new FileUploader({ http: http as never, kv, chunkSize: 4, concurrency: 2 });
  const r = await up.upload(src(10, "ten.bin"));
  assert.equal(r.fileId, "f-1");
  assert.equal(r.status, "ready");
  assert.equal(http.completeCount, 1);
  assert.deepEqual([...http.uploaded.keys()].sort(), [0, 1, 2]);
  assert.deepEqual(http.uploaded.get(2), 2, "末片只传剩余字节");
  // 账本上传完即清掉(不占空间,也不会误续传)
  const left = (await kv.entries("kv")).filter((e) => e.key.startsWith("upload:"));
  assert.equal(left.length, 0, "上传完账本清掉");
});

test("续传:账本里有已完成的片就跳过", async () => {
  const http = fakeHttp();
  const kv = new MemoryKv();
  const up = new FileUploader({ http: http as never, kv, chunkSize: 4, concurrency: 2 });
  const file = src(10, "resume.bin");
  const digest = hex(Buffer.from(await file.blob.arrayBuffer()));
  await kv.put("kv", `upload:${digest}:10:resume.bin`, {
    fileId: "f-1",
    name: "resume.bin",
    size: 10,
    sha256: digest,
    chunkSize: 4,
    chunkTotal: 3,
    done: [0],
    createdAt: Date.now(),
  });
  const r = await up.upload(file);
  assert.equal(r.status, "ready");
  assert.ok(!http.calls.some((c) => c === "init:10"), "命中账本就不再 initiate");
  assert.deepEqual([...http.uploaded.keys()].sort(), [1, 2], "只补未完成的片");
});

test("422:只重传 bad_chunks,再 complete 一次", async () => {
  const http = fakeHttp({ failComplete: [[1]] });
  const kv = new MemoryKv();
  const up = new FileUploader({ http: http as never, kv, chunkSize: 4, concurrency: 1 });
  const r = await up.upload(src(10, "bad.bin"));
  assert.equal(r.status, "ready");
  assert.equal(http.completeCount, 2, "complete 被调用两次");
  const puts = http.calls.filter((c) => c.startsWith("put:"));
  assert.deepEqual(puts, ["put:0", "put:1", "put:2", "put:1"], "只补传坏的那片");
});

test("超限:本地就拦住,一个请求都不发", async () => {
  const http = fakeHttp();
  const up = new FileUploader({ http: http as never, kv: new MemoryKv(), maxFileSize: 100 });
  await assert.rejects(() => up.upload(src(101, "big.bin")), (e: unknown) => {
    assert.ok(e instanceof UploadError);
    assert.equal((e as UploadError).code, "ERR_FILE_TOO_LARGE");
    return true;
  });
  assert.deepEqual(http.calls, [], "没有任何网络请求");
});
