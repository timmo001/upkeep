/**
 * Signing this device out: the token goes, with what's kept of its scope and
 * share shortcuts, the copy the service worker answers notifications from and
 * the one the Android app keeps, and the page starts again unpaired.
 */
import { clearAppToken, forgetSharing } from "../android-app.ts";
import { scopeKey, tokenKey } from "./token.ts";
import { forgetWorkerSession } from "./worker-session.ts";

export const signOut = () => {
  localStorage.removeItem(tokenKey);
  localStorage.removeItem(scopeKey);
  forgetSharing();
  void Promise.all([clearAppToken(), forgetWorkerSession()]).then(() =>
    location.reload(),
  );
};
