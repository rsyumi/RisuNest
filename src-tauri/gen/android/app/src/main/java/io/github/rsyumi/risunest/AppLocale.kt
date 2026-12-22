package io.github.rsyumi.risunest

import android.content.Context
import android.content.res.Configuration
import android.content.res.Resources
import androidx.annotation.StringRes
import androidx.core.app.NotificationManagerCompat
import java.util.Locale

// The activity and service share the main thread. Until the WebView loads its
// language, startup warnings use the device resources.
private var selectedStrings: Resources? = null

internal val Context.appStrings: Resources
  get() = selectedStrings ?: resources

internal fun androidAppLocale(tag: String): Locale? = when (tag) {
  "cn" -> Locale.forLanguageTag("zh-Hans")
  "en", "ko", "ja", "de", "es", "vi", "zh-Hans", "zh-Hant" -> Locale.forLanguageTag(tag)
  else -> null
}

internal fun Context.setAppLocale(tag: String) {
  val locale = androidAppLocale(tag) ?: return
  if (selectedStrings?.configuration?.locales?.get(0) == locale) return
  val config = Configuration().apply { setLocale(locale) }
  selectedStrings = applicationContext.createConfigurationContext(config).resources
  CompletionNotifications.localeChanged(this)
  GenerationForegroundService.localeChanged(this)
}

// A language change must not create unused channels or reset notification settings.
internal fun Context.renameExistingChannel(id: String, @StringRes name: Int) {
  val manager = NotificationManagerCompat.from(this)
  val channel = manager.getNotificationChannelCompat(id) ?: return
  val title = appStrings.getString(name)
  if (channel.name != title) {
    manager.createNotificationChannel(channel.toBuilder().setName(title).build())
  }
}
