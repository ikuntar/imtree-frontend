package com.imtree.app

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build

/**
 * 本地消息通知通道（imtree-messages）。
 * 按 convId.hashCode() 聚合更新，点击跳回 MainActivity 并携带 extra_conv_id。
 */
object MessageNotifier {
    const val CHANNEL_ID = "imtree-messages"
    const val EXTRA_CONV_ID = "extra_conv_id"

    fun ensureChannel(ctx: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = ctx.getSystemService(NotificationManager::class.java) ?: return
            val existing = nm.getNotificationChannel(CHANNEL_ID)
            if (existing == null) {
                val ch = NotificationChannel(
                    CHANNEL_ID,
                    "新消息通知",
                    NotificationManager.IMPORTANCE_HIGH,
                ).apply {
                    description = "会话新消息提醒"
                    enableVibration(true)
                }
                nm.createNotificationChannel(ch)
            }
        }
    }

    fun notify(ctx: Context, convId: String, title: String, body: String) {
        if (Build.VERSION.SDK_INT >= 33 &&
            ctx.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        ensureChannel(ctx)
        val nm = ctx.getSystemService(NotificationManager::class.java) ?: return
        val notifId = if (convId.isNotEmpty()) convId.hashCode() else 1000
        val openIntent = Intent(ctx, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            if (convId.isNotEmpty()) putExtra(EXTRA_CONV_ID, convId)
        }
        val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val pending = PendingIntent.getActivity(ctx, notifId, openIntent, piFlags)

        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(ctx, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(ctx)
        }
        val notif = builder
            .setContentTitle(title.ifBlank { "imtree 新消息" })
            .setContentText(body.ifBlank { "你收到一条新消息" })
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setAutoCancel(true)
            .setContentIntent(pending)
            .build()
        nm.notify(notifId, notif)
    }
}
