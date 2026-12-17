/**
 * Tests the job session sweep against an in-memory store and a stand-in
 * OpenCode: a resolved run's session is archived with every subagent under
 * it, one that needs you is kept until it's settled, and a coordinator, a
 * session linked to a task, one still running and one no run knows are never
 * touched.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { BunServices } from "@effect/platform-bun";
import { Domain } from "@upkeep/api";
import { expect } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { archiveEach, archiveTree, Chats } from "./Chat";
import { JobSessions } from "./JobSessions";
import { OpenCodes } from "./OpenCodes";
import { Store } from "./Store";

interface Session {
  readonly id: string;
  readonly parentID: string | null;
  readonly agent: string;
  readonly metadata: unknown;
  archived: boolean;
}

/** One OpenCode's sessions, served as its API serves them. */
const openCode = (sessions: Map<string, Session>, running: Set<string>) => {
  const children = (id: string) =>
    [...sessions.values()].filter((each) => each.parentID === id);

  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const respond = (body: { readonly data: object }) =>
        HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body)));

      if (url.pathname === "/api/session/active")
        return respond({
          data: Object.fromEntries([...running].map((id) => [id, {}])),
        });

      const parent = url.searchParams.get("parentID");
      const unarchived = url.searchParams.get("archived") === "false";

      const listed = [...sessions.values()].filter(
        (each) =>
          (parent === "null"
            ? each.parentID === null
            : each.parentID === parent) && !(unarchived && each.archived),
      );

      return respond({
        data: listed.map(({ archived, ...each }) => ({
          ...each,
          time: archived ? { archived: 1 } : {},
        })),
      });
    }),
  ).pipe(
    HttpClient.mapRequest(HttpClientRequest.prependUrl("http://opencode.test")),
  );

  const archive = (id: string) =>
    Effect.sync(() => {
      const found = sessions.get(id);

      if (found !== undefined) found.archived = true;
    });

  return { client, children, archive };
};

/** What a job's session is like, and the run it works for. */
const Job = gen.record({
  finished: gen.bool(),
  needsYou: gen.bool(),
  running: gen.bool(),
  linked: gen.bool(),
  // Sessions from before the mark are known by the one their run kept
  marked: gen.bool(),
  subagents: gen.int({ min: 0, max: 2 }),
  nested: gen.bool(),
});

propTest(
  "a resolved run's session goes with its subagents, and one that needs you stays until it's settled",
  // Each case builds a store, so fewer of them, with room on a busy machine
  { maxRuns: 25, timeout: 30_000 },
  property(gen.array(Job, { minLength: 1, maxLength: 6 }), async (jobs) => {
    const sessions = new Map<string, Session>();
    const running = new Set<string>();
    const fake = openCode(sessions, running);

    const add = (session: Omit<Session, "archived">) =>
      sessions.set(session.id, { ...session, archived: false });

    // Never a job's: a coordinator and a session you started
    add({
      id: "ses_coordinator",
      parentID: null,
      agent: "coordinator",
      metadata: null,
    });
    add({ id: "ses_yours", parentID: null, agent: "build", metadata: null });

    const opencodes = Layer.succeed(
      OpenCodes,
      OpenCodes.of({
        local: "station",
        client: () => Effect.succeed(fake.client),
        worker: () => Effect.succeed(fake.client),
        online: Effect.succeed(["station"]),
        attach: () => Effect.void,
      }),
    );

    const chats = Layer.succeed(
      Chats,
      Chats.of({
        on: () => Effect.die("unused"),
        listAllSessions: () => Effect.die("unused"),
        events: () => Stream.die("unused"),
        // As the server's own does, through the same subtree walk
        archiveSessions: (refs) =>
          archiveEach(refs, "station", (_machine, id) =>
            archiveTree(
              id,
              (parent) =>
                Effect.succeed(
                  fake
                    .children(parent)
                    .map((each) => ({ id: each.id, archived: each.archived })),
                ),
              fake.archive,
            ),
          ),
      }),
    );

    const archived = (id: string) => sessions.get(id)?.archived === true;

    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* Store;
        const jobSessions = yield* JobSessions;
        const runs: Array<string> = [];

        for (const [index, job] of jobs.entries()) {
          const id = `ses_job${index}`;

          const queued = yield* store.queueRun({
            job: "wiki",
            trigger: "manual",
            release: null,
            repo: `timmo001/repo${index}`,
          });

          yield* store.claim(["wiki"], "station");
          runs.push(queued.id);

          add({
            id,
            parentID: null,
            agent: "build",
            metadata: job.marked ? Domain.jobSessionMetadata(queued.id) : null,
          });

          for (let child = 0; child < job.subagents; child += 1) {
            add({
              id: `${id}_sub${child}`,
              parentID: id,
              agent: "explore",
              metadata: null,
            });

            if (job.nested)
              add({
                id: `${id}_sub${child}_sub`,
                parentID: `${id}_sub${child}`,
                agent: "explore",
                metadata: null,
              });
          }

          yield* store.report(queued.id, "station", {
            session: { session: id, directory: "/tmp" },
            ...(job.needsYou && { attention: true }),
          });

          if (job.finished)
            yield* store.finish(queued.id, "station", "succeeded", null);

          if (job.running) running.add(id);

          if (job.linked)
            yield* store.addTask({
              title: `Task ${index}`,
              links: [{ kind: "session", ref: id }],
            });
        }

        const tree = (index: number) =>
          [...sessions.keys()].filter((id) => id.startsWith(`ses_job${index}`));

        const expectSwept = (settled: boolean) => {
          for (const [index, job] of jobs.entries()) {
            const goes =
              job.finished &&
              (settled || !job.needsYou) &&
              !job.running &&
              !job.linked;

            for (const id of tree(index)) expect(archived(id)).toBe(goes);
          }

          expect(archived("ses_coordinator")).toBe(false);
          expect(archived("ses_yours")).toBe(false);
        };

        yield* jobSessions.sweep("station");
        expectSwept(false);

        // You deal with what each left, and the next sweep takes it
        for (const [index, job] of jobs.entries())
          if (job.needsYou) yield* store.dismissRun(runs[index] ?? "");

        yield* jobSessions.sweep("station");
        expectSwept(true);
      }).pipe(
        Effect.provide(
          JobSessions.layer.pipe(
            Layer.provide([opencodes, chats]),
            Layer.provideMerge(Store.layerFile(":memory:")),
          ),
        ),
        Effect.provide(BunServices.layer),
      ),
    );
  }),
);
