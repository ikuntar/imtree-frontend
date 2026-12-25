/**
 * nodes.test.ts:自助节点 HTTP 端点(API §0.6)的路径/方法/编码与 ChatService 归一。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { ImtreeHttp } from "../src/http.ts";
import type { FetchLike } from "../src/http.ts";
import { ChatService } from "../src/service.ts";
import { MemoryKv } from "../src/kv.ts";
import { FakeServer } from "./fake.ts";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

test("nodes HTTP: GET/POST enroll/POST renew/DELETE revoke 路径与载荷", async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const certResp = {
    node_id: "app-0123456789abcdef",
    name: "我的笔记本",
    owner: "user:u-alice",
    cert_pem: "-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----\n",
    ca_pem: "-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----\n",
    cert_serial: "aa11bb22",
    cert_expires_at: "2027-01-25T10:00:00Z",
    lan_cert_pem: "-----BEGIN CERTIFICATE-----\nLAN\n-----END CERTIFICATE-----\n",
    lan_cert_serial: "cc33",
    lan_cert_expires_at: "2027-01-25T10:00:00Z",
  };
  const fetched: FetchLike = async (url, init) => {
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    if (url.endsWith("/v1/nodes/enroll")) return json(certResp);
    if (url.includes("/renew")) return json(certResp);
    if (init?.method === "DELETE") return json({ id: "app-0123456789abcdef", revoked: true, kicked: true });
    return json({
      nodes: [
        {
          id: "app-0123456789abcdef",
          name: "我的笔记本",
          owner: "user:u-alice",
          online: true,
          tunnel_status: "up",
          last_seen: 1766620000,
          cert_expires_at: "2027-01-25T10:00:00Z",
          lan_cert_expires_at: "2027-02-01T10:00:00Z",
          created_at: 1766610000,
        },
      ],
    });
  };

  const http = new ImtreeHttp({ baseUrl: "https://gw.test", accessToken: () => "tok", fetchImpl: fetched });

  const listMine = await http.nodes();
  assert.equal(listMine.nodes.length, 1);
  assert.equal(calls[0].url, "https://gw.test/v1/nodes");
  assert.equal(calls[0].method, "GET");

  await http.nodes({ all: true });
  assert.equal(calls[1].url, "https://gw.test/v1/nodes?all=1");

  const enrolled = await http.enrollNode({
    name: "我的笔记本",
    csr_pem: "CSR-1",
    lan_csr_pem: "LAN-CSR-1",
  });
  assert.equal(enrolled.node_id, "app-0123456789abcdef");
  assert.equal(calls[2].url, "https://gw.test/v1/nodes/enroll");
  assert.equal(calls[2].method, "POST");
  assert.deepEqual(JSON.parse(calls[2].body!), {
    name: "我的笔记本",
    csr_pem: "CSR-1",
    lan_csr_pem: "LAN-CSR-1",
  });

  const renewed = await http.renewNode("app/special id", { csr_pem: "CSR-2" });
  assert.equal(renewed.cert_serial, "aa11bb22");
  assert.equal(calls[3].url, "https://gw.test/v1/nodes/app%2Fspecial%20id/renew");
  assert.equal(calls[3].method, "POST");
  assert.deepEqual(JSON.parse(calls[3].body!), { csr_pem: "CSR-2" });

  const revoked = await http.revokeNode("app/special id");
  assert.deepEqual(revoked, { id: "app-0123456789abcdef", revoked: true, kicked: true });
  assert.equal(calls[4].url, "https://gw.test/v1/nodes/app%2Fspecial%20id");
  assert.equal(calls[4].method, "DELETE");
});

test("ChatService nodes: 时间戳归一(unix 秒 / RFC3339 → 毫秒)与 enroll/renew/revoke 透传", async () => {
  const srv = new FakeServer(() => {});
  const certResp = {
    node_id: "app-fedcba9876543210",
    name: "家里电脑",
    owner: "user:u-alice",
    cert_pem: "CERT-PEM",
    ca_pem: "CA-PEM",
    cert_serial: "deadbeef",
    cert_expires_at: "2027-06-01T00:00:00Z",
  };
  const fetched: FetchLike = async (url, init) => {
    if (url.endsWith("/v1/nodes/enroll")) return json(certResp);
    if (url.endsWith("/renew")) return json({ ...certResp, cert_serial: "cafebabe" });
    if (init?.method === "DELETE") return json({ id: certResp.node_id, revoked: true, kicked: false });
    if (url.includes("/v1/nodes")) {
      return json({
        nodes: [
          {
            id: certResp.node_id,
            name: "家里电脑",
            owner: "user:u-alice",
            online: false,
            tunnel_status: "down",
            last_seen: 1766620000,
            cert_expires_at: "2027-06-01T00:00:00Z",
            lan_cert_expires_at: "",
            created_at: 1766610000,
          },
        ],
      });
    }
    return json({});
  };

  const svc = await ChatService.open({
    transport: async () => srv,
    httpBaseUrl: "https://gw.test",
    deviceId: "d-nodes",
    kv: new MemoryKv(),
    fetchImpl: fetched,
  });

  const rows = await svc.listNodes({ all: true });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].last_seen, 1766620000 * 1000);
  assert.equal(rows[0].created_at, 1766610000 * 1000);
  assert.equal(rows[0].cert_expires_at, Date.parse("2027-06-01T00:00:00Z"));
  assert.equal(rows[0].lan_cert_expires_at, undefined);

  const enrolled = await svc.enrollNode({ csr_pem: "CSR-1", name: "家里电脑" });
  assert.equal(enrolled.cert_expires_at, "2027-06-01T00:00:00Z");

  const renewed = await svc.renewNode(certResp.node_id, { csr_pem: "CSR-2" });
  assert.equal(renewed.cert_serial, "cafebabe");

  const revoked = await svc.revokeNode(certResp.node_id);
  assert.equal(revoked.revoked, true);
  assert.equal(revoked.kicked, false);

  await svc.dispose();
});
