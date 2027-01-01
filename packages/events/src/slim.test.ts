/**
 * The events Worker on recorded deliveries: each slims to the `github.Event`
 * the server decodes, a bad signature queues nothing, and only what an
 * automation triggers on is queued, never a whole body.
 */
import { expect, test } from "bun:test";
import { Event } from "@upkeep/api/github/Schema";
import { Effect, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import {
  checkSuiteFailed,
  heads,
  noise,
  pullRequestOpened,
  pushWithTrailer,
  pushWithoutTrailer,
  type Recorded,
  releasePublished,
  workflowRunGreenOnFeature,
  workflowRunRed,
} from "./fixtures.ts";
import { type Env, handle } from "./handle.ts";
import { verify } from "./signature.ts";
import { madeBy, slim } from "./slim.ts";

const receivedAt = Date.UTC(2026, 11, 19, 12);
const received = "2026-12-19T12:00:00.000Z";

const slimmed = (recorded: Recorded) =>
  Option.getOrThrow(slim({ ...recorded, receivedAt }));

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Event));

const sign = async (secret: string, body: string) => {
  const encoder = new TextEncoder();

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(body)),
  );

  return `sha256=${mac.toHex()}`;
};

test("a push says whether it changed a file a dependency run looks at, and nothing when it can't tell", () => {
  const changed = (
    commits?: ReadonlyArray<
      Partial<Record<"added" | "modified" | "removed", ReadonlyArray<string>>>
    >,
  ) =>
    slimmed({
      ...pushWithTrailer,
      body: JSON.stringify({
        ...JSON.parse(pushWithTrailer.body),
        commits,
      }),
    }).dependencies;

  expect(
    changed([{ modified: ["src/package.ts"], added: ["README.md"] }]),
  ).toBe(false);

  for (const path of [
    "package.json",
    "packages/api/package.json",
    "bun.lock",
    "mise.toml",
    "mise.lock",
    ".github/workflows/ci.yml",
    "renovate.json",
  ])
    expect(changed([{ modified: ["src/index.ts"] }, { removed: [path] }])).toBe(
      true,
    );

  expect(changed()).toBeUndefined();
  expect(changed([])).toBeUndefined();
});

test("a push with an Upkeep trailer keeps the run that made it", () => {
  expect(slimmed(pushWithTrailer)).toEqual({
    delivery: "d-push-trailer",
    dependencies: false,
    event: "push",
    repo: "timmo001/upkeep",
    sha: heads.main,
    ref: "refs/heads/main",
    defaultBranch: true,
    actor: "timmo001",
    bot: false,
    madeBy: "run_01",
    receivedAt: received,
  });
});

test("a push without one, on a feature branch, has no madeBy and isn't on the default branch", () => {
  const event = slimmed(pushWithoutTrailer);

  expect(event).toEqual({
    delivery: "d-push-plain",
    dependencies: false,
    event: "push",
    repo: "timmo001/upkeep",
    sha: heads.feature,
    ref: "refs/heads/feature/events",
    defaultBranch: false,
    actor: "timmo001",
    bot: false,
    receivedAt: received,
  });
  expect(event).not.toHaveProperty("madeBy");
});

test("a red workflow run on the default branch keeps its conclusion, workflow and page", () => {
  expect(slimmed(workflowRunRed)).toEqual({
    delivery: "d-run-red",
    event: "workflow_run",
    action: "completed",
    repo: "timmo001/upkeep",
    sha: heads.main,
    ref: "refs/heads/main",
    defaultBranch: true,
    conclusion: "failure",
    workflow: "CI",
    url: "https://github.com/timmo001/upkeep/actions/runs/99",
    actor: "github-actions[bot]",
    bot: true,
    receivedAt: received,
  });
});

test("a green workflow run on a feature branch isn't on the default branch", () => {
  expect(slimmed(workflowRunGreenOnFeature)).toMatchObject({
    conclusion: "success",
    ref: "refs/heads/feature/events",
    defaultBranch: false,
  });
});

