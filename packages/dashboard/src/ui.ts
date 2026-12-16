/**
 * Pieces every dashboard element shares: icons, times, run state badges, and
 * how a request's result shows while it loads or when it fails.
 */
import { type Api, Catalogue, type Domain } from "@upkeep/api";
import { type Cause, Option, Predicate, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { css, html, nothing, render, svg, type TemplateResult } from "lit";
import {
  AsyncDirective,
  directive,
  type ElementPart,
} from "lit/async-directive.js";
import { registry } from "./AtomController.ts";
import {
  phArrowClockwise,
  phArrowSquareOut,
  phCheck,
  phCheckCircle,
  phChecks,
  phClock,
  phCopy,
  phFirstAidKit,
  phGitCommit,
  phGithubLogo,
  phHourglass,
  phMinusCircle,
  phPlayCircle,
  phProhibit,
  phPushPin,
  phRobot,
  phSignOut,
  phWarningCircle,
  phXCircle,
} from "./icons.ts";
import { repoHref, token } from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-badge.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-markdown.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import "./upkeep-sign-in.ts";

type Tone = "neutral" | "accent" | "success" | "warning" | "danger";

/** The colour of a release impact, the same wherever it shows. */
export const impactTone: Record<Domain.Impact, Tone> = {
  none: "neutral",
  patch: "accent",
  minor: "warning",
  major: "danger",
};

/** Styles every element shares. */
export const shared = css`
  :host {
    display: block;
  }

  a {
    color: var(--gw-color-link);
  }

  .muted {
    color: var(--gw-color-text-secondary);
  }

  code,
  pre {
    font-family: var(--gw-font-mono);
  }

  .icon {
    width: 1.25em;
    height: 1.25em;
    fill: currentColor;
    vertical-align: middle;
  }

  a.external .icon {
    width: 0.9em;
    height: 0.9em;
    margin-inline-start: 0.2em;
    vertical-align: baseline;
  }

  /* Pinned to its container's corner: left at its place in a line cut short,
     it would sit past the clip and widen the page */
  .visually-hidden {
    position: absolute;
    top: 0;
    left: 0;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  .message {
    margin-block: var(--gw-space-3);
  }

  table {
    width: 100%;
    border-collapse: collapse;
  }

  th,
  td {
    padding: var(--gw-space-2) var(--gw-space-3);
    border-bottom: 1px solid var(--gw-color-border-quiet);
    text-align: left;
    vertical-align: middle;
  }

  th {
    color: var(--gw-color-text-secondary);
    font-weight: var(--gw-font-weight-strong);
  }

  td code,
  td time,
  td gw-badge {
    white-space: nowrap;
  }

  .table {
    overflow-x: auto;
  }

  /* A table takes about four rows' height even with fewer, and scrolls once
     it's half the screen, so a long one leaves room for what's around it,
     but always shows about four rows first. One with a cap of its own keeps
     it, and one given fillWindow reaches down to the window's bottom */
  gw-table {
    --gw-table-min-height: 12rem;
    --gw-table-max-height: max(13rem, 50vh);
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--gw-space-2);
    justify-content: end;
  }

  /* A back button centres on the title's line rather than on the icon tile
     these pages haven't got. Its slot is as tall as the line, so a button
     taller than the text, for a finger, overhangs it evenly */
  gw-page-header:not([icon])::part(start) {
    height: calc(var(--gw-font-size-2xl) * 1.2);
    min-height: 0;
  }

  .parked {
    color: var(--gw-color-warning);
  }

  .session {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--gw-space-2);
  }

  .session code {
    user-select: all;
    overflow-wrap: anywhere;
  }

  /* What an action is doing or did, under its buttons */
  .action-status {
    display: flex;
    gap: var(--gw-space-2);
    align-items: center;
    margin: var(--gw-space-2) 0 0;
    font-size: var(--gw-font-size-s);
    color: var(--gw-color-text-secondary);
  }

  .action-status > .icon {
    flex: none;
    color: var(--gw-color-success);
  }

  .action-status.failed > .icon {
    color: var(--gw-color-danger);
  }

  .action-status.failed {
    color: var(--gw-color-text-primary);
  }

  /* skeletonRows: the shape of a list's rows while it loads */
  .skeleton-rows {
    display: flex;
    flex-direction: column;
    gap: var(--gw-space-3);
    margin: 0;
    padding: var(--gw-space-2) 0;
    list-style: none;
  }

  .skeleton-rows li {
    display: flex;
    align-items: center;
    gap: var(--gw-space-2);
  }

  .skeleton-rows gw-skeleton-text {
    flex: 1;
    --gw-skeleton-width: 100%;
  }

  .skeleton-rows li:nth-child(even) gw-skeleton-text {
    --gw-skeleton-width: 70%;
  }
`;

/**
 * Lets a contained table's scroll window reach down to the bottom of the
 * window from where it starts, leaving the same gap under it as beside it,
 * rather than stopping at half the screen with space left under it. One
 * starting low on the page gets most of a window instead. It's measured again
 * whenever the page or the window changes size.
 */
class FillWindow extends AsyncDirective {
  #element: HTMLElement | undefined;

  readonly #fit = () => {
    const element = this.#element;

    if (element === undefined) return;

    // The cap is on the rows' frame, under the table's search and filters
    const scroller = element.shadowRoot?.querySelector(".scroller");
    const frame = scroller instanceof HTMLElement ? scroller : element;

    const top = frame.getBoundingClientRect().top + window.scrollY;

    // The page's own bottom padding, the same gap as beside it, is under it
    element.style.setProperty(
      "--gw-table-max-height",
      top < window.innerHeight / 2
        ? `calc(100dvh - ${Math.round(top)}px - var(--gw-space-3))`
        : "70dvh",
    );
  };

  readonly #observer = new ResizeObserver(this.#fit);

  render() {
    return nothing;
  }

  override update(part: ElementPart) {
    if (this.#element === undefined && part.element instanceof HTMLElement) {
      this.#element = part.element;
      this.reconnected();
    }

    return nothing;
  }

  override reconnected() {
    this.#observer.observe(document.body);
    window.addEventListener("resize", this.#fit);
  }

  override disconnected() {
    this.#observer.disconnect();
    window.removeEventListener("resize", this.#fit);
  }
}

export const fillWindow = directive(FillWindow);

/**
 * A value kept while what it's made from is the same. A `gw-table` given new
 * `rows` or `columns` draws every row again, which flickers and resets the
 * rows' heights as it scrolls, so a page redrawn for something the table
 * doesn't show, such as a worker checking in, hands it the same ones.
 */
export class Kept<A> {
  #digest: string | undefined;
  #value: { readonly value: A } | undefined;

  /**
   * The value kept, or one made again when `digest`, what it's made from as
   * JSON, has changed.
   */
  of(digest: string, make: () => A): A {
    if (this.#value === undefined || digest !== this.#digest) {
      this.#digest = digest;
      this.#value = { value: make() };
    }

    return this.#value.value;
  }
}

/** A Phosphor icon, from one of `icons.ts`'s paths. */
export const icon = (path: string) =>
  html`<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
    ${svg`<path d=${path}></path>`}
  </svg>`;

/** The tracked repositories, in lower case, from the `repos` atom's result. */
export const trackedOf = (
  result: AsyncResult.AsyncResult<
    ReadonlyArray<{ readonly repo: string }>,
    unknown
  >,
): ReadonlySet<string> =>
  new Set(
    AsyncResult.isSuccess(result)
      ? result.value.map((each) => each.repo.toLowerCase())
      : [],
  );

/**
 * A repository's name, linking to its own page when Upkeep tracks it; one it
 * doesn't track has no page, so it stays plain.
 */
export const repoLink = (
  repo: string,
  tracked: ReadonlySet<string>,
  label = repo,
) =>
  tracked.has(repo.toLowerCase())
    ? html`<a href=${repoHref(repo)}>${label}</a>`
    : html`${label}`;

/** One of GitHub's Octicons, from `octicons.ts`, on its own 16 pixel grid. */
export const octicon = (paths: ReadonlyArray<string>) =>
  html`<svg class="icon" viewBox="0 0 16 16" aria-hidden="true">
    ${paths.map((path) => svg`<path d=${path}></path>`)}
  </svg>`;

/**
 * A link that leaves the dashboard: it opens in a new tab, with an icon
 * saying so.
 */
export const externalLink = (href: string, content: string | TemplateResult) =>
  html`<a
    class="external"
    href=${href}
    target="_blank"
    rel="noopener noreferrer"
    >${content}${icon(phArrowSquareOut)}<span class="visually-hidden">
      (opens in a new tab)</span
    ></a
  >`;

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

const units: ReadonlyArray<readonly [Intl.RelativeTimeFormatUnit, number]> = [
  ["day", 24 * 60 * 60 * 1000],
  ["hour", 60 * 60 * 1000],
  ["minute", 60 * 1000],
  ["second", 1000],
];

/** How long ago a time was, such as "3 hours ago". */
export const ago = (millis: number) => {
  const elapsed = millis - Date.now();
  const unit = units.find(([, size]) => Math.abs(elapsed) >= size);

  return unit === undefined
    ? relative.format(0, "second")
    : relative.format(Math.round(elapsed / unit[1]), unit[0]);
};

const dateTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "medium",
});

