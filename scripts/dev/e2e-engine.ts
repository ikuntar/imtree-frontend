/**
 * e2e-engine.ts:桌面壳「引擎数据面」的自动化冒烟(不需要 Windows/GUI)。
 *
 * 它验证的是壳里真正跑的那条路:
 *   网页发一次性口令 → 引擎(独立设备)连云端隧道 → 拿到服务表 → 起本地映射
 *   → 通过映射真的取到后端服务的内容。
 *
 * 前置:scripts/dev/gateway.py start + 一个 imtree-node(注册 node-dev:webdav)+ 本文件自起
 *       一个 127.0.0.1:8081 的假服务作为映射目标。
 * 跑法:node --experimental-strip-types scripts/dev/e2e-engine.ts
 *       --stress [秒数]   # 压测模式:反复建流,复现/验收后端 #14(节点隧道跑久断开)
 */
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { once } from "node:events";

import { ChatService, MemoryKv, NodeTcpTransport } from "../../packages/core-ts/src/index.ts";

const HTTP = process.env.IMTREE_HTTP ?? "127.0.0.1:8443";
const FRAME = process.env.IMTREE_FRAME ?? "127.0.0.1:8444";
// 引擎连"云端帧地址":8444(8445 是节点 mTLS 隧道,会拒无客户端证书的连接)
const CLOUD = process.env.IMTREE_CLOUD ?? "127.0.0.1:8444";
const CA = process.env.IMTREE_CA ?? "workspace/dev-data/pki/root_ca.crt";
const SMOKE = process.env.ENGINE_SMOKE ?? "/tmp/engine-smoke";
const MARKER = `imtree-engine-e2e-${Date.now()}`;
const NODE_LOG = process.env.NODE_LOG ?? "/tmp/imtree-node.log";
// 压测模式:`--stress [秒]`(默认 600 秒),反复通过映射取内容,统计失败与节点断链
const stressArg = process.argv.includes("--stress");
const stressSecs = (() => {
  const i = process.argv.indexOf("--stress");
  const n = i >= 0 ? Number(process.argv[i + 1]) : NaN;
  return Number.isFinite(n) && n > 0 ? n : Number(process.env.STRESS_SECONDS ?? 600);
})();
const results: Array<{ name: string; ok: boolean; detail?: string }> = [];

function check(name: string, ok: boolean, detail = ""): void {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 假服务:引擎把 node-dev:webdav 映射到本地端口后,请求会转发到这里。 */
const upstream = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
  res.end(`upstream-ok:${MARKER}`);
});
upstream.listen(8081, "127.0.0.1");
await once(upstream, "listening");

// 1) 用网页同一套核心登录并签发一次性口令
const caPem = new Uint8Array(readFileSync(CA));
const [frameHost, framePort] = FRAME.split(":");
const svc = await ChatService.open({
  transport: () => new NodeTcpTransport({ host: frameHost!, port: Number(framePort), caPem }),
  httpBaseUrl: `https://${HTTP}`,
  deviceId: "e2e-engine-web",
  kv: new MemoryKv(),
});
let code = "";
let expiresAt = 0;
try {
  await svc.login("alice", "alicepw");
  const r = await svc.issuePairCode(900);
  code = r.code;
  expiresAt = r.expiresAt;
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (/ERR_RATE_LIMITED|429|超配额/.test(msg)) {
    console.error(
      `\n[跳过] 登录被限速(10 次/小时/IP):${msg}\n` +
      `  处置:python3 scripts/dev/gateway.py stop && python3 scripts/dev/gateway.py start` +
      `(限速是纯内存的,重启即清),或隔一小时再跑。这不是后端故障。`,
    );
    process.exit(2);
  }
  throw e;
}
check("网页侧签发一次性口令", code.length >= 8, `到期 ${new Date(expiresAt * 1000).toISOString()}`);

// 2) 起引擎(与壳里同一份代码路径:apps/desktop/internal/engine)
const child = spawn(SMOKE, [
  "-cloud", CLOUD,
  "-ca", CA,
  "-code", code,
  "-map", "node-dev:webdav=0",
  "-state", `/tmp/imtree-engine-e2e-${Date.now()}.json`,
  // 引擎要活得比压测长:写死 40s 会让 600s 压测从第 40 秒起必然失败(踩过)
  "-seconds", String(Math.max(150, stressSecs + 60)),
], { stdio: ["ignore", "pipe", "inherit"] });

