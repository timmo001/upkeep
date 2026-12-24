/**
 * The address page's script. The page asks for Upkeep's address, typed in or
 * read from a pairing code, and hands it to the app's Kotlin, which keeps it
 * and opens Upkeep there. A pairing code is redeemed first, at Infra's
 * pairing over HTTP, so the phone opens Upkeep already holding its own token.
 * Whatever signs in before Upkeep, such as Authelia with a passkey, shows in
 * the app as in a browser. When the address can't be reached, the app comes
 * back here and says so.
 */
import "@fontsource-variable/mona-sans";
import "@timmo001/groundwork-tokens/themes.css";
import "./index.css";
import "@timmo001/groundwork-ui";
import { connectMobile } from "@timmo001/groundwork-mobile/view";
import {
  normalizePairingCode,
  parsePairingLink,
} from "@timmo001/groundwork-pwa/pairing";
import { GwCard, GwInput } from "@timmo001/groundwork-ui";
import { Schema } from "effect";
import mobileConfig from "../mobile.config.ts";
import { completePairingPath, readAddress } from "./address.ts";

/** The address the app keeps, empty before there's one. */
const Address = Schema.Struct({ url: Schema.String });

const Phone = Schema.Struct({ name: Schema.String });

/** A redeemed pairing code: the phone's own token and its name. */
const Redeemed = Schema.Struct({ token: Schema.String, name: Schema.String });

/** An element of the page, if it's there and of the type it should be. */
const find = <E extends Element>(
  selector: string,
  type: abstract new () => E,
): E | null => {
  const found = document.querySelector(selector);

  return found instanceof type ? found : null;
};

const form = find("form.address", HTMLFormElement);
const input = find("gw-input[name=address]", GwInput);
const codeInput = find("gw-input[name=code]", GwInput);
const addressError = find(".address-error", HTMLElement);
const scanError = find(".scan-error", HTMLElement);
const unreachable = find("gw-card#unreachable", GwCard);

const say = (where: Element | null, message: string) => {
  if (where !== null) where.textContent = message;
};

// This page has no box for a share, so its files go back to the shell. One the
// app opened with arrives while this is still connecting
const connecting = connectMobile(mobileConfig, {
  onShare: (share) => {
    void connecting.then(async (connected) => {
      await connected.releaseShare(share.files?.map((file) => file.id) ?? []);

      // With an address kept, the phone is past pairing
      say(
        find(".shared", HTMLElement),
        (await connected.call("address", Address)).url === ""
          ? "Pair this phone with Upkeep first, then share again."
          : "What you shared wasn't kept. Share it again once Upkeep opens.",
      );
    });
  },
});

const mobile = await connecting;

/** Whether an address is on the home network, which Android 17 asks about first. */
const onLocalNetwork = ({ hostname }: URL) =>
  /^(10|127)\./u.test(hostname) ||
  hostname.startsWith("192.168.") ||
  /^172\.(1[6-9]|2\d|3[01])\./u.test(hostname) ||
  /^\[(fc|fd|fe80)/iu.test(hostname) ||
  hostname.endsWith(".local") ||
  !hostname.includes(".");

/** Whether the app may reach an address, asking about the home network first. */
const reachable = async (address: URL, where: Element | null) => {
  if (onLocalNetwork(address) && (await mobile.localNetwork()) !== "granted") {
    say(
      where,
      "Upkeep is on your home network, so the app needs to be allowed to reach it. Allow it in the app's settings, then try again.",
    );

    return false;
  }

  return true;
};

/** Has the app keep an address, and a token if paired, and open it. */
const open = async (
  address: URL,
  where: Element | null,
  paired?: { readonly token: string; readonly name: string },
) => {
  if (!(await reachable(address, where))) return;

  const params = {
    url: address.href,
    token: paired?.token ?? "",
    tokenName: paired?.name ?? "",
  };

  await mobile.call("open", Schema.Boolean, params);
};

/**
 * Redeems a pairing code for this phone's own token, then opens Upkeep with
 * it. The app's Kotlin makes the request, as the server doesn't allow calls
 * from the app's own page.
 */
const pair = async (address: URL, code: string, where: Element | null) => {
  if (!(await reachable(address, where))) return;

  const redeemed = await Promise.resolve()
    .then(() => mobile.call("phone", Phone))
    .then((phone) =>
      mobile.call("redeem", Redeemed, {
        url: new URL(completePairingPath, address).href,
        code,
        name: phone.name,
      }),
    )
    .catch((error: Error) => {
      say(
        where,
        `Upkeep didn't accept that code (${error.message}). Pairing codes work once and expire after a few minutes; make a new one and try again.`,
      );

      return undefined;
    });

  if (redeemed !== undefined) await open(address, where, redeemed);
};

form?.addEventListener("submit", (event) => {
  event.preventDefault();
  say(addressError, "");

  const address = readAddress(input?.value ?? "");

  if (address === undefined) {
    say(
      addressError,
      "That isn't an address. Type it as you would in a browser, such as https://upkeep.example.com.",
    );

    return;
  }

  const code = normalizePairingCode(codeInput?.value ?? "");

  void (code === ""
    ? open(address, addressError)
    : pair(address, code, addressError));
});

document.querySelector("gw-button.scan")?.addEventListener("click", () => {
  say(scanError, "");

  void mobile
    .scanQr({ hint: "Scan the pairing code Upkeep shows" })
    .then((text) => {
      if (text === undefined) return;

      const link = parsePairingLink(text);

      if (link === undefined) {
        say(scanError, "That isn't one of Upkeep's pairing codes.");

        return;
      }

      // The server's root, from the service the link names
      const address = readAddress(new URL("./", link.service).href);

      if (address !== undefined) void pair(address, link.code, scanError);
    })
    .catch(() =>
      say(
        scanError,
        "The camera didn't open. Allow the app to use it, or type the address instead.",
      ),
    );
});

const { url } = await mobile.call("address", Address);

if (url !== "" && input !== null) input.value = url;

// The app comes back here when the address doesn't answer
if (
  url !== "" &&
  unreachable !== null &&
  new URLSearchParams(location.search).has("unreachable")
) {
  unreachable.hidden = false;
  say(
    unreachable.querySelector(".status"),
    `Nothing answered at ${url}. Check that Upkeep is running and this phone is on a network that reaches it, or change the address below.`,
  );
  unreachable
    .querySelector("gw-button.retry")
    ?.addEventListener("click", () => {
      const address = readAddress(url);

      if (address !== undefined) void open(address, addressError);
    });
}
