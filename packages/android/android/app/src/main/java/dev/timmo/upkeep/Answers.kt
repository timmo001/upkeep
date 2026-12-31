/**
 * Answers a held permission from its notification's buttons, without opening
 * the app: the shell hands each press here, and only `held.answer` with Allow
 * once or Deny is sent, to the server's address with the phone's paired token,
 * so it's recorded as the user's from this phone, as an answer in the dashboard
 * is. One already answered or closed elsewhere counts as answered, as it does
 * in a browser. Anything else fails, and the shell shows the notification again,
 * opening the dashboard.
 */
package dev.timmo.upkeep

import android.content.Context
import dev.timmo.groundwork.shell.Push
import org.json.JSONObject

object Answers : Push.ActionSender {
  private val choices = setOf("allow-once", "deny")
  private val settled = setOf("AlreadyAnswered", "HeldClosed")
  private val refused = 0 to "Refused"

  override fun send(context: Context, service: String, method: String, path: String, bodyJson: String?): Pair<Int, String> {
    if (method != "POST" || path != "held.answer") return refused

    // The token is for the address it was paired with, so a notification from another one isn't sent
    val token = Address.token(context)
    if (token == null || service != Address.get(context)) return refused

    val body = bodyJson?.let(::JSONObject) ?: return refused
    val choice = body.getString("choice")
    if (choice !in choices) return refused

    // Built afresh, so nothing else a push carried goes with it
    val answer = JSONObject().put("held", body.getString("held")).put("choice", choice).put("from", "dashboard")

    try {
      Rpc.call(service, token, "held.answer", answer)
    } catch (failed: Rpc.Failed) {
      if (failed.message !in settled) throw failed
    }

    return 200 to ""
  }
}
