/**
 * Upkeep's activity: the shell, opening Upkeep's own dashboard at the address
 * the person gave, or the bundled address page until there's one. Whatever
 * signs in before Upkeep, such as Authelia with a password manager, one-time
 * codes or a passkey, stays in the app as in a browser, and its passkeys work
 * where the site lists the app in its assetlinks.json. The page's push
 * requests carry the phone's paired token, so they get past the server's own
 * sign-in too, and are sent again each time the app opens, in case Android
 * renewed the push address while the app was closed.
 */
package dev.timmo.upkeep

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebView
import androidx.webkit.WebResourceErrorCompat
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewFeature
import dev.timmo.groundwork.shell.Bridge
import dev.timmo.groundwork.shell.Push
import dev.timmo.groundwork.shell.ShellActivity
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import org.json.JSONObject

class MainActivity : ShellActivity() {
  /** The address page: the bundled one, or its dev server in debug builds. */
  private val addressPage: String
    get() = super.startUrl

  /** Upkeep at its address, or the address page until there's one. */
  override val startUrl: String
    get() = Address.get(this) ?: addressPage

  override fun allowedOrigins(): Set<String> =
    super.allowedOrigins() + Address.originOf(addressPage) + listOfNotNull(Address.get(this)?.let(Address::originOf))

  /** Whether a page is Upkeep's or the app's own, rather than a sign-in on the way. */
  private fun ours(url: String?) = url != null && Address.originOf(url) in allowedOrigins()

  /** Whether the push subscription was sent again since the app started. */
  private var pushRefreshed = false

  private val network = Executors.newSingleThreadExecutor()

