/**
 * Moving down a model list: each real failure OpenCode reported sorts into
 * its class, a limit's reset time comes from the error or defaults to an hour,
 * and `choose` only ever returns an entry that isn't cooled down, isn't the
 * one being left, can hold the session at 90% and, for a context move, has a
 * bigger window, and always the first such one.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Profile } from "@upkeep/api/sessions/Schema";
import { DateTime } from "effect";
import {
  choose,
  classify,
  cooldownUntil,
  type Limits,
  modelOf,
  refOf,
  refusedOf,
  resetOf,
} from "./failover.ts";

const now = DateTime.makeUnsafe("2026-12-21T12:00:00Z");

/** A reply GitHub Copilot's safeguards refused, as OpenCode reported it. */
const blocked = {
  type: "provider.content-filter",
  message: "Cyber safeguards flagged this message",
};

const weekly = {
  type: "provider.quota",
  message:
    "You've hit your individual spend limit · run /usage-credits to ask your admin for a higher limit · your weekly limit resets Dec 18, 3pm (Europe/London) Resets at 12/18/2026, 3:00:00 PM GMT.",
  retryAfterMs: 104190214,
};

test("each failure OpenCode has reported sorts into its class", () => {
  expect(classify(weekly)).toBe("limit");
  expect(classify({ type: "provider.rate-limit", message: "slow down" })).toBe(
    "limit",
  );
  expect(classify({ type: "unknown", message: "x", status: 429 })).toBe(
    "limit",
  );
  expect(
    classify({
      type: "provider.invalid-request",
      message: "prompt is too long: 250000 tokens > 200000 maximum",
      status: 400,
    }),
  ).toBe("context");
  expect(
    classify({
      type: "provider.unknown",
      message: "Context overflow: please use /compact",
    }),
  ).toBe("context");
  expect(
    classify({
      type: "provider.transport",
      message: "Connection lost while reading the response: ECONNRESET",
      status: 200,
    }),
  ).toBe("provider");
  expect(classify({ type: "provider.error", message: "x", status: 503 })).toBe(
    "provider",
  );
  expect(
    classify({ type: "provider.unknown", message: "Overloaded", status: 529 }),
  ).toBe("provider");

  // Cut off rather than wrong, though OpenCode calls it an invalid request
  for (const status of [408, 499])
    expect(
      classify({
        type: "provider.invalid-request",
        message: `Provider request failed with HTTP ${status}`,
        status,
      }),
    ).toBe("provider");

  for (const status of [400, 422])
    expect(
      classify({
        type: "provider.invalid-request",
        message: `Provider request failed with HTTP ${status}`,
        status,
      }),
    ).toBe("other");

  expect(classify(blocked)).toBe("blocked");

  for (const other of [
    { type: "aborted", message: "Step interrupted" },
    { type: "unknown", message: "Directory not found: /x" },
    {
      type: "provider.unknown",
      message: "Claude Code process exited with code 143",
    },
  ])
    expect(classify(other)).toBe("other");

  // Words count only where there's no type to go by
  expect(
    classify(
      refusedOf(
        "OpenCode refused: Provider blocked the response: Cyber safeguards flagged this message",
      ),
    ),
  ).toBe("blocked");
  expect(classify({ type: "unknown", message: "content policy" })).toBe(
    "other",
  );
});

test("a model that isn't signed in is a kind of its own, and a 403 or a tool's own 401 isn't", () => {
  for (const signedOut of [
    // Claude Code's, as claude-agent turns failed with them
    {
      type: "provider.unknown",
      message:
        "Claude Code is not logged in. Run `claude auth login` in a terminal.",
    },
    {
      type: "provider.unknown",
      message:
        'Claude Code is not logged in. Run `CLAUDE_CONFIG_DIR="/x" claude auth login` in a terminal.',
    },
    {
      type: "provider.unknown",
      message:
        "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs",
    },
    {
      type: "provider.unknown",
      message:
        "Claude Code is not installed. Install it, then run `claude auth login`.",
    },
    // OpenCode's own for a provider's 401, which is how Copilot's arrives
    {
      type: "provider.auth",
      message: "unauthorized: token expired",
      status: 401,
    },
    { type: "provider.auth", message: "Sign in again" },
    { type: "provider.auth", message: "403 Forbidden: sign in again" },
    {
      type: "provider.invalid-request",
      message: "Unauthorized",
      status: 401,
    },
    refusedOf(
      "OpenCode refused (500): Claude Code is not logged in. Run `claude auth login` in a terminal.",
    ),
  ])
    expect(classify(signedOut)).toBe("auth");

  for (const other of [
    {
      type: "provider.auth",
      message: "Access to this endpoint is forbidden",
      status: 403,
    },
    { type: "provider.auth", message: "Access forbidden (403)" },
    { type: "unknown", message: "the server answered 401", status: 401 },
    { type: "unknown", message: "gh: you are not logged in" },
    refusedOf("OpenCode refused (401): Unauthorized"),
  ])
    expect(classify(other)).toBe("other");

  // Which of the two it comes to takes the computer's list
  expect(
    classify({
      type: "provider.no-route",
      message: "Model unavailable: github-copilot/claude-opus-5.5",
    }),
  ).toBe("route");
});