export const formatTime = (millis: number) => dateTime.format(millis);

/** A time as "3 hours ago", with the exact time in its tooltip. */
export const time = (millis: number) =>
  html`<time
    datetime=${new Date(millis).toISOString()}
    title=${formatTime(millis)}
    >${ago(millis)}</time
  >`;

/** How long a run took, or has taken so far. */
export const duration = (run: Domain.Run) => {
  if (run.startedAt === null) return "";

  const seconds = Math.round(
    ((run.finishedAt ?? Date.now()) - run.startedAt) / 1000,
  );

  return seconds < 60
    ? `${seconds}s`
    : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};

const states: Record<
  Domain.RunState,
  {
    readonly path: string;
    readonly tone: string;
    readonly label?: string;
  }
> = {
  queued: { path: phHourglass, tone: "neutral" },
  running: { path: phPlayCircle, tone: "info" },
  succeeded: { path: phCheckCircle, tone: "success" },
  skipped: { path: phMinusCircle, tone: "neutral" },
  "handed-off": { path: phRobot, tone: "info", label: "Handed off" },
  failed: { path: phXCircle, tone: "danger" },
  "heal-waiting": { path: phClock, tone: "warning", label: "Heal waiting" },
  healing: { path: phFirstAidKit, tone: "warning", label: "Being healed" },
  retrying: { path: phArrowClockwise, tone: "warning" },
  "with-agent": { path: phRobot, tone: "info", label: "With heal agent" },
  "fix-pushed": { path: phGitCommit, tone: "info", label: "Fix pushed" },
  "needs-you": { path: phWarningCircle, tone: "danger", label: "Needs you" },
  parked: { path: phPushPin, tone: "warning" },
  "github-down": { path: phGithubLogo, tone: "warning", label: "GitHub down" },
  healed: { path: phCheckCircle, tone: "success" },
  recovered: { path: phChecks, tone: "neutral" },
  retried: { path: phArrowClockwise, tone: "info" },
  "nothing-to-fix": {
    path: phMinusCircle,
    tone: "neutral",
    label: "Nothing to fix",
  },
  cancelled: { path: phProhibit, tone: "warning" },
};

