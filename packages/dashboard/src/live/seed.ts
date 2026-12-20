/**
 * Rows the right column's browser suites seed through the real services, so
 * they read the same: an automation straight into the store (no service
 * writes one but through a wiki file, which the suites' server has no
 * checkout for), sessions linked as OpenCode would have, checks started and
 * finished, and wiki pages in the index for the rail's knowledge list.
 */
import * as Automations from "@upkeep/api/automations/Service";
import { Definition, Trigger } from "@upkeep/api/automations/Schema";
import {
  AutomationId,
  CoordinatorId,
  MachineId,
  RepoSlug,
  SessionId,
  Sha,
} from "@upkeep/api/ids";
import type { Role } from "@upkeep/api/sessions/Schema";
import * as Sessions from "@upkeep/api/sessions/Service";
import { StepCall } from "@upkeep/api/steps";
import { machineId } from "@upkeep/system-test/harness";
import { DateTime, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

const encodeDefinition = Schema.encodeSync(Schema.fromJsonString(Definition));

export interface SeedAutomation {
  readonly id: string;
  readonly title: string;
  readonly coordinator: string;
  /** The definition's own wish; an imported one is off whatever it says until he turns it on. */
  readonly enabled?: boolean;
  readonly source?: string;
  /** The machine a stage of its own runs on. */
  readonly machine?: string;
  readonly triggers?: Definition["triggers"];
  readonly steps?: Definition["steps"];
}

/** Puts a by-hand automation in the store as the wiki's reload would have. */
export const seedAutomation = (input: SeedAutomation) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const id = AutomationId.make(input.id);

    const definition: Definition = {
      id,
      title: input.title,
      description: `${input.title}, seeded for the browser suite`,
      coordinator: CoordinatorId.make(input.coordinator),
      enabled: input.enabled ?? true,
      triggers: input.triggers ?? [Trigger.cases.ByHand.make({})],
      when: "any-time",
      coalesce: "none",
      steps: input.steps ?? [StepCall.cases.noop.make({})],
      ...(input.machine !== undefined && {
        machine: MachineId.make(input.machine),
      }),
      ...(input.source !== undefined && { source: input.source }),
    };

    yield* sql`INSERT INTO automations (id, path, spec, definition, coordinator)
      VALUES (${id}, ${`automations/${input.id}.md`}, ${`spec-${input.id}`},
        ${encodeDefinition(definition)}, ${input.coordinator})`;

    if (input.source === undefined && input.enabled !== undefined)
      yield* Automations.Service.use((automations) =>
        automations.setEnabled({
          automation: id,
          enabled: input.enabled ?? true,
        }),
      );
  });

export interface SeedSession {
  readonly session: string;
  readonly role: Role;
  readonly why: string;
  readonly title?: string;
  /** For a coordinator's own session. */
  readonly coordinator?: string;
  /** For a worker, the session that owns it. */
  readonly parent?: string;
}

/** Links a running session, as the OpenCode plugin does for one it started. */
export const linkSession = (input: SeedSession) =>
  Sessions.Service.use((sessions) =>
    sessions.link({
      session: SessionId.make(input.session),
      role: input.role,
      why: input.why,
      machine: machineId("workerA"),
      runner: "headless",
      directory: "/tmp/seed",
      ...(input.title !== undefined && { title: input.title }),
      ...(input.coordinator !== undefined && {
        coordinator: CoordinatorId.make(input.coordinator),
      }),
      ...(input.parent !== undefined && {
        parent: SessionId.make(input.parent),
      }),
    }),
  ).pipe(Effect.orDie);

export const repo = (slug: string) => RepoSlug.make(slug);

export const sha = (n: number) => Sha.make(`${String(n).padStart(40, "a")}`);

export interface SeedPage {
  /** Without `.md`, as the wiki's index keeps it. */
  readonly path: string;
  readonly title: string;
  readonly kind: "repo" | "automation" | "coordinator" | "note";
  readonly coordinators?: ReadonlyArray<string>;
  readonly markdown: string;
  /** A decision of his on the page, which the brief carries. */
  readonly decision?: { readonly heading: string; readonly text: string };
  /** Verified now, so its facts are fresh. */
  readonly verified?: boolean;
}

/** Puts a page in the wiki's index, as a reindex of its checkout would. */
export const seedPage = (page: SeedPage) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = DateTime.formatIso(yield* DateTime.now);

    yield* sql`INSERT INTO wiki_pages
      (path, title, kind, summary, coordinators, markdown, decisions, verified_at, updated_at)
      VALUES (${page.path}, ${page.title}, ${page.kind}, ${page.title},
        ${JSON.stringify(page.coordinators ?? [])}, ${page.markdown},
        ${JSON.stringify(page.decision === undefined ? [] : [{ ...page.decision, his: true }])},
        ${page.verified === true ? now : null}, ${now})`;
  });
