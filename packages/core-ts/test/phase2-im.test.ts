import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../src/store.ts";
import { MemoryKv } from "../src/kv.ts";
import { ImtreeHttp } from "../src/http.ts";
import { FileUploader } from "../src/files.ts";
import { ChatService } from "../src/service.ts";
import { FakeServer } from "./fake.ts";

describe("Phase 2 IM core helpers", () => {
  it("MemoryStore.searchMessages matches body and attachment names newest-first", () => {
    const store = new MemoryStore();
    store.putMessages("c1", [
      { conv_id: "c1", seq: 1, kind: "text", body: "Alpha report", msg_ts: 1000 },
      { conv_id: "c1", seq: 2, kind: "revoke", body: "Alpha revoked", msg_ts: 2000, tombstone: true },
      {
        conv_id: "c1",
        seq: 3,
        kind: "file",
        body: "",
        msg_ts: 3000,
        head: { attachments: [{ file_id: "f1", name: "alpha-budget.pdf" }] },
      },
    ]);
    store.putMessages("c2", [
      { conv_id: "c2", seq: 1, kind: "text", body: "ALPHA later", msg_ts: 4000 },
    ]);
    const hits = store.searchMessages("alpha");
    assert.deepEqual(
      hits.map((h) => `${h.conv_id}:${h.msg.seq}`),
      ["c2:1", "c1:3", "c1:1"],
    );
    const scoped = store.searchMessages("alpha", { convId: "c1" });
    assert.deepEqual(
      scoped.map((h) => h.msg.seq),
      [3, 1],
    );
  });

  it("ImtreeHttp sends group role and ownership transfer requests", async () => {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    const http = new ImtreeHttp({
      baseUrl: "https://example.test",
      accessToken: () => "tok",
      fetchImpl: async (url, init) => {
        calls.push({
          method: init?.method ?? "GET",
          url,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    await http.setMemberRole("conv-1", "u-bob", "admin");
    await http.transferOwnership("conv-1", "u-bob");
    assert.deepEqual(calls, [
      {
        method: "POST",
        url: "https://example.test/v1/convs/conv-1/members/u-bob/role",
        body: { role: "admin" },
      },
      {
        method: "POST",
        url: "https://example.test/v1/convs/conv-1/transfer",
        body: { to_user_id: "u-bob" },
      },
    ]);
  });

  it("FileUploader cancel preserves chunk ledger so re-upload resumes", async () => {
    const kv = new MemoryKv();
    const uploadedIdx: number[] = [];
    const ac = new AbortController();
    const http = new ImtreeHttp({
      baseUrl: "https://example.test",
      accessToken: () => "tok",
      fetchImpl: async (url, init) => {
        if (url.endsWith("/files") && init?.method === "POST") {
          return new Response(
            JSON.stringify({ file_id: "f-up", upload_url: "/files/f-up", chunk_size: 4, chunk_total: 3, chunks: [] }),
            { status: 200 },
          );
        }
        const m = url.match(/\/chunks\/(\d+)$/);
        if (m) {
          const idx = Number(m[1]);
          uploadedIdx.push(idx);
          if (uploadedIdx.length === 2 && !ac.signal.aborted) {
            ac.abort();
            throw new DOMException("aborted", "AbortError");
          }
          return new Response(JSON.stringify({ file_id: "f-up", idx, size: 4, received: true }), { status: 200 });
        }
        if (url.endsWith("/complete")) {
          return new Response(JSON.stringify({ file_id: "f-up", status: "ready" }), { status: 200 });
        }
        return new Response("{}", { status: 200 });
      },
    });
    const uploader = new FileUploader({ http, kv, chunkSize: 4, concurrency: 1 });
    const blob = new Blob([new Uint8Array(12).fill(7)]);
    await assert.rejects(
      () => uploader.upload({ name: "doc.bin", size: 12, blob }, undefined, { signal: ac.signal }),
      (e: Error) => e.name === "AbortError",
    );
    const ledgers = await kv.entries("kv");
    assert.equal(ledgers.length, 1);
    assert.deepEqual((ledgers[0].value as { done: number[] }).done, [0]);

    const res = await uploader.upload({ name: "doc.bin", size: 12, blob });
    assert.equal(res.fileId, "f-up");
    assert.deepEqual(uploadedIdx, [0, 1, 1, 2]);
  });

  it("ChatService.restoreOfflineCache hydrates self_profile and user_names", async () => {
    const kv = new MemoryKv();
    await kv.put("kv", "self_profile", {
      userId: "u-alice",
      name: "Alice",
      role: "member",
      deviceId: "dev-1",
      email: "a@example.test",
    });
    await kv.put("kv", "user_names", { "u-bob": "Bob" });
    const fake = new FakeServer(() => {});
    const svc = await ChatService.open({
      transport: async () => fake,
      httpBaseUrl: "https://example.test",
      deviceId: "dev-1",
      kv,
    });
    const ok = await svc.restoreOfflineCache();
    assert.equal(ok, true);
    assert.equal(svc.self?.userId, "u-alice");
    assert.equal(svc.convs.nameOf("u-bob"), "Bob");
  });
});
