package com.wasmdroid.companion

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.browser.customtabs.CustomTabsIntent
import java.net.URLEncoder

class MainActivity : Activity() {
	companion object {
		private const val DEFAULT_URL = "https://wasmdroid.meowboxx.workers.dev"
		private const val LOCAL_WISP = "ws://127.0.0.1:8765"
		private const val NOTIFICATION_REQUEST = 40
	}

	private val preferences by lazy { getSharedPreferences("settings", MODE_PRIVATE) }
	private lateinit var notificationBadge: TextView
	private lateinit var batteryBadge: TextView
	private lateinit var statusView: TextView
	private lateinit var toggleButton: Button
	private lateinit var urlInput: EditText
	private var receiverRegistered = false

	private val statusReceiver = object : BroadcastReceiver() {
		override fun onReceive(context: Context, intent: Intent) {
			if (intent.action == WispForegroundService.ACTION_STATUS) updateStatus()
		}
	}

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		val content = LinearLayout(this).apply {
			orientation = LinearLayout.VERTICAL
			gravity = Gravity.TOP
			setPadding(dp(18), dp(18), dp(18), dp(28))
		}
		content.addView(text("Wasmdroid Companion", 26f, Color.WHITE, true))
		content.addView(text("Unlimited local internet for your browser Android", 14f, Color.LTGRAY))

