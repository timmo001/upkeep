/**
 * Property tests for `bearerOf`, which finds the dashboard's token among a
 * WebSocket upgrade's offered subprotocols: it finds it wherever the page
 * put it, as the browser sends the list, and finds none when it's missing.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { bearerProtocol, rpcSocketProtocol } from "@upkeep/api/protocol";
import { bearerOf } from "./socket.ts";

const base64Url = gen.constantFrom(
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".split(
    "",
  ),
);

const token = gen.stringOf(base64Url, { minLength: 1, maxLength: 43 });

const others = gen.array(
  gen.constantFrom(rpcSocketProtocol, "chat", "graphql-ws", "upkeep.other"),
  { minLength: 0, maxLength: 3 },
);

const spacing = gen.constantFrom(",", ", ", " ,  ");

propTest(
  "the token is found wherever it was offered",
  property(
    token,
    others,
    gen.int({ min: 0, max: 3 }),
    spacing,
    (secret, rest, at, comma) => {
      const offered: Array<string> = [...rest];

      offered.splice(
        Math.min(at, offered.length),
        0,
        bearerProtocol(`upk_${secret}`),
      );

      expect(bearerOf(offered.join(comma))).toEqual(`upk_${secret}`);
    },
  ),
);

propTest(
  "no token is found when none was offered",
  property(others, spacing, (rest, comma) => {
    expect(bearerOf(rest.join(comma))).toBeUndefined();
    expect(bearerOf(undefined)).toBeUndefined();
    expect(bearerOf(bearerProtocol(""))).toBeUndefined();
  }),
);
