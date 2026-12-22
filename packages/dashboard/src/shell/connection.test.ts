/**
 * Property tests for what the page offers its socket: `upkeep.rpc` always
 * first, every offer a valid subprotocol whatever was pasted as the token
 * (so `new WebSocket` never throws on it), a real token always offered, and
 * the stored token trimmed, with a blank one meaning none.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { bearerProtocol, rpcSocketProtocol } from "@upkeep/api/protocol";
import { offeredProtocols } from "./connection.ts";
import { storedToken } from "./token.ts";

const subprotocol = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const base64Url = gen.constantFrom(
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".split(
    "",
  ),
);

const secret = gen
  .stringOf(base64Url, { minLength: 1, maxLength: 43 })
  .map((body) => `upk_${body}`);

const around = gen.constantFrom("", " ", "\n", "\t", " \r\n");

propTest(
  "every offer is a valid subprotocol, upkeep.rpc first, whatever the token",
  property(gen.string({ maxLength: 60, charset: "unicode" }), (pasted) => {
    const offered = offeredProtocols(pasted);

    expect(offered[0]).toBe(rpcSocketProtocol);

    for (const protocol of offered)
      expect(subprotocol.test(protocol)).toBe(true);
  }),
);

propTest(
  "a real token, pasted with whitespace around it, is trimmed and offered",
  property(secret, around, around, (token, before, after) => {
    const stored = storedToken(`${before}${token}${after}`);

    expect(stored).toBe(token);
    expect(offeredProtocols(token)).toEqual([
      rpcSocketProtocol,
      bearerProtocol(token),
    ]);
  }),
);

propTest(
  "a blank stored token is none",
  property(around, around, (before, after) => {
    expect(storedToken(`${before}${after}`)).toBeUndefined();
    expect(storedToken(null)).toBeUndefined();
  }),
);
