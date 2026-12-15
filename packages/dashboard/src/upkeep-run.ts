/**
 * `upkeep-run`: one run, what started it, what a command run was asked to
 * do, a heal's record when it's a heal, and its log as it grows. Everything you can do with it sits in one row
 * under its title: cancel it while it's going, and once it's ended run it
 * again or dismiss what it left for a person, then open its agent's session,
 * such as a change's or a heal's.
 */
import { Catalogue, Domain } from "@upkeep/api";
import type {
  TableColumn,
  TableRow,
} from "@timmo001/groundwork-ui/gw-table.ts";
import { Match } from "effect";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, render, type TemplateResult } from "lit";
import { ActionTracker, saying } from "./ActionTracker.ts";
import { askedOf, type Input } from "./asked.ts";
import { always, AtomController } from "./AtomController.ts";
import {
  phArrowCounterClockwise,
  phArrowLeft,
  phChatCircle,
  phCheck,
  phProhibit,
} from "./icons.ts";
import {
  agentLabel,
  attentionBadge,
  capitalise,
  duration,
  externalLink,
  formatTime,
  jobName,
  repoLink,
  sessionCommand,
  shared,
  stateBadge,
  time,
  trackedOf,
  view,
  written,
} from "./ui.ts";
import { hereOf, liveMachines } from "./machines.ts";
import { sessionActions } from "./sessions.ts";
import { type CellContent, type CellSize, cell } from "./upkeep-cell.ts";
import {
  agents,
  cancelRun,
  dismissRun,
  here,
  jobHref,
  jobs,
  repos,
  retryRun,
  run,
  runHref,
  runLog,
  runs,
  status,
} from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-divider.ts";
import "@timmo001/groundwork-ui/define/gw-facts.ts";
import "@timmo001/groundwork-ui/define/gw-page-header.ts";
import "@timmo001/groundwork-ui/define/gw-section.ts";
import "@timmo001/groundwork-ui/define/gw-list.ts";
import "@timmo001/groundwork-ui/define/gw-table.ts";
import "./upkeep-schedules.ts";

const going = (state: Domain.RunState) =>
  state === "queued" || state === "running";

/** A log line, as `gw-list` draws it. */
const drawLine = (line: Domain.LogLine, target: HTMLElement) => {
  render(
    html`<div class="line ${line.level}">
      <time datetime=${new Date(line.at).toISOString()}
        >${formatTime(line.at)}</time
      ><span>${line.message}</span>
    </div>`,
    target,
  );
};

/**
 * The commits a run pushed, newest first, as a table, each repository linking
 * to its page when it's tracked.
 */
const changeTable = (
  changes: ReadonlyArray<Domain.Change>,
  tracked: ReadonlySet<string>,
) => {
  const byId = new Map(changes.map((change) => [change.url, change]));

  const draw =
    (content: (change: Domain.Change) => CellContent, size: CellSize) =>
    (row: TableRow) => {
      const change = byId.get(String(row.id));

      return cell(change === undefined ? "" : content(change), size);
    };

  const columns: TableColumn[] = [
    {
      id: "repo",
      header: "Repository",
      cell: draw(
        (change) =>
          repoLink(
            change.repo,
            tracked,
            change.repo.split("/").at(-1) ?? change.repo,
          ),
        "fit",
      ),
    },
    {
      id: "sha",
      header: "Commit",
      cell: draw(
        (change) =>
          externalLink(
            change.url,
            html`<code>${change.sha.slice(0, 7)}</code>`,
          ),
        "fit",
      ),
    },
    {
      id: "subject",
      header: "Change",
      wide: true,
      cell: draw((change) => change.subject, "fill"),
    },
    {
      id: "at",
      header: "When",
      searchable: false,
      cell: draw((change) => time(change.at), "fit"),
    },
  ];

  return html`<gw-table
    label="Commits"
    contained
    row-key="id"
    sort="at"
    descending
    search-label="Search commits"
    .columns=${columns}
    .rows=${changes.map((change) => ({
      id: change.url,
      repo: change.repo,
      sha: change.sha,
      subject: change.subject,
      at: change.at,
    }))}
  ></gw-table>`;
};

