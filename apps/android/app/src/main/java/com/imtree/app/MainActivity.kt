package com.imtree.app

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.provider.Settings
import android.text.TextUtils
import android.util.Base64
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/**
 * 唯一界面:WebView 载入本机 Go 壳提供的同一份 Web 界面(http://127.0.0.1:47821;
 * 固定端口 → 每次启动 origin 不变,localStorage/IndexedDB 里的登录态才能续上)。
 *
 * 为什么不是 file:///android_asset 或 WebViewAssetLoader:
 *  - 界面需要 IndexedDB / WebCrypto / Web Locks(消息缓存、上传、单标签页锁),file:// 下不可用;
 *  - 后端自签 CA 无法让 WebView 信任,反代必须由 Go 做(与桌面壳同一套信任);
 *  - 页面与接口同源后,CORS / 证书 / 混合内容问题一起消失。
 */
class MainActivity : Activity() {
    private lateinit var web: WebView
    @Volatile private var shellUri: Uri? = null
    /** 首屏加载后清掉启动占位页的历史，避免系统返回键退回黑屏。 */
    @Volatile private var shellHistoryCleared = false
    /** 网页上传:WebView 把系统选择器的结果回填到这里(同一时刻只有一个在等)。 */
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    /** SAF 目录选择请求 ID（回调时经 window.__imtreeNativeResolve 传回 JS）。 */
    @Volatile private var pendingDirReqId: String? = null
    /** 已选目录的 POSIX 路径：等「所有文件访问权限」授权返回后再核对。 */
    @Volatile private var pendingDirPosix: String? = null
    @Volatile private var awaitingAllFilesGrant = false
    /** 等待运行时 CAMERA 授权的 WebView 权限请求。 */
    @Volatile private var pendingCameraPermission: PermissionRequest? = null
    /** 等待网页加载完成后派发的事件队列（通知点击会话 ID / 扫码深链）。 */
    @Volatile private var pendingOpenConvId: String? = null
    @Volatile private var pendingQrLink: String? = null
    @Volatile private var pageLoaded = false
    /** 仅转发模式:由 imtree://share 深链经用户确认后进入;不加载聊天/文件/管理台。 */
    @Volatile private var forwardMode = false
    @Volatile private var normalUiLoaded = false
    @Volatile private var launchedForForwardOnly = false
    @Volatile private var portConflictAcked = false
    @Volatile private var bridgeAdded = false
    private var shellBridge: ShellBridge? = null

    private class ShellBridge(
        private val ctx: Context,
        private val onPickDirectory: (String) -> Unit,
    ) {
        @JavascriptInterface
        fun token(): String = ShellProcess.currentToken()

        @JavascriptInterface
        fun notifyMessage(convId: String, title: String, body: String) {
            try {
                MessageNotifier.notify(ctx, convId, title, body)
            } catch (e: Exception) {
                Log.w("imtree-shell", "notifyMessage 失败: ${e.message}")
            }
        }

        @JavascriptInterface
        fun pickDirectory(reqId: String) {
            onPickDirectory(reqId)
        }

        // ---- WebView 下载落盘桥 -------------------------------------------------
        // 网页下载是 Blob URL(<a download>),WebView 没有 DownloadListener 时不会落盘。
        // JS 分片传 base64,这里流式写入 MediaStore(API 29+)或应用外部 Downloads 目录。
        private data class SaveSession(
            val out: OutputStream,
            val uri: Uri?,
            val file: File?,
            val label: String,
            var writtenBytes: Long = 0L,
            @Volatile var lastActiveAt: Long = System.currentTimeMillis(),
        )
        private val saves = ConcurrentHashMap<String, SaveSession>()
        private val reaper: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r ->
            Thread(r, "imtree-save-reaper").apply { isDaemon = true }
        }.also { exec ->
            exec.scheduleAtFixedRate({ reapStaleSaves() }, 30, 30, TimeUnit.SECONDS)
        }

