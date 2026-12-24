/**
 * The app's pushes: UnifiedPush, with the embedded FCM distributor where the
 * phone has no distributor, and the Notifier's `subscribe` and `unsubscribe`
 * at the server's address with the paired token. The app registers one
 * instance, named for the address, then sends the endpoint and its keys to the
 * server once the distributor has them. A repeat keeps the subscription, so
 * the app sends it again each time it opens, in case the push address changed
 * while it was closed, and again when the person comes back to it if that
 * didn't reach the server. A changed server key needs a new registration.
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

  /** Told `subscribed` or `default` once the server has the endpoint, as the view's `pushState`. Main thread only. */
  private val waiting = mutableListOf<(String) -> Unit>()

  /** Whether a registration tried since the app started hasn't reached the server. */
  @Volatile
  var unsent = false
    private set

  /** Counts each time pushes are turned off, so a registration already on its way stops. Changed on the main thread only. */
  @Volatile private var turn = 0

  /**
   * Subscribes this phone to the server's pushes, and calls `done` with the push
   * state. Unless the person `asked`, the push service picker never opens.
   */
  fun subscribe(activity: Activity, asked: Boolean, done: (String) -> Unit) {
    val address = Address.get(activity) ?: return done("default")
    val token = Address.token(activity)
    val started = turn

    unsent = true

    // Saved before the server answers, so a server that can't be reached now is asked again
    if (asked) Address.setPushWanted(activity, true)

    io.execute {
      val key = runCatching { Rpc.call(address, token, "notifier.publicKey") as String }.getOrNull()

      main.post {
        if (key == null || turn != started) return@post done("default")

        Address.setPushWanted(activity, true)
        replaceForKey(activity, address, key)
        waiting.add(done)
        register(activity, address, key, asked)
      }
    }
  }

  /** A saved distributor is used as it is, since looking for one again can open a picker. */
  private fun register(activity: Activity, address: String, key: String, asked: Boolean) {
    val started = turn
    // The picker can answer after pushes were turned off
    val send = { if (turn == started) UnifiedPush.register(activity, address, Build.MODEL, key) }

    if (UnifiedPush.getSavedDistributor(activity) != null) return send()

    if (!asked) {
      val distributors = UnifiedPush.getDistributors(activity)

      // Choosing between several is the person's, when they next turn pushes on
      if (distributors.size > 1) {
        // Nothing to send again until then
        unsent = false
        return finish("default")
      }

      UnifiedPush.saveDistributor(activity, distributors.firstOrNull() ?: activity.packageName)
      return send()
    }

    UnifiedPush.tryUseCurrentOrDefaultDistributor(activity) { found ->
      // No distributor app on the phone: use the one embedded in the app
      if (!found) UnifiedPush.saveDistributor(activity, activity.packageName)
      send()
    }
  }

  /**
   * FCM ties a registration to the server key it was made with, and registering
   * again keeps it, so another key drops the registration first. `unregister`
   * never calls `onUnregistered`, but forgets the distributor, which is saved
   * again. The server's subscription stays until `onEndpoint` has the new one.
   * A subscription from before the key was kept can't be trusted.
   */
  private fun replaceForKey(context: Context, address: String, key: String) {
    val old = Address.pushKey(context)
    val id = Address.subscription(context)

    Address.setPushKey(context, key)

    if (old == key || (old == null && id == null)) return

    val distributor = UnifiedPush.getSavedDistributor(context)

    UnifiedPush.unregister(context, address)
    distributor?.let { UnifiedPush.saveDistributor(context, it) }

    if (id != null) {
      Address.setReplaced(context, (Address.replaced(context) + id).distinct())
      Address.setSubscription(context, null)
    }
  }

  /**
   * Stops this phone's pushes, here and at the server: turned off, signed out,
   * or moved to the address `next`. The phone's own registration goes at once,
   * so nothing arrives even when the server can't be reached. The server is
   * asked in the background with the token of now, and `done` comes after,
   * whatever it said.
   */
  fun unsubscribe(context: Context, next: String? = null, done: () -> Unit = {}) {
    val address = Address.get(context)
    val ids = listOfNotNull(Address.subscription(context)) + Address.replaced(context)
    val token = Address.token(context)

    forget(context, next)

    io.execute {
      // Pairing with the same server again keeps its subscription
      if (address != null && address != next) ids.forEach { drop(address, token, it) }

      main.post(done)
    }
  }

  /** `subscribed` once the server has this phone's endpoint, as the view's `pushState`. */
  fun state(context: Context): String = if (Address.subscription(context) != null) "subscribed" else "default"

  /**
   * Drops what the phone keeps for the address. The distributor's registration
   * goes too, unless `next` is the same address: registering it again
   * refreshes it, and a late `onUnregistered` for it would drop the new
   * subscription. While the address stays, so do the server's ids, which the
   * next subscription drops in case the server can't be reached now.
   */
  private fun forget(context: Context, next: String?) {
    val saved = Address.get(context)
    val ids = listOfNotNull(Address.subscription(context)) + Address.replaced(context)

    if (saved != null && saved != next) UnifiedPush.unregister(context, saved)

    turn++
    unsent = false
    Address.setPushWanted(context, false)
    Address.setSubscription(context, null)
    Address.setReplaced(context, if (next == null || next == saved) ids.distinct() else emptyList())
    // Nothing still on its way will answer, so what waits is answered now
    finish("default")
  }

  internal fun onEndpoint(context: Context, instance: String, endpoint: PushEndpoint) {
    val keys = endpoint.pubKeySet

    if (instance != Address.get(context) || keys == null || !Address.pushWanted(context)) return finish("default")

    val subscription =
      JSONObject()
        .put("endpoint", endpoint.url)
        .put("keys", JSONObject().put("p256dh", keys.pubKey).put("auth", keys.auth))
        .put("label", Build.MODEL)

    val token = Address.token(context)
    val started = turn

    unsent = true

    io.execute {
      val id =
        runCatching { (Rpc.call(instance, token, "notifier.subscribe", subscription) as JSONObject).getString("id") }.getOrNull()

      if (id == null) return@execute finish("default")

      // Turned off, signed out or moved while this was on its way
      if (turn != started || !Address.pushWanted(context)) {
        drop(instance, token, id)
        return@execute finish("default")
      }

      // The ones this takes the place of go only now, and any that can't be dropped are tried again next time
      val old = (Address.replaced(context) + listOfNotNull(Address.subscription(context))).distinct().filter { it != id }

      Address.setSubscription(context, id)
      unsent = false

      val left = old.filterNot { drop(instance, token, it) }

      // Turning off meanwhile has its own list of what's left to drop
      if (turn == started) Address.setReplaced(context, left)
      finish("subscribed")
    }
  }

  internal fun onFailed() {
    unsent = true
    finish("default")
  }

  /** The distributor dropped the registration, so the server's subscription goes too. */
  internal fun onUnregistered(context: Context, instance: String) {
    if (instance != Address.get(context)) return

    val ids = listOfNotNull(Address.subscription(context)) + Address.replaced(context)
    val token = Address.token(context)

    turn++
    unsent = false
    Address.setPushWanted(context, false)
    Address.setSubscription(context, null)
    Address.setReplaced(context, emptyList())

    io.execute { ids.forEach { drop(instance, token, it) } }
  }

  /** Takes a subscription off the server's list, and says whether it's off it, which one already gone is. */
  private fun drop(address: String, token: String?, id: String): Boolean =
    runCatching { Rpc.call(address, token, "notifier.unsubscribe", JSONObject().put("id", id)) }
      .fold({ true }, { it is Rpc.Failed && it.message == "SubscriptionNotFound" })

  private fun finish(state: String) {
    main.post {
      val done = waiting.toList()

      waiting.clear()
      done.forEach { it(state) }
    }
  }
}