		notificationBadge = badge()
		content.addView(permissionCard(
			"1. Notification Permission",
			"Background status and a direct Stop action",
			notificationBadge,
		) {
			if (Build.VERSION.SDK_INT >= 33) requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), NOTIFICATION_REQUEST)
		})

		batteryBadge = badge()
		content.addView(permissionCard(
			"2. Unrestricted Battery",
			"Keeps Wisp alive when the app is swiped away",
			batteryBadge,
		) {
			try {
				startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
			} catch (_: ActivityNotFoundException) {
				startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
			}
		})

		val serviceCard = card()
		serviceCard.addView(text("Local Wisp Server", 20f, Color.WHITE, true))
		statusView = text("Checking Wisp status…", 14f, Color.LTGRAY)
		serviceCard.addView(statusView)
		toggleButton = Button(this).apply {
			setOnClickListener {
				if (WispForegroundService.running) WispForegroundService.stop(this@MainActivity)
				else WispForegroundService.start(this@MainActivity)
			}
		}
		serviceCard.addView(toggleButton)
		content.addView(serviceCard)

		val websiteCard = card()
		websiteCard.addView(text("Website Launcher", 20f, Color.WHITE, true))
		websiteCard.addView(text("Your URL is saved on this device", 13f, Color.LTGRAY))
		urlInput = EditText(this).apply {
			setText(preferences.getString("website_url", DEFAULT_URL))
			setSingleLine(true)
			inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
			setTextColor(Color.WHITE)
			setHintTextColor(Color.GRAY)
			setBackgroundColor(Color.rgb(24, 28, 33))
			setPadding(dp(12), dp(10), dp(12), dp(10))
		}
		websiteCard.addView(urlInput)
		websiteCard.addView(Button(this).apply {
			text = "Launch Android"
			setOnClickListener { launchWebsite() }
		})
		content.addView(websiteCard)

		setContentView(ScrollView(this).apply { addView(content) })
	}

	override fun onStart() {
		super.onStart()
		if (!receiverRegistered) {
			val filter = IntentFilter(WispForegroundService.ACTION_STATUS)
			if (Build.VERSION.SDK_INT >= 33) {
				registerReceiver(statusReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
			} else {
				@Suppress("DEPRECATION")
				registerReceiver(statusReceiver, filter)
			}
			receiverRegistered = true
		}
		updateStatus()
	}

	override fun onResume() {
		super.onResume()
		updateBadges()
		if (hasNotificationPermission() && hasBatteryPermission()) WispForegroundService.start(this)
		updateStatus()
	}

	override fun onPause() {
		saveUrl()
		super.onPause()
	}

	override fun onStop() {
		if (receiverRegistered) {
			unregisterReceiver(statusReceiver)
			receiverRegistered = false
		}
		super.onStop()
	}

	override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
		super.onRequestPermissionsResult(requestCode, permissions, grantResults)
		updateBadges()
		if (requestCode == NOTIFICATION_REQUEST && hasNotificationPermission() && hasBatteryPermission()) {
			WispForegroundService.start(this)
		}
	}

	private fun hasNotificationPermission(): Boolean =
		Build.VERSION.SDK_INT < 33 || checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

	private fun hasBatteryPermission(): Boolean =
		getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)

	private fun updateBadges() {
		notificationBadge.setBadge(hasNotificationPermission())
		batteryBadge.setBadge(hasBatteryPermission())
	}

	private fun updateStatus() {
		val running = WispForegroundService.running
		statusView.text = if (running) "Wisp Running on 127.0.0.1:8765" else "Wisp stopped"
		statusView.setTextColor(if (running) Color.rgb(102, 209, 158) else Color.LTGRAY)
		toggleButton.text = if (running) "Stop Wisp" else "Start Wisp"
	}

	private fun saveUrl() {
		preferences.edit().putString("website_url", urlInput.text.toString().trim()).apply()
	}

	private fun launchWebsite() {
		saveUrl()
		WispForegroundService.start(this)
		var raw = urlInput.text.toString().trim()
		if (raw.isEmpty()) raw = DEFAULT_URL
		if (!raw.startsWith("http://") && !raw.startsWith("https://")) raw = "https://$raw"
		val target = Uri.parse(withWisp(raw))
		val customTab = CustomTabsIntent.Builder()
			.setUrlBarHidingEnabled(true)
			.setColorScheme(CustomTabsIntent.COLOR_SCHEME_DARK)
			.setToolbarColor(Color.rgb(11, 13, 16))
			.build()
		customTab.intent.setPackage("com.android.chrome")
		try {
			customTab.launchUrl(this, target)
		} catch (_: ActivityNotFoundException) {
			try {
				startActivity(Intent(Intent.ACTION_VIEW, target))
			} catch (_: ActivityNotFoundException) {
				Toast.makeText(this, "No browser available", Toast.LENGTH_LONG).show()
			}
		}
	}

	private fun withWisp(raw: String): String {
		val uri = Uri.parse(raw)
		val base = raw.substringBefore('?').substringBefore('#')
		val parts = mutableListOf<String>()
		for (name in uri.queryParameterNames) {
			if (name == "wisp") continue
			for (value in uri.getQueryParameters(name)) parts.add("${encode(name)}=${encode(value)}")
		}
		parts.add("wisp=${encode(LOCAL_WISP)}")
		val fragment = uri.fragment?.let { "#$it" } ?: ""
		return "$base?${parts.joinToString("&")}$fragment"
	}

	private fun encode(value: String): String = URLEncoder.encode(value, "UTF-8")

	private fun permissionCard(title: String, description: String, badge: TextView, action: () -> Unit): View {
		val card = card()
		card.addView(text(title, 18f, Color.WHITE, true))
		card.addView(text(description, 13f, Color.LTGRAY))
		card.addView(badge)
		card.setOnClickListener { action() }
		return card
	}

	private fun card(): LinearLayout {
		return LinearLayout(this).apply {
			orientation = LinearLayout.VERTICAL
			setPadding(dp(16), dp(14), dp(16), dp(14))
			background = GradientDrawable().apply {
				setColor(Color.rgb(20, 24, 29))
				cornerRadius = dp(14).toFloat()
			}
			layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
				topMargin = dp(14)
			}
		}
	}

	private fun text(value: String, size: Float, color: Int, bold: Boolean = false): TextView {
		return TextView(this).apply {
			text = value
			textSize = size
			setTextColor(color)
			if (bold) setTypeface(typeface, android.graphics.Typeface.BOLD)
			setPadding(0, dp(4), 0, dp(8))
		}
	}

	private fun badge(): TextView = TextView(this)

	private fun TextView.setBadge(granted: Boolean) {
		text = if (granted) "Granted" else "Needed"
		setTextColor(if (granted) Color.rgb(102, 209, 158) else Color.rgb(255, 183, 77))
	}

	private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()
}
