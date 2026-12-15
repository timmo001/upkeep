/**
 * `upkeep-shepherd` and `upkeep-shepherd-pr`: the pull requests Shepherd
 * looks after, what waits on you among them and each repository's setting;
 * and one pull request's page, with its setting, Stop, Resume and Remove, and
 * a timeline of what Shepherd noticed and the fixes it made, comments from
 * people it doesn't act on included.
 */
import type { Domain } from "@upkeep/api";
import type {
  TableColumn,
  TableRow,
} from "@timmo001/groundwork-ui/gw-table.ts";
import { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing, type TemplateResult } from "lit";
import { ref } from "lit/directives/ref.js";
import { ActionTracker } from "./ActionTracker.ts";
import { AtomController, registry } from "./AtomController.ts";
import { plural } from "./entries.ts";
import {
  phArrowCounterClockwise,
  phArrowLeft,
  phCheck,
  phGitMerge,
  phGitPullRequest,
  phPause,
  phPlay,
  phPlus,
  phTrash,
  phX,
} from "./icons.ts";
import { placeIn, stacksOf } from "./shepherd-stacks.ts";
import { cell } from "./upkeep-cell.ts";
import {
  capitalise,
  chosen,
  empty,
  externalLink,
  repoLink,
  shared,
  skeletonRows,
  time,
  trackedOf,
  view,
  written,
} from "./ui.ts";
import { inboxLink } from "./machines.ts";
import {
  addShepherdPr,
  agents,
  answerShepherdFix,
  attention,
  levelShepherdPr,
  mergeShepherdPr,
  pauseShepherd,
  setShepherdHours,
  setShepherdRepoHours,
  removeShepherdPr,
  repos,
  resumeShepherdPr,
  runHref,
  setShepherdRepo,
  shepherdEvents,
  shepherdFixes,
  shepherdHref,
  shepherdPage,
  shepherdPrHref,
  stopShepherdPr,
} from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-facts.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-menu-button.ts";
import "@timmo001/groundwork-ui/define/gw-page-header.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-section.ts";
import "@timmo001/groundwork-ui/define/gw-table.ts";
import "@timmo001/groundwork-ui/define/layout.ts";

type Tone = "neutral" | "accent" | "success" | "warning" | "danger";

/** The settings, loosest first, as Shepherd's table has them. */
const settings: ReadonlyArray<Domain.ShepherdSetting> = [
  "hands-off",
  "light",
  "standard",
  "strict",
];

const settingLabel: Record<Domain.ShepherdSetting, string> = {
  "hands-off": "Hands-off",
  light: "Light",
  standard: "Standard",
  strict: "Strict",
};

const isSetting = (value: string): value is Domain.ShepherdSetting =>
  settings.some((setting) => setting === value);

const stateTone: Record<Domain.ShepherdState, Tone> = {
  pending: "neutral",
  watching: "success",
  fixing: "accent",
  "off-hours": "neutral",
  stopped: "danger",
};

const stateLabel: Record<Domain.ShepherdState, string> = {
  pending: "Waiting for its PR",
  watching: "Watching",
  fixing: "Fixing",
  "off-hours": "Outside working hours",
  stopped: "Stopped",
};

const outcomeTone: Record<Domain.ShepherdOutcome, Tone> = {
  ship: "success",
  show: "accent",
  ask: "warning",
  "follow-up": "neutral",
};

const outcomeLabel: Record<Domain.ShepherdOutcome, string> = {
  ship: "Ship",
  show: "Show",
  ask: "Ask",
  "follow-up": "Follow-up",
};

const kindLabel: Record<Domain.ShepherdEventKind, string> = {
  check: "Check",
  review: "Review",
  thread: "Thread",
  comment: "Comment",
  conflict: "Conflict",
  base: "Base moved",
  feedback: "Your note",
};

const settledLabel: Record<Domain.ShepherdSettled, string> = {
  pushed: "Pushed once you approved",
  agreed: "You agreed",
  revised: "Sent back",
  dropped: "Dropped",
  failed: "Couldn't push",
};

/** What your answer to a held fix is doing, until its worker settles it. */
const answeredText: Record<
  Domain.ShepherdDecision,
  (fix: Domain.ShepherdFix) => string
> = {
  approve: (fix) => `Approved: ${fix.worker} is pushing it.`,
  revise: () => "Sent back: the next fix takes your note.",
  drop: () => "Dropped.",
};

/** What a held fix's buttons say, by what it can do, as its Inbox question does. */
const heldChoices = (fix: Pick<Domain.ShepherdFix, "outcome" | "commit">) =>
  fix.outcome === "follow-up"
    ? { approve: null, revise: "Fix it here", drop: "Leave it" }
    : fix.commit === null
      ? { approve: "Agree, change nothing", revise: "Send back", drop: null }
      : { approve: "Approve", revise: "Send back", drop: "Drop" };

/** A pull request by `owner/name#number`, or its branch while it has none. */
const nameOf = (pr: Domain.ShepherdPr) =>
  pr.number === null ? `${pr.repo}, ${pr.branch}` : `${pr.repo}#${pr.number}`;

const githubUrl = (pr: Domain.ShepherdPr) =>
  pr.number === null
    ? `https://github.com/${pr.repo}/tree/${pr.branch}`
    : `https://github.com/${pr.repo}/pull/${pr.number}`;

