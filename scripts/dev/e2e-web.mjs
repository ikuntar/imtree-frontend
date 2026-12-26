/**
 * e2e-web.mjs:两个真实浏览器上下文(两个用户)跑一遍聊天主路径。
 *
 * 前置(脚本不自己起服务,免得和日常联调抢端口):
 *   python3 scripts/dev/gateway.py start     # 本机 imtreed 8443/8444 + alice/bob
 *   npm run web:dev                          # Vite 5273(带 /v1 /ws 反代)
 *
 * 跑法:node scripts/dev/e2e-web.mjs
 * 覆盖:登录 → 收发(实时推送)→ 断网发送进队列(投递账本)→ 恢复后自动补发(待发→已发)
 *      → 冻结群管理禁用 → 断网批量补拉 → 刷新待发(outbox 落盘/不重复) → 上传中断重试
 *      → 管理台用户详情/审计动作筛选
 */
import { chromium } from "playwright";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * 用本机已缓存的 Chromium(Playwright 自带的版本号常与缓存的构建号不一致,
 * 直接指定可执行文件最省事;CHROME_PATH 可覆盖)。
 */
function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const root = join(homedir(), ".cache", "ms-playwright");
  if (!existsSync(root)) return undefined;
  const dirs = readdirSync(root).filter((d) => d.startsWith("chromium-")).sort().reverse();
  for (const d of dirs) {
    const bin = join(root, d, "chrome-linux64", "chrome");
    if (existsSync(bin)) return bin;
  }
  return undefined;
}

const APP = process.env.APP_URL ?? "http://127.0.0.1:5273/?server=dev";
const results = [];

function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
}

async function login(ctx, user, pass) {
  const page = await ctx.newPage();
  page.on("console", (m) => {
    const t = m.text();
    if (!t.includes("[vite]")) console.log(`    [${user}] console:`, t.slice(0, 160));
  });
  page.on("pageerror", (e) => console.log(`    [${user}] pageerror:`, e.message.slice(0, 160)));
  await page.goto(APP, { waitUntil: "domcontentloaded" });
  // 等 Svelte 挂载完(登录表单或主界面出现),否则 count() 会在挂载前返回 0 而跳过填写
  await page.locator(".login form, .shell, .login__card").first().waitFor({ timeout: 20000 });
  // 首帧可能是"连接中"的临时渲染:等状态稳定,否则填好值的表单会被下一次渲染替换掉
  await page.waitForTimeout(900);
  // 表单可能是"注册"模式(带邀请码),这里始终按"登录"模式填
  for (let attempt = 0; attempt < 2; attempt++) {
    const form = page.locator(".login form");
    if (await form.count()) {
      // 用 evaluate 填值 + requestSubmit:Playwright 的 click 偶发不触发 Svelte 的提交
      // (实测同一页面用 DOM 提交稳定成功)
      await page.evaluate(
        ({ user, pass }) => {
          const ins = [...document.querySelectorAll(".login input")];
          const set = (el, v) => {
            el.value = v;
            el.dispatchEvent(new Event("input", { bubbles: true }));
          };
          set(ins[0], "dev");
          set(ins[1], user);
          set(ins[2], pass);
          (document.querySelector(".login form")).requestSubmit();
        },
        { user, pass },
      );
    }
    try {
      await page.locator(".shell").waitFor({ timeout: 15000 });
      await page.waitForFunction(() => document.body.innerText.includes("在线"), null, { timeout: 20000 });
      return page;
    } catch (e) {
      if (attempt === 1) {
        await page.screenshot({ path: `workspace/e2e-login-fail-${user}.png` });
        console.log(
          "  form state:",
          await page.evaluate(() => ({
            disabled: (document.querySelector(".login form button[type=submit]"))?.disabled,
            err: document.querySelector(".login__err")?.textContent,
          })),
        );
        console.log("  login body:", (await page.locator("body").innerText()).slice(0, 200).replace(/\n/g, " | "));
        throw e;
      }
      await page.reload({ waitUntil: "domcontentloaded" });
    }
  }
  return page;
}

