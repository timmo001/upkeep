/**
 * Calls to the server's RPC route, `api/rpc` at its address: one NDJSON
 * request line in, one `Exit` line out. The app makes the few calls it needs
 * itself (the Notifier's push key, subscribe and unsubscribe, and a
 * notification's `held.answer`) with its paired token and the WebView's
 * cookies, so they get past whatever signs in before Upkeep. The path is
 * relative to the address, so one served under a path keeps it.
 */
package dev.timmo.upkeep

import android.webkit.CookieManager
import java.net.HttpURLConnection
import java.net.URL
import org.json.JSONArray
import org.json.JSONObject

object Rpc {
  /** The server refused the call or failed it: the error's tag, or what went wrong. */
  class Failed(message: String) : Exception(message)

  /** Calls `tag` with `payload` and returns its value: a string, a JSON object, or `JSONObject.NULL`. */
  fun call(address: String, token: String?, tag: String, payload: Any? = null): Any {
    val connection = URL(URL(address), "api/rpc").openConnection() as HttpURLConnection

    try {
      connection.requestMethod = "POST"
      connection.connectTimeout = 15_000
      connection.readTimeout = 15_000
      connection.doOutput = true
      connection.setRequestProperty("content-type", "application/ndjson")
      token?.let { connection.setRequestProperty("authorization", "Bearer $it") }
      runCatching { CookieManager.getInstance().getCookie(address) }
        .getOrNull()
        ?.takeIf { it.isNotEmpty() }
        ?.let { connection.setRequestProperty("cookie", it) }

      val request =
        JSONObject()
          .put("_tag", "Request")
          .put("id", "1")
          .put("tag", tag)
          .put("payload", payload ?: JSONObject.NULL)
          .put("headers", JSONArray())

      connection.outputStream.use { it.write("$request\n".toByteArray()) }

      val status = connection.responseCode
      val text =
        (if (status < 400) connection.inputStream else connection.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""

      if (status !in 200..299) throw Failed("status $status")

      val exit =
        text.lineSequence().filter { it.isNotBlank() }.map(::JSONObject).firstOrNull { it.optString("_tag") == "Exit" }?.getJSONObject("exit")
          ?: throw Failed("No answer")

      if (exit.getString("_tag") == "Success") return exit.opt("value") ?: JSONObject.NULL

      throw Failed(failureOf(exit))
    } finally {
      connection.disconnect()
    }
  }

  /** What a failed exit says: its typed error's tag, such as `Unauthorized`, else that the server failed. */
  private fun failureOf(exit: JSONObject): String =
    exit.optJSONArray("cause")?.optJSONObject(0)?.optJSONObject("error")?.optString("_tag")?.ifEmpty { null } ?: "The server failed the call"
}
