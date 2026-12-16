/**
 * Upkeep's pushes. The shell shows each push as a notification, a Live Update
 * for running work, or a reply in place; the app only resolves the links the
 * server sent, which are relative to its address, so a tap and each button
 * open the right page. Anything that isn't a decrypted push goes to the shell.
 */
package dev.timmo.upkeep

import dev.timmo.groundwork.shell.Notifications
import dev.timmo.groundwork.shell.ShellConfig
import dev.timmo.groundwork.shell.ShellPushService
import org.json.JSONObject
import org.unifiedpush.android.connector.data.PushMessage

class PushService : ShellPushService() {
  override fun onMessage(message: PushMessage, instance: String) {
    val payload = runCatching { JSONObject(message.content.decodeToString()) }.getOrNull()

    if (!message.decrypted || payload == null) {
      super.onMessage(message, instance)
      return
    }

    resolveLink(payload)

    payload.optJSONArray("actions")?.let { actions ->
      for (index in 0 until actions.length()) actions.optJSONObject(index)?.let(::resolveLink)
    }

    Notifications(this, ShellConfig.load(this)).showPush(payload, instance)
  }

  /** Puts a relative `link` at Upkeep's address, leaving it as it is when there's no address. */
  private fun resolveLink(item: JSONObject) {
    val link = item.optString("link").ifEmpty { return }

    Address.resolve(this, link)?.let { item.put("link", it) }
  }
}
