/**
 * Upkeep's address, as the person typed it or scanned it, kept on the phone:
 * the root the app opens, such as `https://upkeep.example.com/`, the admin
 * token this phone was paired with, and what the app's push needs to re-send
 * its subscription each time it opens.
 */
package dev.timmo.upkeep

import android.content.Context
import android.net.Uri
import org.json.JSONObject

object Address {
  private const val PREFS = "upkeep.address"
  private const val URL = "url"
  private const val TOKEN = "token"
  private const val TOKEN_NAME = "tokenName"
  private const val PUSH = "push"

  /** The address the app opens, or null before one is given. */
  fun get(context: Context): String? = prefs(context).getString(URL, null)

  fun set(context: Context, url: String) = prefs(context).edit().putString(URL, url).apply()

  /** The admin token this phone was paired with, or null when it wasn't. */
  fun token(context: Context): String? = prefs(context).getString(TOKEN, null)?.ifEmpty { null }

  fun tokenName(context: Context): String? = prefs(context).getString(TOKEN_NAME, null)?.ifEmpty { null }

  fun setToken(context: Context, token: String, name: String?) =
    prefs(context).edit().putString(TOKEN, token).putString(TOKEN_NAME, name).apply()

  fun clearToken(context: Context) = prefs(context).edit().remove(TOKEN).remove(TOKEN_NAME).apply()

  /** The page's last push subscription, `MobilePushOptions` as the bridge sends it, while it lasts. */
  fun push(context: Context): JSONObject? = prefs(context).getString(PUSH, null)?.let(::JSONObject)

  fun setPush(context: Context, params: JSONObject?) =
    prefs(context).edit().apply { if (params == null) remove(PUSH) else putString(PUSH, params.toString()) }.apply()

  /** An address's origin, its scheme, host and port, as the shell compares them. */
  fun originOf(url: String): String =
    Uri.parse(url).let { uri ->
      val port = if (uri.port == -1) "" else ":${uri.port}"
      "${uri.scheme}://${uri.host}$port"
    }

  /** A link the server sent, such as `./?task=abc`, at the address. */
  fun resolve(context: Context, link: String?): String? {
    val root = get(context) ?: return null

    return runCatching { java.net.URL(java.net.URL(root), link ?: "./").toString() }.getOrNull()
  }

  private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}