        private fun reapStaleSaves() {
            val now = System.currentTimeMillis()
            for ((id, s) in saves.entries) {
                if (now - s.lastActiveAt > IDLE_TIMEOUT_MS) {
                    Log.w("imtree-shell", "回收超时下载会话: $id")
                    saveAbort(id)
                }
            }
        }

        fun abortAllSaves() {
            for (id in saves.keys.toList()) {
                saveAbort(id)
            }
        }

        fun shutdown() {
            abortAllSaves()
            reaper.shutdownNow()
        }

        @JavascriptInterface
        fun saveStart(name: String, mime: String): String {
            reapStaleSaves()
            if (saves.size >= MAX_CONCURRENT_SAVES) {
                Log.w("imtree-shell", "并发下载会话达到上限($MAX_CONCURRENT_SAVES)")
                return ""
            }
            val safe = safeName(name)
            val id = UUID.randomUUID().toString()
            return try {
                if (Build.VERSION.SDK_INT >= 29) {
                    val values = ContentValues().apply {
                        put(MediaStore.Downloads.DISPLAY_NAME, safe)
                        put(MediaStore.Downloads.MIME_TYPE, mime)
                        put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/imtree")
                        put(MediaStore.Downloads.IS_PENDING, 1)
                    }
                    val uri = ctx.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: return ""
                    val out = ctx.contentResolver.openOutputStream(uri) ?: run {
                        ctx.contentResolver.delete(uri, null, null)
                        return ""
                    }
                    saves[id] = SaveSession(out, uri, null, "下载/imtree/$safe")
                } else {
                    val dir = File(ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: ctx.filesDir, "imtree")
                    dir.mkdirs()
                    val f = File(dir, safe)
                    saves[id] = SaveSession(FileOutputStream(f), null, f, f.absolutePath)
                }
                id
            } catch (e: Exception) {
                Log.e("imtree-shell", "saveStart 失败: ${e.message}")
                ""
            }
        }

        @JavascriptInterface
        fun saveChunk(id: String, base64: String): Boolean {
            val s = saves[id] ?: return false
            return try {
                val bytes = Base64.decode(base64, Base64.DEFAULT)
                synchronized(s) {
                    if (s.writtenBytes + bytes.size > MAX_FILE_BYTES) {
                        Log.w("imtree-shell", "下载文件超过上限($MAX_FILE_BYTES), 中止 $id")
                        saveAbort(id)
                        return false
                    }
                    s.out.write(bytes)
                    s.writtenBytes += bytes.size
                    s.lastActiveAt = System.currentTimeMillis()
                }
                true
            } catch (e: Exception) {
                Log.e("imtree-shell", "saveChunk 失败: ${e.message}")
                false
            }
        }

        @JavascriptInterface
        fun saveFinish(id: String): String {
            val s = saves.remove(id) ?: return ""
            return try {
                synchronized(s) {
                    s.out.flush()
                    s.out.close()
                }
                if (s.uri != null) {
                    val values = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
                    ctx.contentResolver.update(s.uri, values, null, null)
                }
                s.label
            } catch (e: Exception) {
                Log.e("imtree-shell", "saveFinish 失败: ${e.message}")
                if (s.uri != null) ctx.contentResolver.delete(s.uri, null, null) else s.file?.delete()
                ""
            }
        }

        @JavascriptInterface
        fun saveAbort(id: String) {
            val s = saves.remove(id) ?: return
            try {
                synchronized(s) { s.out.close() }
            } catch (_: Exception) {
            }
            if (s.uri != null) ctx.contentResolver.delete(s.uri, null, null) else s.file?.delete()
        }

        private fun safeName(name: String): String {
            val base = File(name).name
            val clean = base.replace(Regex("[\\/:*?\"<>|\\x00-\\x1f]"), "_").trim()
            return if (clean.isBlank() || clean == "." || clean == "..") "file" else clean.take(120)
        }

