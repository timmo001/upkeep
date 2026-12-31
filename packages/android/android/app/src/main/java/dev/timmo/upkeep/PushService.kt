/**
 * Upkeep's pushes. The shell shows each push as a notification or a Live
 * Update, takes it away when its `expires` passes, and opens the links the
 * server sent, which are relative to its address (`./` or `./?sheet=<id>`).
 * A permission's buttons are sent by `Answers`, to the address given here.
 * A Live Update shows the push's own text. The distributor's endpoints go to
 * the Notifier through `UpkeepPush`. Anything that isn't a decrypted push goes
 * to the shell.
 */
package dev.timmo.upkeep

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

    Notifications(this, ShellConfig.load(this)).showPush(payload, Address.get(this) ?: instance)
  }
}
