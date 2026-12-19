/**
 * Upkeep's pushes. The shell shows each push as a notification or a Live
 * Update; the app resolves the links the server sent, which are relative to
 * its address (`./` or `./?sheet=<id>`), so a tap and each button open the
 * one page, and times each notification out when the server says it expires,
 * in `data.expires` (Unix milliseconds), as this device's notification
 * settings set it. One that arrives already expired takes its notification
 * away instead. A Live Update shows the push's own text. The distributor's
 * endpoints go to the Notifier through `UpkeepPush`. Anything that isn't a
 * decrypted push goes to the shell.
 */
package dev.timmo.upkeep

import android.app.Notification
import android.app.NotificationManager
import dev.timmo.groundwork.shell.Notifications
import dev.timmo.groundwork.shell.ShellConfig
import dev.timmo.groundwork.shell.ShellPushService
import org.json.JSONObject
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

class PushService : ShellPushService() {
  override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) = UpkeepPush.onEndpoint(this, instance, endpoint)

  override fun onRegistrationFailed(reason: FailedReason, instance: String) = UpkeepPush.onFailed()

  override fun onUnregistered(instance: String) = UpkeepPush.onUnregistered(this, instance)

  override fun onMessage(message: PushMessage, instance: String) {
    val payload = runCatching { JSONObject(message.content.decodeToString()) }.getOrNull()

    if (!message.decrypted || payload == null) {
      super.onMessage(message, instance)
      return
    }

    val remaining = remainingOf(payload)

    if (remaining == 0L) {
      val manager = getSystemService(NotificationManager::class.java)

      tagsOf(payload).forEach { manager.cancel(it, 0) }
      return
    }

    resolveLink(payload)

    payload.optJSONArray("actions")?.let { actions ->
      for (index in 0 until actions.length()) actions.optJSONObject(index)?.let(::resolveLink)
    }

    Notifications(this, ShellConfig.load(this)).showPush(payload, Address.get(this) ?: instance)

    remaining?.let { timeOut(payload, it) }
  }

  /** Puts a relative `link` at Upkeep's address, leaving it as it is when there's no address. */
  private fun resolveLink(item: JSONObject) {
    val link = item.optString("link").ifEmpty { return }

    Address.resolve(this, link)?.let { item.put("link", it) }
  }

  /** How long a push has left before it expires, 0 once it has, or null when it doesn't say. */
  private fun remainingOf(payload: JSONObject): Long? =
    payload.optJSONObject("data")?.optString("expires")?.toLongOrNull()?.let {
      (it - System.currentTimeMillis()).coerceAtLeast(0L)
    }

  /**
   * The tags the shell posts a push's notification under: its `tag`, and for
   * ongoing work its id behind the shell's prefix, each with id 0.
   */
  private fun tagsOf(payload: JSONObject): Set<String> =
    setOfNotNull(
      payload.optString("tag").ifEmpty { null },
      payload.optJSONObject("ongoing")?.optString("id")?.ifEmpty { null }?.let { "$ONGOING_TAG$it" },
    )

  /**
   * Posts the notification the shell just showed again, quietly, timed out
   * after `after` milliseconds, counted from now, so each update of a Live
   * Update starts its time again.
   */
  private fun timeOut(payload: JSONObject, after: Long) {
    val manager = getSystemService(NotificationManager::class.java)
    val tags = tagsOf(payload)

    for (shown in manager.activeNotifications) {
      if (shown.tag !in tags) continue

      val timed =
        Notification.Builder.recoverBuilder(this, shown.notification)
          .setTimeoutAfter(after)
          .setOnlyAlertOnce(true)
          .build()

      manager.notify(shown.tag, shown.id, timed)
    }
  }

  private companion object {
    /** The shell's tag for ongoing work, before the work's id. */
    const val ONGOING_TAG = "groundwork.ongoing."
  }
}
