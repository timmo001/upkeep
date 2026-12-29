/**
 * What the picker offers From Upkeep: work, decisions, wiki pages, pull
 * requests, open runs, commits and the thing last viewed. It's read each time
 * the picker opens, and a kind that can't be read is left out.
 */
import * as AutomationsService from "@upkeep/api/automations/Service";
import * as CoordinatorsService from "@upkeep/api/coordinators/Service";
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import type { Held } from "@upkeep/api/held/Schema";
import * as HeldService from "@upkeep/api/held/Service";
import { AutomationId, HeldId, WikiPath, WorkId } from "@upkeep/api/ids";
import type { CoordinatorId } from "@upkeep/api/ids";
import type { OpenItem, PullRequestItem } from "@upkeep/api/pull-requests";
import type { Run } from "@upkeep/api/runs/Schema";
import * as RunsService from "@upkeep/api/runs/Service";
import type { Commit } from "@upkeep/api/sidebar";
import type { IndexEntry } from "@upkeep/api/wiki/Schema";
import * as WikiService from "@upkeep/api/wiki/Service";
import type { Work } from "@upkeep/api/work/Schema";
import * as WorkService from "@upkeep/api/work/Service";
import { Effect, Schema } from "effect";
import { keyOf, refOf, shortRef } from "../commits/view.ts";
import { fetchCommit, fetchCommits } from "../needs/client.ts";
import { fetchDetail, fetchList, fetchOpen } from "../pull-requests/client.ts";
import { serverUrl } from "../shell/contexts.ts";
import type { Server } from "../shell/plain-http.ts";
import { sheet as sheetOf } from "../shell/registry.ts";
import type { Remote } from "../shell/remote.ts";
import type { PendingItem } from "./outbox.ts";
import { lastViewed, type Viewed } from "./viewed.ts";

export interface LastViewed {
  readonly item: PendingItem;
  readonly sheet: Viewed["sheet"];
  /** The sheet's title. */
  readonly title: string;
}

export interface UpkeepData {
  readonly coordinators?: ReadonlyArray<Coordinator> | undefined;
  readonly work?: ReadonlyArray<Work> | undefined;
  readonly held?: ReadonlyArray<Held> | undefined;
  readonly wiki?: ReadonlyArray<IndexEntry> | undefined;
  readonly pulls?: ReadonlyArray<PullRequestItem> | undefined;
  /** Everything open in the user's own account, involving them or not. */
  readonly open?: ReadonlyArray<OpenItem> | undefined;
  readonly runs?: ReadonlyArray<Run> | undefined;
  readonly commits?: ReadonlyArray<Commit> | undefined;
  readonly viewed?: LastViewed | undefined;
  /** The coordinator whose chat the picker opened in. */
  readonly coordinator?: CoordinatorId | undefined;
}

export interface UpkeepListing {
  readonly data: UpkeepData;
  readonly reading: boolean;
}

/** Where a pull request or issue is, such as `owner/repo#42`. */
export const pullPlace = (item: {
  readonly repo: string;
  readonly number: number | null;
}) => (item.number === null ? item.repo : `${item.repo}#${item.number}`);

/** Where a commit or comparison is, its shas cut short. */
export const commitPlace = (key: string) => {
  const ref = refOf(key);

  if (ref === undefined) return key;

  return keyOf(
    "sha" in ref
      ? { ...ref, sha: shortRef(ref.sha) }
      : { ...ref, base: shortRef(ref.base), head: shortRef(ref.head) },
  );
};

const http = <A>(
  server: Server | undefined,
  read: (server: Server, signal: AbortSignal) => Promise<A>,
) =>
  Effect.tryPromise((signal) =>
    server === undefined
      ? Promise.reject(new Error("Not connected"))
      : read(server, signal),
  );

/** The dashboard's address for a sheet, with its item when it has one. */
const addressOf = ({ sheet, item }: Viewed) => {
  const url = new URL(serverUrl(location));

  url.search = new URLSearchParams({
    sheet,
    ...(item !== undefined && { [item.param]: item.id }),
  }).toString();

  return url.href;
};