const decodeChoice = Schema.decodeUnknownOption(
  Schema.Struct({ value: Schema.String }),
);

/** The value a menu item chosen carries. */
export const chosen = (event: Event) => {
  const detail: unknown = event instanceof CustomEvent ? event.detail : null;

  return Option.match(decodeChoice(detail), {
    onNone: () => "",
    onSome: ({ value }) => value,
  });
};

const decodeRowChoice = Schema.decodeUnknownOption(
  Schema.Struct({ value: Schema.String, item: Schema.String }),
);

/** The option and the item of its menu a list's `menu-select` carries, or null. */
export const chosenFromRow = (event: Event) => {
  const detail: unknown = event instanceof CustomEvent ? event.detail : null;

  return Option.getOrNull(decodeRowChoice(detail));
};

/** Read a browser `File` or `Blob` into a `data:` URL for chat or capture attachments. */
export const readFileAsDataUrl = (file: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();

    reader.addEventListener("load", () => {
      if (Schema.is(Schema.String)(reader.result)) resolve(reader.result);
      else reject(new Error("Couldn't read file"));
    });
    reader.addEventListener("error", () =>
      reject(
        new Error(
          `Couldn't read ${file instanceof File ? file.name : "the file"}`,
        ),
      ),
    );
    reader.readAsDataURL(file);
  });

