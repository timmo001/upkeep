/**
 * Upkeep's address, as the person typed it or scanned it, kept on the phone:
 * the root the app opens, such as `https://upkeep.example.com/`, the token
 * this phone was paired with, and whether it keeps a push subscription (and
 * the server's id for it), which the app sends again each time it opens.
 */
package dev.timmo.upkeep

import android.content.Context
import android.net.Uri

object Address {
  private const val PREFS = "upkeep.address"
  private const val URL = "url"
  private const val TOKEN = "token"
  private const val TOKEN_NAME = "tokenName"
  private const val PUSH_WANTED = "pushWanted"

  // The previous app kept its push options as a JSON string under this key
  private const val LEGACY_PUSH = "push"
  private const val SUBSCRIPTION = "subscription"
  // Was `pushKey`: renamed so each phone replaces its address once, as earlier apps could register twice at once and
  // be left with one that never works
  private const val PUSH_KEY = "registeredPushKey"
  private const val REPLACED = "replacedSubscription"

  /** The address the app opens, or null before one is given. */
  fun get(context: Context): String? = prefs(context).getString(URL, null)

  fun set(context: Context, url: String) = prefs(context).edit().putString(URL, url).apply()

  /** The token this phone was paired with, or null when it wasn't. */
  fun token(context: Context): String? = prefs(context).getString(TOKEN, null)?.ifEmpty { null }

  fun tokenName(context: Context): String? = prefs(context).getString(TOKEN_NAME, null)?.ifEmpty { null }

  fun setToken(context: Context, token: String, name: String?) =
    prefs(context).edit().putString(TOKEN, token).putString(TOKEN_NAME, name).apply()

  fun clearToken(context: Context) = prefs(context).edit().remove(TOKEN).remove(TOKEN_NAME).apply()

  /** Whether the person wants pushes, so the subscription is sent again when the app opens. */
  fun pushWanted(context: Context): Boolean = prefs(context).getBoolean(PUSH_WANTED, false)

  fun setPushWanted(context: Context, wanted: Boolean) =
    prefs(context).edit().remove(LEGACY_PUSH).putBoolean(PUSH_WANTED, wanted).apply()

  /** The server's id for this phone's push subscription, or null while it has none. */
  fun subscription(context: Context): String? = prefs(context).getString(SUBSCRIPTION, null)

  fun setSubscription(context: Context, id: String?) =
    prefs(context).edit().apply { if (id == null) remove(SUBSCRIPTION) else putString(SUBSCRIPTION, id) }.apply()

  /** The server's ids for the subscriptions a new one takes the place of, until the server has dropped them. */
  fun replaced(context: Context): List<String> = prefs(context).getString(REPLACED, null)?.split(" ").orEmpty()

  fun setReplaced(context: Context, ids: List<String>) =
    prefs(context).edit().apply { if (ids.isEmpty()) remove(REPLACED) else putString(REPLACED, ids.joinToString(" ")) }.apply()

  /** The server's VAPID key this phone last registered with, or null before it kept one. */
  fun pushKey(context: Context): String? = prefs(context).getString(PUSH_KEY, null)

  fun setPushKey(context: Context, key: String) = prefs(context).edit().putString(PUSH_KEY, key).apply()

  /** An address's origin, its scheme, host and port, as the shell compares them. */
  fun originOf(url: String): String =
    Uri.parse(url).let { uri ->
      val port = if (uri.port == -1) "" else ":${uri.port}"
      "${uri.scheme}://${uri.host}$port"
    }

  private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}
