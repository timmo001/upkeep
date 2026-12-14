/**
 * `upkeep-tasks` and `upkeep-task`: the work handed to the general agent.
 * The list shows each task with its state (working, needs you, done or
 * failed), needs you first, and filters by state and by what it's about.
 * Each task's page has its summary, a way to set its state, and what's
 * linked to it: the Inbox thread opens in the published Inbox, a session in
 * OpenCode through `upkeep open`, a Herdr pane as the command that focuses
 * it, and issues, pull requests and runs on their own pages.
 */
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import { GwSegmented } from "@timmo001/groundwork-ui/gw-segmented.ts";
import { Domain } from "@upkeep/api";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import { always, AtomController, registry } from "./AtomController.ts";
import { plural } from "./entries.ts";
import {
  phArrowLeft,
  phArrowSquareOut,
  phChatCircle,
  phCheck,
  phCheckCircle,
  phCircleDashed,
  phCopy,
  phGitPullRequest,
  phMagnifyingGlass,
  phPlayCircle,
  phRobot,
  phTerminalWindow,
  phTrash,
  phWarningCircle,
  phXCircle,
} from "./icons.ts";
import { sessionLink } from "./sessions.ts";
import {
  externalLink,
  empty,
  icon,
  repoLink,
  shared,
  time,
  trackedOf,
  view,
} from "./ui.ts";
import {
  agents,
  editTask,
  navigate,
  removeTask,
  repos,
  runHref,
  task,
  taskHref,
  tasks,
  tasksHref,
} from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-badge.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-page-header.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import "@timmo001/groundwork-ui/define/layout.ts";

type Tone = "info" | "warning" | "success" | "danger";

/** How each state shows, and where it sorts: what needs you first. */
const states: Record<
  Domain.TaskState,
  {
    readonly label: string;
    readonly tone: Tone;
    readonly icon: string;
    readonly order: number;
  }
> = {
  "needs-you": {
    label: "Needs you",
    tone: "warning",
    icon: phWarningCircle,
    order: 0,
  },
  working: { label: "Working", tone: "info", icon: phCircleDashed, order: 1 },
  done: { label: "Done", tone: "success", icon: phCheckCircle, order: 2 },
  failed: { label: "Failed", tone: "danger", icon: phXCircle, order: 3 },
};

const stateOrder: ReadonlyArray<Domain.TaskState> = [
  "working",
  "needs-you",
  "done",
  "failed",
];

const isState = (value: string): value is Domain.TaskState =>
  stateOrder.some((state) => state === value);

/** What the list shows: the open ones, one state, or every task. */
type Filter = "open" | Domain.TaskState | "all";

const filters: ReadonlyArray<{
  readonly value: Filter;
  readonly label: string;
}> = [
  { value: "open", label: "Open" },
  { value: "needs-you", label: "Needs you" },
  { value: "working", label: "Working" },
  { value: "done", label: "Done" },
  { value: "failed", label: "Failed" },
  { value: "all", label: "All" },
];

const isFilter = (value: string): value is Filter =>
  filters.some((filter) => filter.value === value);

/** Whether a filter needs finished tasks, which the open list leaves out. */
const needsFinished = (filter: Filter) =>
  filter === "done" || filter === "failed" || filter === "all";

const shows = (filter: Filter, item: Domain.Task) =>
  filter === "all" ||
  (filter === "open" ? !Domain.taskEnded(item.state) : item.state === filter);

const links: Record<
  Domain.TaskLinkKind,
  { readonly label: string; readonly icon: string }
> = {
  thread: { label: "Inbox thread", icon: phChatCircle },
  session: { label: "Session", icon: phRobot },
  pane: { label: "Herdr pane", icon: phTerminalWindow },
  issue: { label: "Issue", icon: phWarningCircle },
  pull: { label: "Pull request", icon: phGitPullRequest },
  run: { label: "Run", icon: phPlayCircle },
};

/** The order a task's page lists its links in: where to talk to it first. */
const linkOrder: ReadonlyArray<Domain.TaskLinkKind> = [
  "thread",
  "session",
  "pane",
  "issue",
  "pull",
  "run",
];

/** A task's state as a badge, the same on the list and its page. */
export const taskBadge = (state: Domain.TaskState) =>
  html`<gw-badge
    size="small"
    tone=${states[state].tone}
    icon=${states[state].icon}
    >${states[state].label}</gw-badge
  >`;

const byState = (a: Domain.Task, b: Domain.Task) =>
  states[a.state].order - states[b.state].order || b.updatedAt - a.updatedAt;

/**
 * An issue or pull request link's page on GitHub and its repository, from
 * `owner/repo#123` or the URL, or null for anything else.
 */