let mapped: string | null = null;
let sawOnline = false;
let sawDirect = false;
const rl = createInterface({ input: child.stdout! });
rl.on("line", (line) => {
  try {
    const ev = JSON.parse(line);
    if (ev.kind === "state" && ev.state === "online") sawOnline = true;
    if (ev.kind === "mapping" && ev.serviceId === "node-dev:webdav" && ev.localAddr) mapped = ev.localAddr;
    if (ev.kind === "direct" && ev.serviceId === "node-dev:webdav") sawDirect = true;
  } catch {
    /* 非 JSON 行忽略 */
  }
});

for (let i = 0; i < 300 && (!mapped || !sawOnline); i++) await sleep(100);
check("引擎登录成功(state=online)", sawOnline);
check("服务映射建立(mapping 事件带本地地址)", Boolean(mapped), mapped ?? "无");
// 直传短路会让"杀节点"变成无效实验:必须确认走的是云端中继
check("映射走云端中继(未命中局域网直传)", !sawDirect, sawDirect ? "命中了 direct 直传,请去掉 IMTREE_SVC_LAN_MAP" : "relay");

// 3) 通过映射真的取到内容
async function hit(addr: string): Promise<{ ok: boolean; detail: string }> {
  // 必须带超时:映射"看起来建立"但隧道半死时,fetch 会无限挂住(实测挂过 >7 分钟)
  try {
    const res = await fetch(`http://${addr}/`, { signal: AbortSignal.timeout(8000) });
    const body = await res.text();
    return { ok: res.ok && body.includes(MARKER), detail: `${res.status}` };
  } catch (e) {
    return { ok: false, detail: (e as Error).message };
  }
}

/** 数节点日志里出现过的 ERR_BAD_FRAME 次数(后端 #14 的证据)。 */
function nodeBadFrames(): number {
  try {
    return (readFileSync(NODE_LOG, "utf8").match(/ERR_BAD_FRAME/g) ?? []).length;
  } catch {
    return 0;
  }
}

if (!mapped) {
  check("通过本地映射取到上游内容", false, "没有映射地址,跳过");
} else if (!stressArg) {
  const r = await hit(mapped);
  check("通过本地映射取到上游内容", r.ok, `${r.detail}(疑似节点隧道断开时见 batch3 #14)`);
} else {
  // 压测:每秒一次,反复建流。验收线 = 期间 0 失败、0 次节点断链。
  const deadline = Date.now() + stressSecs * 1000;
  let n = 0;
  let fails = 0;
  let firstFail = "";
  let firstFailAt = 0;
  const badBefore = nodeBadFrames();
  console.log(`  … 压测 ${stressSecs}s(每秒 1 次建流;节点断链计数基线 ${badBefore})`);
  while (Date.now() < deadline) {
    n++;
    const r = await hit(mapped);
    if (!r.ok) {
      fails++;
      console.log(`  ! 第 ${n} 次失败:${r.detail}`);
      if (!firstFail) {
        firstFailAt = Math.round((Date.now() - (deadline - stressSecs * 1000)) / 1000);
        firstFail = `${firstFailAt}s 起:${r.detail}`;
      }
    }
    await sleep(1000);
  }
  const badAfter = nodeBadFrames();
  check(`压测 ${stressSecs}s:全部请求成功(${n} 次)`, fails === 0, fails === 0 ? "" : `失败 ${fails} 次,首次 ${firstFail}`);
  check("压测期间节点隧道没有 ERR_BAD_FRAME", badAfter === badBefore, `新增 ${badAfter - badBefore} 次`);
}

child.kill("SIGTERM");
const [code2] = (await once(child, "exit")) as [number | null];
check("引擎收到 SIGTERM 后正常退出", code2 === 0 || code2 === null, `exit=${code2}`);
await svc.dispose();
upstream.close();

const failed = results.filter((r) => !r.ok).length;
console.log(`\n总计 ${results.length} 项,失败 ${failed} 项`);
process.exit(failed === 0 ? 0 : 1);
