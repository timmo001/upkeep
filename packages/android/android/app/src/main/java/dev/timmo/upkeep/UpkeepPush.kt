/**
 * The app's pushes: UnifiedPush, with the embedded FCM distributor where the
 * phone has no distributor, and the Notifier's `subscribe` and `unsubscribe`
 * at the server's address with the paired token. The app registers one
 * instance, named for the address, then sends the endpoint and its keys to the
 * server once the distributor has them. A repeat keeps the subscription, so
 * the app sends it again each time it opens, in case the push address changed
 * while it was closed. A changed server key needs a new registration.
 */
package dev.timmo.upkeep

import android.app.Activity
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import java.util.concurrent.Executors
import org.json.JSONObject
import org.unifiedpush.android.connector.UnifiedPush
import org.unifiedpush.android.connector.data.PushEndpoint

object UpkeepPush {
  private val io = Executors.newSingleThreadExecutor()
  private val main = Handler(Looper.getMainLooper())

  /** Told `subscribed` or `default` once the server has the endpoint, as the view's `pushState`. */
  @Volatile private var waiting: ((String) -> Unit)? = null

  /** Subscribes this phone to the server's pushes, and calls `done` with the push state. */
  fun subscribe(activity: Activity, done: (String) -> Unit) {
    val address = Address.get(activity) ?: return done("default")
    val token = Address.token(activity)

    io.execute {
      val key = runCatching { Rpc.call(address, token, "notifier.publicKey") as String }.getOrNull()

      main.post {
        if (key == null) return@post done("default")

        Address.setPushWanted(activity, true)
        replaceForKey(activity, address, token, key)
        waiting = done
        UnifiedPush.tryUseCurrentOrDefaultDistributor(activity) { found ->
          // No distributor app on the phone: use the one embedded in the app
          if (!found) UnifiedPush.saveDistributor(activity, activity.packageName)
          UnifiedPush.register(activity, address, Build.MODEL, key)
        }
      }
    }
  }

  /**
   * FCM ties a registration to the server key it was made with, and registering
   * again keeps it, so another key drops the registration and the server's
   * subscription first. `unregister` never calls `onUnregistered`. A
   * subscription from before the key was kept can't be trusted.
   */
  private fun replaceForKey(context: Context, address: String, token: String?, key: String) {
    val old = Address.pushKey(context)
    val id = Address.subscription(context)

    Address.setPushKey(context, key)

    if (old == key || (old == null && id == null)) return

    UnifiedPush.unregister(context, address)
    Address.setSubscription(context, null)

    if (id != null) {
      io.execute { runCatching { Rpc.call(address, token, "notifier.unsubscribe", JSONObject().put("id", id)) } }
    }
  }

  /** Stops this phone's pushes, here and at the server. */
  fun unsubscribe(context: Context, done: () -> Unit) {
    val address = Address.get(context)
    val id = Address.subscription(context)
    val token = Address.token(context)

    forget(context)

    io.execute {
      if (address != null && id != null) {
        runCatching { Rpc.call(address, token, "notifier.unsubscribe", JSONObject().put("id", id)) }
      }

      main.post(done)
    }
  }

  /** `subscribed` once the server has this phone's endpoint, as the view's `pushState`. */
  fun state(context: Context): String = if (Address.subscription(context) != null) "subscribed" else "default"

  /**
   * Drops what the phone keeps for the address, leaving the server's list
   * alone. The distributor's registration goes too, unless `next` is the same
   * address: registering it again refreshes it, and a late `onUnregistered`
   * for it would drop the new subscription.
   */
  fun forget(context: Context, next: String? = null) {
    val saved = Address.get(context)

    if (saved != null && saved != next) UnifiedPush.unregister(context, saved)

    Address.setPushWanted(context, false)
    Address.setSubscription(context, null)
  }

  internal fun onEndpoint(context: Context, instance: String, endpoint: PushEndpoint) {
    val keys = endpoint.pubKeySet

    if (instance != Address.get(context) || keys == null) return finish("default")

    val subscription =
      JSONObject()
        .put("endpoint", endpoint.url)
        .put("keys", JSONObject().put("p256dh", keys.pubKey).put("auth", keys.auth))
        .put("label", Build.MODEL)

    val token = Address.token(context)

    io.execute {
      val id =
        runCatching { (Rpc.call(instance, token, "notifier.subscribe", subscription) as JSONObject).getString("id") }.getOrNull()

      if (id != null) Address.setSubscription(context, id)

      finish(if (id != null) "subscribed" else "default")
    }
  }

  internal fun onFailed() = finish("default")

  /** The distributor dropped the registration, so the server's subscription goes too. */
  internal fun onUnregistered(context: Context, instance: String) {
    if (instance != Address.get(context)) return

    val id = Address.subscription(context)
    val token = Address.token(context)

    Address.setPushWanted(context, false)
    Address.setSubscription(context, null)

    if (id != null) {
      io.execute { runCatching { Rpc.call(instance, token, "notifier.unsubscribe", JSONObject().put("id", id)) } }
    }
  }

  private fun finish(state: String) {
    val done = waiting ?: return

    waiting = null
    main.post { done(state) }
  }
}