const fact = (label: string, value: string | TemplateResult) =>
  html`<dt>${label}</dt>
    <dd>${value}</dd>`;

/** A run's log while it loads, as its lines. */
const logLoading = html`<div aria-busy="true" aria-label="Loading">
  <gw-skeleton-lines lines="6"></gw-skeleton-lines>
</div>`;

const target = (heal: Domain.Heal) => Domain.targetName(heal.target);

/** One of a command's inputs, as the run page shows it. */
const input = (each: Input, tracked: ReadonlySet<string>) =>
  fact(
    each.label,
    Match.value(each).pipe(
      Match.discriminatorsExhaustive("kind")({
        text: ({ value }) => html`${value}`,
        code: ({ value }) => html`<code>${value}</code>`,
        link: ({ url }) => externalLink(url, url.replace("https://", "")),
        repos: ({ repos: names }) =>
          html`${names.map(
            (name, index) =>
              html`${index === 0 ? null : ", "}${repoLink(name, tracked)}`,
          )}`,
        run: ({ id }) =>
          html`<a href=${runHref(id)}>The run that needs you</a>`,
      }),
    ),
  );

/**
 * What a command run was asked to do: its inputs, then each prompt or
 * comment a person wrote for it, so it shows while the run is still queued,
 * before its log says anything.
 */
const askedSection = (
  command: Domain.Command,
  tracked: ReadonlySet<string>,
) => {
  const asked = askedOf(command);

  return html`<gw-section
    heading="Asked"
    storage-key="upkeep.run.section.asked"
  >
    <dl>
      ${asked.inputs.map((each) => input(each, tracked))}
      ${asked.written.map((each) => fact(each.label, written(each.body)))}
    </dl>
  </gw-section>`;
};

/**
 * The runs a run is linked to: for a failure its heals, its retry and the run
 * that settled it, for a retry the run it retries, and for a heal the retry
 * it queued. Each is missing from older servers.
 */
const runLinks = (current: Domain.Run) => {
  const heals = current.heals ?? [];

  return html`
    ${
      heals.length === 0
        ? null
        : fact(
            "Heals",
            html`${heals.map(
              (id, index) =>
                html`${index === 0 ? null : ", "}<a href=${runHref(id)}
                    >${heals.length === 1 ? "Heal" : `Heal ${index + 1}`}</a
                  >`,
            )}`,
          )
    }
    ${
      current.retryOf == null
        ? null
        : fact(
            "Retry of",
            html`<a href=${runHref(current.retryOf)}>The failed run</a>`,
          )
    }
    ${
      current.retry == null
        ? null
        : fact("Retry", html`<a href=${runHref(current.retry)}>The new run</a>`)
    }
    ${
      // A handoff's heal that did its work settles itself
      current.settledBy == null || current.settledBy === current.id
        ? null
        : fact(
            "Settled by",
            html`<a href=${runHref(current.settledBy)}>The run that passed</a>`,
          )
    }
  `;
};

const healFacts = (heal: Domain.Heal) => html`
  ${fact("Heals", html`<a href=${runHref(heal.of)}>${jobName(heal.job)}</a>`)}
  ${fact("Target", target(heal))}
  ${heal.decision === null ? null : fact("Decision", capitalise(heal.decision))}
  ${
    heal.decision === null
      ? null
      : fact("Decided by", heal.decidedBy ?? "The fallback, without a model")
  }
  ${heal.reason === null ? null : fact("Why", heal.reason)}
  ${
    heal.model === null
      ? null
      : fact("Agent", agentLabel({ model: heal.model, variant: heal.variant }))
  }
  ${
    heal.commit === null
      ? null
      : fact(
          "Commit",
          heal.target.kind === "consumer"
            ? externalLink(
                `https://github.com/${heal.target.repo}/commit/${heal.commit}`,
                html`<code>${heal.commit.slice(0, 7)}</code>`,
              )
            : html`<code>${heal.commit}</code>`,
        )
  }
  ${
    heal.actions.length === 0
      ? null
      : fact(
          "Did",
          html`<ul>
            ${heal.actions.map((action) => html`<li>${action}</li>`)}
          </ul>`,
        )
  }
