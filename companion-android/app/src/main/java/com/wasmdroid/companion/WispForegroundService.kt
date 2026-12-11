package com.wasmdroid.companion

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

class WispForegroundService : Service() {
	companion object {
		private const val CHANNEL = "wisp_status"
		private const val NOTIFICATION_ID = 1
		private const val ACTION_STOP = "com.wasmdroid.companion.STOP"
		const val ACTION_STATUS = "com.wasmdroid.companion.STATUS"
		const val EXTRA_RUNNING = "running"

		@Volatile var running = false
			private set

		fun start(context: Context) {
			context.startForegroundService(Intent(context, WispForegroundService::class.java))
		}

		fun stop(context: Context) {
			context.startService(Intent(context, WispForegroundService::class.java).setAction(ACTION_STOP))
		}
	}

	private var server: WispServer? = null

	override fun onCreate() {
		super.onCreate()
		val manager = getSystemService(NotificationManager::class.java)
		manager.createNotificationChannel(NotificationChannel(CHANNEL, "Wasmdroid Internet", NotificationManager.IMPORTANCE_LOW).apply {
			description = "Local Wisp server status"
			setShowBadge(false)
		})
	}

	override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
		if (intent?.action == ACTION_STOP) {
			shutdown()
			return START_NOT_STICKY
		}
		val notification = buildNotification()
		if (Build.VERSION.SDK_INT >= 34) {
			startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
		} else {
			startForeground(NOTIFICATION_ID, notification)
		}
		if (server == null) {
			server = WispServer().also { it.start() }
		}
		if (!running) {
			running = true
			broadcastStatus()
		}
		return START_STICKY
	}

	private fun buildNotification(): Notification {
		val open = PendingIntent.getActivity(
			this, 1, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
			PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
		)
		val stop = PendingIntent.getService(
			this, 2, Intent(this, WispForegroundService::class.java).setAction(ACTION_STOP),
			PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
		)
		return Notification.Builder(this, CHANNEL)
			.setSmallIcon(android.R.drawable.stat_sys_download_done)
			.setContentTitle("Wasmdroid Internet Active (127.0.0.1:8765)")
			.setContentText("Local Wisp server • unlimited guest internet")
			.setContentIntent(open)
			.setOngoing(true)
			.setOnlyAlertOnce(true)
			.addAction(Notification.Action.Builder(null, "Stop", stop).build())
			.build()
	}

	private fun broadcastStatus() {
		sendBroadcast(Intent(ACTION_STATUS).setPackage(packageName).putExtra(EXTRA_RUNNING, running))
	}

	private fun shutdown() {
		runCatching { server?.shutdown() }
		server = null
		if (running) {
			running = false
			broadcastStatus()
		}
		stopForeground(true)
		stopSelf()
	}

	override fun onDestroy() {
		runCatching { server?.shutdown() }
		server = null
		if (running) {
			running = false
			broadcastStatus()
		}
		super.onDestroy()
	}

	override fun onBind(intent: Intent?): IBinder? = null
}