  /**
   * Keeps sign-in pages in the app: a redirect, or any page opened from one
   * that isn't Upkeep's, such as a login page's own links and its way back.
   * Links from Upkeep's own pages to elsewhere still open in the browser.
   * When Upkeep's address doesn't answer, the address page says so.
   */
  override fun createWebView(): WebView =
    super.createWebView().apply {
      // Passkeys, through Credential Manager and the phone's passkey
      // providers, such as a password manager. Android only offers a site's
      // passkeys to the app when the site lists it in its assetlinks.json
      if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_AUTHENTICATION)) {
        WebSettingsCompat.setWebAuthenticationSupport(settings, WebSettingsCompat.WEB_AUTHENTICATION_SUPPORT_FOR_APP)
      }

      webViewClient =
        object : ShellWebViewClient() {
          override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val scheme = request.url.scheme?.lowercase()
            val web = scheme == "http" || scheme == "https"

            if (web && request.isForMainFrame && (request.isRedirect || !ours(view.url))) return false

            return super.shouldOverrideUrlLoading(view, request)
          }

          override fun onPageFinished(view: WebView, url: String?) {
            super.onPageFinished(view, url)

            val address = Address.get(this@MainActivity) ?: return

            if (url != null && Address.originOf(url) == Address.originOf(address)) refreshPush()
          }

          override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceErrorCompat) {
            super.onReceivedError(view, request, error)

            if (!request.isForMainFrame || Address.originOf(request.url.toString()) == Address.originOf(addressPage)) {
              return
            }

            view.post { view.loadUrl("$addressPage?unreachable=1") }
          }
        }
    }

  override fun onBridgeReady(bridge: Bridge) {
    // The phone's name, for the server's list of tokens and push clients
    bridge.handle("phone") { _, reply -> reply.ok(JSONObject().put("name", Build.MODEL)) }

    // The saved address, empty before there's one
    bridge.handle("address") { _, reply -> reply.ok(JSONObject().put("url", Address.get(this) ?: "")) }

    // The admin token this phone was paired with, which the dashboard signs in with
    bridge.handle("token") { _, reply ->
      reply.ok(JSONObject().put("token", Address.token(this) ?: JSONObject.NULL))
    }

    bridge.handle("clearToken") { _, reply ->
      Address.clearToken(this)
      reply.ok(true)
    }

    // Redeems a pairing code with the server. The server doesn't allow
    // calls from the app's own page, so the request is made here
    bridge.handle("redeem") { request, reply ->
      val params = request.paramsObject

      network.execute {
        val outcome = runCatching { redeem(params.getString("url"), params.getString("code"), params.optString("name")) }

        runOnUiThread {
          outcome.fold({ reply.ok(it) }, { reply.error(it.message ?: "No answer") })
        }
      }
    }

    // Keeps the address, and the token when paired, and opens it, or a page there
    bridge.handle("open") { request, reply ->
      val params = request.paramsObject
      val url = params.getString("url")
      val token = params.optString("token").ifEmpty { null }

      // A token belongs to the server it was issued by
      if (token != null) {
        Address.setToken(this, token, params.optString("tokenName").ifEmpty { null })
      } else if (Address.get(this)?.let(Address::originOf) != Address.originOf(url)) {
        Address.clearToken(this)
      }

      Address.set(this, url)
      reply.ok(true)
      refreshOrigins(params.optString("page").ifEmpty { url })
    }

    bridge.handle("changeAddress") { _, reply ->
      reply.ok(true)
      webView.loadUrl(addressPage)
    }

    // The shell's push requests, signed in as the page is, and kept so they
    // can be sent again
    bridge.handle("subscribePush") { request, reply ->
      withNotificationPermission { granted ->
        if (!granted) return@withNotificationPermission reply.ok("denied")

        val params = request.paramsObject

        Address.setPush(this, params)
        Push.subscribe(this, signedIn(params)) { reply.ok(it) }
      }
    }

    bridge.handle("unsubscribePush") { request, reply ->
      Address.setPush(this, null)
      Push.unsubscribe(this, signedIn(request.paramsObject)) { reply.ok(true) }
    }
  }

  /** Redeems a pairing code at the server's address, giving this phone's own admin token and its name. */
  private fun redeem(url: String, code: String, name: String): JSONObject {
    val connection = URL(url).openConnection() as HttpURLConnection

    try {
      connection.requestMethod = "POST"
      connection.connectTimeout = 15_000
      connection.readTimeout = 15_000
      connection.doOutput = true
      connection.setRequestProperty("content-type", "application/json")
      connection.outputStream.use {
        it.write(JSONObject().put("code", code).apply { if (name.isNotEmpty()) put("name", name) }.toString().toByteArray())
      }

      val status = connection.responseCode
      val text =
        (if (status < 400) connection.inputStream else connection.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""

      if (status !in 200..299) error(if (status == 403) "refused" else "status $status")

      val redeemed = JSONObject(text)

      return JSONObject().put("token", redeemed.getString("token")).put("name", redeemed.getString("name"))
    } finally {
      connection.disconnect()
    }
  }

  /**
   * Push options signed in as the page is: the paired token as a Bearer
   * header when the page sent none, and the WebView's cookies for the
   * server, so the requests get past whatever signs in before Upkeep.
   */
  private fun signedIn(params: JSONObject): JSONObject {
    val service = params.getString("service")
    val headers = JSONObject(params.optJSONObject("headers")?.toString() ?: "{}")

    if (!headers.keys().asSequence().any { it.equals("Authorization", ignoreCase = true) }) {
      Address.token(this)?.let { headers.put("Authorization", "Bearer $it") }
    }

    CookieManager.getInstance().getCookie(service)?.let { headers.put("Cookie", it) }

    return JSONObject(params.toString()).put("headers", headers)
  }

  /**
   * Sends the push subscription again once a page of Upkeep's has loaded, so
   * it's signed in: Android can renew the push address while the app is
   * closed, and the sign-in in front of Upkeep may have turned it away then.
   */
  private fun refreshPush() {
    if (pushRefreshed) return

    val params = Address.push(this) ?: return

    if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return

    // Only for the address the app opens now
    if (Address.originOf(params.getString("service")) != Address.get(this)?.let(Address::originOf)) return

    pushRefreshed = true
    Push.subscribe(this, signedIn(params)) {}
  }
}