`;

/**
 * The agent's session a run worked in, such as a change's or a heal's: the
 * command that resumes it, and the machine and folder to run it in.
 */
const sessionFacts = (
  session: Domain.RunSession,
  worker: string | null,
) => html`
  ${fact("Session", sessionCommand(session.session))}
  ${fact(
    "Run it",
    html`${worker === null ? "On the run's worker" : `On ${worker}`}, in
      <code>${session.directory}</code>`,
  )}
`;

export class UpkeepRun extends LitElement {
  static override properties = { runId: { attribute: false } };

  static override styles = [
    shared,
    css`
      /* Each label lines up with the text or badge beside it */
      dl {
        display: grid;
        grid-template-columns: max-content 1fr;
        align-items: baseline;
        gap: var(--gw-space-2) var(--gw-space-4);
        margin: var(--gw-space-4) 0;
      }

      /* Under the title, starting where its text does, past the back
         button, so the title and what you can do with the run read as one */
      .run-actions {
        margin-block-start: var(--gw-space-3);
      }

      @media (min-width: 40rem) {
        .run-actions {
          margin-inline-start: calc(
            2.5rem * var(--gw-control-scale, 1) + var(--gw-space-3)
          );
        }
      }

      dt {
        color: var(--gw-color-text-secondary);
      }

      dd {
        margin: 0;
      }

      dd ul {
        margin: 0;
        padding-left: 1.25em;
      }

      gw-list.log {
        --gw-list-gap: 0;
        --gw-list-max-height: 36rem;

        padding: var(--gw-space-2) var(--gw-space-3);
        border-radius: var(--gw-space-2);
        background: var(--gw-color-surface-lower);
        font-family: var(--gw-font-mono);
        font-size: var(--gw-font-size-s);
        line-height: 1.5;
      }

      gw-table {
        --gw-table-max-height: 24rem;
      }

      gw-markdown,
      gw-table {
        display: block;
        margin-block-end: var(--gw-space-4);
      }

      .line {
        display: grid;
        grid-template-columns: max-content 1fr;
        gap: var(--gw-space-3);
        white-space: pre-wrap;
        word-break: break-word;
      }

      .line time {
        color: var(--gw-color-text-secondary);
      }

      .warn {
        color: var(--gw-color-warning);
      }

      .error {
        color: var(--gw-color-danger);
      }
    `,
  ];

  declare runId: string;

  constructor() {
    super();
    this.runId = "";
  }

  readonly #run = new AtomController(
    this,
    () => run(this.runId),
    (current) => !AsyncResult.isSuccess(current) || going(current.value.state),
  );

  readonly #log = new AtomController(this, () => runLog(this.runId));

  readonly #jobs = new AtomController(this, () => jobs, always);

  readonly #runs = new AtomController(this, () => runs(""), always);

  readonly #agents = new AtomController(this, () => agents, always);

  readonly #repos = new AtomController(this, () => repos, always);

  readonly #here = new AtomController(this, () => here);

  /** Upkeep's status, for the Inbox thread kept for a run that needs you. */
  readonly #status = new AtomController(this, () => status);

  /** What each of the run's actions is doing, said under them. */
  readonly #tracker = new ActionTracker(this);

  /**
   * Everything you can do with the run, in one row under its title: cancel
   * it while it's going, or once it's ended dismiss what it left for you and
   * run it again, then, apart, open its agent's session. How the last one
   * pressed is going shows under the row.
   */
  #actions(current: Domain.Run) {
    const heal = current.heal;
    const key = "run";
    const busy = (button: string) => this.#tracker.busy(key, button);
    const again = heal === null ? "Run again" : "Heal again";

    const run = going(current.state)
      ? [
          html`<gw-button
            size="small"
            appearance="outlined"
            variant="danger"
            icon=${phProhibit}
            ?loading=${busy("cancel")}
            @click=${() =>
              this.#tracker.track(
                key,
                "cancel",
                {
                  ...saying("Cancelling it…"),
                  done: "Cancelled",
                  failed: "Couldn't cancel it",
                },
                cancelRun,
                current.id,
              )}
            >Cancel</gw-button
          >`,
        ]
      : [
          Domain.waitsOnYou(current)
            ? html`<gw-button
                size="small"
                appearance="outlined"
                variant="neutral"
                icon=${phCheck}
                ?loading=${busy("dismiss")}
                @click=${() =>
                  this.#tracker.track(
                    key,
                    "dismiss",
                    {
                      ...saying("Dismissing it…"),
                      done: "Dismissed, so it no longer shows as needing you",
                      failed: "Couldn't dismiss it",
                    },
                    dismissRun,
                    current.id,
                  )}
                >Dismiss</gw-button
              >`
            : null,
          current.release === null && Catalogue.needsRelease(current.job)
            ? null
            : html`<gw-button
                size="small"
                appearance="outlined"
                variant="neutral"
                icon=${phArrowCounterClockwise}
                ?loading=${busy("again")}
                @click=${() =>
                  this.#tracker.track(
                    key,
                    "again",
                    {
                      sending: "Queueing it again…",
                      waiting: "Queued again, waiting for a worker…",
                      running: "Running again…",
                      done: "The new run passed",
                      failed: "The new run didn't pass",
                    },
                    retryRun,
                    current.id,
                  )}
                >${again}</gw-button
              >`,
        ].filter((button) => button !== null);

    const machines = AsyncResult.isSuccess(this.#agents.value)
      ? liveMachines(this.#agents.value.value)
      : [];

    const open = current.session ?? null;

    const session =
      open === null || current.worker === null
        ? null
        : sessionActions({
            open: {
              worker: current.worker,
              session: open.session,
              directory: open.directory,
              title:
                heal === null
                  ? jobName(current.job)
                  : `${jobName(heal.job)} heal for ${target(heal)}`,
            },
            machines,
            here: hereOf(this.#here.value),
            ask: current.attention ? current.id : null,
            tracker: this.#tracker,
            key,
          });

    // The Inbox thread an agent keeps with you about it, while it needs you
    const thread = AsyncResult.isSuccess(this.#status.value)
      ? this.#status.value.value.needs.find(
          (need) => need.path === `runs/${encodeURIComponent(current.id)}`,
        )?.inbox
      : undefined;

    const inbox =
      thread === undefined
        ? null
        : html`<gw-button
            size="small"
            appearance="outlined"
            variant="neutral"
            icon=${phChatCircle}
            href=${thread}
            target="_blank"
            title="Opens the thread an agent keeps with you about it, in the Plannotator Inbox"
            >Inbox thread</gw-button
          >`;

    if (run.length === 0 && session === null && inbox === null) return null;

    return html`<div class="run-actions">
      <gw-row gap="s">
        ${run}
        ${
          run.length > 0 && (session !== null || inbox !== null)
            ? html`<gw-divider orientation="vertical"></gw-divider>`
            : null
        }
        ${session} ${inbox}
      </gw-row>
      ${this.#tracker.status(key)}
    </div>`;
  }

  /**
   * What a queued run waits behind: the runs going in its lane, and how many
   * queued before it there. Each worker runs one run per lane at a time, or
   * as many as its settings give the lane.
   */
  #waiting(current: Domain.Run) {
    if (current.state !== "queued") return null;

    const known = AsyncResult.isSuccess(this.#jobs.value)
      ? this.#jobs.value.value
      : [];

    const all = AsyncResult.isSuccess(this.#runs.value)
      ? this.#runs.value.value
      : [];

    const laneOf = (job: string) =>
      known.find((item) => item.id === job)?.lane ?? "repos";

    const lane = laneOf(current.job);
    const inLane = all.filter((item) => laneOf(item.job) === lane);
    const running = inLane.filter((item) => item.state === "running");

    // A run asked for by hand goes before the rest, then the oldest first
    const asked = (item: Domain.Run) => item.trigger === "manual";

    const ahead = inLane.filter(
      (item) =>
        item.state === "queued" &&
        item.id !== current.id &&
        (asked(item) !== asked(current)
          ? asked(item)
          : item.queuedAt < current.queuedAt ||
            (item.queuedAt === current.queuedAt && item.id < current.id)),
    ).length;

    return html`
      ${fact("Lane", capitalise(lane))}
      ${fact(
        "Waiting for",
        running.length === 0
          ? "a worker to take it"
          : html`${running.map(
              (item, index) =>
                html`${index === 0 ? null : ", "}<a href=${runHref(item.id)}
                    >${jobName(item.job)}</a
                  >
                  on ${item.worker ?? "a worker"}`,
            )}${ahead === 0 ? null : html`, then ${ahead} queued before it`}`,
      )}
    `;
  }

  override render() {
    return view(
      this.#run.value,
      (current) => html`
        <gw-page-header heading=${jobName(current.job)}>
          <gw-button
            slot="start"
            href=${jobHref(current.job)}
            appearance="plain"
            variant="neutral"
            icon=${phArrowLeft}
            labels="hide"
            >Back</gw-button
          >
        </gw-page-header>
        ${this.#actions(current)}
        <dl>
          ${fact(
            current.heal === null ? "State" : "Result",
            html`${stateBadge(current.state)}
            ${Domain.waitsOnYou(current) ? attentionBadge : null}`,
          )}
          ${runLinks(current)} ${fact("Trigger", capitalise(current.trigger))}
          ${
            current.repo == null
              ? null
              : fact(
                  "Repository",
                  repoLink(current.repo, trackedOf(this.#repos.value)),
                )
          }
          ${
            current.release === null
              ? null
              : fact(
                  "Release",
                  externalLink(
                    current.release.url,
                    `${current.release.repo}@${current.release.tag}`,
                  ),
                )
          }
          ${fact("Queued", time(current.queuedAt))} ${this.#waiting(current)}
          ${current.worker === null ? null : fact("Worker", current.worker)}
          ${current.startedAt === null ? null : fact("Took", duration(current))}
          ${current.heal === null ? null : healFacts(current.heal)}
          ${current.agent === null ? null : fact("Agent", agentLabel(current.agent))}
          ${
            current.session != null
              ? sessionFacts(current.session, current.worker)
              : current.heal?.session == null
                ? null
                : fact("Session", sessionCommand(current.heal.session))
          }
        </dl>
        ${
          current.command === null
            ? null
            : askedSection(current.command, trackedOf(this.#repos.value))
        }
        ${
          current.summary === null
            ? null
            : html`<gw-section
                heading="Summary"
                storage-key="upkeep.run.section.summary"
              >
                ${written(current.summary)}
              </gw-section>`
        }
        ${
          current.changes.length === 0
            ? null
            : html`<gw-section
                heading="Commits"
                count=${current.changes.length}
                storage-key="upkeep.run.section.commits"
              >
                ${changeTable(current.changes, trackedOf(this.#repos.value))}
              </gw-section>`
        }
        ${
          current.error === null
            ? null
            : html`<gw-alert class="message" tone="danger"
                >${current.error}</gw-alert
              >`
        }
        ${
          current.session == null && current.heal?.session == null
            ? null
            : html`<upkeep-schedules run-id=${current.id}></upkeep-schedules>`
        }
        <gw-section heading="Log" storage-key="upkeep.run.section.log">
          ${view(
            this.#log.value,
            (lines) =>
              lines.length === 0
                ? html`<p class="muted">
                    ${going(current.state) ? "Nothing logged yet." : "No log."}
                  </p>`
                : html`<gw-list
                    class="log"
                    label="Log"
                    contained
                    estimate="22"
                    .items=${lines}
                    .draw=${drawLine}
                  ></gw-list>`,
            logLoading,
          )}
        </gw-section>
      `,
      // Its heading, its facts and its log, with the run's own labels
      html`<gw-skeleton-lines lines="1" aria-busy="true"></gw-skeleton-lines>
        <gw-facts
          loading
          rows="6"
          .items=${["State", "Trigger", "Queued", "Worker", "Took"].map(
            (label) => ({ label, value: "" }),
          )}
        ></gw-facts>
        <gw-section heading="Log" storage-key="upkeep.run.section.log">
          ${logLoading}
        </gw-section>`,
    );
  }
}

customElements.define("upkeep-run", UpkeepRun);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-run": UpkeepRun;
  }
}
