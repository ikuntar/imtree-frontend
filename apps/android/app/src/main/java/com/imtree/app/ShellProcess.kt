package com.imtree.app

import android.content.Context
import android.os.Build
import android.util.Log
import java.io.File
import java.security.SecureRandom
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * ShellProcess:拉起并持有本机 Go 壳(反代 + 转发引擎)。
 *
 * 二进制以 libimtreeshell.so 的形式放在 jniLibs,安装时被解压到 nativeLibraryDir:
 * Android 10+ 不允许从 app 可写数据目录 exec,但 nativeLibraryDir 里的文件是允许执行的
 * (这是"守护进程随 APK 分发"在 Android 上的标准做法)。
 */
object ShellProcess {
    private const val TAG = "imtree-shell"
    /** 固定回环端口:WebView origin 稳定才能复用 localStorage/IndexedDB(登录态)。 */
    private const val DEFAULT_LISTEN = "127.0.0.1:47821"

    @Volatile private var process: Process? = null
    @Volatile private var url: String? = null
    @Volatile private var token: String? = null
    @Volatile var portConflict: Boolean = false
        private set
    @Volatile var conflictDetail: String = ""
        private set
    private val lock = Any()
    private val rng = SecureRandom()

    fun currentToken(): String = token ?: ""
    fun currentUrl(): String? = url

    private fun newTokenHex(): String {
        val buf = ByteArray(32)
        rng.nextBytes(buf)
        return buf.joinToString("") { "%02x".format(it) }
    }

    /** 返回界面地址(如 http://127.0.0.1:41234)。重复调用复用已有进程。 */
    fun ensureStarted(ctx: Context): String {
        synchronized(lock) {
            val p = process
            val u = url
            if (p != null && p.isAlive && !u.isNullOrEmpty()) return u
            stopLocked()

            val bin = File(ctx.applicationInfo.nativeLibraryDir, "libimtreeshell.so")
            if (!bin.exists()) {
                throw IllegalStateException("壳二进制不存在:${bin.absolutePath}(构建脚本没把 Go 产物放进 jniLibs?)")
            }
            check(bin.canExecute() || bin.setExecutable(true)) { "壳二进制不可执行:${bin.absolutePath}" }

            val shellTok = newTokenHex()
            val stateKeyHex = try {
                StateKeyStore.getOrCreateKeyHex(ctx.applicationContext)
            } catch (e: Exception) {
                Log.w(TAG, "Android Keystore 初始化失败: ${e.message}")
                ""
            }
            val shareBase = File(ctx.getExternalFilesDir(null) ?: ctx.filesDir, "shared")
            val pb = ProcessBuilder(
                bin.absolutePath,
                "--state", File(ctx.filesDir, "engine.json").absolutePath,
                "--node-state", File(ctx.filesDir, "node.json").absolutePath,
                "--share-base", shareBase.absolutePath,
                "--device-name", deviceName(),
                "--listen", DEFAULT_LISTEN,
                "--parent-pid", android.os.Process.myPid().toString(),
            )
            pb.environment()["IMTREE_SHELL_TOKEN"] = shellTok
            if (stateKeyHex.isNotEmpty()) {
                pb.environment()["IMTREE_STATE_KEY"] = stateKeyHex
            }
            pb.redirectErrorStream(true)
            val proc = pb.start()
            process = proc
            token = shellTok

            val found = AtomicReference<String?>(null)
            val ready = CountDownLatch(1)
            Thread {
                try {
                    proc.inputStream.bufferedReader().forEachLine { line ->
                        Log.i(TAG, line)
                        if (line.startsWith("PORT_CONFLICT=")) {
                            portConflict = true
                            conflictDetail = line.removePrefix("PORT_CONFLICT=")
                        }
                        if (line.startsWith("LISTEN=")) {
                            found.set(line.removePrefix("LISTEN="))
                            ready.countDown()
                        }
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "读壳输出失败: ${e.message}")
                } finally {
                    ready.countDown()
                }
            }.apply { isDaemon = true; name = "shell-stdout" }.start()

            if (!ready.await(10, TimeUnit.SECONDS) || found.get() == null) {
                stopLocked()
                throw IllegalStateException("本机壳 10 秒内没有起来(看 logcat tag=$TAG)")
            }
            url = found.get()
            return url!!
        }
    }

    fun stop() = synchronized(lock) { stopLocked() }

    private fun stopLocked() {
        val p = process
        process = null
        url = null
        token = null
        portConflict = false
        conflictDetail = ""
        if (p != null) {
            p.destroy()
            try {
                p.waitFor(2, TimeUnit.SECONDS)
            } catch (_: InterruptedException) {
                // 下面按 isAlive 处理
            }
            if (p.isAlive) {
                p.destroyForcibly()
            }
        }
    }

    private fun deviceName(): String {
        val m = Build.MANUFACTURER ?: "Android"
        val model = Build.MODEL ?: ""
        return "Android · $m $model".trim()
    }
}
