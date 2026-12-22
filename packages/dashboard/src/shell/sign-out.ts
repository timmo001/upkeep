/**
 * Signing this device out: the token goes, with what's kept of its scope, the
 * copy the service worker answers notifications from and the one the Android
 * app keeps, and the page starts again unpaired.
 */
import { clearAppToken } from "../android-app.ts";
import { scopeKey, tokenKey } from "./remote.ts";
import { forgetWorkerSession } from "./worker-session.ts";

export const signOut = () => {
  localStorage.removeItem(tokenKey);
  localStorage.removeItem(scopeKey);
  void Promise.all([clearAppToken(), forgetWorkerSession()]).then(() =>
    location.reload(),
  );
};
