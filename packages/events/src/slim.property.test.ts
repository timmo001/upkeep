/**
 * Properties of the slimmer over any delivery: what it queues decodes with
 * the server's schema, carries no field the schema lacks, never copies the
 * body, and names a run (`madeBy`) exactly when a push's head commit has an
 * `Upkeep-Run` trailer.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Event } from "@upkeep/api/github/Schema";
import { Option, Schema } from "effect";
import { slim } from "./slim.ts";

const kinds = [
  "push",
  "workflow_run",
  "check_suite",
  "pull_request",
  "release",
  "package",
  "issues",
  "ping",
] as const;

const hex = gen.constantFrom(..."0123456789abcdef".split(""));

const sha = gen.oneOf(
  gen.stringOf(hex, { minLength: 40, maxLength: 40 }),
  gen.stringOf(hex, { minLength: 1, maxLength: 39 }),
);

const noise = "NOISE-never-queued";

const delivery = gen.record({
  kind: gen.constantFrom(...kinds),
  action: gen.option(gen.constantFrom("opened", "completed", "published"), {
    nil: undefined,
  }),
  repo: gen.constantFrom("timmo001/upkeep", "a/b", "x.y/z-w"),
  defaultBranch: gen.option(gen.constantFrom("main", "trunk"), {
    nil: undefined,
  }),
  branch: gen.option(gen.constantFrom("main", "trunk", "feature/x"), {
    nil: undefined,
  }),
  sender: gen.option(
    gen.record({
      login: gen.constantFrom("timmo001", "renovate[bot]", "someone"),
      type: gen.constantFrom("User", "Bot", "Organization"),
    }),
    { nil: undefined },
  ),
  sha,
  subject: gen.constantFrom("Fix it", "Bump a to 1.2.3"),
  paragraphs: gen.array(
    gen.constantFrom(
      "More text.",
      "Upkeep-Run: run_mentioned",
      "Signed-off-by: Someone",
    ),
    { minLength: 0, maxLength: 2 },
  ),
  run: gen.option(gen.constantFrom("run_1", "run_2"), { nil: undefined }),
  tag: gen.constantFrom("v1.0.0", "2.3.4", "vnext"),
  number: gen.int({ min: 1, max: 99 }),
  deleted: gen.bool(),
  receivedAt: gen.int({ min: 0, max: 4_000_000_000_000 }),
});

const messageOf = (spec: {
  readonly subject: string;
  readonly paragraphs: ReadonlyArray<string>;
  readonly run: string | undefined;
}) =>
  [
    spec.subject,
    ...spec.paragraphs,
    spec.run === undefined
      ? "Signed-off-by: Someone"
      : `Signed-off-by: Someone\nUpkeep-Run: ${spec.run}`,
  ].join("\n\n");

const fields = new Set(Object.keys(Event.fields));

propTest(
  "a slimmed delivery decodes, carries only schema fields, never the body, and names a run exactly when a push's head commit has the trailer",
  property(delivery, (spec, cx) => {
    cx.collect(spec.kind);

    const message = messageOf(spec);
    const branch = spec.branch;
    const ref = branch === undefined ? undefined : `refs/heads/${branch}`;

    const body = JSON.stringify({
      ...(spec.action !== undefined && { action: spec.action }),
      repository: {
        full_name: spec.repo,
        ...(spec.defaultBranch !== undefined && {
          default_branch: spec.defaultBranch,
        }),
        description: noise,
      },
      ...(spec.sender !== undefined && { sender: spec.sender }),
      ...(ref !== undefined && { ref }),
      after: spec.sha,
      deleted: spec.deleted,
      head_commit: { id: spec.sha, message, author: noise },
      ...(spec.kind === "workflow_run" && {
        workflow_run: {
          name: "CI",
          head_sha: spec.sha,
          head_branch: branch ?? null,
          conclusion: spec.action ?? null,
          html_url: "https://example.com/run",
          display_title: noise,
        },
      }),
      ...(spec.kind === "check_suite" && {
        check_suite: {
          head_sha: spec.sha,
          head_branch: branch ?? null,
          conclusion: null,
        },
      }),
      ...(spec.kind === "pull_request" && {
        pull_request: {
          number: spec.number,
          title: noise,
          head: { ref: branch ?? "head", sha: spec.sha },
        },
      }),
      ...(spec.kind === "release" && {
        release: { tag_name: spec.tag, html_url: "https://example.com/r" },
      }),
      ...(spec.kind === "package" && {
        package: { name: "a", package_version: { version: spec.tag } },
      }),
      ...(spec.kind === "issues" && { issue: { number: spec.number } }),
      commits: [{ message: noise }],
    });

    const slimmed = slim({
      id: "delivery",
      event: spec.kind,
      body,
      receivedAt: spec.receivedAt,
    });

    expect(Option.isSome(slimmed)).toBe(true);

    const event = Option.getOrThrow(slimmed);
    const text = JSON.stringify(event);

    expect(() =>
      Schema.decodeUnknownSync(Schema.fromJsonString(Event))(text),
    ).not.toThrow();

    for (const key of Object.keys(event)) expect(fields.has(key)).toBe(true);

    expect(text).not.toContain(noise);

    expect(event.madeBy).toBe(spec.kind === "push" ? spec.run : undefined);

    if (spec.kind === "push" && spec.defaultBranch !== undefined) {
      expect(event.defaultBranch).toBe(
        ref === undefined
          ? undefined
          : ref === `refs/heads/${spec.defaultBranch}`,
      );
    }

    if (["pull_request", "release", "package", "issues"].includes(spec.kind))
      expect(event).not.toHaveProperty("defaultBranch");
  }),
);
