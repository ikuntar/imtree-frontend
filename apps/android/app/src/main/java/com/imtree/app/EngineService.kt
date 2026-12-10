package com.imtree.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log

/**
 * 前台服务:让整个 App 进程(WebView + 本机 Go 壳/转发引擎)在切后台、息屏后继续存活。
 * M7 spike 要验的"息屏 30 分钟仍在"就靠它。
 */
class EngineService : Service() {
    override fun onCreate() {
        super.onCreate()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL, "本机转发", NotificationManager.IMPORTANCE_LOW)
            )
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Android 10+ 起,manifest 声明了 foregroundServiceType 就必须在 startForeground 里给出类型,
        // 否则系统直接抛异常(Android 14 上尤其严格:dataSync + FOREGROUND_SERVICE_DATA_SYNC 权限)。
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIF_ID, notification())
        }
        Thread {
            try {
                ShellProcess.ensureStarted(this)
            } catch (e: Exception) {
                Log.e("imtree-shell", "壳启动失败: ${e.message}")
            }
        }.apply { isDaemon = true }.start()
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        ShellProcess.stop()
        super.onDestroy()
    }

    private fun notification(): Notification {
        val b = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        return b.setContentTitle("imtree")
            .setContentText("本机转发引擎运行中")
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setOngoing(true)
            .build()
    }

    companion object {
        private const val CHANNEL = "imtree-engine"
        private const val NOTIF_ID = 41
    }
}
