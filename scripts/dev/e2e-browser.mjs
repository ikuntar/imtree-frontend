// 内置文件浏览器的浏览器端验收:假 window.go + 一个本地"聚合根"(实现 /__list 与写方法)。
// 不依赖 Windows、不依赖挂盘符(WebClient),跑在 dev 网关上。
import { chromium } from "playwright";
import { readdirSync } from "node:fs";
import { createServer } from "node:http";

const base = process.env.HOME;
const dir = readdirSync(`${base}/.cache/ms-playwright`).find((d) => d.startsWith("chromium-"));

// ---- 假聚合根:一个内存"共享目录" ----
const files = new Map([["hello.txt", "hi"], ["a/b.txt", "b"]]);
const root = createServer((req, res) => {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-methods", "GET,PUT,DELETE,MKCOL,MOVE,PROPFIND,OPTIONS");
  res.setHeader("access-control-allow-headers", "content-type,destination,overwrite,depth");
  if (req.method === "OPTIONS") return res.writeHead(204).end();
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/__list") {
    const raw = u.searchParams.get("p") || "/";
    const p = raw.replace(/^\/docs/, "").replace(/^\//, "").replace(/\/$/, "");
    const prefix = p ? p + "/" : "";
    const out = [];
    for (const [k, v] of files) {
      if (!k.startsWith(prefix)) continue;
      const rest = k.slice(prefix.length);
      if (rest.includes("/")) {
        const d = rest.split("/")[0] + "/";
        if (!out.find((x) => x.name === d)) out.push({ name: d.slice(0, -1), dir: true, size: 0, href: `/docs/${prefix}${d.slice(0, -1)}` });
      } else {
        out.push({ name: rest, dir: false, size: v.length, href: `/docs/${prefix}${rest}` });
      }
    }
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ entries: out }));
  }
  const key = decodeURIComponent(u.pathname.replace(/^\/docs/, "").replace(/^\//, ""));
  if (req.method === "MKCOL") {
    files.set(key.replace(/\/$/, "") + "/.keep", "");
    return res.writeHead(201).end();
  }
  if (req.method === "PUT") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      files.set(key, body);
      res.writeHead(201).end();
    });
    return;
  }
  if (req.method === "DELETE") {
    files.delete(key);
    return res.writeHead(204).end();
  }
  if (req.method === "MOVE") {
    const dest = decodeURIComponent(new URL(req.headers.destination, "http://x").pathname.replace(/^\/docs\/?/, ""));
    if (files.has(key)) files.set(dest, files.get(key));
    files.delete(key);
    return res.writeHead(201).end();
  }
  res.writeHead(404).end();
});
await new Promise((r) => root.listen(0, "127.0.0.1", r));
const mountUrl = `http://127.0.0.1:${root.address().port}`;

const browser = await chromium.launch({ executablePath: `${base}/.cache/ms-playwright/${dir}/chrome-linux64/chrome` });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await ctx.addInitScript((url) => {
  globalThis.go = {
    main: {
      App: {
        StartProxy: async () => location.origin,
        DefaultCloud: async (h) => `${h}:8444`,
        EngineStatus: async () => ({ running: false, cloud: "", mappings: {}, state: "offline", lastErr: "" }),
        MapService: async () => "127.0.0.1:1",
        StartMount: async () => url,
        MountDrive: async () => {},
        UnmountDrive: async () => {},
        WebClientReady: async () => false,
      },
    },
  };
  globalThis.runtime = { EventsOn: () => () => {} };
}, mountUrl);

const page = await ctx.newPage();
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  " + detail : ""}`);
};
page.on("pageerror", (e) => console.log("  pageerror:", e.message.slice(0, 160)));

await page.goto("http://127.0.0.1:5273/?server=dev", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(1200);
await page.evaluate(() => {
  const set = (el, v) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const ins = [...document.querySelectorAll(".login input")];
  set(ins[0], "dev");
  set(ins[1], "alice");
  set(ins[2], "alicepw");
  document.querySelector(".login form").requestSubmit();
});
await page.locator(".shell").waitFor({ timeout: 15000 });
await page.waitForTimeout(800);

// 注入一个共享目录 + 对应 share:<node>:<name> 独立目录服务(pkg/nodecore 新契约)
await page.evaluate(() => {
  const a = window.__app;
  a.shares = [{ id: "share:node-x:docs", nodeId: "node-x", node: "node-x", name: "docs", path: "/srv/docs", bindConv: "", online: true, reason: "owner", via: "" }];
  a.services = [{ serviceId: "share:node-x:docs", nodeId: "node-x", nodeOnline: true, name: "docs", proto: "tcp", directHint: "relay", lan: "", source: "owner", via: "" }];
});

await page.locator('.rail__item[aria-label="文件"]').click();
await page.waitForTimeout(500);
await page.locator("button", { hasText: "共享目录" }).first().click();
await page.locator(".fb").waitFor({ timeout: 10000 });
await page.waitForTimeout(600);

check("共享目录页签出现文件浏览器", (await page.locator(".fb").count()) === 1);
const names = await page.locator(".fb__name").allInnerTexts();
check("列出根目录内容", names.includes("hello.txt") && names.includes("a"), names.join(","));

// 进入子目录
await page.locator(".fb__row", { hasText: "a" }).first().dblclick();
await page.waitForTimeout(700);
check("双击进入子目录", (await page.locator(".fb__crumbs").innerText()).includes("a"));

// 新建文件夹(MKCOL)
await page.locator("button", { hasText: "新建文件夹" }).click();
await page.locator('.fb__new input').fill("newdir");
await page.locator('.fb__new button', { hasText: "创建" }).click();
await page.waitForTimeout(700);
check("新建文件夹落到上游", files.has("a/newdir/.keep"), [...files.keys()].join(","));

// 重命名(MOVE):把 b.txt 改名
const row = page.locator(".fb__row", { hasText: "b.txt" }).first();
await row.click();
await page.locator("button", { hasText: "重命名" }).click();
const input = page.locator(".fb__row input").first();
await input.fill("c.txt");
await input.press("Enter");
await page.waitForTimeout(800);
console.log("    files:", [...files.keys()].join(","));
check("重命名(MOVE)生效", files.has("a/c.txt") && !files.has("a/b.txt"), [...files.keys()].join(","));

// 删除:筛选框里按 Delete 不得删文件;按钮删除需二次确认
await page.locator(".fb__row", { hasText: "c.txt" }).first().click();
await page.locator(".fb__filter").focus();
await page.keyboard.press("Delete");
await page.waitForTimeout(500);
check("筛选框内按 Delete 不会删文件", files.has("a/c.txt"));
await page.locator("button", { hasText: /^删除$/ }).click();
await page.waitForTimeout(400);
check("点删除后需二次确认(文件仍在)", files.has("a/c.txt"));
await page.locator("button", { hasText: "确认删除" }).click();
await page.waitForTimeout(800);
check("确认删除(DELETE)生效", !files.has("a/c.txt"), [...files.keys()].join(","));

await page.screenshot({ path: "workspace/ui-filebrowser.png" });
const failed = results.filter((r) => !r.ok).length;
console.log(`\n总计 ${results.length} 项,失败 ${failed} 项`);
await browser.close();
root.close();
process.exit(failed ? 1 : 0);