        companion object {
            private const val MAX_CONCURRENT_SAVES = 4
            private const val MAX_FILE_BYTES = 100L * 1024 * 1024
            private const val IDLE_TIMEOUT_MS = 60_000L
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState != null) {
            pendingDirReqId = savedInstanceState.getString(KEY_PENDING_DIR_REQ)
            pendingDirPosix = savedInstanceState.getString(KEY_PENDING_DIR_POSIX)
            awaitingAllFilesGrant = savedInstanceState.getBoolean(KEY_AWAITING_ALL_FILES, false)
        }
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
        // Android 13+ 前台服务通知需要运行时权限;不请求的话通知栏不显示。
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_NOTIFICATIONS)
        }

        // 先起前台服务(它负责拉起本机壳),再拿地址载入界面。
        MessageNotifier.ensureChannel(this)
        handleIncomingMetaIntent(intent)
        val initialShare = parseShareIntent(intent)
        if (initialShare != null) {
            // 立刻清除 Intent 中的敏感 ticket，避免留在系统任务历史/dumpsys 中
            setIntent(Intent(Intent.ACTION_MAIN))
            launchedForForwardOnly = true
        }
        startForegroundService(Intent(this, EngineService::class.java))

        web = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#141414"))
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.allowFileAccess = false
            settings.mediaPlaybackRequiresUserGesture = false
            settings.textZoom = 100
            // 网页里的上传按钮(<input type=file>):WebView 默认什么都不做,
            // 必须自己拉起系统文件选择器(SAF),否则「发送文件」在 Android 上点了没反应。
            webChromeClient = object : WebChromeClient() {
                override fun onPermissionRequest(request: PermissionRequest) {
                    val base = shellUri
                    val reqOrigin = request.origin
                    val sameOrigin = base != null &&
                        reqOrigin != null &&
                        reqOrigin.scheme == base.scheme &&
                        reqOrigin.host == base.host &&
                        reqOrigin.port == base.port
                    val wantsVideo = request.resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)
                    if (sameOrigin && wantsVideo) {
                        runOnUiThread {
                            if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                                request.grant(arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE))
                            } else {
                                pendingCameraPermission?.deny()
                                pendingCameraPermission = request
                                requestPermissions(arrayOf(Manifest.permission.CAMERA), REQ_CAMERA)
                            }
                        }
                    } else {
                        request.deny()
                    }
                }

                override fun onShowFileChooser(
                    view: WebView,
                    callback: ValueCallback<Array<Uri>>,
                    params: FileChooserParams,
                ): Boolean {
                    // 上一次没回结果(用户按返回键)时先取消,否则旧回调永远挂着
                    filePathCallback?.onReceiveValue(null)
                    filePathCallback = callback

                    val mimes = params.acceptTypes
                        .map { it.trim() }
                        .filter { isMimeType(it) }
                        .toTypedArray()
                    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "*/*"
                        if (mimes.isNotEmpty()) putExtra(Intent.EXTRA_MIME_TYPES, mimes)
                        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
                    }
                    return try {
                        startActivityForResult(Intent.createChooser(intent, "选择文件"), REQ_FILE_CHOOSER)
                        true
                    } catch (e: Exception) {
                        Log.e("imtree-shell", "拉起文件选择器失败: ${e.message}")
                        filePathCallback = null
                        callback.onReceiveValue(null)
                        Toast.makeText(this@MainActivity, "没有可用的文件选择器", Toast.LENGTH_SHORT).show()
                        false
                    }
                }
            }
            webViewClient = object : WebViewClient() {
                // 启动时先 loadData 显示“正在启动本机壳…”，再 loadUrl 真正的界面。
                // 这两步会留下一页历史：按系统返回键时 WebView 会退回启动占位页，
                // 也就是用户看到的黑屏。首屏加载完成后清掉历史，让返回到根页时退出 Activity。
                override fun onPageFinished(view: WebView, url: String) {
                    val base = shellUri
                    if (!shellHistoryCleared && base != null &&
                        url.startsWith("${base.scheme}://${base.host}:${base.port}")
                    ) {
                        shellHistoryCleared = true
                        view.clearHistory()
                    }
                    if (base != null && url.startsWith("${base.scheme}://${base.host}:${base.port}")) {
                        pageLoaded = true
                        flushPendingEvents()
                    }
                }

                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    val url = request.url
                    // 映射端口交给系统浏览器打开(和桌面壳「打开本地映射」一致):
                    // 自定义 scheme 由壳的 OpenLocalMapping 触发，打开前必须校验端口属于活跃映射。
                    if (url.scheme == "imtree-open" && url.host == "mapping") {
                        val port = url.getQueryParameter("port")?.toIntOrNull()
                        val baseUrl = shellUri?.toString()
                        val tok = ShellProcess.currentToken()
                        if (port != null && port in 1..65535 && !baseUrl.isNullOrEmpty() && tok.isNotEmpty()) {
                            Thread {
                                val allowed = try {
                                    val resp = shellPost(baseUrl, tok, "/__shell/CheckMappingPort", "{\"port\":$port}")
                                    JSONObject(resp).optJSONObject("value")?.optBoolean("allowed", false) == true
                                } catch (_: Exception) {
                                    false
                                }
                                if (allowed) {
                                    runOnUiThread {
                                        try {
                                            startActivity(
                                                Intent(Intent.ACTION_VIEW, Uri.parse("http://127.0.0.1:$port/"))
                                                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                            )
                                        } catch (e: Exception) {
                                            Toast.makeText(this@MainActivity, "没有可打开这个地址的浏览器", Toast.LENGTH_SHORT).show()
                                        }
                                    }
                                } else {
                                    Log.w("imtree-shell", "忽略未映射端口的 imtree-open 请求: port=$port")
                                }
                            }.apply { isDaemon = true }.start()
                        }
                        return true
                    }
                    val su = shellUri
                    if (url.scheme == "http" || url.scheme == "https") {
                        if (su != null && url.scheme == su.scheme && url.host == su.host && url.port == su.port) {
                            return false
                        }
                        try {
                            startActivity(
                                Intent(Intent.ACTION_VIEW, url).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                            )
                        } catch (_: Exception) {
                            Toast.makeText(this@MainActivity, "没有可打开这个地址的浏览器", Toast.LENGTH_SHORT).show()
                        }
                        return true
                    }
                    return true
                }
            }
            loadData(
                "<html><body style='margin:0;background:#141414;color:#8a8a8a;" +
                    "font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh'>" +
                    (if (forwardMode) "正在准备临时转发…" else "正在启动本机壳…") + "</body></html>",
                "text/html", "utf-8",
            )
        }
        setContentView(web)

        if (initialShare != null) {
            promptForwardShare(initialShare, coldStart = true)
        } else {
            Thread { startShell(null) }.apply { isDaemon = true }.start()
        }
    }

    override fun onResume() {
        super.onResume()
        if (!awaitingAllFilesGrant) return
        awaitingAllFilesGrant = false
        val reqId = pendingDirReqId ?: return
        val posix = pendingDirPosix
        pendingDirReqId = null
        pendingDirPosix = null
        val usable =
            Build.VERSION.SDK_INT >= 30 &&
                Environment.isExternalStorageManager() &&
                !posix.isNullOrEmpty() &&
                File(posix).canRead()
        if (usable) {
            resolveNative(reqId, posix!!)
        } else {
            Toast.makeText(this, "未获得「所有文件访问权限」，已回退到应用共享目录", Toast.LENGTH_SHORT).show()
            resolveNative(reqId, appShareFallbackDir())
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIncomingMetaIntent(intent)
        flushPendingEvents()
        val share = parseShareIntent(intent) ?: return
        setIntent(Intent(Intent.ACTION_MAIN))
        promptForwardShare(share, coldStart = false)
    }

    private fun handleIncomingMetaIntent(intent: Intent?) {
        if (intent == null) return
        val convId = intent.getStringExtra(MessageNotifier.EXTRA_CONV_ID)?.trim().orEmpty()
        if (convId.isNotEmpty()) {
            pendingOpenConvId = convId
        }
        val data = intent.data
        if (data != null && "imtree".equals(data.scheme, ignoreCase = true) && "qr".equals(data.host, ignoreCase = true)) {
            pendingQrLink = data.toString()
        }
    }

    private fun flushPendingEvents() {
        if (!pageLoaded || !this::web.isInitialized) return
        val convId = pendingOpenConvId
        if (!convId.isNullOrEmpty()) {
            pendingOpenConvId = null
            val safe = JSONObject.quote(convId)
            runOnUiThread {
                web.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('imtree:open-conv',{detail:$safe}));",
                    null,
                )
            }
        }
        val qr = pendingQrLink
        if (!qr.isNullOrEmpty()) {
            pendingQrLink = null
            val safe = JSONObject.quote(qr)
            runOnUiThread {
                web.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('imtree:qr-link',{detail:$safe}));",
                    null,
                )
            }
        }
    }

    private fun launchDirectoryPicker(reqId: String) {
        runOnUiThread {
            pendingDirReqId = reqId
            pendingDirPosix = null
            awaitingAllFilesGrant = false
            try {
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                startActivityForResult(intent, REQ_DIR_PICKER)
            } catch (e: Exception) {
                Log.e("imtree-shell", "拉起目录选择器失败: ${e.message}")
                resolveNative(reqId, "")
            }
        }
    }

    private fun resolveNative(reqId: String, value: String) {
        val safeId = JSONObject.quote(reqId)
        val safeVal = JSONObject.quote(value)
        runOnUiThread {
            if (this::web.isInitialized) {
                web.evaluateJavascript(
                    "window.__imtreeNativeResolve && window.__imtreeNativeResolve($safeId, $safeVal);",
                    null,
                )
            }
        }
    }

    private fun treeUriToPosixPath(uri: Uri): String {
        return try {
            val docId = DocumentsContract.getTreeDocumentId(uri) ?: return ""
            val parts = docId.split(":", limit = 2)
            if (parts[0].equals("primary", ignoreCase = true)) {
                val rel = parts.getOrNull(1)?.trimStart('/').orEmpty()
                if (rel.isEmpty()) "/storage/emulated/0" else "/storage/emulated/0/$rel"
            } else {
                ""
            }
        } catch (_: Exception) {
            ""
        }
    }

    private fun appShareFallbackDir(): String {
        val dir = File(getExternalFilesDir(null) ?: filesDir, "shares")
        dir.mkdirs()
        return dir.absolutePath
    }

    /** 收到 imtree://share 深链后先弹确认框，用户明确确认前绝不兑换 ticket 也不动主引擎。 */
    private fun promptForwardShare(share: Pair<String, String>, coldStart: Boolean) {
        val server = share.first
        if (!BuildConfig.DEBUG && !server.startsWith("https://", ignoreCase = true)) {
            Toast.makeText(this, "已拒绝非 HTTPS 临时转发链接", Toast.LENGTH_LONG).show()
            if (coldStart && !normalUiLoaded) {
                launchedForForwardOnly = false
                Thread { startShell(null) }.apply { isDaemon = true }.start()
            }
            return
        }
        runOnUiThread {
            if (isFinishing || isDestroyed) return@runOnUiThread
            AlertDialog.Builder(this)
                .setTitle("确认开启临时转发？")
                .setMessage(
                    "外部链接请求开启临时服务转发：\n\n服务器：$server\n\n" +
                        "仅在你信任分享来源时允许。确认前不会影响当前账号与本机引擎。"
                )
                .setPositiveButton("允许转发") { _, _ ->
                    forwardMode = true
                    shellHistoryCleared = false
                    web.loadData(
                        "<html><body style='margin:0;background:#141414;color:#8a8a8a;" +
                            "font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh'>正在准备临时转发…</body></html>",
                        "text/html", "utf-8",
                    )
                    Thread { startShell(share) }.apply { isDaemon = true }.start()
                }
                .setNegativeButton("取消") { _, _ ->
                    if (coldStart && !normalUiLoaded) {
                        launchedForForwardOnly = false
                        Thread { startShell(null) }.apply { isDaemon = true }.start()
                    }
                }
                .setOnCancelListener {
                    if (coldStart && !normalUiLoaded) {
                        launchedForForwardOnly = false
                        Thread { startShell(null) }.apply { isDaemon = true }.start()
                    }
                }
                .show()
        }
    }

    /** 深链只接受 imtree://share?server=&ticket=（ticket 只在 fragment/query，不进日志）。 */
    private fun parseShareIntent(intent: Intent?): Pair<String, String>? {
        val data = intent?.data ?: return null
        if (!"imtree".equals(data.scheme, ignoreCase = true) || !"share".equals(data.host, ignoreCase = true)) {
            return null
        }
        val server = data.getQueryParameter("server")?.trim().orEmpty()
        val ticket = data.getQueryParameter("ticket")?.trim().orEmpty()
        if (server.isEmpty() || ticket.isEmpty() || ticket.length > 512) return null
        return server to ticket
    }

    /** 起壳（或复用已有进程）并载入：有临时分享则先 ForwardRedeem，再进 ?forward=1。 */
    private fun startShell(share: Pair<String, String>?) {
        try {
            val url = ShellProcess.ensureStarted(this)
            val tok = ShellProcess.currentToken()
            shellUri = Uri.parse(url)
            Log.i("imtree-shell", "界面地址: $url")
            if (share == null) {
                shellHistoryCleared = false
                runOnUiThread {
                    val loadNormal = {
                        installBridge()
                        normalUiLoaded = true
                        web.loadUrl(url)
                    }
                    if (ShellProcess.portConflict && !portConflictAcked) {
                        AlertDialog.Builder(this)
                            .setTitle("本机固定端口 47821 已被占用")
                            .setMessage(
                                "另一个进程正在占用 127.0.0.1:47821，当前已回退到临时端口 ($url)。\n\n" +
                                    "继续使用临时端口会导致本次 WebView 隔离在新的 origin 下，暂时看不到原有本地登录态与缓存。建议退出并关闭冲突进程后重试。"
                            )
                            .setCancelable(false)
                            .setPositiveButton("仍以临时端口继续") { _, _ ->
                                portConflictAcked = true
                                loadNormal()
                            }
                            .setNegativeButton("退出重试") { _, _ ->
                                ShellProcess.stop()
                                stopService(Intent(applicationContext, EngineService::class.java))
                                finish()
                            }
                            .show()
                    } else {
                        loadNormal()
                    }
                }
                return
            }
            val body = JSONObject().put("server", share.first).put("ticket", share.second).toString()
            val err = try {
                shellPost(url, tok, "/__shell/ForwardRedeem", body)
                null
            } catch (e: Exception) {
                e.message ?: "兑换临时分享失败"
            }
            runOnUiThread {
                installBridge()
                shellHistoryCleared = false
                if (err == null) {
                    web.loadUrl("$url/?forward=1")
                } else {
                    Log.w("imtree-shell", "临时兑换失败: $err")
                    web.loadUrl("$url/?forward=1&error=" + URLEncoder.encode(err, "UTF-8"))
                }
            }
        } catch (e: Exception) {
            Log.e("imtree-shell", "启动失败: ${e.message}")
            val safeMsg = TextUtils.htmlEncode(e.message ?: "未知错误")
            runOnUiThread {
                Toast.makeText(this, e.message ?: "本机壳启动失败", Toast.LENGTH_LONG).show()
                web.loadData(
                    "<html><body style='margin:24px;background:#141414;color:#e88;" +
                        "font-family:sans-serif'>本机壳启动失败<br><br>$safeMsg</body></html>",
                    "text/html", "utf-8",
                )
            }
        }
    }

    private fun installBridge() {
        if (bridgeAdded) return
        val b = ShellBridge(applicationContext) { reqId -> launchDirectoryPicker(reqId) }
        shellBridge = b
        web.addJavascriptInterface(b, "__imtreeBridge")
        bridgeAdded = true
    }

    /** 调本机壳控制面（localhost，带 X-Imtree-Shell / token；错误抛出 JSON error）。 */
    private fun shellPost(base: String, token: String, path: String, body: String): String {
        val conn = URL(base.trimEnd('/') + path).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "POST"
            conn.connectTimeout = 5000
            conn.readTimeout = 20000
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.setRequestProperty("X-Imtree-Shell", "1")
            conn.setRequestProperty("X-Imtree-Shell-Token", token)
            conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader()?.use { it.readText() }.orEmpty()
            if (code !in 200..299) throw RuntimeException("本机壳 HTTP $code")
            val obj = JSONObject(text)
            if (!obj.optBoolean("ok", false)) {
                throw RuntimeException(obj.optString("error", "本机壳调用失败"))
            }
            return text
        } finally {
            conn.disconnect()
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (forwardMode) {
            forwardMode = false
            val baseUrl = shellUri?.toString()
            val tok = ShellProcess.currentToken()
            Thread {
                try {
                    if (!baseUrl.isNullOrEmpty() && tok.isNotEmpty()) {
                        shellPost(baseUrl, tok, "/__shell/ForwardStop", "{}")
                    }
                } catch (_: Exception) {
                }
            }.apply { isDaemon = true }.start()
            if (normalUiLoaded && !baseUrl.isNullOrEmpty()) {
                shellHistoryCleared = false
                web.loadUrl(baseUrl)
                return
            }
            finish()
            return
        }
        if (this::web.isInitialized && web.canGoBack()) web.goBack() else super.onBackPressed()
    }

    /** 系统文件选择器的结果:单选用 data,多选用 clipData。 */
    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == REQ_DIR_PICKER) {
            val reqId = pendingDirReqId
            pendingDirReqId = null
            pendingDirPosix = null
            awaitingAllFilesGrant = false
            if (reqId.isNullOrEmpty()) return
            if (resultCode != RESULT_OK || data?.data == null) {
                resolveNative(reqId, "")
                return
            }
            val posix = treeUriToPosixPath(data.data!!)
            if (posix.isNotEmpty() && File(posix).canRead()) {
                resolveNative(reqId, posix)
                return
            }
            if (posix.isNotEmpty() && Build.VERSION.SDK_INT >= 30 && !Environment.isExternalStorageManager()) {
                // 暂存请求，等用户从「所有文件访问权限」设置页返回后再判定（拿到了就用原目录，否则回退）。
                pendingDirReqId = reqId
                pendingDirPosix = posix
                awaitingAllFilesGrant = true
                Toast.makeText(this, "授权「所有文件访问权限」后返回即可共享所选目录", Toast.LENGTH_LONG).show()
                try {
                    val permIntent = Intent(
                        Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                        Uri.parse("package:$packageName"),
                    )
                    startActivity(permIntent)
                    return
                } catch (_: Exception) {
                    // 忽略设备无此设置页 → 走下面兜底
                    pendingDirReqId = null
                    pendingDirPosix = null
                    awaitingAllFilesGrant = false
                }
            } else {
                Toast.makeText(this, "暂不支持直接读取该位置，已回退到应用共享目录", Toast.LENGTH_SHORT).show()
            }
            resolveNative(reqId, appShareFallbackDir())
            return
        }
        if (requestCode == REQ_FILE_CHOOSER) {
            val cb = filePathCallback
            filePathCallback = null
            if (cb == null) return
            if (resultCode != RESULT_OK || data == null) {
                cb.onReceiveValue(null) // 用户取消:必须回 null,否则网页的 change 永远不触发
                return
            }
            val clip = data.clipData
            val picked: Array<Uri>? =
                if (clip != null && clip.itemCount > 0) {
                    Array(clip.itemCount) { clip.getItemAt(it).uri }
                } else {
                    data.data?.let { arrayOf(it) }
                }
            cb.onReceiveValue(picked)
            return
        }
        super.onActivityResult(requestCode, resultCode, data)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        if (requestCode == REQ_CAMERA) {
            val req = pendingCameraPermission
            pendingCameraPermission = null
            if (req != null) {
                val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
                if (granted) req.grant(arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE)) else req.deny()
            }
            return
        }
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        pendingDirReqId?.let { outState.putString(KEY_PENDING_DIR_REQ, it) }
        pendingDirPosix?.let { outState.putString(KEY_PENDING_DIR_POSIX, it) }
        outState.putBoolean(KEY_AWAITING_ALL_FILES, awaitingAllFilesGrant)
    }

    override fun onDestroy() {
        pendingCameraPermission?.deny()
        pendingCameraPermission = null
        // 活动销毁时还挂着回调会让网页卡死(后续上传再也不弹)
        filePathCallback?.onReceiveValue(null)
        filePathCallback = null
        shellBridge?.shutdown()
        shellBridge = null
        // 仅转发模式退出：撤销临时分享；仅当主引擎未运行且为纯深链冷启动时才停止本机壳/前台服务，绝不误杀主账号引擎。
        if ((forwardMode || launchedForForwardOnly) && isFinishing) {
            val appCtx = applicationContext
            val onlyForwardLaunch = launchedForForwardOnly && !normalUiLoaded
            Thread {
                var mainRunning = false
                try {
                    val url = ShellProcess.currentUrl()
                    val tok = ShellProcess.currentToken()
                    if (!url.isNullOrEmpty() && tok.isNotEmpty()) {
                        shellPost(url, tok, "/__shell/ForwardStop", "{}")
                        val stResp = shellPost(url, tok, "/__shell/EngineStatus", "{}")
                        mainRunning = JSONObject(stResp).optJSONObject("value")?.optBoolean("running", false) == true
                        if (!mainRunning) {
                            val nodeResp = shellPost(url, tok, "/__shell/NodeStatus", "{}")
                            mainRunning = JSONObject(nodeResp).optJSONObject("value")?.optBoolean("running", false) == true
                        }
                    }
                } catch (_: Exception) {
                }
                if (onlyForwardLaunch && !mainRunning) {
                    ShellProcess.stop()
                    stopService(Intent(appCtx, EngineService::class.java))
                }
            }.apply { isDaemon = true }.start()
        }
        super.onDestroy()
    }

    companion object {
        private const val REQ_FILE_CHOOSER = 1001
        private const val REQ_NOTIFICATIONS = 1002
        private const val REQ_DIR_PICKER = 1003
        private const val REQ_CAMERA = 1004
        private const val KEY_PENDING_DIR_REQ = "pending_dir_req_id"
        private const val KEY_PENDING_DIR_POSIX = "pending_dir_posix"
        private const val KEY_AWAITING_ALL_FILES = "awaiting_all_files_grant"

        /** accept 里只认真正的 MIME(如 image/x);`.png` 这类扩展名不能放进 EXTRA_MIME_TYPES。 */
        private fun isMimeType(s: String): Boolean {
            val slash = s.indexOf('/')
            if (slash <= 0 || slash == s.length - 1) return false
            return s.none { it.isWhitespace() }
        }
    }
}
