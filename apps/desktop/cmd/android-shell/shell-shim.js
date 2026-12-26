/**
 * shell-shim.js:Android 壳注入的 window.go 适配层。
 *
 * 网页只认识桌面壳的 Wails API(window.go.main.App.*)。Android 上这些能力由本机
 * Go 进程提供(同一 origin 的 /__shell/*),所以这里把每个方法映射成一次 POST。
 * 页面在构建时由 scripts/android-build.sh 注入本文件(见 index.html 的 <script>)。
 */
(function () {
  "use strict";

  const SHELL = "/__shell/";
  const nativeBridge = window.__imtreeBridge;
  // token 每次调用现取：Android 壳进程重启会换 token（ShellProcess.ensureStarted 重新生成），
  // 加载时固化会让页面后续所有 /__shell 调用 401。
  const nativeToken =
    nativeBridge && typeof nativeBridge.token === "function"
      ? () => {
          try {
            return String(nativeBridge.token() || "");
          } catch {
            return "";
          }
        }
      : null;
  const shellToken = () => (nativeToken ? nativeToken() : "");
  // 必须在 delete window.__imtreeBridge 之前提取原生通知与 SAF 目录选择函数。
  const nativeNotify =
    nativeBridge && typeof nativeBridge.notifyMessage === "function"
      ? (convId, title, body) => nativeBridge.notifyMessage(String(convId || ""), String(title || ""), String(body || ""))
      : null;
  const nativePickDir =
    nativeBridge && typeof nativeBridge.pickDirectory === "function"
      ? (reqId) => nativeBridge.pickDirectory(String(reqId))
      : null;
  const pendingNative = new Map();
  let nativeSeq = 0;
  window.__imtreeNativeResolve = function (reqId, value) {
    const entry = pendingNative.get(reqId);
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingNative.delete(reqId);
    entry.resolve(typeof value === "string" ? value : "");
  };
  // 下载落盘桥:只暴露保存方法,不把 token() 留在全局。
  if (nativeBridge && typeof nativeBridge.saveStart === "function") {
    window.__imtreeSave = {
      saveStart: (name, mime) => nativeBridge.saveStart(name, mime),
      saveChunk: (id, b64) => nativeBridge.saveChunk(id, b64),
      saveFinish: (id) => nativeBridge.saveFinish(id),
      saveAbort: (id) => nativeBridge.saveAbort(id),
    };
  }
  try {
    delete window.__imtreeBridge;
  } catch {
    /* ignore */
  }

  async function call(name, args) {
    let res;
    try {
      res = await fetch(SHELL + name, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Imtree-Shell": "1",
          "X-Imtree-Shell-Token": shellToken(),
        },
        body: JSON.stringify(args || {}),
      });
    } catch (e) {
      throw new Error("本机壳没有响应(" + (e && e.message ? e.message : e) + ")");
    }
    let body;
    try {
      body = await res.json();
    } catch (e) {
      throw new Error("本机壳返回了非 JSON(HTTP " + res.status + ")");
    }
    if (!body.ok) throw new Error(body.error || "壳调用失败:" + name);
    return body.value;
  }

  // 供界面判断"这是 Android 原生壳"(证书默认值等平台差异)。
  window.__imtreeAndroid = true;

  window.go = {
    main: {
      App: {
        StartProxy: (backend, caMode, caPath) => call("StartProxy", { backend, caMode, caPath }),
        PickCAFile: () => call("PickCAFile", {}),
        DefaultCloud: (host) => call("DefaultCloud", { host }),
        EngineStatus: () => call("EngineStatus", {}),
        StartEngine: (cloud, caMode, caPath, code, mappings) =>
          call("StartEngine", { cloud, caMode, caPath, code, mappings }),
        MapService: (serviceId, port, lan) => call("MapService", { serviceId, port, lan: !!lan }),
        UnmapService: (serviceId) => call("UnmapService", { serviceId }),
        StopEngine: () => call("StopEngine", {}),
        LogoutCleanup: () => call("LogoutCleanup", {}),
        // 本机嵌入式资源节点（pkg/nodecore）
        DefaultNodeCloud: (host) => call("DefaultNodeCloud", { host }),
        NodeStatus: () => call("NodeStatus", {}),
        NodePrepareCSR: (wantLan) => call("NodePrepareCSR", { wantLan: !!wantLan }),
        NodeCompleteEnroll: (result, cloudAddr) => call("NodeCompleteEnroll", { result, cloudAddr }),
        NodeCompleteRenew: (result) => call("NodeCompleteRenew", { result }),
        NodeSaveConfig: (cfg) => call("NodeSaveConfig", cfg),
        NodeStart: (cloudAddr) => call("NodeStart", { cloudAddr }),
        NodeStop: () => call("NodeStop", {}),
        NodeReset: () => call("NodeReset", {}),
        PickDirectory: () => {
          if (nativePickDir) {
            const reqId = "dir-" + (++nativeSeq) + "-" + Date.now();
            return new Promise((resolve) => {
              const timer = setTimeout(() => {
                pendingNative.delete(reqId);
                resolve("");
              }, 120000);
              pendingNative.set(reqId, { resolve, timer });
              try {
                nativePickDir(reqId);
              } catch {
                clearTimeout(timer);
                pendingNative.delete(reqId);
                resolve("");
              }
            });
          }
          return call("PickDirectory", {});
        },
        Notify: (title, body, convId) => {
          if (nativeNotify) {
            try {
              nativeNotify(convId || "", title || "", body || "");
            } catch {
              /* ignore */
            }
          }
          return Promise.resolve();
        },
        // 仅转发模式（imtree://share 深链）：状态/停止由本机壳的临时转发控制面提供。
        ForwardStatus: () => call("ForwardStatus", {}),
        ForwardStop: () => call("ForwardStop", {}),
        // 映射端口在本机回环:交给 Kotlin 用系统浏览器打开(自定义 scheme 在 WebViewClient 里拦截)。
        OpenLocalMapping: (port) => {
          window.location.href = "imtree-open://mapping?port=" + encodeURIComponent(String(port));
          return Promise.resolve();
        },
      },
    },
  };

  // 桌面壳用 wails 的 runtime.EventsOn 订阅引擎事件;Android 上界面轮询 EngineStatus 就够。
  if (!window.runtime) {
    window.runtime = {
      EventsOn: function () {
        return function () {};
      },
    };
  }
})();
