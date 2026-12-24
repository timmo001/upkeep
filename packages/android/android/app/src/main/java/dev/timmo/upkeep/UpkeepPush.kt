/**
 * The app's pushes: UnifiedPush, with the embedded FCM distributor where the
 * phone has no distributor, and the Notifier's `subscribe` and `unsubscribe`
 * at the server's address with the paired token. The app registers one
 * instance, named for the address, then sends the endpoint and its keys to the
 * server once the distributor has them. A repeat keeps the subscription, so
 * the app sends it again each time it opens, in case the push address changed
 * while it was closed, and again when the person comes back to it if that
 * didn't reach the server. A changed server key needs a new registration.
 * One registration goes at a time, since two at once can leave an address
 * that never works.
 */
package dev.timmo.upkeep

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.util.concurrent.Executors
import org.json.JSONObject
import org.unifiedpush.android.connector.UnifiedPush
import org.unifiedpush.android.connector.data.PushEndpoint

object UpkeepPush {
  /** How long a registration can go unanswered before another may be tried. */
  private const val LAPSE_MS = 30_000L

  private val io = Executors.newSingleThreadExecutor()
  private val main = Handler(Looper.getMainLooper())

  // All that follows is read and written on the main thread only

  /** Told `subscribed` or `default` once the server has the endpoint, as the view's `pushState`. */
  private val waiting = mutableListOf<(String) -> Unit>()

  /** Whether a registration tried since the app started hasn't reached the server. */
  var unsent = false
    private set

  /** Counts each time pushes are turned off, here or by the distributor, so a registration already on its way stops. */
  private var turn = 0

  /** The `turn` of the registration on its way, or null. Another request of that turn joins it. */
  private var pending: Int? = null

  /**
   * Whether the push service has been asked and hasn't answered. Until
   * `unregister`, a later turn would register the same one, so it joins too.
   */
  private var asking = false

  /** Whether the person asked for the one on its way, or for one that joined it. */
  private var pickable = false

  /** When the one on its way was last set off. */
  private var since = 0L

  /** Whether the one on its way was set off recently enough to be waited for. */
  private fun recent() = SystemClock.elapsedRealtime() - since < LAPSE_MS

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

    if ((pending == started || asking) && recent()) {
      pickable = pickable || asked
      waiting.add(done)
      return
    }

    pending = started
    asking = false
    pickable = asked
    since = SystemClock.elapsedRealtime()

    io.execute {
      val key = runCatching { Rpc.call(address, token, "notifier.publicKey") as String }.getOrNull()

      main.post {
        if (turn != started) return@post done("default")

        waiting.add(done)

        if (key == null) return@post finish("default", started)

        Address.setPushWanted(activity, true)
        replaceForKey(activity, address, key)
        register(activity, address, key)
      }
    }
  }

  /** A saved distributor is used as it is, since looking for one again can open a picker. */
  private fun register(activity: Activity, address: String, key: String) {
    val started = turn
    // The picker can answer after pushes were turned off, and a slow one after another has asked
    val send = {
      if (turn == started && !(asking && recent())) {
        asking = true
        since = SystemClock.elapsedRealtime()
        UnifiedPush.register(activity, address, Build.MODEL, key)
      }
    }

    if (UnifiedPush.getSavedDistributor(activity) != null) return send()

    if (!pickable) {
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
      if (!found) {
        val link = Intent(Intent.ACTION_VIEW, Uri.parse("unifiedpush://link"))
        val flags = PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_DEFAULT_ONLY.toLong())

        // The picker only opens when several apps answer its link, so the person closed it: pushes stay off
        if (activity.packageManager.queryIntentActivities(link, flags).size > 1) {
          if (turn == started) unsubscribe(activity)
          return@tryUseCurrentOrDefaultDistributor
        }

        // No distributor app the picker can open: use the one embedded in the app
        UnifiedPush.saveDistributor(activity, activity.packageName)
      }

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

    if (saved != null && saved != next) {
      UnifiedPush.unregister(context, saved)
      // The next registration is a new one, so it needn't wait for this one's answer
      asking = false
    }

    turn++
    unsent = false
    Address.setPushWanted(context, false)
    Address.setSubscription(context, null)
    Address.setReplaced(context, if (next == null || next == saved) ids.distinct() else emptyList())
    // Nothing still on its way will answer, so what waits is answered now
    finish("default")
  }

  /** The distributor can call these three off the main thread, and its service can be gone before they're done. */
  internal fun onEndpoint(service: Context, instance: String, endpoint: PushEndpoint) {
    val context = service.applicationContext

    main.post {
      val keys = endpoint.pubKeySet

      asking = false

      if (instance != Address.get(context) || keys == null || !Address.pushWanted(context)) return@post finish("default")

      val subscription =
        JSONObject()
          .put("endpoint", endpoint.url)
          .put("keys", JSONObject().put("p256dh", keys.pubKey).put("auth", keys.auth))
          .put("label", Build.MODEL)

      val token = Address.token(context)
      val started = turn

      unsent = true
      // A later turn's, when this answers for it
      pending = started
      since = SystemClock.elapsedRealtime()

      io.execute {
        val id =
          runCatching { (Rpc.call(instance, token, "notifier.subscribe", subscription) as JSONObject).getString("id") }.getOrNull()

        main.post save@{
          if (id == null) return@save finish("default", started)

          // Turned off, signed out or moved while this was on its way
          if (turn != started || !Address.pushWanted(context)) {
            io.execute { drop(instance, token, id) }
            return@save finish("default", started)
          }

          // The ones this takes the place of go only now, and any that can't be dropped are tried again next time
          val old = (Address.replaced(context) + listOfNotNull(Address.subscription(context))).distinct().filter { it != id }

          Address.setSubscription(context, id)
          Address.setReplaced(context, old)
          unsent = false

          io.execute {
            val left = old.filterNot { drop(instance, token, it) }

            main.post {
              // Turning off meanwhile has its own list of what's left to drop
              if (turn == started) Address.setReplaced(context, left)
              finish("subscribed", started)
            }
          }
        }
      }
    }
  }

  internal fun onFailed() {
    main.post {
      asking = false
      unsent = true
      finish("default")
    }
  }

  /** The distributor dropped the registration, so the server's subscription goes too. */
  internal fun onUnregistered(service: Context, instance: String) {
    val context = service.applicationContext

    main.post {
      if (instance != Address.get(context)) return@post

      val ids = listOfNotNull(Address.subscription(context)) + Address.replaced(context)
      val token = Address.token(context)

      turn++
      asking = false
      unsent = false
      Address.setPushWanted(context, false)
      Address.setSubscription(context, null)
      Address.setReplaced(context, emptyList())
      finish("default")

      io.execute { ids.forEach { drop(instance, token, it) } }
    }
  }

  /** Takes a subscription off the server's list, and says whether it's off it, which one already gone is. */
  private fun drop(address: String, token: String?, id: String): Boolean =
    runCatching { Rpc.call(address, token, "notifier.unsubscribe", JSONObject().put("id", id)) }
      .fold({ true }, { it is Rpc.Failed && it.message == "SubscriptionNotFound" })

  /**
   * Answers what waits, and ends the registration on its way. The turn `ended`
   * does neither once it has passed: what waited for it was answered then.
   */
  private fun finish(state: String, ended: Int = turn) {
    if (ended != turn) return

    pending = null

    val done = waiting.toList()

    waiting.clear()
    done.forEach { it(state) }
  }
}