/** The thing last viewed, as it would be attached; fails when it can't be read any more. */
const resolve = (viewed: Viewed, server: Server | undefined) =>
  Effect.gen(function* () {
    const title = sheetOf(viewed.sheet)?.title ?? viewed.sheet;

    const found = (item: PendingItem): LastViewed => ({
      item,
      sheet: viewed.sheet,
      title,
    });

    const view = (name = `The ${title} sheet`) =>
      found({
        kind: "view",
        id: addressOf(viewed),
        title: name,
        where: "view",
      });

    if (viewed.item === undefined) return view();

    const { param, id } = viewed.item;

    switch (param) {
      case "work": {
        const work = yield* Schema.decodeUnknownEffect(WorkId)(id);
        const service = yield* WorkService.Service;
        const item = yield* service.get({ work });

        return found({
          kind: "work",
          id: item.id,
          title: item.title,
          where: "work",
        });
      }

      case "held": {
        const held = yield* Schema.decodeUnknownEffect(HeldId)(id);
        const service = yield* HeldService.Service;
        const item = yield* service.get({ held });

        return found({
          kind: "decision",
          id: item.id,
          title: item.title,
          where: "decision",
        });
      }

      case "path": {
        const path = yield* Schema.decodeUnknownEffect(WikiPath)(id);
        const service = yield* WikiService.Service;

        const page = (yield* service.index()).find(
          (each) => each.path === path,
        );

        if (page === undefined) return yield* Effect.fail("gone");

        return found({
          kind: "wiki",
          id: page.path,
          title: page.title,
          where: "wiki",
        });
      }

      case "item": {
        const listed = (yield* http(server, fetchList)).items.find(
          (each) => each.url === id,
        );

        if (listed?.kind === "notification") return view(listed.title);

        // One opened from a link may be of a repository that isn't collected
        const item =
          listed ??
          (yield* http(server, (at, signal) =>
            fetchDetail(at, id, false, signal),
          )).detail.header;

        return found({
          kind: listed?.kind ?? (id.includes("/issues/") ? "issue" : "pull"),
          id,
          title: item.title,
          where: pullPlace(item),
        });
      }

      case "commit": {
        const ref = refOf(id);

        if (ref === undefined) return yield* Effect.fail("gone");

        const where = commitPlace(id);

        if (!("sha" in ref))
          return found({ kind: "commit", id, title: "Comparison", where });

        const commit = yield* http(server, (at, signal) =>
          fetchCommit(at, ref, signal),
        );

        return found({
          kind: "commit",
          id: `${commit.repo}@${commit.sha}`,
          title: commit.message.split("\n")[0] ?? "",
          where,
        });
      }

      case "automation": {
        const automation = yield* Schema.decodeUnknownEffect(AutomationId)(id);
        const service = yield* AutomationsService.Service;
        const item = yield* service.get({ automation });

        return view(item.definition.title);
      }

      default:
        return view();
    }
  });

export class FromUpkeep {
  listing: UpkeepListing = { data: {}, reading: false };
  private readonly changed: () => void;
  private reads = 0;
  private remote: Remote | undefined;

  constructor(changed: () => void) {
    this.changed = changed;
  }

  /** The picker is opening: what was read before stays while it's read again. */
  read(
    remote: Remote,
    server: Server | undefined,
    coordinator: CoordinatorId | undefined,
  ) {
    this.reads += 1;

    const read = this.reads;
    const data = this.remote === remote ? this.listing.data : {};
    const viewed = lastViewed();

    this.remote = remote;
    this.listing = {
      // Another thing may have been viewed since
      data: { ...data, viewed: undefined, coordinator },
      reading: true,
    };
    this.changed();

    const put = (found: UpkeepData, reading = this.listing.reading) => {
      if (read !== this.reads) return;

      this.listing = { data: { ...this.listing.data, ...found }, reading };
      this.changed();
    };

    const kind = <K extends keyof UpkeepData, E, R>(
      key: K,
      effect: Effect.Effect<UpkeepData[K], E, R>,
    ) =>
      effect.pipe(
        Effect.timeout("30 seconds"),
        Effect.matchCause({
          onSuccess: (found) => put({ [key]: found }),
          onFailure: () => put({ [key]: undefined }),
        }),
      );

    void remote.runFork(
      Effect.all(
        [
          kind(
            "coordinators",
            CoordinatorsService.Service.use((service) => service.list()),
          ),
          kind(
            "work",
            WorkService.Service.use((service) =>
              service.list({
                states: ["backlog", "todo", "in-progress", "review"],
              }),
            ),
          ),
          kind(
            "held",
            HeldService.Service.use((service) =>
              service.list({ states: ["open"] }),
            ),
          ),
          kind(
            "wiki",
            WikiService.Service.use((service) => service.index()),
          ),
          kind(
            "runs",
            RunsService.Service.use((service) => service.list({})),
          ),
          kind(
            "pulls",
            http(server, fetchList).pipe(Effect.map((list) => list.items)),
          ),
          kind(
            "open",
            http(server, fetchOpen).pipe(Effect.map((list) => list.items)),
          ),
          kind(
            "commits",
            http(server, (at, signal) => fetchCommits(at, {}, signal)).pipe(
              Effect.map((list) => list.commits),
            ),
          ),
          viewed === undefined
            ? Effect.void
            : kind("viewed", resolve(viewed, server)),
        ],
        { concurrency: "unbounded", discard: true },
      ).pipe(Effect.ensuring(Effect.sync(() => put({}, false)))),
    );
  }
}
