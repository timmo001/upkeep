/**
 * Where a job sends what it found and what it did: to the server for a run a
 * worker took, so it can queue the jobs that follow and keep a heal's record,
 * or nowhere for one run by hand with `upkeep run --local`.
 */
import { Api, Client, Domain, type Reports } from "@upkeep/api";
import { Array as Arr, Clock, Context, Effect, Layer, Option } from "effect";
import * as RunLog from "./RunLog";

export class Reporter extends Context.Service<
  Reporter,
  {
    /** The latest release of each repository. Returns the runs it queued. */
    readonly releases: (
      releases: ReadonlyArray<Domain.Release>,
    ) => Effect.Effect<ReadonlyArray<Domain.Run>, unknown>;
    /**
     * For a heal: its record, the run it heals with the end of its log, and
     * what triage knows of failures like it.
     */
    readonly healing: () => Effect.Effect<Healing, unknown>;
    /** For a heal: queue the failed job again, unless it's parked. */
    readonly retry: () => Effect.Effect<Domain.Run | null, unknown>;
    /**
     * Park a job until someone unparks it, or until `issue`, its triage
     * issue, is resolved.
     */
    readonly park: (
      job: string,
      reason: string,
      issue: string | null,
    ) => Effect.Effect<void, unknown>;
    /** For a heal: fill in its record. */
    readonly heal: (update: Api.HealUpdate) => Effect.Effect<void, unknown>;
    /** For a heal: share the session its agent left, so any worker can open it. */
    readonly shareSession: (
      shared: Api.SessionExport,
    ) => Effect.Effect<void, unknown>;
    /** A session another worker shared, or null when none did. */
    readonly session: (
      id: string,
    ) => Effect.Effect<Api.SessionExport | null, unknown>;
    /** The heals queued since `since`, newest first. */
    readonly heals: (
      since: number,
    ) => Effect.Effect<ReadonlyArray<Domain.Run>, unknown>;
    /** Record a decision the decision model made on a regression check. */
    readonly regressionDecision: (
      decision: Api.RegressionDecision,
    ) => Effect.Effect<void, unknown>;
    /** How many regression decisions `model` made since `since`, across every worker. */
    readonly regressionDecisions: (
      since: number,
      model: string,
    ) => Effect.Effect<number, unknown>;
    /**
     * How likely `model` last thought an update is to change an app, when it
     * decided since `since` on any worker.
     */
    readonly regressionDecided: (query: {
      readonly package: string;
      readonly from: string;
      readonly to: string;
      readonly model: string;
      readonly since: number;
    }) => Effect.Effect<Option.Option<number>, unknown>;
    /**
     * The repositories the server tracks for a job, the only ones it works
     * on, or every tracked repository without one.
     */
    readonly repos: (
      job?: Domain.JobId,
    ) => Effect.Effect<ReadonlyArray<string>, unknown>;
    /** Record tracked repositories' titles. */
    readonly titles: (
      titles: ReadonlyArray<Api.RepoTitle>,
    ) => Effect.Effect<void, unknown>;
    /** Record names to show tracked repositories by, from the `names` setting. */
    readonly names: (
      names: ReadonlyArray<Api.RepoLabel>,
    ) => Effect.Effect<void, unknown>;
    /**
     * Keep what happened on GitHub for the Activity page, read as `login`.
     * Returns how many items were new.
     */
    readonly timeline: (
      login: string,
      items: ReadonlyArray<Domain.TimelineItem>,
    ) => Effect.Effect<number, unknown>;
    /** Which of these Activity items are already kept. */
    readonly timelineKnown: (
      ids: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<string>, unknown>;
    /** Send what the attention job found. */
    readonly attention: (snapshot: Api.AttentionSnapshot) => Effect.Effect<
      {
        readonly added: number;
        readonly changed: number;
        readonly gone: number;
      },
      unknown
    >;
    /** The Attention page as the dashboard reads it, for the context agent. */
    readonly attentionPage: () => Effect.Effect<Domain.Attention, unknown>;
    /** Send what the context agent made of what it was given. */
    readonly attentionContext: (
      context: Api.AttentionContext,
    ) => Effect.Effect<void, unknown>;
    /** Send an Attention item's page, as read for the dashboard. */
    readonly attentionDetail: (
      detail: Domain.AttentionDetail,
    ) => Effect.Effect<void, unknown>;
    /** Read one report's definition and last run context from the server. */
    readonly reportContext: (
      id: Reports.ReportId,
    ) => Effect.Effect<Reports.WorkerReportContext, unknown>;
    /** Save a completed report entry on the server. */
    readonly putReportEntry: (
      id: Reports.ReportId,
      entry: Reports.PutReportEntry,
    ) => Effect.Effect<Reports.ReportEntrySummary, unknown>;
    /** Send the catch-up job's rules, which the server sorts items by. */
    readonly catchUpRules: (
      rules: Domain.CatchUpRules,
    ) => Effect.Effect<void, unknown>;
    /** Send the catch-up job's calls on which groups belong in which areas. */
    readonly catchUpPlacements: (
      placements: ReadonlyArray<Domain.CatchUpPlacement>,
    ) => Effect.Effect<void, unknown>;
    /** The Catch up page as the dashboard reads it, for the catch-up job. */
    readonly catchUpPage: () => Effect.Effect<Domain.CatchUp, unknown>;
    /** Every call the catch-up job has made, so it doesn't ask again. */
    readonly catchUpPlaced: () => Effect.Effect<
      ReadonlyArray<Domain.CatchUpPlacement>,
      unknown
    >;
    /** Send the repositories a bump found using a repository. */
    readonly consumers: (
      found: Api.RepoConsumers,
    ) => Effect.Effect<void, unknown>;
    /** The run the reporter reports for, or null for a local run. */
    readonly runId: string | null;
    /**
     * Report the run's summary, a commit it pushed, or that it needs a
     * person. A report that can't be sent is logged rather than failing the run.
     */
    readonly report: (report: Api.RunReport) => Effect.Effect<void>;
    /** The held skill changes still open, and those that ended lately. */
    readonly skillChanges: () => Effect.Effect<
      ReadonlyArray<Domain.SkillChange>,
      unknown
    >;
    readonly skillChange: (
      id: string,
    ) => Effect.Effect<Domain.SkillChange, unknown>;
    /** Keep a skill change on the server, as this worker's. */
    readonly putSkillChange: (
      id: string,
      change: Api.SkillChangeInput,
    ) => Effect.Effect<void, unknown>;
    readonly skillChangeState: (
      id: string,
      update: Api.SkillChangeStateUpdate,
    ) => Effect.Effect<void, unknown>;
    /** Queue a `skill-*` command as a run of the skill-change job. */
    readonly skillCommand: (
      command: Domain.Command,
    ) => Effect.Effect<Domain.Run, unknown>;
    /** Hold an assist draft on the server, as this worker's. */
    readonly putAssistDraft: (
      id: string,
      draft: Api.AssistDraftInput,
    ) => Effect.Effect<void, unknown>;
    /** Record the Inbox message and question an assist draft went to. */
    readonly assistDraftThread: (
      id: string,
      thread: string,
    ) => Effect.Effect<void, unknown>;
    /** A held assist draft, such as the one a redraft redoes. */
    readonly assistDraft: (
      id: string,
    ) => Effect.Effect<Domain.AssistDraft, unknown>;
    /** What triage has seen matching an issue's terms, machines' names masked. */
    readonly assistTriage: (
      terms: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<Api.AssistTriageMatch>, unknown>;
    /** Keep a repository's skills on the server, for the Skills page. */
    readonly putSkills: (
      snapshot: Domain.SkillsSnapshot,
    ) => Effect.Effect<void, unknown>;
    /** Keep a repository's release comparison, for the Releases page. */
    readonly putRelease: (
      scan: Domain.ReleaseScan,
    ) => Effect.Effect<void, unknown>;
    /** A repository as the Releases page shows it, with your choices. */
    readonly release: (
      repo: string,
    ) => Effect.Effect<Domain.ReleaseEntry, unknown>;
    /** The notes agents read now, for every scope. */
    readonly notes: () => Effect.Effect<ReadonlyArray<Domain.Note>, unknown>;
    /** Keep a note an agent in this run wrote. */
    readonly addNote: (
      scope: string,
      text: string,
    ) => Effect.Effect<void, unknown>;
    /** Flag a note as out of date, as an agent in this run found. */
    readonly staleNote: (
      id: string,
      reason: string,
    ) => Effect.Effect<void, unknown>;
    /** Take the entries waiting for the wiki, for this run to file. */
    readonly claimWiki: () => Effect.Effect<
      ReadonlyArray<Domain.WikiEntry>,
      unknown
    >;
    /** Replace the wiki's pages on the server with these, for search. */
    readonly putWikiPages: (
      pages: ReadonlyArray<Omit<Domain.WikiPage, "at">>,
    ) => Effect.Effect<void, unknown>;
    /** Send entries an agent in this run wrote for the wiki. */
    readonly addWikiEntries: (
      entries: ReadonlyArray<Api.WikiEntryInput>,
    ) => Effect.Effect<void, unknown>;
    /** What was last seen of each source these repositories follow. */
    readonly sourceStates: (
      repos: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<Domain.SourceState>, unknown>;
    /** Keep how a repository's links checked. */
    readonly recordSourceChecks: (
      repo: string,
      checks: ReadonlyArray<Domain.SourceCheck>,
    ) => Effect.Effect<void, unknown>;
    /** Mark every source of these repositories pending a full review. */
    readonly pendFullReviews: (
      repos: ReadonlyArray<string>,
    ) => Effect.Effect<void, unknown>;
    /** Queue source reviews, up to `daily` a day. */
    readonly queueSourceReviews: (
      repos: ReadonlyArray<string>,
      daily: number,
    ) => Effect.Effect<
      {
        readonly queued: ReadonlyArray<string>;
        readonly waiting: ReadonlyArray<string>;
      },
      unknown
    >;
    /** Keep what a source review proposed, as the repository's mode says. */
    readonly putProposals: (
      repo: string,
      mode: Domain.ProposalMode,
      proposals: ReadonlyArray<Api.ProposalInput>,
    ) => Effect.Effect<ReadonlyArray<Domain.Proposal>, unknown>;
    readonly proposal: (id: string) => Effect.Effect<Domain.Proposal, unknown>;
    readonly updateProposal: (
      id: string,
      update: Api.ProposalUpdate,
    ) => Effect.Effect<void, unknown>;
    /** A review of these sources of a repository is done. */
    readonly settleSourceReview: (
      repo: string,
      sources: ReadonlyArray<string>,
    ) => Effect.Effect<void, unknown>;
    /** Say how this run's wiki entries went. */
    readonly settleWiki: (settled: {
      readonly ids: ReadonlyArray<string>;
      readonly state: "filed" | "failed" | "queued";
      readonly commit: string | null;
      readonly note: string | null;
    }) => Effect.Effect<void, unknown>;
    /** Shepherd's pull requests and the repositories' settings. */
    readonly shepherd: () => Effect.Effect<Domain.Shepherd, unknown>;
    /** Shepherd's pull requests that merged or closed, still to be told. */
    readonly shepherdEnded: () => Effect.Effect<
      ReadonlyArray<Api.ShepherdEnded>,
      unknown
    >;
    /** Send what a Shepherd pass saw of its pull requests. */
    readonly shepherdReport: (
      prs: ReadonlyArray<Api.ShepherdSeen>,
    ) => Effect.Effect<Api.ShepherdReported, unknown>;
    /** Take the next Shepherd fix for this run, or null when nothing waits. */
    readonly shepherdClaim: () => Effect.Effect<
      Api.ShepherdClaim | null,
      unknown
    >;
    /** End the Shepherd fix this run took. */
    readonly shepherdFinish: (
      result: Api.ShepherdFixResult,
    ) => Effect.Effect<void, unknown>;
  }
>()("@upkeep/worker/Reporter") {
  /**
   * Send findings to the server, for the run `runId`. With `repo`, the run
   * only works on that repository.
   */
  static readonly remote = (runId: string, repo: string | null = null) =>
    Layer.effect(
      Reporter,
      Effect.gen(function* () {
        const client = yield* Client;
        const params = { id: runId };

        return Reporter.of({
          releases: Effect.fnUntraced(function* (releases) {
            const queued: Array<Domain.Run> = [];

            for (const batch of Arr.chunksOf(releases, Api.maxReleases)) {
              const result = yield* client.work.releases({
                payload: { releases: batch },
              });

              queued.push(...result.queued);
            }

            return queued;
          }),
          healing: () => client.work.healing({ params }),
          retry: () =>
            client.work.retry({ params }).pipe(Effect.map(({ run }) => run)),
          park: (job, reason, issue) =>
            client.work.park({
              params: { job },
              payload: issue === null ? { reason } : { reason, issue },
            }),
          heal: (update) => client.work.heal({ params, payload: update }),
          shareSession: (shared) =>
            client.work.shareSession({ params, payload: shared }),
          session: (id) =>
            client.work
              .session({ params: { id } })
              .pipe(
                Effect.catchTag("SessionNotFound", () => Effect.succeed(null)),
              ),
          heals: (since) => client.work.heals({ query: { since } }),
          regressionDecision: (decision) =>
            client.work.regressionDecision({ params, payload: decision }),
          regressionDecisions: (since, model) =>
            client.work
              .regressionDecisions({ query: { since, model } })
              .pipe(Effect.map(({ count }) => count)),
          regressionDecided: (query) =>
            client.work
              .regressionDecided({ query })
              .pipe(
                Effect.map(({ probability }) =>
                  Option.fromNullishOr(probability),
                ),
              ),
          repos: narrowTo(repo, (job) =>
            client.work.repos({ query: job === undefined ? {} : { job } }),
          ),
          titles: Effect.fnUntraced(function* (titles) {
            for (const batch of Arr.chunksOf(titles, Api.maxCommits)) {
              yield* client.work.titles({ payload: { titles: batch } });
            }
          }),
          names: Effect.fnUntraced(function* (names) {
            for (const batch of Arr.chunksOf(names, Api.maxCommits)) {
              yield* client.work.names({ payload: { names: batch } });
            }
          }),
          timeline: Effect.fnUntraced(function* (login, items) {
            let added = 0;

            for (const batch of Arr.chunksOf(items, Api.maxTimelineItems)) {
              const result = yield* client.work.timeline({
                payload: { login, items: batch },
              });

              added += result.added;
            }

            return added;
          }),
          timelineKnown: Effect.fnUntraced(function* (ids) {
            const known: Array<string> = [];

            for (const batch of Arr.chunksOf(ids, Api.maxTimelineItems)) {
              const result = yield* client.work.timelineKnown({
                payload: { ids: batch },
              });

              known.push(...result.known);
            }

            return known;
          }),
          attention: (snapshot) => client.work.attention({ payload: snapshot }),
          attentionPage: () => client.work.attentionPage(),
          attentionContext: (context) =>
            client.work.attentionContext({ payload: context }),
          attentionDetail: (detail) =>
            client.work.attentionDetail({ payload: detail }),
          catchUpRules: (rules) => client.work.catchUpRules({ payload: rules }),
          catchUpPlacements: Effect.fnUntraced(function* (placements) {
            for (const batch of Arr.chunksOf(placements, Api.maxPlacements)) {
              yield* client.work.catchUpPlacements({
                payload: { placements: batch },
              });
            }
          }),
          catchUpPage: () => client.work.catchUpPage(),
          catchUpPlaced: () => client.work.catchUpPlaced(),
          consumers: (found) => client.work.consumers({ payload: found }),
          runId,
          report: (report) =>
            client.work
              .report({ params, payload: report })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Couldn't report on the run", cause),
                ),
              ),
          skillChanges: () => client.work.skillChanges(),
          skillChange: (id) => client.work.skillChange({ params: { id } }),
          putSkillChange: (id, change) =>
            client.work.putSkillChange({ params: { id }, payload: change }),
          skillChangeState: (id, update) =>
            client.work.skillChangeState({ params: { id }, payload: update }),
          skillCommand: (command) =>
            client.work.skillCommand({ payload: command }),
          putAssistDraft: (id, draft) =>
            client.work.putAssistDraft({ params: { id }, payload: draft }),
          assistDraftThread: (id, thread) =>
            client.work.assistDraftThread({
              params: { id },
              payload: { thread },
            }),
          assistDraft: (id) => client.work.assistDraft({ params: { id } }),
          assistTriage: (terms) =>
            client.work.assistTriage({ payload: { terms } }),
          putSkills: (snapshot) => client.work.putSkills({ payload: snapshot }),
          putRelease: (scan) => client.work.putRelease({ payload: scan }),
          release: (repo) => {
            const [owner = "", name = ""] = repo.split("/");

            return client.work.release({ params: { owner, name } });
          },
          notes: () => client.work.notes(),
          addNote: (scope, text) =>
            client.work
              .addNote({ params, payload: { scope, text } })
              .pipe(Effect.asVoid),
          staleNote: (note, reason) =>
            client.work
              .staleNote({ params: { ...params, note }, payload: { reason } })
              .pipe(Effect.asVoid),
          claimWiki: () => client.work.claimWiki({ params }),
          addWikiEntries: (entries) =>
            client.work.addWikiEntries({ params, payload: entries }),
          putWikiPages: (pages) =>
            client.work.putWikiPages({ params, payload: pages }),
          sourceStates: (repos) =>
            client.work.sourceStates({ params, payload: { repos } }),
          recordSourceChecks: (repo, checks) =>
            client.work.recordSourceChecks({
              params,
              payload: { repo, checks },
            }),
          pendFullReviews: (repos) =>
            client.work.pendFullReviews({ params, payload: { repos } }),
          queueSourceReviews: (repos, daily) =>
            client.work.queueSourceReviews({
              params,
              payload: { repos, daily },
            }),
          putProposals: (repo, mode, proposals) =>
            client.work.putProposals({
              params,
              payload: { repo, mode, proposals },
            }),
          proposal: (id) =>
            client.work.proposal({ params: { ...params, proposal: id } }),
          updateProposal: (id, update) =>
            client.work.updateProposal({
              params: { ...params, proposal: id },
              payload: update,
            }),
          settleSourceReview: (repo, sources) =>
            client.work.settleSourceReview({
              params,
              payload: { repo, sources },
            }),
          settleWiki: (settled) =>
            client.work.settleWiki({ params, payload: settled }),
          shepherd: () => client.work.shepherd(),
          shepherdEnded: () => client.work.shepherdEnded(),
          shepherdReport: (prs) =>
            client.work.shepherdReport({ payload: { prs } }),
          shepherdClaim: () => client.work.shepherdClaim({ params }),
          shepherdFinish: (result) =>
            client.work.shepherdFinish({ params, payload: result }),
          reportContext: (report) =>
            client.work.reportContext({ params: { ...params, report } }),
          putReportEntry: (report, entry) =>
            client.work.putReportEntry({
              params: { ...params, report },
              payload: entry,
            }),
        });
      }),
    );

  /**
   * Queue and park nothing, for a run that only shows what it would do. A
   * heal needs the server's run, so it can't run here. The tracked
   * repositories come from `repos`, as an admin reads them.
   */
  static readonly local = (
    repos: (
      job?: Domain.JobId,
    ) => Effect.Effect<ReadonlyArray<string>, unknown>,
  ) =>
    Layer.succeed(
      Reporter,
      Reporter.of({
        releases: () => Effect.succeed([]),
        healing: () => Effect.fail("A heal only runs on a worker"),
        retry: () => Effect.succeed(null),
        park: (job, reason) =>
          RunLog.info(`Would park ${job}: ${reason}`).pipe(
            Effect.provide(RunLog.RunLog.console),
          ),
        heal: () => Effect.void,
        shareSession: () => Effect.void,
        session: () => Effect.succeed(null),
        heals: () => Effect.succeed([]),
        regressionDecision: () => Effect.void,
        regressionDecisions: () => Effect.succeed(0),
        regressionDecided: () => Effect.succeed(Option.none()),
        repos,
        titles: () => Effect.void,
        names: (names) =>
          RunLog.info(`Would name ${names.length} repositories`).pipe(
            Effect.provide(RunLog.RunLog.console),
          ),
        timeline: (_, items) =>
          RunLog.info(`Would add ${items.length} items to Activity`).pipe(
            Effect.provide(RunLog.RunLog.console),
            Effect.as(items.length),
          ),
        timelineKnown: () => Effect.succeed([]),
        attention: (snapshot) =>
          RunLog.info(
            `Would send ${snapshot.items.length} attention items${snapshot.complete ? "" : ", not all of them"}`,
          ).pipe(
            Effect.provide(RunLog.RunLog.console),
            Effect.as({ added: 0, changed: 0, gone: 0 }),
          ),
        attentionPage: () =>
          Effect.fail("The context agent reads the page on a worker"),
        attentionContext: (context) =>
          RunLog.info(
            `Would send ${context.notes.length} notes and ${context.comments.length} answers`,
          ).pipe(Effect.provide(RunLog.RunLog.console)),
        attentionDetail: (detail) =>
          RunLog.info(
            `Would send ${detail.url}'s page, with ${detail.files.length} files`,
          ).pipe(Effect.provide(RunLog.RunLog.console)),
        catchUpRules: (rules) =>
          RunLog.info(
            `Would send catch-up rules for ${rules.areas.length} areas`,
          ).pipe(Effect.provide(RunLog.RunLog.console)),
        catchUpPlacements: (placements) =>
          RunLog.info(`Would send ${placements.length} placements`).pipe(
            Effect.provide(RunLog.RunLog.console),
          ),
        catchUpPage: () =>
          Effect.fail("The catch-up job reads the page on a worker"),
        catchUpPlaced: () => Effect.succeed([]),
        consumers: (found) =>
          RunLog.info(
            `Would keep ${found.consumers.length} repositories as using ${found.repo}`,
          ).pipe(Effect.provide(RunLog.RunLog.console)),
        runId: null,
        report: () => Effect.void,
        skillChanges: () =>
          Effect.fail("Held skill changes are kept on the server"),
        skillChange: () => Effect.fail("Held skill changes are on the server"),
        putSkillChange: () =>
          Effect.fail("Held skill changes are kept on the server"),
        skillChangeState: () =>
          Effect.fail("Held skill changes are kept on the server"),
        skillCommand: (command) =>
          RunLog.info(`Would queue ${command.kind}`).pipe(
            Effect.provide(RunLog.RunLog.console),
            Effect.andThen(Effect.fail("Nothing is queued from a local run")),
          ),
        putAssistDraft: () =>
          Effect.fail("Assist drafts are held on the server"),
        assistDraftThread: () =>
          Effect.fail("Assist drafts are held on the server"),
        assistDraft: () => Effect.fail("Assist drafts are held on the server"),
        // Triage is read through the server, which a local run hasn't got
        assistTriage: () => Effect.succeed([]),
        putSkills: (snapshot) =>
          RunLog.info(
            `Would send ${snapshot.skills.length} skills in ${snapshot.repo}`,
          ).pipe(Effect.provide(RunLog.RunLog.console)),
        putRelease: (scan) =>
          RunLog.info(
            `Would send ${scan.repo}'s release comparison${scan.snapshot === null ? "" : `, ${scan.snapshot.findings.length} findings`}`,
          ).pipe(Effect.provide(RunLog.RunLog.console)),
        release: () =>
          Effect.fail("Release comparisons are kept on the server"),
        notes: () => Effect.succeed([]),
        addNote: (scope, text) =>
          RunLog.info(`Would keep a note for ${scope}: ${text}`).pipe(
            Effect.provide(RunLog.RunLog.console),
          ),
        staleNote: (id, reason) =>
          RunLog.info(`Would flag note ${id} as out of date: ${reason}`).pipe(
            Effect.provide(RunLog.RunLog.console),
          ),
        claimWiki: () => Effect.succeed([]),
        addWikiEntries: (entries) =>
          RunLog.info(
            `Would send ${entries.length} entries for the wiki: ${entries.map((entry) => entry.about).join(", ")}`,
          ).pipe(Effect.provide(RunLog.RunLog.console)),
        putWikiPages: (pages) =>
          RunLog.info(`Would index ${pages.length} wiki pages`).pipe(
            Effect.provide(RunLog.RunLog.console),
          ),
        sourceStates: () => Effect.succeed([]),
        recordSourceChecks: (repo, checks) =>
          RunLog.info(
            `Would keep ${checks.length} checks of ${repo}'s sources`,
          ).pipe(Effect.provide(RunLog.RunLog.console)),
        pendFullReviews: (repos) =>
          RunLog.info(
            `Would mark the sources of ${repos.length} repositories for a full review`,
          ).pipe(Effect.provide(RunLog.RunLog.console)),
        queueSourceReviews: (repos) =>
          RunLog.info(`Would queue source reviews of ${repos.join(", ")}`).pipe(
            Effect.provide(RunLog.RunLog.console),
            Effect.as({ queued: [], waiting: repos }),
          ),
        putProposals: (repo, _mode, proposals) =>
          RunLog.info(
            `Would propose for ${repo}: ${proposals.map((each) => each.title).join("; ")}`,
          ).pipe(Effect.provide(RunLog.RunLog.console), Effect.as([])),
        proposal: () => Effect.fail("Proposals are kept on the server"),
        updateProposal: (id, update) =>
          RunLog.info(
            `Would move proposal ${id} to ${update.state ?? "the same state"}`,
          ).pipe(Effect.provide(RunLog.RunLog.console)),
        settleSourceReview: (repo, sources) =>
          RunLog.info(
            `Would settle the review of ${repo}'s ${sources.join(", ")}`,
          ).pipe(Effect.provide(RunLog.RunLog.console)),
        settleWiki: (settled) =>
          RunLog.info(
            `Would settle ${settled.ids.length} wiki entries as ${settled.state}`,
          ).pipe(Effect.provide(RunLog.RunLog.console)),
        shepherd: () =>
          Effect.fail("Shepherd's pull requests are on the server"),
        shepherdEnded: () => Effect.succeed([]),
        shepherdReport: (prs) =>
          RunLog.info(
            `Would send what Shepherd saw of ${prs.length} pull requests`,
          ).pipe(
            Effect.provide(RunLog.RunLog.console),
            Effect.as({ added: 0, joined: 0, ended: 0 }),
          ),
        shepherdClaim: () =>
          Effect.fail("A Shepherd fix only runs on a worker"),
        shepherdFinish: () =>
          Effect.fail("A Shepherd fix only runs on a worker"),
        reportContext: () => Effect.fail("Reports are kept on the server"),
        putReportEntry: (report, entry) =>
          RunLog.info(`Would save report ${report}: ${entry.headline}`).pipe(
            Effect.provide(RunLog.RunLog.console),
            Effect.as({
              id: "local",
              reportId: report,
              runId: entry.runId,
              at: entry.at,
              headline: entry.headline,
              summary: entry.summary,
              summaryModel: entry.summaryModel,
              inboxThread: entry.inboxThread ?? null,
              inboxMessage: entry.inboxMessage ?? null,
            }),
          ),
      }),
    );
}

/**
 * The tracked repositories `repos` reads, narrowed to `repo` when a run was
 * scoped to one, ignoring case as GitHub does. Every job that works on
 * repositories reads them through this, so the scope reaches each one.
 */
export const narrowTo =
  <E>(
    repo: string | null,
    repos: (job?: Domain.JobId) => Effect.Effect<ReadonlyArray<string>, E>,
  ) =>
  (job?: Domain.JobId) =>
    repo === null
      ? repos(job)
      : repos(job).pipe(
          Effect.map((all) =>
            all.filter((name) => name.toLowerCase() === repo.toLowerCase()),
          ),
        );

/** Repositories by name for a summary, or `none`. */
export const listed = (repos: ReadonlyArray<string>) =>
  repos.length === 0
    ? "none"
    : repos.map((repo) => repo.split("/").at(-1) ?? repo).join(", ");

/** Write the run's summary to its log and the run. */
export const summary = (message: string) =>
  RunLog.info(message).pipe(
    Effect.andThen(
      Reporter.use((reporter) => reporter.report({ summary: message })),
    ),
  );

/** Record a commit the run pushed, and whether it only moved versions. */
export const pushed = Effect.fnUntraced(function* (
  repo: string,
  sha: string,
  subject: string,
  routine?: boolean,
) {
  const reporter = yield* Reporter;
  const url = `https://github.com/${repo}/commit/${sha}`;
  const at = yield* Clock.currentTimeMillis;

  yield* reporter.report({
    change:
      routine === undefined
        ? { repo, sha, subject, url, at }
        : { repo, sha, subject, url, at, routine },
  });
});

/**
 * Keep an agent's session on the run, so its page can open it and the
 * worker can resume it when you answer it in the Inbox. A run with several
 * sessions keeps the last one it reports.
 */
export const session = (session: string, directory: string) =>
  Reporter.use((reporter) =>
    reporter.report({ session: { session, directory } }),
  );

/** Mark the run as having left something for a person. */
export const attention = Reporter.use((reporter) =>
  reporter.report({ attention: true }),
);

/**
 * The repositories tracked for a job. Logs how many there are, so a run that
 * does nothing says why.
 */
export const trackedRepos = Effect.fnUntraced(function* (job: Domain.JobId) {
  const reporter = yield* Reporter;
  const repos = yield* reporter.repos(job);

  yield* RunLog.info(
    `${repos.length} ${repos.length === 1 ? "repository is" : "repositories are"} tracked for ${job}`,
  );

  return repos;
});

/** Whether a repository is tracked for a job, ignoring case as GitHub does. */
export const trackedFor = Effect.fnUntraced(function* (job: Domain.JobId) {
  const names = new Set(
    (yield* trackedRepos(job)).map((repo) => repo.toLowerCase()),
  );

  return (repo: string) => names.has(repo.toLowerCase());
});

export interface Healing {
  readonly heal: Domain.Heal;
  readonly run: Domain.Run;
  readonly log: ReadonlyArray<Domain.LogLine>;
  readonly precedents: ReadonlyArray<Domain.Precedent>;
  /** The last heals of the same job and target, newest first. */
  readonly earlier: ReadonlyArray<Domain.Run>;
}