const chip = (tone: Tone, label: string) =>
  html`<gw-chip size="xs" tone=${tone}>${label}</gw-chip>`;

const stateChip = (pr: Domain.ShepherdPr) =>
  chip(stateTone[pr.state], stateLabel[pr.state]);

const fact = (label: string, value: string | TemplateResult) =>
  html`<dt>${label}</dt>
    <dd>${value}</dd>`;

/** A pull request's timeline while its events and fixes load. */
const timelineLoading = html`<gw-section
  heading="Timeline"
  storage-key="upkeep.shepherd.section.timeline"
>
  ${skeletonRows(4)}
</gw-section>`;

const hoursLabel: Record<Domain.ShepherdHours, string> = {
  work: "Working hours only",
  any: "Any time",
};

const isHours = (value: string): value is Domain.ShepherdHours =>
  value === "work" || value === "any";

/** A menu choosing hours, with a way back to where they'd be otherwise. */
const hoursMenu = (
  label: string,
  current: Domain.ShepherdHours | null,
  back: string,
  pick: (hours: Domain.ShepherdHours | null) => void,
) =>
  html`<gw-menu-button
    size="small"
    appearance="outlined"
    variant="neutral"
    label=${label}
    heading=${label}
    .items=${[
      ...(["work", "any"] as const).map((hours) => ({
        value: hours,
        label:
          hours === current ? `${hoursLabel[hours]} (now)` : hoursLabel[hours],
      })),
      ...(current === null ? [] : [{ value: "back", label: back }]),
    ]}
    @select=${(event: Event) => {
      const value = chosen(event);

      if (value === "back") pick(null);
      else if (isHours(value)) pick(value);
    }}
  ></gw-menu-button>`;

/** A menu choosing a setting, with a way back to where it would be otherwise. */
const settingMenu = (
  label: string,
  current: Domain.ShepherdSetting,
  back: string | undefined,
  pick: (setting: Domain.ShepherdSetting | null) => void,
) =>
  html`<gw-menu-button
    size="small"
    appearance="outlined"
    variant="neutral"
    label=${label}
    heading=${label}
    .items=${[
      ...settings.map((setting) => ({
        value: setting,
        label:
          setting === current
            ? `${settingLabel[setting]} (now)`
            : settingLabel[setting],
      })),
      ...(back === undefined ? [] : [{ value: "back", label: back }]),
    ]}
    @select=${(event: Event) => {
      const value = chosen(event);

      if (value === "back") pick(null);
      else if (isSetting(value)) pick(value);
    }}
  ></gw-menu-button>`;

const styles = css`
  dl {
    display: grid;
    grid-template-columns: max-content 1fr;
    align-items: baseline;
    gap: var(--gw-space-2) var(--gw-space-4);
    margin: 0;
  }

  dt {
    color: var(--gw-color-text-secondary);
  }

  dd {
    min-width: 0;
    margin: 0;
  }

  /* A row link covers its row, which only a positioned row holds */
  gw-table::part(row) {
    position: relative;
  }

  .muted {
    color: var(--gw-color-text-secondary);
    font-size: var(--gw-font-size-s);
  }

  ul.waiting,
  ol.timeline {
    display: grid;
    gap: var(--gw-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }

  ul.waiting > li,
  ol.timeline > li {
    display: grid;
    gap: var(--gw-space-2);
    padding-block-end: var(--gw-space-3);
    border-bottom: 1px solid var(--gw-color-border-quiet);
  }

  .line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--gw-space-2);
  }

  .untrusted {
    opacity: 0.8;
  }

  ul.stacks {
    display: grid;
    gap: var(--gw-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }

  ol.layers {
    display: grid;
    gap: var(--gw-space-1);
    margin: 0;
    padding: 0;
    list-style: none;
  }

  ol.layers > li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--gw-space-2);
  }

  p {
    margin: 0;
  }
`;

/** The workers as the agents query has them, or none while it loads. */
const workersOf = (
  result: AsyncResult.AsyncResult<ReadonlyArray<Domain.WorkerAgents>, unknown>,
) => (AsyncResult.isSuccess(result) ? result.value : []);

/**
 * The Inbox thread a fix was reported in: Shepherd's own, or for one
 * reported before Shepherd stopped writing in it, the thread its pull
 * request was pushed from when that's on the fix's worker.
 */
const reportedIn = (pr: Domain.ShepherdPr, fix: Domain.ShepherdFix) =>
  fix.reported === null
    ? null
    : (pr.reportThread ??
      (pr.thread !== null && pr.machine === fix.worker ? pr.thread : null));

export class UpkeepShepherd extends LitElement {
  static override styles = [shared, styles];

  readonly #page = new AtomController(this, () => shepherdPage);

  /** The workers, for where each keeps its Inbox threads. */
  readonly #agents = new AtomController(this, () => agents);

  /** The tracked repositories, so a repository's name links to its page. */
  readonly #tracked = new AtomController(this, () => repos);

  /** Your open pull requests, as the Attention job last found them. */
  readonly #attention = new AtomController(this, () => attention);

  /** Your open pull requests Shepherd isn't looking after, each with Add. */
  #others(prs: ReadonlyArray<Domain.ShepherdPr>) {
    const result = this.#attention.value;