/** 打开与某人的会话(优先点列表里已有的,其次用"新建")。 */
async function openConvWith(page, peerName) {
  // 只认"会话名"这一列,不要整行文本匹配:群行里有消息预览,预览里出现 "bob" 会误点成群
  // (实测:附件消息发进群、对端在私聊里等,整条用例假红)
  const row = page
    .locator(".conv")
    .filter({ has: page.locator(".conv__name", { hasText: new RegExp(`^${peerName}(\\s|$)`) }) })
    .first();
  if (await row.count()) {
    await row.click();
    await page.locator(".composer textarea").waitFor({ timeout: 10000 });
    // 再核一次标题,确认打开的就是这个人的私聊
    const title = (await page.locator(".chat__name").first().innerText()).trim();
    if (!title.startsWith(peerName)) {
      throw new Error(`打开的不是与 ${peerName} 的会话,而是「${title}」`);
    }
    return;
  }
  await page.locator(".list-pane__new", { hasText: "新建" }).click();
  const input = page.locator("dialog input").first();
  await input.fill(peerName);
  await page.locator("dialog .person").first().waitFor({ timeout: 10000 });
  await page.locator("dialog .person").first().click();
  await page.locator("dialog[open]").waitFor({ state: "detached", timeout: 10000 }).catch(() => {});
}

async function send(page, text) {
  const box = page.locator(".composer textarea");
  await box.fill(text);
  await page.locator(".composer button[type=submit]").click();
}

