/**
 * The link a pairing code is shown as. The Android app reads the QR code as a
 * pairing link (`parsePairingLink`), which is the service's base URL with the
 * code, so the bare code can't go in it. The base is the one the dashboard is
 * served under, with its path kept, so `./` from the link's service is the
 * server's root, where the app redeems the code.
 */
import { pairingUrl } from "@timmo001/groundwork-pwa/pairing";

export const pairingLink = (base: string, code: string) =>
  pairingUrl({ service: new URL(".", base).href, code });
