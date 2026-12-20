/**
 * Properties of the pairing link Settings shows: for a dashboard served at the
 * root or under a path, the link reads back with `parsePairingLink` to the
 * same code and a service whose `./` is the server's root, where the Android
 * app redeems the code, so a scanned QR code is never "not one of Upkeep's".
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { parsePairingLink } from "@timmo001/groundwork-pwa/pairing";
import { pairingLink } from "./pairing.ts";

const characters = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789".split("");

const served = gen.record({
  scheme: gen.constantFrom("http", "https"),
  host: gen.constantFrom("upkeep.example.com", "station:8123", "192.168.1.5"),
  path: gen.array(
    gen.constantFrom("api", "hassio_ingress", "a1b2", "up keep"),
    {
      minLength: 0,
      maxLength: 3,
    },
  ),
  code: gen.array(gen.constantFrom(...characters), {
    minLength: 8,
    maxLength: 12,
  }),
});

propTest(
  "the link parses back to its code and a service rooted where the dashboard is served",
  property(served, ({ scheme, host, path, code }) => {
    const root = `${scheme}://${host}/${path.map((part) => `${encodeURIComponent(part)}/`).join("")}`;
    const text = code.join("");
    const link = parsePairingLink(pairingLink(root, text));

    expect(link?.code).toBe(text);
    expect(new URL("./", link?.service).href).toBe(new URL(root).href);
    expect(new URL("api/pairing/complete", link?.service).href).toBe(
      `${new URL(root).href}api/pairing/complete`,
    );
  }),
);
