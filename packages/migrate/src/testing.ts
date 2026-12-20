/**
 * The real services the import writes through, for its Tear model and tests:
 * every one's real `layerSql` over one `:memory:` store, so the import is
 * checked against the contracts it goes through and not a copy of them. The
 * Wiki's testing stack supplies the Log, Work, Held, Coordinators,
 * Automations, Infra and the Wiki over a real temporary checkout, with a test
 * clock set before anything starts; Runs, Machines, Checks, GitHub, the
 * Notifier and the Inbox sit on top, with GitHub reaching nothing (every
 * request a 404), pushes recorded rather than sent, Sessions' side of the
 * coordinator hooks recorded, and the Inbox's Sessions its tests' stand-in,
 * since the import wakes no one.
 */
import * as GitHubConfig from "@upkeep/server/github/config";
import { layerSql as checksLayer } from "@upkeep/server/checks/Sql";
import { recordSessions } from "@upkeep/server/coordinators/testing";
import { layer as searchLayer } from "@upkeep/server/github/Search";
import { layerSql as githubLayer } from "@upkeep/server/github/Sql";
import { layer as tokensLayer } from "@upkeep/server/github/Tokens";
import { recordedHttp } from "@upkeep/server/github/testing";
import { layerSql as inboxLayer } from "@upkeep/server/inbox/Sql";
import { sessionsLayer } from "@upkeep/server/inbox/testing";
import * as Machines from "@upkeep/server/machines/Sql";
import { layerSql as notifierLayer } from "@upkeep/server/notifier/Sql";
import { fakeLive, recordingSender } from "@upkeep/server/notifier/testing";
import { layerSql as runsLayer } from "@upkeep/server/runs/Sql";
import { layerFrom as calendarLayer } from "@upkeep/server/runs/WorkTimeCalendar";
import { layer as wikiLayer } from "@upkeep/server/wiki/testing";
import { Layer } from "effect";

/** When the test clock starts: a day with every legacy row behind it. */
export { start } from "@upkeep/server/wiki/testing";

export const layer = () =>
  Layer.mergeAll(
    githubLayer,
    notifierLayer,
    inboxLayer.pipe(Layer.provide(sessionsLayer)),
  ).pipe(
    Layer.provideMerge(recordingSender([])),
    Layer.provideMerge(fakeLive()),
    Layer.provideMerge(
      Layer.mergeAll(tokensLayer, searchLayer).pipe(
        Layer.provide(recordedHttp(() => ({ status: 404, body: {} }))),
      ),
    ),
    Layer.provideMerge(GitHubConfig.layerTest()),
    Layer.provideMerge(runsLayer),
    Layer.provideMerge(
      Layer.mergeAll(calendarLayer(undefined), Machines.layerChannel),
    ),
    Layer.provideMerge(Layer.mergeAll(checksLayer, Machines.layerService)),
    Layer.provideMerge(Layer.effectDiscard(recordSessions)),
    Layer.provideMerge(wikiLayer()),
  );