test("a pull request keeps its number, page and head, with no default branch of its own", () => {
  const event = slimmed(pullRequestOpened);

  expect(event).toEqual({
    delivery: "d-pr",
    event: "pull_request",
    action: "opened",
    repo: "timmo001/upkeep",
    sha: heads.feature,
    ref: "refs/heads/feature/events",
    number: 42,
    url: "https://github.com/timmo001/upkeep/pull/42",
    actor: "timmo001",
    bot: false,
    receivedAt: received,
  });
  expect(event).not.toHaveProperty("defaultBranch");
});

test("a release says which repository published which version", () => {
  expect(slimmed(releasePublished)).toEqual({
    delivery: "d-release",
    event: "release",
    action: "published",
    repo: "timmo001/upkeep",
    url: "https://github.com/timmo001/upkeep/releases/tag/v1.4.0",
    package: "timmo001/upkeep",
    version: "1.4.0",
    actor: "timmo001",
    bot: false,
    receivedAt: received,
  });
});

test("a package event names the package and its version", () => {
  const event = slimmed({
    id: "d-package",
    event: "package",
    body: JSON.stringify({
      action: "published",
      package: {
        name: "upkeep",
        namespace: "timmo001",
        package_type: "npm",
        package_version: { version: "1.4.0" },
      },
      repository: { full_name: "timmo001/upkeep" },
      sender: { login: "timmo001", type: "User" },
    }),
  });

  expect(event).toMatchObject({
    package: "@timmo001/upkeep",
    version: "1.4.0",
  });
});

test("a failed check suite keeps its head, branch and conclusion", () => {
  expect(slimmed(checkSuiteFailed)).toEqual({
    delivery: "d-suite",
    event: "check_suite",
    action: "completed",
    repo: "timmo001/upkeep",
    sha: heads.main,
    ref: "refs/heads/main",
    defaultBranch: true,
    conclusion: "failure",
    actor: "timmo001",
    bot: false,
    receivedAt: received,
  });
});

test("every recorded delivery decodes with the server's schema and never carries the body", () => {
  for (const recorded of [
    pushWithTrailer,
    pushWithoutTrailer,
    workflowRunRed,
    workflowRunGreenOnFeature,
    pullRequestOpened,
    releasePublished,
    checkSuiteFailed,
  ]) {
    const text = JSON.stringify(slimmed(recorded));

    expect(String(decode(text).delivery)).toBe(recorded.id);
    expect(text).not.toContain(noise);
    expect(text.length).toBeLessThan(recorded.body.length);
  }
});

test("a body that isn't a payload with a repository isn't slimmed", () => {
  for (const body of ["{}", "not json", '{"repository":{}}'])
    expect(slim({ id: "d", event: "push", body, receivedAt })).toEqual(
      Option.none(),
    );
});

test("a trailer is in the last paragraph after the subject, and names one run", () => {
  expect(madeBy("Subject\n\nUpkeep-Run: run_9")).toBe("run_9");
  expect(
    madeBy("Subject\n\nBody\n\nSigned-off-by: A\nUpkeep-Run: run_9\n"),
  ).toBe("run_9");
  expect(madeBy("Subject\r\n\r\nupkeep-run: run_9\r\n")).toBe("run_9");
  expect(madeBy("Upkeep-Run: run_9")).toBeUndefined();
  expect(madeBy("Subject\n\nUpkeep-Run: run_9\n\nMore text")).toBeUndefined();
  expect(madeBy("Subject\n\nUpkeep-Run: two words")).toBeUndefined();
});

test("only a signature from the webhook secret passes", async () => {
  const body = '{"zen":"Keep it logically awesome."}';
  const signature = await sign("secret", body);

  expect(await verify("secret", body, signature)).toBe(true);
  expect(await verify("other", body, signature)).toBe(false);
  expect(await verify("secret", `${body} `, signature)).toBe(false);
  expect(await verify("secret", body, null)).toBe(false);
  expect(await verify("secret", body, "sha256=zz")).toBe(false);
  expect(await verify("", body, signature)).toBe(false);
});

const triggers = JSON.stringify([
  { event: "push" },
  { event: "workflow_run", actions: ["completed"] },
  { event: "pull_request", actions: ["opened", "synchronize"] },
  { event: "release", actions: ["published"] },
]);