/** Text with its first letter in capitals, for an ID shown as a label. */
export const capitalise = (text: string) =>
  `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** A model with its variant, such as `opencode/big-pickle (high)`. */
export const agentLabel = (agent: Domain.AgentModel) =>
  agent.variant === null ? agent.model : `${agent.model} (${agent.variant})`;

/** A job's name, such as `Stalled updates`, from its ID. */
export const jobName = (id: string) =>
  Catalogue.jobs.find((job) => job.id === id)?.name ?? capitalise(id);

/** A run state's name, such as `Handed off`. */
export const stateLabel = (state: Domain.RunState) =>
  states[state].label ?? capitalise(state);

export const stateBadge = (state: Domain.RunState) =>
  html`<gw-badge
    size="small"
    icon=${states[state].path}
    tone=${states[state].tone}
    >${stateLabel(state)}</gw-badge
  >`;

const signOut = () => registry.set(token, "");

/**
 * The errors the dashboard's requests fail with. A stream fails with
 * `NoSuchElementError` when it ends without a value.
 */
type ApiError =
  | Api.Unauthorized
  | Api.JobNotFound
  | Api.RunNotFound
  | Api.RunNotClaimed
  | Api.RunFinished
  | Api.ShepherdPrNotFound
  | Api.TaskNotFound
  | Api.ReportNotFound
  | Api.ReportInvalid
  | Api.ReportExists
  | Api.ChatUnavailable
  | Api.InboxPairingNotFound
  | Api.InboxLinkInvalid
  | Api.InboxUnavailable
  | Api.InboxRefused
  | Api.MeaningUnavailable
  | Cause.NoSuchElementError;

/**
 * A request's error. A refusal asks for an admin token, unless one was
 * already given, when it offers to sign out instead. Behind Home Assistant
 * ingress the server never refuses, so no token is needed. With no error,
 * the request itself failed.
 */
const renderError = (error: Option.Option<ApiError>) => {
  if (Option.isNone(error)) {
    return html`<gw-alert class="message" tone="danger" urgent
      >Couldn't reach the Upkeep server.</gw-alert
    >`;
  }

  if (!Predicate.isTagged(error.value, "Unauthorized")) {
    return html`<gw-alert class="message" tone="warning"
      >${error.value.message}</gw-alert
    >`;
  }

  return registry.get(token) === ""
    ? html`<upkeep-sign-in></upkeep-sign-in>`
    : html`<gw-alert class="message" tone="danger" urgent>
        The server refused this admin token.
        <gw-button
          slot="actions"
          size="small"
          appearance="filled"
          variant="neutral"
          icon=${phSignOut}
          @click=${signOut}
          >Sign out</gw-button
        >
      </gw-alert>`;
};

/**
 * Rows standing in for a list still loading, each an icon, a line of text
 * and a chip, the shape most of the dashboard's lists take, so nothing moves
 * when the real rows land.
 */
export const skeletonRows = (rows = 3) =>
  html`<ul class="skeleton-rows" aria-busy="true" aria-label="Loading">
    ${Array.from(
      { length: rows },
      () =>
        html`<li>
          <gw-skeleton-icon></gw-skeleton-icon>
          <gw-skeleton-text></gw-skeleton-text>
          <gw-chip size="xs" loading></gw-chip>
        </li>`,
    )}
  </ul>`;

/**
 * A request's result: `loading` until it first loads, a skeleton shaped like
 * the part it stands in for, then its value, kept while it refreshes, or what
 * went wrong.
 */
export const view = <A>(
  result: AsyncResult.AsyncResult<A, ApiError>,
  render: (value: A) => TemplateResult,
  loading: TemplateResult,
) => {
  if (AsyncResult.isFailure(result)) {
    return renderError(AsyncResult.error(result));
  }

  return Option.match(AsyncResult.value(result), {
    onNone: () => loading,
    onSome: render,
  });
};

/** What a list shows with nothing in it. */
export const empty = (path: string, message: string) =>
  html`<gw-empty-state icon=${path}><p>${message}</p></gw-empty-state>`;

/**
 * An expansion panel's `draw`: draws a template into the panel the first
 * time it opens, so a closed panel costs nothing.
 */
export const drawn =
  (content: () => TemplateResult) => (target: HTMLElement) => {
    render(content(), target);
  };

/** Text a person or an agent wrote, read as markdown. */
export const written = (text: string) =>
  html`<gw-markdown .content=${text}></gw-markdown>`;

/** A badge for a run that left something for a person. */
export const attentionBadge = html`<gw-badge
  size="small"
  icon=${phWarningCircle}
  tone="warning"
  >needs you</gw-badge
>`;

/** An agent's OpenCode session as the command that resumes it, with Copy. */
export const sessionCommand = (session: string) => {
  const resume = `opencode2 --session ${session}`;

  return html`<span class="session"
    ><code>${resume}</code>
    <gw-button
      size="xs"
      appearance="plain"
      variant="neutral"
      labels="hide"
      icon=${phCopy}
      @click=${(event: Event) => {
        const button = event.currentTarget;

        void navigator.clipboard.writeText(resume).then(() => {
          if (button instanceof HTMLElement)
            button.setAttribute("icon", phCheck);
        });
      }}
      >Copy</gw-button
    ></span
  >`;
};
