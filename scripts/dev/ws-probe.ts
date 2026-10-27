/**
 * ws-probe.ts:经 Vite 开发代理(ws://127.0.0.1:5273/ws)跑一遍 AUTH + 发消息,
 * 判断"连上后掉线"是浏览器特有还是代理/后端的问题。
 *
 * 用法:node --experimental-strip-types workspace/ws-probe.ts
 */
import { ImtreeClient } from "../../packages/core-ts/src/client.ts";
import { WebSocketTransport } from "../../packages/core-ts/src/ws.ts";

const url = process.env.WS_URL ?? "ws://127.0.0.1:5273/ws";
const convId = process.env.CONV ?? "";

const client = new ImtreeClient({
  deviceId: `probe-${Date.now()}`,
  transport: () => WebSocketTransport.create({ url }),
  ackTimeoutMs: 6000,
  onEvent: (ev) => {
    if (ev.kind === "state") console.log(`[state] ${ev.state} @${Date.now() % 100000}`);
    if (ev.kind === "error") console.log(`[error] ${ev.error?.message}`);
  },
});

const t0 = Date.now();
await client.connect();
console.log("connected", Date.now() - t0, "ms");
const ok = await client.authPassword("alice", "alicepw");
console.log("auth ok, session", ok.session_id, "hb", ok.heartbeat_interval);
await new Promise((r) => setTimeout(r, 1500));
console.log("state after 1.5s:", client.currentState);

if (convId) {
  const out = await client.sendText(convId, `probe ${new Date().toISOString()}`);
  console.log("send ok:", JSON.stringify(out));
}

const msgs = convId ? await client.pull(convId, 0) : { messages: [] };
console.log("pulled:", (msgs as { messages: unknown[] }).messages.length);

await new Promise((r) => setTimeout(r, 4000));
console.log("state after 5.5s:", client.currentState, "| pending:", client.outbox.pending);
client.stop();