const queued = () => {
  const sent: Array<string> = [];

  const env = (overrides: Partial<Env> = {}): Env => ({
    EVENTS: {
      send: (body) => {
        sent.push(body);

        return Promise.resolve();
      },
    },
    WEBHOOK_SECRET: "secret",
    EVENT_TRIGGERS: triggers,
    ...overrides,
  });

  return { sent, env };
};

const deliver = async (
  recorded: Recorded,
  env: Env,
  signature?: string | null,
  method = "POST",
) => {
  const headers = new Headers({
    "x-github-event": recorded.event,
    "x-github-delivery": recorded.id,
  });

  const signed =
    signature === undefined ? await sign("secret", recorded.body) : signature;

  if (signed !== null) headers.set("x-hub-signature-256", signed);

  const request = new Request("https://events.example/", {
    method,
    headers,
    ...(method === "POST" && { body: recorded.body }),
  });

  return Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(receivedAt);

      return yield* handle(request, env);
    }).pipe(Effect.provide(TestClock.layer())),
  );
};

test("a signed delivery is slimmed and queued with the Worker's receive time", async () => {
  const { sent, env } = queued();
  const response = await deliver(workflowRunRed, env());

  expect(response.status).toBe(202);
  expect(sent).toHaveLength(1);
  expect(JSON.parse(sent[0] ?? "")).toEqual(slimmed(workflowRunRed));
  expect(decode(sent[0] ?? "").receivedAt.epochMilliseconds).toBe(receivedAt);
});

test("a bad or missing signature is a 401 and nothing is queued", async () => {
  const { sent, env } = queued();

  const wrong = await deliver(
    workflowRunRed,
    env(),
    await sign("other", workflowRunRed.body),
  );

  const missing = await deliver(workflowRunRed, env(), null);
  const unset = await deliver(workflowRunRed, env({ WEBHOOK_SECRET: "" }));

  expect([wrong.status, missing.status, unset.status]).toEqual([401, 401, 401]);
  expect(sent).toEqual([]);
});

test("only what an automation can trigger on is queued", async () => {
  const { sent, env } = queued();

  const closed = {
    id: "d-closed",
    event: "pull_request",
    body: JSON.stringify({
      action: "closed",
      pull_request: {
        number: 42,
        head: { ref: "feature/events", sha: heads.feature },
      },
      repository: { full_name: "timmo001/upkeep" },
      sender: { login: "timmo001", type: "User" },
    }),
  } satisfies Recorded;

  const issue = {
    id: "d-issue",
    event: "issues",
    body: JSON.stringify({
      action: "opened",
      issue: { number: 3 },
      repository: { full_name: "timmo001/upkeep" },
      sender: { login: "timmo001", type: "User" },
    }),
  } satisfies Recorded;

  const responses = await Promise.all([
    deliver(closed, env()),
    deliver(issue, env()),
    deliver(checkSuiteFailed, env()),
  ]);

  expect(responses.map((response) => response.status)).toEqual([202, 202, 202]);
  expect(sent).toEqual([]);

  await deliver(pushWithTrailer, env());
  await deliver(pullRequestOpened, env());

  expect(sent).toHaveLength(2);
});

test("a duplicate delivery is queued again for the server to de-duplicate", async () => {
  const { sent, env } = queued();

  await deliver(pushWithTrailer, env());
  await deliver(pushWithTrailer, env());

  expect(sent).toHaveLength(2);
  expect(sent[0]).toBe(sent[1]);
});

test("a ping is acknowledged, a GET is refused, and a broken setup queues nothing", async () => {
  const { sent, env } = queued();

  const ping = { id: "d-ping", event: "ping", body: '{"zen":"ok"}' };

  const failing = env({
    EVENTS: { send: () => Promise.reject(new Error("queue down")) },
  });

  expect((await deliver(ping, env())).status).toBe(204);
  expect((await deliver(ping, env(), undefined, "GET")).status).toBe(405);
  expect(
    (await deliver(pushWithTrailer, env({ EVENT_TRIGGERS: "not json" })))
      .status,
  ).toBe(500);
  expect((await deliver(pushWithTrailer, failing)).status).toBe(500);
  expect(sent).toEqual([]);
});