export const githubOf = (kind: "issue" | "pull", value: string) => {
  const trimmed = value.trim();
  const short = /^([^/\s#]+\/[^/\s#]+)#(\d+)$/.exec(trimmed);

  if (short?.[1] !== undefined && short[2] !== undefined) {
    return {
      repo: short[1],
      url: `https://github.com/${short[1]}/${kind === "pull" ? "pull" : "issues"}/${short[2]}`,
      label: `${short[1]}#${short[2]}`,
    };
  }

  const full =
    /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:pull|issues)\/(\d+)/.exec(
      trimmed,
    );

  return full?.[1] === undefined || full[2] === undefined
    ? null
    : { repo: full[1], url: trimmed, label: `${full[1]}#${full[2]}` };
};

/** The command that brings a Herdr pane to the front, on its machine. */
const focusCommand = (pane: string, machine: string | null) =>
  machine === null || machine === ""
    ? `herdr agent focus ${pane}`
    : `herdr --machine ${machine} agent focus ${pane}`;

/**
 * A published Inbox to open a thread in: the one on the link's machine, or
 * any, since linked Inboxes show every machine's threads.
 */
export const inboxFor = (
  workers: ReadonlyArray<Domain.WorkerAgents>,
  machine: string | null,
) =>
  workers.find(
    (each) =>
      each.inbox !== null &&
      machine !== null &&
      each.worker.toLowerCase() === machine.toLowerCase(),
  )?.inbox ??
  workers.find((each) => each.inbox !== null)?.inbox ??
  null;

/** A command to run by hand, with Copy beside it. */
const command = (text: string) =>
  html`<span class="command"
    ><code>${text}</code>
    <gw-button
      size="xs"
      appearance="plain"
      variant="neutral"
      labels="hide"
      icon=${phCopy}
      @click=${(event: Event) => {
        const button = event.currentTarget;

        void navigator.clipboard.writeText(text).then(() => {
          if (button instanceof HTMLElement)
            button.setAttribute("icon", phCheck);
        });
      }}
      >Copy</gw-button
    ></span
  >`;

export class UpkeepTasks extends LitElement {
  static override styles = [
    shared,
    css`
      gw-input {
        max-width: 24rem;
      }
    `,
  ];

  #filter: Filter = "open";

  #search = "";

  readonly #tasks = new AtomController(
    this,
    () => tasks(needsFinished(this.#filter)),
    always,
  );

  #render(items: ReadonlyArray<Domain.Task>) {
    const search = this.#search.trim().toLowerCase();

    const shown = items
      .filter((item) => shows(this.#filter, item))
      .filter(
        (item) =>
          search === "" ||
          item.title.toLowerCase().includes(search) ||
          (item.summary ?? "").toLowerCase().includes(search) ||
          item.links.some((link) => link.ref.toLowerCase().includes(search)),
      )
      .toSorted(byState);

    return shown.length === 0
      ? empty(
          phRobot,
          items.length === 0 && search === ""
            ? "Nothing here. Tasks show up as you hand work to the general agent."
            : "No task matches.",
        )
      : html`<gw-grid>
          ${shown.map(
            (item) =>
              html`<gw-card
                heading=${item.title}
                description=${item.summary ?? ""}
                href=${taskHref(item.id)}
              >
                <gw-row gap="s">
                  ${taskBadge(item.state)}
                  ${
                    item.links.length === 0
                      ? nothing
                      : html`<gw-chip size="xs"
                          >${plural(item.links.length, "link")}</gw-chip
                        >`
                  }
                  <span class="muted">Updated ${time(item.updatedAt)}</span>
                </gw-row>
              </gw-card>`,
          )}
        </gw-grid>`;
  }

  override render() {
    return html`<gw-stack gap="l">
      <gw-page-header
        heading="Tasks"
        description="Work handed to the general agent, and where each stands"
      ></gw-page-header>
      <gw-row gap="s">
        <gw-input
          label="Search tasks"
          label-hidden
          placeholder="Search tasks and what's linked"
          icon=${phMagnifyingGlass}
          .value=${this.#search}
          @input=${(event: Event) => {
            const target = event.currentTarget;

            this.#search = target instanceof GwInput ? target.value : "";
            this.requestUpdate();
          }}
        ></gw-input>
        <gw-segmented
          label="Show"
          overflow
          .options=${filters}
          .value=${this.#filter}
          @change=${(event: Event) => {
            const target = event.currentTarget;

            if (target instanceof GwSegmented && isFilter(target.value)) {
              this.#filter = target.value;
              this.requestUpdate();
            }
          }}
        ></gw-segmented>
      </gw-row>
      ${view(this.#tasks.value, (items) => this.#render(items))}
    </gw-stack>`;
  }
}

export class UpkeepTask extends LitElement {
  static override properties = { taskId: { attribute: false } };

  static override styles = [
    shared,
    css`
      ul {
        display: grid;
        gap: var(--gw-space-3);
        margin: 0;
        padding: 0;
        list-style: none;
      }

      li {
        display: grid;
        grid-template-columns: auto 1fr auto;
        gap: var(--gw-space-2);
        align-items: start;
      }

      li > .icon {
        margin-top: 0.15em;
        color: var(--gw-color-text-secondary);
      }

      .kind {
        margin: 0;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
      }

      .target {
        overflow-wrap: anywhere;
      }

      .command {
        display: inline-flex;
        align-items: center;
        gap: var(--gw-space-1);
      }

      .times {
        margin: 0;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
      }
    `,
  ];

  declare taskId: string;

  constructor() {
    super();
    this.taskId = "";
  }

  readonly #task = new AtomController(this, () => task(this.taskId), always);

  readonly #workers = new AtomController(this, () => agents, always);

  readonly #repos = new AtomController(this, () => repos, always);

  #deleting: GwPopover | undefined;

  /** What a link opens, by its kind. */
  #target(item: Domain.Task, link: Domain.TaskLink) {
    switch (link.kind) {
      case "thread": {
        const inbox = inboxFor(
          AsyncResult.isSuccess(this.#workers.value)
            ? this.#workers.value.value
            : [],
          link.machine,
        );

        return inbox === null
          ? html`<code>${link.ref}</code>`
          : externalLink(
              Domain.inboxThreadUrl(inbox, link.ref),
              "Open the thread",
            );
      }

      case "session":
        return html`<code>${link.ref}</code>
          <gw-button
            size="xs"
            appearance="plain"
            variant="neutral"
            icon=${phArrowSquareOut}
            href=${sessionLink({
              session: link.ref,
              directory: "",
              title: item.title,
            })}
            title="Opens it in OpenCode on the machine this browser is on, through Upkeep"
            >Open here</gw-button
          >`;
      case "pane":
        return command(focusCommand(link.ref, link.machine));
      case "issue":
      case "pull": {
        const found = githubOf(link.kind, link.ref);

        if (found === null) return html`<code>${link.ref}</code>`;

        const tracked = trackedOf(this.#repos.value);

        return html`${externalLink(found.url, found.label)}${
          tracked.has(found.repo.toLowerCase())
            ? html` <span class="muted"
                >in ${repoLink(found.repo, tracked)}</span
              >`
            : nothing
        }`;
      }

      case "run":
        return html`<a href=${runHref(link.ref)}>${link.ref}</a>`;
    }
  }

  #link(item: Domain.Task, link: Domain.TaskLink) {
    return html`<li>
      ${icon(links[link.kind].icon)}
      <div>
        <p class="kind">
          ${links[link.kind].label}${
            link.machine === null ? nothing : html` on ${link.machine}`
          }
        </p>
        <div class="target">${this.#target(item, link)}</div>
      </div>
      <span class="muted">${time(link.at)}</span>
    </li>`;
  }

  #render(item: Domain.Task) {
    const linked = item.links.toSorted(
      (a, b) =>
        linkOrder.indexOf(a.kind) - linkOrder.indexOf(b.kind) || a.at - b.at,
    );

    return html`<gw-stack gap="l">
      <gw-page-header
        heading=${item.title}
        description=${item.summary ?? "No summary yet"}
      >
        <gw-button
          slot="start"
          appearance="plain"
          variant="neutral"
          labels="hide"
          icon=${phArrowLeft}
          href=${tasksHref}
          >All tasks</gw-button
        >
        <gw-row slot="actions" gap="s">
          <gw-segmented
            label="State"
            overflow
            .options=${stateOrder.map((state) => ({
              value: state,
              label: states[state].label,
              icon: states[state].icon,
            }))}
            .value=${item.state}
            @change=${(event: Event) => {
              const target = event.currentTarget;

              if (target instanceof GwSegmented && isState(target.value))
                registry.set(editTask, { id: item.id, state: target.value });
            }}
          ></gw-segmented>
          <gw-button
            appearance="plain"
            variant="danger"
            labels="hide"
            icon=${phTrash}
            @click=${(event: Event) =>
              this.#deleting?.show(
                event.currentTarget instanceof Element
                  ? event.currentTarget
                  : undefined,
              )}
            >Delete</gw-button
          >
        </gw-row>
      </gw-page-header>
      <p class="times">
        Started ${time(item.createdAt)}, updated
        ${time(item.updatedAt)}${
          item.endedAt === null ? nothing : html`, ended ${time(item.endedAt)}`
        }
      </p>
      <gw-card heading="Linked" icon=${phChatCircle}>
        ${
          linked.length === 0
            ? html`<p class="muted">Nothing linked yet.</p>`
            : html`<ul>
                ${linked.map((link) => this.#link(item, link))}
              </ul>`
        }
      </gw-card>
      <gw-popover
        heading="Delete this task?"
        confirm
        ${ref((element) => {
          this.#deleting = element instanceof GwPopover ? element : undefined;
        })}
        @close=${() => {
          if (this.#deleting?.returnValue !== "delete") return;

          registry.set(removeTask, item.id);
          navigate(tasksHref);
        }}
      >
        <p>
          It goes from the list for good. What's linked to it, such as its
          thread and sessions, stays as it is.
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
          value="delete"
          icon=${phTrash}
          >Delete</gw-button
        >
      </gw-popover>
    </gw-stack>`;
  }

  override render() {
    return view(this.#task.value, (item) => this.#render(item));
  }
}

customElements.define("upkeep-tasks", UpkeepTasks);

customElements.define("upkeep-task", UpkeepTask);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-tasks": UpkeepTasks;
    "upkeep-task": UpkeepTask;
  }
}
