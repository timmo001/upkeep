/**
 * The app's process. A press on a notification's button can start it with
 * neither the activity nor the push service, so the sender for those presses
 * is installed here.
 */
package dev.timmo.upkeep

import android.app.Application
import dev.timmo.groundwork.shell.Push

class UpkeepApp : Application() {
  override fun onCreate() {
    super.onCreate()
    Push.actionSender = Answers
  }
}