    if (!AsyncResult.isSuccess(result)) return nothing;

    const kept = new Set(
      prs.map((pr) => `${pr.repo.toLowerCase()}#${pr.number ?? ""}`),
    );

    const others = result.value.items
      .filter(
        (item) =>
          item.kind === "pull" &&
          item.yours &&
          item.number !== null &&
          !kept.has(`${item.repo.toLowerCase()}#${item.number}`),
      )
      .toSorted((a, b) => b.activityAt - a.activityAt);

    if (others.length === 0) return nothing;

    return html`<gw-section
      heading="Your other open pull requests"
      count=${others.length}
      collapsed
      storage-key="upkeep.shepherd.section.others"
    >
      <gw-stack gap="s">
        <p class="muted">
          As the Attention job last found them. Add hands one to Shepherd at its
          repository's setting.
        </p>
        <div class="table">
          <table>
            <thead>
              <tr>
                <th>Pull request</th>
                <th>Active</th>
                <th><span class="visually-hidden">Add</span></th>
              </tr>
            </thead>
            <tbody>
              ${others.map(
                (item) =>
                  html`<tr>
                    <td>
                      ${externalLink(item.url, item.title)}
                      <span class="muted">${item.repo}#${item.number}</span>
                    </td>
                    <td>${time(item.activityAt)}</td>
                    <td class="actions">
                      <gw-button
                        size="small"
                        appearance="outlined"
                        variant="neutral"
                        icon=${phPlus}
                        @click=${() =>
                          registry.set(addShepherdPr, {
                            repo: item.repo,
                            number: item.number ?? 0,
                            title: item.title,
                          })}
                        >Add</gw-button
                      >
                    </td>
                  </tr>`,
              )}
            </tbody>
          </table>
        </div>
      </gw-stack>
    </gw-section>`;
  }

  #sendBack: GwPopover | undefined;

  #sendBackNote: GwInput | undefined;

  /** The held fix Send back's note is for. */
  #sendingBack: string | undefined;

  #askNote(event: Event, run: string) {
    if (this.#sendBack === undefined || this.#sendBackNote === undefined)
      return;

    this.#sendingBack = run;
    this.#sendBackNote.value = "";
    this.#sendBack.show(
      event.currentTarget instanceof Element ? event.currentTarget : undefined,
    );
  }

  /** Send it back with your note, as the popover closed with Send back. */
  #sentBack() {
    const run = this.#sendingBack;
    const note = this.#sendBackNote?.value.trim() ?? "";

    this.#sendingBack = undefined;

    if (run === undefined || this.#sendBack?.returnValue !== "revise") return;

    registry.set(answerShepherdFix, { run, answer: "revise", note });
  }

  /**
   * A held fix with what it did and its buttons, or what your answer is
   * doing. A stack's is one, with a line for each of its pull requests, and
   * answered once for all of them.
   */
  #held(
    layers: ReadonlyArray<Domain.ShepherdFix>,
    byId: ReadonlyMap<string, Domain.ShepherdPr>,
  ) {
    const [first] = layers;

    if (first === undefined) return nothing;

    // Held as a whole when any of its layers has a commit
    const fix = first;
    const commit = layers.find((each) => each.commit !== null)?.commit ?? null;
    const pr = byId.get(first.pr);
    const stacked = layers.length > 1;
    const choices = heldChoices({ outcome: fix.outcome, commit });

    const answered = fix.answer === null ? null : answeredText[fix.answer](fix);

    return html`<li>
      <div class="line">
        ${chip(
          outcomeTone[fix.outcome ?? "ask"],
          outcomeLabel[fix.outcome ?? "ask"],
        )}
        ${
          stacked
            ? html`<span
                >A stack of ${layers.length} in
                ${pr?.repo ?? "its repository"}</span
              >`
            : pr === undefined
              ? nothing
              : html`<a href=${shepherdPrHref(pr.id)}
                    >${pr.title ?? nameOf(pr)}</a
                  >
                  <span class="muted">${nameOf(pr)}</span>`
        }
      </div>
      ${
        stacked
          ? html`<ol class="layers">
              ${layers.map((layer) => {
                const on = byId.get(layer.pr);

                return html`<li>
                  ${
                    on === undefined
                      ? nothing
                      : html`<a href=${shepherdPrHref(on.id)}
                            >${on.title ?? nameOf(on)}</a
                          >
                          <span class="muted">${nameOf(on)}</span>`
                  }
                  ${
                    layer.commit === null
                      ? html`<span class="muted">unchanged</span>`
                      : html`<span class="muted"
                          >held as
                          <code>${layer.commit.slice(0, 7)}</code></span
                        >`
                  }
                </li>`;
              })}
            </ol>`
          : nothing
      }
      ${fix.row === null ? nothing : html`<p>Row: ${fix.row}</p>`}
      ${fix.summary === null ? nothing : written(fix.summary)}
      ${fix.evidence === null ? nothing : html`<p>Checked: ${fix.evidence}</p>`}
      ${fix.agent === null ? nothing : html`<p>Agent: <code>${fix.agent}</code></p>`}
      <p class="muted">
        ${time(fix.at)} on
        ${fix.worker}${
          commit === null || pr === undefined || stacked
            ? nothing
            : html`, held as <code>${commit.slice(0, 7)}</code>`
        },
        <a href=${runHref(fix.run)}>its run</a>${
          pr === undefined
            ? nothing
            : html`,
              ${inboxLink(workersOf(this.#agents.value), fix.worker, reportedIn(pr, fix), "its Inbox thread")}`
        }
      </p>
      ${
        answered !== null
          ? html`<p>${answered}</p>`
          : html`<gw-row gap="s">
              ${
                choices.approve === null
                  ? nothing
                  : html`<gw-button
                      size="small"
                      variant="accent"
                      icon=${phCheck}
                      @click=${() =>
                        registry.set(answerShepherdFix, {
                          run: fix.run,
                          answer: "approve",
                        })}
                      >${choices.approve}</gw-button
                    >`
              }
              <gw-button
                size="small"
                appearance="outlined"
                variant="neutral"
                icon=${phArrowCounterClockwise}
                @click=${(event: Event) => this.#askNote(event, fix.run)}
                >${choices.revise}</gw-button
              >
              ${
                choices.drop === null
                  ? nothing
                  : html`<gw-button
                      size="small"
                      appearance="plain"
                      variant="neutral"
                      icon=${phX}
                      @click=${() =>
                        registry.set(answerShepherdFix, {
                          run: fix.run,
                          answer: "drop",
                        })}
                      >${choices.drop}</gw-button
                    >`
              }
            </gw-row>`
      }
    </li>`;
  }

  /**
   * Fixes held for your answer, someone else's pull requests waiting for a
   * setting, and stopped ones.
   */
  #waiting(page: Domain.Shepherd) {
    const { prs, held } = page;
    const byId = new Map(prs.map((pr) => [pr.id, pr]));
    const waiting = prs.filter((pr) => pr.confirm || pr.state === "stopped");

    // A stack's fix is held once, with a row for each of its pull requests
    const runs = [...Map.groupBy(held, (fix) => fix.run).values()];

    if (waiting.length + runs.length === 0) return nothing;

    return html`<gw-section
      heading="Waiting on you"
      count=${waiting.length + runs.length}
      storage-key="upkeep.shepherd.section.waiting"
    >
      <ul class="waiting">
        ${runs.map((layers) => this.#held(layers, byId))}
        ${waiting.map(
          (pr) =>
            html`<li>
              <div class="line">
                <a href=${shepherdPrHref(pr.id)}>${pr.title ?? nameOf(pr)}</a>
                <span class="muted">${nameOf(pr)}</span>
              </div>
              <p>
                ${
                  pr.confirm
                    ? "Someone else's pull request you pushed to. It's on Strict until you pick how much Shepherd does on it, or remove it."
                    : `Stopped: ${pr.stopped ?? "no reason given"}`
                }
              </p>
              <gw-row gap="s">
                ${
                  pr.confirm
                    ? settingMenu(
                        "Pick a setting",
                        pr.setting,
                        `Its repository's (${settingLabel[pr.setting]})`,
                        (setting) =>
                          registry.set(levelShepherdPr, { id: pr.id, setting }),
                      )
                    : html`<gw-button
                        size="small"
                        appearance="outlined"
                        variant="neutral"
                        icon=${phPlay}
                        @click=${() => registry.set(resumeShepherdPr, pr.id)}
                        >Resume</gw-button
                      >`
                }
                <gw-button
                  size="small"
                  appearance="plain"
                  variant="neutral"
                  icon=${phTrash}
                  @click=${() => registry.set(removeShepherdPr, pr.id)}
                  >Remove</gw-button
                >
              </gw-row>
            </li>`,
        )}
      </ul>
    </gw-section>`;
  }

  /**
   * Each stack as one, bottom first, with each pull request's state and what
   * waits on it: a stack is fixed in one run, so they're read together.
   */
  #stacks(stacks: ReadonlyArray<ReadonlyArray<Domain.ShepherdPr>>) {
    return html`<gw-section
      heading="Stacks"
      count=${stacks.length}
      storage-key="upkeep.shepherd.section.stacks"
    >
      <ul class="stacks">
        ${stacks.map((stack) => {
          const [bottom] = stack;
          const fixing = stack.some((pr) => pr.state === "fixing");
          const size = bottom?.stack?.size ?? stack.length;

          return html`<li>
            <div class="line">
              <strong>${bottom?.repo ?? ""}</strong>
              <span class="muted"
                >${
                  size === stack.length
                    ? `${stack.length} pull requests`
                    : `${stack.length} of its ${size} pull requests, the rest merged or not Shepherd's`
                }</span
              >
              ${fixing ? chip("accent", "Fixing as one") : nothing}
            </div>
            <ol class="layers">
              ${stack.map(
                (pr) =>
                  html`<li>
                    <span class="muted">${placeIn(pr, stack)}</span>
                    <a href=${shepherdPrHref(pr.id)}
                      >${pr.title ?? pr.branch}</a
                    >
                    <span class="muted">${nameOf(pr)}</span>
                    ${stateChip(pr)}
                    ${
                      pr.waiting === 0
                        ? nothing
                        : html`<span class="muted"
                            >${plural(pr.waiting, "thing", "things")} to
                            fix</span
                          >`
                    }
                  </li>`,
              )}
            </ol>
          </li>`;
        })}
      </ul>
    </gw-section>`;
  }

  #prs(
    prs: ReadonlyArray<Domain.ShepherdPr>,
    stacks: ReadonlyArray<ReadonlyArray<Domain.ShepherdPr>>,
    loading = false,
  ) {
    const byId = new Map(prs.map((pr) => [pr.id, pr]));

    // Where each stacked pull request sits, such as 2 of 4
    const layerOf = new Map(
      stacks.flatMap((stack) => stack.map((pr) => [pr.id, placeIn(pr, stack)])),
    );

    const draw =
      (
        content: (pr: Domain.ShepherdPr) => TemplateResult | string,
        width: string | undefined,
      ) =>
      (row: TableRow) => {
        const pr = byId.get(String(row.id));

        return cell(
          pr === undefined ? "" : content(pr),
          width === undefined ? "fill" : { width },
        );
      };

    const columns: TableColumn[] = [
      {
        id: "title",
        header: "Pull request",
        wide: true,
        cell: draw(
          (pr) =>
            html`<a class="row-link" href=${shepherdPrHref(pr.id)}
                >${pr.title ?? pr.branch}</a
              >
              <span class="muted">${nameOf(pr)}</span>`,
          undefined,
        ),
      },
      {
        id: "setting",
        header: "Setting",
        cell: draw(
          (pr) =>
            pr.override === null
              ? settingLabel[pr.setting]
              : `${settingLabel[pr.setting]}, its own`,
          "9rem",
        ),
      },
      {
        id: "stack",
        header: "Stack",
        searchable: false,
        cell: draw((pr) => layerOf.get(pr.id) ?? "", "6rem"),
      },
      {
        id: "state",
        header: "State",
        searchable: false,
        cell: draw(stateChip, "10rem"),
      },
      {
        id: "last",
        header: "Last noticed",
        cell: draw(
          (pr) =>
            pr.lastEvent === null
              ? html`<span class="muted">nothing yet</span>`
              : html`${pr.lastEvent.title}
                  <span class="muted">${time(pr.lastEvent.at)}</span>`,
          undefined,
        ),
      },
      {
        id: "waiting",
        header: "To fix",
        searchable: false,
        cell: draw(
          (pr) => (pr.waiting === 0 ? "" : String(pr.waiting)),
          "5rem",
        ),
      },
    ];

    return html`<gw-table
      label="Pull requests"
      row-key="id"
      sort="updated"
      descending
      search-label="Search pull requests"
      ?more=${loading}
      more-rows="5"
      .columns=${columns}
      .rows=${prs.map((pr) => ({
        id: pr.id,
        title: `${pr.title ?? pr.branch} ${nameOf(pr)}`,
        setting: settings.indexOf(pr.setting),
        stack: layerOf.get(pr.id) ?? "",
        state: pr.state,
        last: pr.lastEvent?.title ?? "",
        waiting: pr.waiting,
        updated: pr.lastEvent?.at ?? pr.updatedAt,
      }))}
    ></gw-table>`;
  }

  #repos(repos: ReadonlyArray<Domain.ShepherdRepo>) {
    return html`<gw-section
      heading="Repositories"
      count=${repos.length}
      storage-key="upkeep.shepherd.section.repos"
    >
      <gw-stack gap="s">
        <p class="muted">
          Each pull request takes its repository's setting and hours unless it
          has its own. Home Assistant's start on Standard, your own on Light and
          the rest on Strict. Repositories on your work sites wait for working
          hours unless you choose Any time.
        </p>
        <div class="table">
          <table>
            <thead>
              <tr>
                <th>Repository</th>
                <th>Setting</th>
                <th>Hours</th>
                <th><span class="visually-hidden">Change</span></th>
              </tr>
            </thead>
            <tbody>
              ${repos.map(
                (repo) =>
                  html`<tr>
                    <td>
                      ${repoLink(repo.repo, trackedOf(this.#tracked.value))}
                    </td>
                    <td>
                      ${settingLabel[repo.setting]}
                      <span class="muted"
                        >${repo.chosen ? "chosen" : "where it starts"}</span
                      >
                    </td>
                    <td>
                      ${
                        repo.hours === null
                          ? html`<span class="muted">by your work sites</span>`
                          : hoursLabel[repo.hours]
                      }
                    </td>
                    <td class="actions">
                      ${settingMenu(
                        "Setting",
                        repo.setting,
                        repo.chosen ? "Back to where it starts" : undefined,
                        (setting) =>
                          registry.set(setShepherdRepo, {
                            repo: repo.repo,
                            setting,
                          }),
                      )}
                      ${hoursMenu(
                        "Hours",
                        repo.hours,
                        "Back to your work sites'",
                        (hours) =>
                          registry.set(setShepherdRepoHours, {
                            repo: repo.repo,
                            hours,
                          }),
                      )}
                    </td>
                  </tr>`,
              )}
            </tbody>
          </table>
        </div>
      </gw-stack>
    </gw-section>`;
  }

  override render() {
    return view(
      this.#page.value,
      (page) => {
        const prs = page.prs;
        const fixing = prs.filter((pr) => pr.state === "fixing").length;
        const stacks = stacksOf(prs);

        return html`<gw-stack gap="l">
            <gw-page-header
              heading="Shepherd"
              description=${
                prs.length === 0
                  ? "Looks after your pull requests once you push"
                  : `Looking after ${plural(prs.length, "pull request", "pull requests")}${fixing === 0 ? "" : `, fixing ${fixing} now`}`
              }
            >
              <gw-button
                slot="actions"
                size="small"
                appearance="outlined"
                variant="neutral"
                icon=${page.paused ? phPlay : phPause}
                @click=${() => registry.set(pauseShepherd, !page.paused)}
                >${page.paused ? "Carry on" : "Pause Shepherd"}</gw-button
              >
            </gw-page-header>
            ${
              page.paused
                ? html`<gw-alert tone="warning"
                    >Shepherd is paused: nothing is read or fixed until you
                    carry on. Your answers to held fixes still go
                    through.</gw-alert
                  >`
                : nothing
            }
            ${this.#waiting(page)}
            ${stacks.length === 0 ? nothing : this.#stacks(stacks)}
            ${
              prs.length === 0
                ? empty(
                    phGitPullRequest,
                    "Shepherd isn't looking after any pull requests. Hand it one with upkeep shepherd add.",
                  )
                : this.#prs(prs, stacks)
            }
            ${this.#others(prs)}
            ${page.repos.length === 0 ? nothing : this.#repos(page.repos)}
          </gw-stack>
          <gw-popover
            heading="Send it back"
            ${ref((element) => {
              this.#sendBack =
                element instanceof GwPopover ? element : undefined;
            })}
            @close=${() => this.#sentBack()}
          >
            <gw-input
              multiline
              rows="4"
              label="What the next fix should do differently"
              ${ref((element) => {
                this.#sendBackNote =
                  element instanceof GwInput ? element : undefined;
              })}
            ></gw-input>
            <gw-button
              slot="actions"
              size="small"
              appearance="plain"
              variant="neutral"
              value="cancel"
              >Cancel</gw-button
            >
            <gw-button
              slot="actions"
              size="small"
              value="revise"
              icon=${phArrowCounterClockwise}
              >Send back</gw-button
            >
          </gw-popover>`;
      },
      // The header's count and pause button wait for the page; its table's
      // skeleton rows stand in for the pull requests
      html`<gw-stack gap="l">
        <gw-page-header
          heading="Shepherd"
          description="Looks after your pull requests once you push"
        ></gw-page-header>
        ${this.#prs([], [], true)}
      </gw-stack>`,
    );
  }
}

/** One entry of a pull request's timeline: something noticed, or a fix. */
type Entry =
  | {
      readonly kind: "event";
      readonly at: number;
      readonly event: Domain.ShepherdEvent;
    }
  | {
      readonly kind: "fix";
      readonly at: number;
      readonly fix: Domain.ShepherdFix;
    };

export class UpkeepShepherdPr extends LitElement {
  static override properties = { prId: { attribute: false } };

  static override styles = [shared, styles];

  declare prId: string;

  readonly #page = new AtomController(this, () => shepherdPage);

  readonly #events = new AtomController(this, () => shepherdEvents(this.prId));

  readonly #fixes = new AtomController(this, () => shepherdFixes(this.prId));

  /** The workers, for where each keeps its Inbox threads. */
  readonly #agents = new AtomController(this, () => agents);

  /** What Merge asked a worker for, under the buttons. */
  readonly #tracker = new ActionTracker(this);

  #popover: GwPopover | undefined;

  #mergePopover: GwPopover | undefined;

  /** The pull request Merge's confirmation is about. */
  #merging: { readonly repo: string; readonly number: number } | undefined;

  /** Merge it, as the confirmation closed with Merge. */
  #mergeConfirmed() {
    const pull = this.#merging;

    this.#merging = undefined;

    if (this.#mergePopover?.returnValue !== "merge" || pull === undefined)
      return;

    this.#tracker.track(
      this.prId,
      "merge",
      {
        sending: "Asking for the merge…",
        waiting: "Waiting for a worker to merge it…",
        running: "Merging it, or turning on auto-merge…",
        done: "Merged, or set to merge once it's ready",
        failed: "Couldn't merge it",
      },
      mergeShepherdPr,
      pull,
    );
  }

  constructor() {
    super();
    this.prId = "";
  }

  /** Remove it, as the confirmation closed with Remove. */
  #confirmed() {
    if (this.#popover?.returnValue === "remove")
      registry.set(removeShepherdPr, this.prId);
  }

  #event(event: Domain.ShepherdEvent) {
    return html`<li class=${event.trusted ? "" : "untrusted"}>
      <div class="line">
        ${chip("neutral", kindLabel[event.kind])}
        ${event.url === null ? event.title : externalLink(event.url, event.title)}
        ${
          event.trusted
            ? nothing
            : chip("warning", "Not acted on: not someone Shepherd trusts")
        }
      </div>
      <p class="muted">
        ${event.author === null ? nothing : html`${event.author}, `}${time(event.at)}${
          event.run === null
            ? event.trusted
              ? ", waiting for a fix"
              : nothing
            : html`, taken up by <a href=${runHref(event.run)}>a fix</a>`
        }
      </p>
    </li>`;
  }

  #fix(pr: Domain.ShepherdPr, fix: Domain.ShepherdFix) {
    const commit =
      fix.commit === null
        ? nothing
        : fix.pushed
          ? html`pushed
            ${externalLink(
              `https://github.com/${pr.repo}/commit/${fix.commit}`,
              html`<code>${fix.commit.slice(0, 7)}</code>`,
            )}`
          : html`held as <code>${fix.commit.slice(0, 7)}</code>, not pushed`;

    return html`<li>
      <div class="line">
        ${chip("accent", "Fix")}
        ${
          fix.outcome === null
            ? nothing
            : chip(outcomeTone[fix.outcome], outcomeLabel[fix.outcome])
        }
        ${
          fix.state === "done"
            ? nothing
            : chip(
                fix.state === "failed" ? "danger" : "neutral",
                capitalise(fix.state),
              )
        }
        ${
          fix.settled === null
            ? nothing
            : chip(
                fix.settled === "failed" ? "danger" : "neutral",
                settledLabel[fix.settled],
              )
        }
        <span>${fix.summary ?? "No summary yet"}</span>
      </div>
      ${fix.row === null ? nothing : html`<p>Row: ${fix.row}</p>`}
      ${fix.evidence === null ? nothing : html`<p>Checked: ${fix.evidence}</p>`}
      ${fix.agent === null ? nothing : html`<p>Agent: <code>${fix.agent}</code></p>`}
      <p class="muted">
        ${time(fix.at)} on
        ${fix.worker}${fix.commit === null ? nothing : html`, ${commit}`},
        <a href=${runHref(fix.run)}>its run</a>,
        ${inboxLink(workersOf(this.#agents.value), fix.worker, reportedIn(pr, fix), "its Inbox thread")}
      </p>
    </li>`;
  }

  #timeline(pr: Domain.ShepherdPr) {
    return view(
      this.#events.value,
      (events) =>
        view(
          this.#fixes.value,
          (fixes) => {
            const entries: ReadonlyArray<Entry> = [
              ...events.map((event) => ({
                kind: "event" as const,
                at: event.at,
                event,
              })),
              ...fixes.map((fix) => ({
                kind: "fix" as const,
                at: fix.at,
                fix,
              })),
            ].toSorted((a, b) => b.at - a.at);

            const untrusted = events.filter((event) => !event.trusted).length;

            return html`<gw-section
              heading="Timeline"
              count=${entries.length}
              storage-key="upkeep.shepherd.section.timeline"
            >
              <gw-stack gap="s">
                ${
                  untrusted === 0
                    ? nothing
                    : html`<p class="muted">
                        ${plural(untrusted, "comment", "comments")} from people
                        Shepherd doesn't act on, shown for you to read
                      </p>`
                }
                ${
                  entries.length === 0
                    ? empty(phGitPullRequest, "Nothing noticed on it yet.")
                    : html`<ol class="timeline">
                        ${entries.map((entry) =>
                          entry.kind === "event"
                            ? this.#event(entry.event)
                            : this.#fix(pr, entry.fix),
                        )}
                      </ol>`
                }
              </gw-stack>
            </gw-section>`;
          },
          timelineLoading,
        ),
      timelineLoading,
    );
  }

  /**
   * Its Inbox threads, linked where their worker's Inbox is published: the
   * one it was pushed from, and Shepherd's own when it reports there.
   */
  #threads(pr: Domain.ShepherdPr) {
    const workers = workersOf(this.#agents.value);
    const pushed = inboxLink(workers, pr.machine, pr.thread, "Pushed from");

    // Shepherd's own thread is kept by the worker that made the fix
    const own = inboxLink(
      workers,
      pr.forkWorker ?? pr.machine,
      pr.reportThread,
      "Shepherd's reports",
    );

    return pushed === nothing && own === nothing
      ? nothing
      : fact(
          "Inbox",
          html`${pushed}${pushed !== nothing && own !== nothing ? ", " : nothing}${own}`,
        );
  }

  #detail(pr: Domain.ShepherdPr, all: ReadonlyArray<Domain.ShepherdPr>) {
    const stack = stacksOf(all).find((each) => each.includes(pr));

    return html`<dl>
        ${fact("On GitHub", externalLink(githubUrl(pr), nameOf(pr)))}
        ${fact("State", html`${stateChip(pr)}${pr.stopped === null ? nothing : html` ${pr.stopped}`}`)}
        ${
          stack === undefined
            ? nothing
            : fact(
                "Stack",
                html`Layer ${placeIn(pr, stack)}, fixed as one:
                ${stack.map(
                  (layer, index) =>
                    html`${index === 0 ? nothing : ", "}${
                      layer === pr
                        ? nameOf(layer)
                        : html`<a href=${shepherdPrHref(layer.id)}
                            >${nameOf(layer)}</a
                          >`
                    }`,
                )}`,
              )
        }
        ${fact(
          "Setting",
          pr.override === null
            ? `${settingLabel[pr.setting]}, its repository's`
            : `${settingLabel[pr.setting]}, its own`,
        )}
        ${fact(
          "Hours",
          pr.hours === null
            ? html`<span class="muted"
                >its repository's, or by your work sites</span
              >`
            : `${hoursLabel[pr.hours]}, its own`,
        )}
        ${
          pr.theirs
            ? fact("Whose", "Someone else's, which you pushed to")
            : nothing
        }
        ${fact(
          "Session",
          pr.session === null
            ? "None: fixes start from a write-up of the PR"
            : html`<code>${pr.session}</code
                >${pr.exported ? nothing : html` <span class="muted">(no export kept)</span>`}`,
        )}
        ${pr.fork === null ? nothing : fact("Fixes work in", html`<code>${pr.fork}</code> on ${pr.forkWorker ?? "a worker"}`)}
        ${this.#threads(pr)}
        ${fact("Read", pr.readAt === null ? "not yet" : time(pr.readAt))}
        ${pr.attempts === 0 ? nothing : fact("Failed fixes in a row", String(pr.attempts))}
      </dl>
      <gw-row gap="s">
        ${settingMenu(
          "Change the setting",
          pr.setting,
          pr.override === null ? undefined : "Its repository's",
          (setting) => registry.set(levelShepherdPr, { id: pr.id, setting }),
        )}
        ${hoursMenu("Hours", pr.hours, "Its repository's", (hours) =>
          registry.set(setShepherdHours, { id: pr.id, hours }),
        )}
        ${
          pr.state === "stopped"
            ? html`<gw-button
                size="small"
                appearance="outlined"
                variant="neutral"
                icon=${phPlay}
                @click=${() => registry.set(resumeShepherdPr, pr.id)}
                >Resume</gw-button
              >`
            : html`<gw-button
                size="small"
                appearance="outlined"
                variant="neutral"
                icon=${phPause}
                @click=${() => registry.set(stopShepherdPr, pr.id)}
                >Stop</gw-button
              >`
        }
        ${
          pr.number === null
            ? nothing
            : html`<gw-button
                size="small"
                appearance="outlined"
                variant="neutral"
                icon=${phGitMerge}
                ?loading=${this.#tracker.busy(this.prId, "merge")}
                @click=${(event: Event) => {
                  this.#merging = { repo: pr.repo, number: pr.number ?? 0 };
                  this.#mergePopover?.show(
                    event.currentTarget instanceof Element
                      ? event.currentTarget
                      : undefined,
                  );
                }}
                >Merge</gw-button
              >`
        }
        <gw-button
          size="small"
          appearance="plain"
          variant="danger"
          icon=${phTrash}
          @click=${(event: Event) =>
            this.#popover?.show(
              event.currentTarget instanceof Element
                ? event.currentTarget
                : undefined,
            )}
          >Remove</gw-button
        >
      </gw-row>
      ${this.#tracker.status(this.prId)}
      <gw-popover
        heading="Merge it?"
        confirm
        ${ref((element) => {
          this.#mergePopover =
            element instanceof GwPopover ? element : undefined;
        })}
        @close=${() => this.#mergeConfirmed()}
      >
        <p>
          A worker squash-merges it now if GitHub says it's ready. Otherwise it
          turns on auto-merge, so it merges once its checks and reviews allow.
        </p>
        <gw-button
          slot="actions"
          size="small"
          appearance="plain"
          variant="neutral"
          value="cancel"
          >Cancel</gw-button
        >
        <gw-button
          slot="actions"
          size="small"
          variant="accent"
          value="merge"
          icon=${phGitMerge}
          >Merge</gw-button
        >
      </gw-popover>
      <gw-popover
        heading="Stop looking after it?"
        confirm
        ${ref((element) => {
          this.#popover = element instanceof GwPopover ? element : undefined;
        })}
        @close=${() => this.#confirmed()}
      >
        <p>
          Shepherd forgets it, with what it noticed and the session export it
          kept. Nothing on GitHub changes.
        </p>
        <gw-button
          slot="actions"
          size="small"
          appearance="plain"
          variant="neutral"
          value="cancel"
          >Cancel</gw-button
        >
        <gw-button
          slot="actions"
          size="small"
          variant="danger"
          value="remove"
          icon=${phTrash}
          >Remove</gw-button
        >
      </gw-popover>`;
  }

  override render() {
    const back = html`<a href=${shepherdHref}
      ><gw-button
        size="small"
        appearance="plain"
        variant="neutral"
        icon=${phArrowLeft}
        >Every pull request</gw-button
      ></a
    >`;

    return html`<gw-stack gap="l">
      ${back}
      ${view(
        this.#page.value,
        (page) => {
          const pr = page.prs.find((each) => each.id === this.prId);

          if (pr === undefined)
            return empty(
              phGitPullRequest,
              "Shepherd isn't looking after this pull request.",
            );

          return html`<gw-page-header
              heading=${pr.title ?? pr.branch}
              description=${`${nameOf(pr)}, from ${pr.branch}${pr.base === null ? "" : ` into ${pr.base}`}`}
            ></gw-page-header>
            ${this.#detail(pr, page.prs)} ${this.#timeline(pr)}`;
        },
        // The pull request's title and description, its facts and timeline
        html`<gw-skeleton-lines lines="2" aria-busy="true"></gw-skeleton-lines>
          <gw-facts
            loading
            rows="8"
            .items=${[
              "On GitHub",
              "State",
              "Setting",
              "Hours",
              "Session",
              "Read",
            ].map((label) => ({ label, value: "" }))}
          ></gw-facts>
          ${timelineLoading}`,
      )}
    </gw-stack>`;
  }
}

customElements.define("upkeep-shepherd", UpkeepShepherd);

customElements.define("upkeep-shepherd-pr", UpkeepShepherdPr);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-shepherd": UpkeepShepherd;
    "upkeep-shepherd-pr": UpkeepShepherdPr;
  }
}
