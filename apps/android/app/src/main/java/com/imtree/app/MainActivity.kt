package com.imtree.app

import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.text.TextUtils
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import android.app.Activity

/**
 * 唯一界面:WebView 载入本机 Go 壳提供的同一份 Web 界面(http://127.0.0.1:<随机端口>)。
 *
 * 为什么不是 file:///android_asset 或 WebViewAssetLoader:
 *  - 界面需要 IndexedDB / WebCrypto / Web Locks(消息缓存、上传、单标签页锁),file:// 下不可用;
 *  - 后端自签 CA 无法让 WebView 信任,反代必须由 Go 做(与桌面壳同一套信任);
 *  - 页面与接口同源后,CORS / 证书 / 混合内容问题一起消失。
 */
class MainActivity : Activity() {
    private lateinit var web: WebView
    @Volatile private var shellUri: Uri? = null

    private class ShellBridge(private val tok: String) {
        @JavascriptInterface
        fun token(): String = tok
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)

        // 先起前台服务(它负责拉起本机壳),再拿地址载入界面。
        startForegroundService(Intent(this, EngineService::class.java))

        web = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#141414"))
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.allowFileAccess = false
            settings.mediaPlaybackRequiresUserGesture = false
            settings.textZoom = 100
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    val url = request.url
                    // 映射端口交给系统浏览器打开(和桌面壳「打开本地映射」一致):
                    // 自定义 scheme 由壳的 OpenLocalMapping 触发。
                    if (url.scheme == "imtree-open") {
                        val port = url.getQueryParameter("port")?.toIntOrNull()
                        if (port != null && port in 1..65535) {
                            try {
                                startActivity(
                                    Intent(Intent.ACTION_VIEW, Uri.parse("http://127.0.0.1:$port/"))
                                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                )
                            } catch (e: Exception) {
                                Toast.makeText(this@MainActivity, "没有可打开这个地址的浏览器", Toast.LENGTH_SHORT).show()
                            }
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
                    "font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh'>正在启动本机壳…</body></html>",
                "text/html", "utf-8",
            )
        }
        setContentView(web)

        Thread {
            try {
                val url = ShellProcess.ensureStarted(this)
                val tok = ShellProcess.currentToken()
                shellUri = Uri.parse(url)
                Log.i("imtree-shell", "界面地址: $url")
                runOnUiThread {
                    web.addJavascriptInterface(ShellBridge(tok), "__imtreeBridge")
                    web.loadUrl(url)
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
        }.apply { isDaemon = true }.start()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (this::web.isInitialized && web.canGoBack()) web.goBack() else super.onBackPressed()
    }
}