test("a refused start is sorted from the worker's words, status included", () => {
  expect(
    classify(refusedOf("OpenCode refused (429): rate limit reached")),
  ).toBe("limit");
  expect(classify(refusedOf("OpenCode refused (502): bad gateway"))).toBe(
    "provider",
  );
  expect(classify(refusedOf("OpenCode is down"))).toBe("other");
});

test("a limit lifts at the provider's wait, a time in its words, or an hour on", () => {
  expect(
    DateTime.toEpochMillis(resetOf(weekly, now) ?? now) -
      DateTime.toEpochMillis(now),
  ).toBe(104190214);

  // a wait beyond 31 days isn't believed: an hour on
  expect(
    DateTime.formatIso(
      cooldownUntil(
        { message: "limit", retryAfterMs: 32 * 24 * 3_600_000 },
        now,
      ),
    ),
  ).toBe("2026-12-21T13:00:00.000Z");
  expect(
    DateTime.formatIso(
      cooldownUntil(
        { message: "limit", retryAfterMs: 31 * 24 * 3_600_000 },
        now,
      ),
    ),
  ).toBe("2027-01-21T12:00:00.000Z");

  const early = DateTime.makeUnsafe("2026-12-17T12:00:00Z");

  const named = resetOf({ message: weekly.message }, early);

  expect(named === undefined ? "" : DateTime.formatIso(named)).toBe(
    "2026-12-18T15:00:00.000Z",
  );

  // already past, so not believed: an hour on
  expect(
    DateTime.formatIso(cooldownUntil({ message: weekly.message }, now)),
  ).toBe("2026-12-21T13:00:00.000Z");
  expect(
    DateTime.formatIso(
      cooldownUntil({ message: "resets at 2026-12-22T09:00:00Z" }, now),
    ),
  ).toBe("2026-12-22T09:00:00.000Z");
  expect(DateTime.formatIso(cooldownUntil({ message: "no word" }, now))).toBe(
    "2026-12-21T13:00:00.000Z",
  );
});

test("a profile splits into the model ref a switch takes", () => {
  expect(refOf(Profile.make("claude-agent/opus#xhigh"))).toEqual({
    providerID: "claude-agent",
    id: "opus",
    variant: "xhigh",
  });
  expect(refOf(Profile.make("github-copilot/claude-haiku-5.5"))).toEqual({
    providerID: "github-copilot",
    id: "claude-haiku-5.5",
  });
  expect(modelOf("claude-agent/opus#xhigh")).toBe("claude-agent/opus");
});

const entries = [
  "claude-agent/opus#high",
  "github-copilot/claude-opus-5.5#high",
  "github-copilot/gemini-4-neon#high",
  "github-copilot/claude-haiku-5.5",
].map((each) => Profile.make(each));

const sizes = [100, 432_000, 1_000_000, 50_000];

const limits: Limits = new Map(
  entries.map((each, index) => [modelOf(each), { context: sizes[index] ?? 0 }]),
);

propTest(
  "the entry chosen is the first one that isn't cooled, left or too small",
  property(
    gen.array(gen.bool(), { minLength: 4, maxLength: 4 }),
    gen.int({ min: 0, max: 4 }),
    gen.option(gen.int({ min: 0, max: 1_000_000 }), { nil: undefined }),
    gen.option(gen.int({ min: 0, max: 3 }), { nil: undefined }),
    (cooledFlags, from, need, leavingAt) => {
      const cooled = new Set(
        entries.flatMap((each, index) =>
          cooledFlags[index] === true ? [modelOf(each)] : [],
        ),
      );

      const leaving =
        leavingAt === undefined ? undefined : modelOf(entries[leavingAt] ?? "");

      const chosen = choose({
        models: entries,
        from,
        cooled,
        limits,
        need,
        leaving,
      });

      const eligible = entries.flatMap((each, index) => {
        const size = sizes[index] ?? 0;

        return index >= from &&
          !cooled.has(modelOf(each)) &&
          modelOf(each) !== leaving &&
          (need === undefined || size * 0.9 >= need)
          ? [index]
          : [];
      });

      expect(chosen?.index).toBe(eligible[0]);
    },
  ),
);

test("a context move only takes a bigger window, and an unknown limit fits a start", () => {
  const models = entries.slice(0, 3);

  // From the 432k model, the next bigger is the 1M one, never the 100 token one
  expect(
    choose({
      models,
      from: 0,
      cooled: new Set(),
      limits,
      leaving: "github-copilot/claude-opus-5.5",
      larger: 432_000,
    })?.profile,
  ).toBe(entries[2]);

  expect(
    choose({ models, from: 0, cooled: new Set(), limits: new Map(), need: 9e9 })
      ?.index,
  ).toBe(0);
});