const stamp = `e2e-${Date.now()}`;
const executablePath = findChrome();
const browser = await chromium.launch(executablePath ? { executablePath } : {});
try {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();

  const alice = await login(ctxA, "alice", "alicepw");
  check("alice 登录并上线", true);

  await openConvWith(alice, "bob");
  check("打开与 bob 的会话", await alice.locator(".composer textarea").isEnabled());

  const bob = await login(ctxB, "bob", "bobpw");
  await openConvWith(bob, "alice");
  check("bob 登录并打开同一会话", true);

  const m1 = `${stamp}-a2b`;
  await send(alice, m1);
  await alice.locator(".msg", { hasText: m1 }).first().waitFor({ timeout: 15000 });
  // 乐观消息先以"待发"出现,ACK 到达后变"已发":等它转态,不要立刻读
  let aState = "";
  try {
    await alice.waitForFunction(
      (text) => {
        const row = [...document.querySelectorAll(".msg")].find((el) => el.textContent?.includes(text));
        return row ? row.textContent?.includes("已发") : false;
      },
      m1,
      { timeout: 15000 },
    );
    aState = await alice.locator(".msg", { hasText: m1 }).first().innerText();
  } catch {
    aState = await alice.locator(".msg", { hasText: m1 }).first().innerText();
  }
  check("alice 发送后本地状态是已发", aState.includes("已发"), aState.replace(/\s+/g, " ").slice(0, 60));

  await bob.locator(".msg", { hasText: m1 }).first().waitFor({ timeout: 20000 });
  check("bob 实时收到(WS 推送)", true);

  // 会话列表搜索:过滤后只剩匹配项,清空后恢复
  const totalConvs = await alice.locator(".conv").count();
  await alice.locator('input[aria-label="搜索对话"]').fill(`${stamp}-a2b`);
  const filtered = await alice.locator(".conv").count();
  check("会话搜索可过滤", filtered >= 1 && filtered <= totalConvs, `${filtered}/${totalConvs}`);
  await alice.locator('input[aria-label="搜索对话"]').fill("");
  check("清空搜索后恢复全部", (await alice.locator(".conv").count()) === totalConvs);

  const m2 = `${stamp}-b2a`;
  await send(bob, m2);
  await alice.locator(".msg", { hasText: m2 }).first().waitFor({ timeout: 20000 });
  check("bob → alice 同样实时", true);

  // ---- M4 服务控制面:发口令出码 + 我的页(设备/授权) ----
  await alice.locator('.rail__item[aria-label="服务"]').click();
  await alice.locator(".svcs").waitFor({ timeout: 15000 });
  await alice.locator(".svcs__tabs button", { hasText: "本机设备" }).click();
  await alice.locator("button", { hasText: "发配对口令" }).first().click();
  await alice.locator("dialog[open] button", { hasText: "签发口令" }).click();
  let codeOk = true;
  let codeText = "";
  try {
    await alice.locator(".pair__code").waitFor({ timeout: 15000 });
    codeText = (await alice.locator(".pair__code").innerText()).trim();
  } catch {
    codeOk = false;
  }
  check("发配对口令:出码且分组显示", codeOk && /^[A-Z0-9]{2,8}( [A-Z0-9]{2,8})+$/.test(codeText), codeText.slice(0, 24));
  check("口令只显示一次(关掉即抹)", await alice.locator(".pair__note").innerText().then((t) => t.includes("只显示这一次")).catch(() => false));
  await alice.locator("dialog[open] button", { hasText: "关闭" }).click();
  check("关闭后内存里的口令被清掉", await alice.evaluate(() => window.__app?.pair === null));

  await alice.locator('.rail__item[aria-label="我的"]').click();
  await alice.locator(".acct").waitFor({ timeout: 15000 });
  check("我的页有设备/授权/改密/登出四块", (await alice.locator(".acct__block h2").allInnerTexts()).length >= 5);
  const curDevice = await alice.locator(".badge--own").first().innerText().catch(() => "");
  check("设备列表标出本机", curDevice === "本机", curDevice);

  await alice.locator('.rail__item[aria-label="对话"]').click();
  // 回到与 bob 的私聊(不能点"第一条":列表按最后消息排序,可能是群)
  await openConvWith(alice, "bob");
  await alice.waitForTimeout(600);

  // 附件:上传 → 消息里出现附件卡片 → 对端也看到同一条(云盘 M3)
  const fileName = `${stamp}-报价.txt`;
  await alice.locator(".composer input[type=file]").setInputFiles({
    name: fileName,
    mimeType: "text/plain",
    buffer: Buffer.from("hello attachment, this is a small file"),
  });
  let attOk = true;
  try {
    await alice.locator(".att__name", { hasText: fileName }).first().waitFor({ timeout: 30000 });
  } catch {
    attOk = false;
  }
  const attText = attOk ? await alice.locator(".att--file").first().innerText() : "";
  check("alice 上传后消息里出现附件卡片", attOk, attText.replace(/\s+/g, " ").slice(0, 48));

  let attBob = true;
  try {
    await bob.locator(".att__name", { hasText: fileName }).first().waitFor({ timeout: 30000 });
  } catch {
    attBob = false;
  }
  check("bob 收到同一条附件消息", attBob);

  // 会话文件抽屉:在线走服务端索引(覆盖本地尚未同步的历史由 smoke 另测)
  await alice.locator(".chat__head button", { hasText: "文件" }).click();
  await alice.locator(".cfiles").waitFor({ timeout: 15000 });
  await alice.waitForTimeout(900);
  const cfFooter = await alice.locator(".cfiles > p.acct__hint").last().innerText();
  const cfHit = await alice.locator(".cfiles__name", { hasText: fileName }).count();
  check("会话文件抽屉:服务端索引", /来自服务端索引/.test(cfFooter) && cfHit >= 1, cfFooter.replace(/\s+/g, " ").slice(0, 50));
  await alice.locator('.cfiles button[aria-label="关闭"]').click();

  // 断网:发送先进队列,账本出现;恢复后自动补发
  await ctxA.setOffline(true);
  const m3 = `${stamp}-queued`;
  await send(alice, m3);
  await alice.locator(".ledger").waitFor({ timeout: 15000 });
  const ledger = await alice.locator(".ledger").innerText();
  check("断网发送进入投递账本", /待发送/.test(ledger), ledger.replace(/\s+/g, " ").slice(0, 40));

  await ctxA.setOffline(false);
  await alice.waitForFunction(
    (text) => {
      const row = [...document.querySelectorAll(".msg")].find((el) => el.textContent?.includes(text));
      return row ? row.textContent?.includes("已发") : false;
    },
    m3,
    { timeout: 30000 },
  );
  check("恢复网络后自动补发为已发", true);
  await bob.locator(".msg", { hasText: m3 }).first().waitFor({ timeout: 20000 });
  check("补发的消息对端最终也收到", true);
  // ---- 桌面壳内界面契约(注入假 window.go,不需要 Windows) ----
  // 目的:壳里的"配对表单/起停/参数传递/错误显示"这些纯前端逻辑,能在浏览器里自动验;
  // 真正跑 exe 仍要在 Windows 上做(docs/DESKTOP-FIRST-RUN.md)。
  const ctxD = await browser.newContext();
  await ctxD.addInitScript(() => {
    const state = { running: false, cloud: "" };
    const calls = [];
    globalThis.__shellCalls = calls;
    globalThis.go = {
      main: {
        App: {
          // 壳里登录先起本地反代:这里返回页面自身 origin(Vite 会把 /v1、/ws 代理到后端),
          // 语义上等价于"反代已就绪",同时把入参记下来可断言。
          StartProxy: async (backend, caMode, caPath) => {
            calls.push({ fn: "StartProxy", backend, caMode, caPath });
            return location.origin;
          },
          DefaultCloud: async (host) => `${host}:8444`,
          EngineStatus: async () => ({ running: state.running, cloud: state.cloud, mappings: null, state: "online", lastErr: "" }),
          StartEngine: async (cloud, caMode, caPath, code, mappings) => {
            calls.push({ fn: "StartEngine", cloud, caMode, caPath, code, mappings });
            state.running = true;
            state.cloud = cloud;
            return { running: true, cloud, mappings, state: "connecting", lastErr: "" };
          },
          StopEngine: async () => {
            calls.push({ fn: "StopEngine" });
            state.running = false;
          },
          PickCAFile: async () => "/tmp/root_ca.crt",
          OpenLocalMapping: async (port) => calls.push({ fn: "OpenLocalMapping", port }),
        },
      },
    };
    globalThis.runtime = { EventsOn: () => () => {} };
  });
  const shellPage = await login(ctxD, "alice", "alicepw");
  await shellPage.locator('.rail__item[aria-label="服务"]').click();
  await shellPage.locator(".svcs__tabs button", { hasText: "本机设备" }).click();
  await shellPage.locator(".svcs .acct__block", { hasText: "本地转发引擎" }).waitFor({ timeout: 15000 });
  check("壳内:服务页出现「本地转发引擎」卡片", await shellPage.locator(".svcs h2", { hasText: "本地转发引擎" }).count() === 1);
  // 云端地址/手动配对口令收在「高级连接设置」折叠块里
  await shellPage.locator(".svcs details summary", { hasText: "高级连接设置" }).click();
  const cloudVal = await shellPage.locator('input[aria-label="云端地址"]').inputValue();
  check("壳内:云端地址默认 <host>:8444(帧口,不是节点 8445)", cloudVal.endsWith(":8444"), cloudVal);

  await shellPage.locator('input[aria-label="配对口令"]').fill("TESTCODE-1234");
  await shellPage.locator("button", { hasText: "手动启动" }).click();
  await shellPage.waitForTimeout(600);
  const startCall = await shellPage.evaluate(() => globalThis.__shellCalls.find((c) => c.fn === "StartEngine"));
  check("壳内:启动参数正确(cloud/caMode/code)", Boolean(startCall) && startCall.caMode === "public" && startCall.code === "TESTCODE-1234", JSON.stringify(startCall ?? {}));
  check("壳内:口令交给引擎后从输入框抹掉", (await shellPage.locator('input[aria-label="配对口令"]').count()) === 0 || (await shellPage.locator('input[aria-label="配对口令"]').inputValue()) === "");
  await shellPage.locator("button", { hasText: "停止引擎" }).waitFor({ timeout: 5000 });
  check("壳内:启动后进入运行态", true);

  await shellPage.locator("button", { hasText: "停止引擎" }).click();
  await shellPage.waitForTimeout(500);
  const stopCall = await shellPage.evaluate(() => globalThis.__shellCalls.some((c) => c.fn === "StopEngine"));
  check("壳内:停止调用到壳 API", stopCall);
  await ctxD.close();

  // ---- M5 管理台:管理员入口 + 用户列表 + 自身护栏 ----
  const ctxC = await browser.newContext();
  const adminPage = await login(ctxC, "admin", "adminpw");
  await adminPage.locator('.rail__item[aria-label="管理"]').waitFor({ timeout: 15000 });
  check("管理员登录后出现管理入口", true);

  await adminPage.locator('.rail__item[aria-label="管理"]').click();
  await adminPage.locator(".admin").waitFor({ timeout: 15000 });
  await adminPage.locator(".admin__tabs button", { hasText: "用户" }).click();
  await adminPage.locator(".admin .frow").first().waitFor({ timeout: 15000 });
  const userRows = await adminPage.locator(".admin .frow").allInnerTexts();
  check("管理台用户列表可用", userRows.length >= 2, `${userRows.length} 人`);

  const selfRow = adminPage.locator(".admin .frow", { hasText: "我" }).first();
  const selfButtons = await selfRow.locator("button").allInnerTexts();
  const disabled = await selfRow.locator("button:disabled").count();
  check("自己这一行的停用/降级被置灰", disabled >= 2, `禁用 ${disabled} / 共 ${selfButtons.length}`);

  // ---- T-A3 补齐:冻结群管理、离线批量补拉、刷新待发、上传重试 ----
  // 1) 管理员冻结一个群 → 群成员界面上输入框与群管理操作禁用
  const grpName = `${stamp}-frozen-grp`;
  await alice.locator('.rail__item[aria-label="对话"]').click();
  await alice.locator(".list-pane__new", { hasText: "新建" }).click();
  await alice.locator('dialog[open] button[role="tab"]', { hasText: "群" }).click();
  await alice.locator('dialog[open] input[placeholder="例如 机房值班"]').fill(grpName);
  await alice.locator('dialog[open] input[placeholder="输入用户名"]').fill("bob");
  await alice.locator("dialog[open] .person").first().waitFor({ timeout: 10000 });
  await alice.locator("dialog[open] .person").first().click();
  await alice.locator("dialog[open] button", { hasText: "建群" }).click();
  await alice.locator("dialog[open]").waitFor({ state: "detached", timeout: 10000 }).catch(() => {});
  await alice.locator(".chat__name", { hasText: grpName }).first().waitFor({ timeout: 15000 });
  check("冻结测试群已创建", true, grpName);

  await adminPage.locator(".admin__tabs button", { hasText: "会话" }).click();
  await adminPage.locator(".admin__bar .seg__i", { hasText: "群" }).click();
  const grpRow = adminPage.locator(".admin .frow", { hasText: grpName }).first();
  await grpRow.waitFor({ timeout: 15000 });
  await grpRow.locator("button", { hasText: "冻结" }).click();
  await grpRow.locator("button", { hasText: "确认?" }).click();
  await grpRow.locator(".badge", { hasText: "已冻结" }).waitFor({ timeout: 10000 });
  check("管理员冻结测试群", true);

  await alice.reload({ waitUntil: "domcontentloaded" });
  await alice.locator(".shell").waitFor({ timeout: 20000 });
  await alice.waitForFunction(() => document.body.innerText.includes("在线"), null, { timeout: 20000 });
  const frozenRow = alice
    .locator(".conv")
    .filter({ has: alice.locator(".conv__name", { hasText: grpName }) })
    .first();
  await frozenRow.waitFor({ timeout: 15000 });
  await frozenRow.click();
  await alice.locator(".composer textarea").waitFor({ timeout: 10000 });
  const freezeNotice = await alice.locator(".notice").first().innerText().catch(() => "");
  const composerDisabled = await alice.locator(".composer textarea").isDisabled();
  check(
    "冻结群:提示可见且输入框禁用",
    freezeNotice.includes("冻结") && composerDisabled,
    freezeNotice.replace(/\s+/g, " ").slice(0, 60),
  );
  await alice.locator(".chat__head button", { hasText: "群管理" }).click();
  await alice.locator("dialog[open]").waitFor({ timeout: 10000 });
  const renameDisabled = await alice.locator("dialog[open] button", { hasText: "保存群名" }).isDisabled();
  const kickCount = await alice.locator("dialog[open] button", { hasText: "移出" }).count();
  const kickDisabled = kickCount > 0 ? await alice.locator("dialog[open] button", { hasText: "移出" }).first().isDisabled() : false;
  check("冻结群:群管理保存群名/移出禁用", renameDisabled && kickDisabled, `保存=${renameDisabled} 移出=${kickCount} 条禁用=${kickDisabled}`);
  await alice.locator('dialog[open] button[aria-label="关闭"]').click();

  // 2) 断网期间对端连发 3 条 → 恢复后补拉恰得 3 条(无漏条无重复)
  await openConvWith(alice, "bob");
  await ctxA.setOffline(true);
  await alice.waitForFunction(() => !document.body.innerText.includes("在线"), null, { timeout: 15000 }).catch(() => {});
  const bulk = [1, 2, 3].map((i) => `${stamp}-bulk-${i}`);
  for (const text of bulk) await send(bob, text);
  for (const text of bulk) {
    await bob.waitForFunction(
      (t) => {
        const row = [...document.querySelectorAll(".msg")].find((el) => el.textContent?.includes(t));
        return row ? row.textContent?.includes("已发") : false;
      },
      text,
      { timeout: 20000 },
    );
  }
  await ctxA.setOffline(false);
  await alice.waitForFunction(() => document.body.innerText.includes("在线"), null, { timeout: 30000 });
  let bulkExact = true;
  let bulkDetail = "";
  for (const text of bulk) {
    await alice.locator(".msg", { hasText: text }).first().waitFor({ timeout: 30000 });
    const n = await alice.locator(".msg", { hasText: text }).count();
    if (n !== 1) {
      bulkExact = false;
      bulkDetail += `${text}=${n} `;
    }
  }
  check("断网期间 3 条:恢复后补拉恰得 3 条", bulkExact, bulkDetail);

  // 3) 刷新页面不丢待发队列:离线发送 → outbox 落盘 IndexedDB → 刷新(内存清空)→ 自动补发且不重复
  await openConvWith(alice, "bob");
  await ctxA.setOffline(true);
  await alice.waitForFunction(() => !document.body.innerText.includes("在线"), null, { timeout: 15000 }).catch(() => {});
  const reloadMsg = `${stamp}-reload-queued`;
  await send(alice, reloadMsg);
  await alice.locator(".ledger").waitFor({ timeout: 15000 });
  const persisted = await alice.evaluate(async (text) => {
    const dbs = await indexedDB.databases();
    const meta = dbs.find((d) => d.name && d.name.startsWith("imtree:"));
    if (!meta || !meta.name) return { db: "", hit: false, count: 0 };
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(meta.name);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const entries = await new Promise((resolve) => {
      const tx = db.transaction("kv", "readonly");
      const req = tx.objectStore("kv").get("outbox");
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => resolve([]);
    });
    db.close();
    return { db: meta.name, hit: entries.some((e) => e && e.body === text), count: entries.length };
  }, reloadMsg);
  check("待发消息已落盘 IndexedDB(outbox)", persisted.hit, `${persisted.db} 共 ${persisted.count} 条`);

  await ctxA.setOffline(false);
  // 先等旧页面重连成功（refresh 轮换落盘）再刷新：若在 refresh 提交途中 reload，
  // 一次性 refresh 的"结果未知不重放"保护会要求重新登录（BIZ-03 设计口径）。
  await alice.waitForFunction(() => window.__app?.connection === "online", null, { timeout: 20000 });
  await alice.reload({ waitUntil: "domcontentloaded" });
  await alice.locator(".shell").waitFor({ timeout: 20000 });
  await alice.waitForFunction(() => window.__app?.connection === "online", null, { timeout: 30000 });
  await alice.locator(".conv").first().waitFor({ timeout: 20000 });
  await openConvWith(alice, "bob");
  await alice.waitForFunction(
    (t) => {
      const row = [...document.querySelectorAll(".msg")].find((el) => el.textContent?.includes(t));
      return row ? row.textContent?.includes("已发") : false;
    },
    reloadMsg,
    { timeout: 30000 },
  );
  const afterReloadCount = await alice.locator(".msg", { hasText: reloadMsg }).count();
  await bob.locator(".msg", { hasText: reloadMsg }).first().waitFor({ timeout: 20000 });
  check("刷新后待发消息自动补发且不重复", afterReloadCount === 1, `alice=${afterReloadCount}`);

  // 4) 上传中途断网 → 失败提示且不卡死 → 解除拦截后重试成功
  await openConvWith(alice, "bob");
  const retryName = `${stamp}-retry.txt`;
  const abortGlob = "**/files/*/chunks/*";
  await alice.evaluate(() => {
    if (window.__app) window.__app.error = null;
  });
  await alice.route(abortGlob, (route) => route.abort());
  const retryBuffer = Buffer.from("retry me after abort");
  await alice.locator(".composer input[type=file]").setInputFiles({ name: retryName, mimeType: "text/plain", buffer: retryBuffer });
  let uploadFailed = true;
  try {
    await alice.waitForFunction(() => Boolean(window.__app?.error), null, { timeout: 40000 });
  } catch {
    uploadFailed = false;
  }
  const uploadingNull = await alice.evaluate(() => window.__app?.uploading === null);
  check("上传中断:出现失败提示且进度不卡死", uploadFailed && uploadingNull, `err=${uploadFailed} idle=${uploadingNull}`);
  await alice.unroute(abortGlob);
  await alice.locator(".composer input[type=file]").setInputFiles({ name: retryName, mimeType: "text/plain", buffer: retryBuffer });
  let retryAttached = true;
  try {
    await alice.locator(".att__name", { hasText: retryName }).first().waitFor({ timeout: 40000 });
  } catch {
    retryAttached = false;
  }
  check("解除拦截后重传成功(附件卡片出现)", retryAttached);
  let retryAtBob = true;
  try {
    await bob.locator(".att__name", { hasText: retryName }).first().waitFor({ timeout: 30000 });
  } catch {
    retryAtBob = false;
  }
  check("重试的附件对端收到", retryAtBob);

  // T-A5 新增管理台能力:用户详情弹窗 + 审计动作下拉
  await adminPage.locator(".admin__tabs button", { hasText: "用户" }).click();
  await adminPage.locator(".admin .frow").first().waitFor({ timeout: 15000 });
  await adminPage.locator(".admin .frow").first().locator("button", { hasText: "详情" }).click();
  await adminPage.locator("dialog[open]").waitFor({ timeout: 10000 });
  const detailText = await adminPage.locator("dialog[open]").innerText();
  check("管理台用户详情弹窗可打开", /会话数/.test(detailText) && /存储/.test(detailText), detailText.replace(/\s+/g, " ").slice(0, 60));
  await adminPage.locator('dialog[open] button[aria-label="关闭"]').click();
  // 服务页「本机设备」内嵌「本机资源」与我的页「我的节点」
  await alice.locator('.rail__item[aria-label="服务"]').click();
  await alice.locator(".svcs__tabs button", { hasText: "本机设备" }).click();
  await alice.locator(".svcs").getByText("本机资源节点", { exact: false }).first().waitFor({ timeout: 10000 });
  const localNodeText = await alice.locator(".svcs").innerText();
  check(
    "服务页「本机设备」含本机资源节点并提示浏览器限制",
    localNodeText.includes("我的自助节点") && localNodeText.includes("网页浏览器不能作为资源节点"),
  );
  await alice.locator('.rail__item[aria-label="我的"]').click();
  await alice.locator(".acct__block", { hasText: "我的节点" }).waitFor({ timeout: 10000 });
  check("我的页「我的节点」区块可见", true);

  // 管理台「审计」动作下拉包含节点自助注册相关动作
  await adminPage.locator(".admin__tabs button", { hasText: "审计" }).click();
  await adminPage.locator('.admin select[aria-label="按动作筛选审计记录"]').selectOption("login_fail");
  await adminPage.waitForTimeout(800);
  const auditFilterOk = await adminPage.evaluate(() => Boolean(window.__app?.adminAudit) && window.__app?.error === null);
  check("管理台审计动作下拉可查询", auditFilterOk);
  const auditOpts = await adminPage.locator('.admin select[aria-label="按动作筛选审计记录"] option').allInnerTexts();
  check(
    "管理台审计动作包含 node_enroll/node_renew/node_revoke",
    auditOpts.some((t) => t.includes("node_enroll")) &&
      auditOpts.some((t) => t.includes("node_renew")) &&
      auditOpts.some((t) => t.includes("node_revoke")),
  );

  // 管理台「节点」标签页
  await adminPage.locator(".admin__tabs button", { hasText: "节点" }).click();
  await adminPage.waitForTimeout(500);
  const nodesTabOk = await adminPage.locator(".admin .flist, .admin .admin__hint").first().isVisible();
  check("管理台「节点」页签可打开", nodesTabOk);

  // 管理台「邮件」标签页:读到配置 → 保存 log 通道(关邮箱验证码登录)热生效 → 测试发信 → 恢复启动配置
  await adminPage.locator(".admin__tabs button", { hasText: "邮件" }).click();
  await adminPage.locator(".acct__block", { hasText: "当前生效配置" }).waitFor({ timeout: 10000 });
  check("管理台邮件页签可打开并读到配置", (await adminPage.locator(".acct__block").count()) >= 2);
  const mailField = (label) => adminPage.locator(".acct__fields .field").filter({ hasText: label });
  await mailField("通道").locator("select").selectOption("log");
  await mailField("发件人 from").locator("input").fill("e2e@example.com");
  await adminPage.locator(".admin__check", { hasText: "允许邮箱验证码登录" }).locator("input").uncheck();
  await adminPage.getByRole("button", { name: "保存并热生效" }).click();
  await adminPage.waitForFunction(() => document.body.innerText.includes("邮件配置已保存"), null, { timeout: 10000 });
  const savedMail = await adminPage.evaluate(() => ({
    provider: window.__app?.adminMail?.provider,
    login: window.__app?.adminMail?.login_code_enabled,
    source: window.__app?.adminMail?.source,
  }));
  check("保存邮件配置热生效并回读状态", savedMail.provider === "log" && savedMail.login === false && savedMail.source === "db", JSON.stringify(savedMail));
  await adminPage.locator('input[aria-label="测试收件邮箱"]').fill("e2e@example.com");
  await adminPage.getByRole("button", { name: "发送测试邮件" }).click();
  await adminPage.waitForFunction(() => window.__app?.adminMailTest?.ok === true, null, { timeout: 10000 });
  check("测试发信返回成功诊断", true);
  await adminPage.getByRole("button", { name: "恢复启动配置" }).click();
  await adminPage.getByRole("button", { name: "确认恢复?" }).click();
  await adminPage.waitForFunction(() => document.body.innerText.includes("已删除动态配置"), null, { timeout: 10000 });
  const resetMail = await adminPage.evaluate(() => ({ enabled: window.__app?.adminMail?.enabled, source: window.__app?.adminMail?.source }));
  check("恢复启动配置后回落到未启用", resetMail.enabled === false && resetMail.source === "disabled", JSON.stringify(resetMail));

  await ctxC.close();
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n总计 ${results.length} 项,失败 ${failed.length} 项`);
process.exit(failed.length === 0 ? 0 : 1);
