/**
 * The Automations sheet, `<upkeep-automations>`: every automation from
 * `automations.list`, grouped by coordinator, each with its triggers in words
 * (a cron line through `cronstrue`), `when`, coalescing, live state, last and
 * next run, and its source when it was imported (imports land switched off,
 * in plain sight). The switch calls `automations.setEnabled`. A run by hand
 * calls `runs.queue`, which goes through the gate like every other path, so
 * an off automation is refused by hand too and the sheet shows the gate's own
 * answer (`Refused: off`, `parked`, `own push`, or a deferral) rather than a
 * guess of its own; one whose steps need a repository, or a pull request,
 * branch or range (Bugbot), asks for them first. Try it calls
 * `automations.tryIt` and, when the run ends, reads its end row from the Log:
 * every output held, the step that decided and whether an agent started.
 * The definition view loads the wiki file, parses it in the page with the
 * shared `parseDefinition` and shows its issues inline; the server confirms
 * with `automations.validate`, and `automations.save` writes it back through
 * the wiki and returns the reloaded automation, which replaces its row, so a
 * saved edit shows without a reload. Whatever is refused keeps the edited
 * text in the editor. Open runs and parks come from `runs.list` and
 * `runs.parks`; finished runs are Log rows, so history opens the Log at the
 * automation.
 */
import { ContextConsumer } from "@lit/context";
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import { parseDefinition } from "@upkeep/api/automations/definition";
import type { Automation, Issue } from "@upkeep/api/automations/Schema";
import * as Automations from "@upkeep/api/automations/Service";
import {
  type AutomationId,
  RepoSlug,
  type RunId,
  WikiPath,
} from "@upkeep/api/ids";
import type { Entry, Read } from "@upkeep/api/log/Schema";
import * as Log from "@upkeep/api/log/Service";
import {
  Fired,
  GateDecision,
  type Park,
  type Queued,
  type Run,
  RunChange,
} from "@upkeep/api/runs/Schema";
import * as Runs from "@upkeep/api/runs/Service";
import { bindable } from "@upkeep/api/steps";
import * as Wiki from "@upkeep/api/wiki/Service";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import { GwExpansion } from "@timmo001/groundwork-ui/gw-expansion.ts";
import {
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Option,
  Predicate,
  Result,
  Schema,
  Stream,
} from "effect";
import { css, html, LitElement, nothing } from "lit";
import { live } from "lit/directives/live.js";
import { repeat } from "lit/directives/repeat.js";
import {
  Clock,
  follow,
  type Following,
  memoised,
  since,
  type Services,
  stop,
} from "../live/support.ts";
import { checkedOf, sheetStyles, valueOf } from "../search/sheet.ts";
import { openContext, remoteContext } from "../shell/contexts.ts";
import type { Remote } from "../shell/remote.ts";
import { coalesceWords, triggerWords, whenWords } from "./schedule.ts";
import { targetBindings } from "./target.ts";
import {
  decidingStep,
  decisionWords,
  type Ended,
  endedOf,
  outputWords,
} from "./trial.ts";

type Load = "loading" | "ready" | "unreachable";

type Trial =
  | { readonly kind: "queued"; readonly decision: GateDecision }
  | {
      readonly kind: "ended";
      readonly decision: GateDecision;
      readonly ended: Ended;
    };

interface RowState {
  readonly busy?: "switch" | "run" | "try" | undefined;
  readonly error?: string | undefined;
  readonly decision?: GateDecision | undefined;
  readonly trial?: Trial | undefined;
}

interface Form {
  readonly repo: string;
  readonly target: string;
}

type Failure =
  | { readonly kind: "invalid"; readonly issues: ReadonlyArray<Issue> }
  | { readonly kind: "failed"; readonly message: string };

interface Editor {
  readonly id: AutomationId;
  readonly path: WikiPath;
  readonly load: "loading" | "ready" | "missing" | "failed";
  readonly saved: string;
  readonly draft: string;
  readonly saving: boolean;
  readonly checked: "valid" | ReadonlyArray<Issue> | undefined;
  readonly failure: Failure | undefined;
}

const decodeRepo = Schema.decodeUnknownOption(RepoSlug);

/** The fields the steps bind from a firing, which a by-hand run has to be given. */
const bound = (automation: Automation): ReadonlyArray<string> =>
  Object.entries(bindable)
    .filter(([tag]) =>
      automation.definition.steps.some((step) => step._tag === tag),
    )
    .flatMap(([, fields]) => fields);

const byOwner = (automations: ReadonlyArray<Automation>) => {
  const groups = new Map<string, Array<Automation>>();

  for (const automation of automations) {
    const owner = automation.definition.coordinator;
    const group = groups.get(owner);

    if (group === undefined) groups.set(owner, [automation]);
    else group.push(automation);
  }

  return [...groups.entries()]
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([owner, group]) => ({
      owner,
      automations: group.toSorted((a, b) =>
        a.definition.title.localeCompare(b.definition.title),
      ),
    }));
};

const upserted = <T>(
  items: ReadonlyArray<T>,
  item: T,
  key: (item: T) => string,
) => {
  const at = items.findIndex((found) => key(found) === key(item));

  return at === -1 ? [...items, item] : items.with(at, item);
};

export class AutomationsSheet extends LitElement {
  static override readonly properties = {
    automations: { state: true },
    runsOf: { state: true },
    parks: { state: true },
    names: { state: true },
    load: { state: true },
    expanded: { state: true },
    rows: { state: true },
    forms: { state: true },
    editor: { state: true },
  };

  static override readonly styles = [
    sheetStyles,
    css`
      :host {
        overflow: visible;
      }

      .editor {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: var(--gw-space-3);
      }

      h3 {
        font-size: var(--gw-font-size-m);
      }

      .details {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: var(--gw-space-3);
        padding-block-start: var(--gw-space-3);
      }

      ul.stack > li,
      .details ul {
        display: grid;
        gap: var(--gw-space-1);
      }
    `,
  ];

  declare private automations: ReadonlyArray<Automation>;
  declare private runsOf: Readonly<Record<string, ReadonlyArray<Run>>>;
  declare private parks: ReadonlyArray<Park>;
  declare private names: Readonly<Record<string, string>>;
  declare private load: Load;
  declare private expanded: AutomationId | undefined;
  declare private rows: Readonly<Record<string, RowState>>;
  declare private forms: Readonly<Record<string, Form>>;
  declare private editor: Editor | undefined;

  private following: Following | undefined;
  private generation = 0;
  private followed: Remote | undefined;
  private readonly fibers = new Set<Fiber.Fiber<void>>();
  private readonly trials = new Map<string, Fiber.Fiber<void>>();
  private seenTarget: unknown;

  private readonly remote = new ContextConsumer(this, {
    context: remoteContext,
    subscribe: true,
    callback: () => this.reopen(),
  });

  private readonly open = new ContextConsumer(this, {
    context: openContext,
    subscribe: true,
    callback: () => this.reopen(),
  });

  private readonly grouped = memoised(byOwner);

  /** The definition's issues as the page parses it, again only when the text or path changes. */
  private readonly issuesOf = memoised(
    (path: WikiPath, text: string): ReadonlyArray<Issue> => {
      const parsed = parseDefinition({ path, text });

      return Result.isFailure(parsed) ? parsed.failure : [];
    },
  );

  constructor() {
    super();
    new Clock(this);
    this.automations = [];
    this.runsOf = {};
    this.parks = [];
    this.names = {};
    this.load = "loading";
    this.expanded = undefined;
    this.rows = {};
    this.forms = {};
    this.editor = undefined;
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    stop(this.following);
    this.following = undefined;
    this.followed = undefined;

    for (const fiber of [...this.fibers, ...this.trials.values()])
      void Effect.runFork(Fiber.interrupt(fiber));

    this.fibers.clear();
    this.trials.clear();
  }

  private fork(effect: Effect.Effect<void, never, Services>) {
    const remote = this.remote.value;

    if (remote === undefined) return undefined;

    const fiber = remote.runFork(effect);

    this.fibers.add(fiber);
    fiber.addObserver(() => this.fibers.delete(fiber));

    return fiber;
  }

  private reopen() {
    const remote = this.remote.value;
    const target = this.open.value?.target;

    if (target !== this.seenTarget) {
      this.seenTarget = target;

      if (
        target?.area === "automations" &&
        target.params.automation !== undefined
      ) {
        this.expanded = target.params.automation;

        if (remote !== undefined && this.followed === remote)
          this.loadRuns(target.params.automation);
      }
    }

    if (remote === undefined) {
      stop(this.following);
      this.following = undefined;
      this.followed = undefined;
      this.load = "loading";

      return;
    }

    if (this.followed === remote) return;

    const generation = ++this.generation;
    const current = () => this.generation === generation;

    stop(this.following);
    this.followed = remote;
    this.load = "loading";

    const loaded = (
      automations: ReadonlyArray<Automation>,
      parks: ReadonlyArray<Park>,
      coordinators: ReadonlyArray<Coordinator>,
    ) => {
      if (!current()) return;

      this.automations = automations;
      this.parks = parks;
      this.names = Object.fromEntries(
        coordinators.map((found) => [found.id, found.name]),
      );
      this.load = "ready";
    };

    const changed = (change: RunChange) => {
      if (current()) this.runChanged(change);
    };

    const listed = (id: AutomationId, open: ReadonlyArray<Run>) => {
      if (current()) this.runsOf = { ...this.runsOf, [id]: open };
    };

    const expanded = () => this.expanded;

    // The definitions and parks are read when the sheet opens and again after
    // a dropped link, which also reads the runs of the automation that is
    // open; the runs a details view lists follow `runs.changes`, and a
    // stream that ends or drops ends the body so it is followed again
    const body = Effect.gen(function* () {
      const runs = yield* Runs.Service;

      const following = yield* runs.changes().pipe(
        Stream.runForEach((change) => Effect.sync(() => changed(change))),
        Effect.forkScoped({ startImmediately: true }),
      );

      const [automations, parks, coordinators] = yield* Effect.all([
        Effect.flatMap(Automations.Service, (service) => service.list({})),
        runs.parks(),
        Effect.flatMap(Coordinators.Service, (service) => service.list()),
      ]);

      loaded(automations, parks, coordinators);

      const open = expanded();

      if (open !== undefined)
        listed(open, yield* runs.list({ automation: open }));

      yield* Fiber.join(following);
    });

    this.following = follow(remote, body, () => {
      if (current()) this.load = "unreachable";
    });
  }

  /** An open run changed or ended, for the automations whose runs are listed. */
  private runChanged(change: RunChange) {
    RunChange.match(change, {
      Changed: (found) => {
        const id = found.run.automation;
        const own = this.runsOf[id];

        if (own !== undefined)
          this.runsOf = {
            ...this.runsOf,
            [id]: upserted(own, found.run, (each) => each.id),
          };
      },
      Ended: (found) => {
        const own = this.runsOf[found.automation];

        if (own?.some((each) => each.id === found.run))
          this.runsOf = {
            ...this.runsOf,
            [found.automation]: own.filter((each) => each.id !== found.run),
          };
      },
    });
  }

  private row(id: AutomationId, patch: RowState) {
    this.rows = { ...this.rows, [id]: { ...this.rows[id], ...patch } };
  }

  private replace(automation: Automation) {
    this.automations = upserted(
      this.automations,
      automation,
      (each) => each.definition.id,
    );
  }

  private toggle(id: AutomationId) {
    this.expanded = this.expanded === id ? undefined : id;

    if (this.expanded !== undefined) this.loadRuns(id);
  }

  /** The automation's open runs, read when its details open. */
  private loadRuns(id: AutomationId) {
    this.fork(
      Effect.flatMap(Runs.Service, (runs) =>
        runs.list({ automation: id }),
      ).pipe(
        Effect.map((open) => {
          this.runsOf = { ...this.runsOf, [id]: open };
        }),
        Effect.catchCause(() => Effect.void),
      ),
    );
  }

  private setEnabled(automation: Automation, enabled: boolean) {
    const id = automation.definition.id;

    this.row(id, { busy: "switch", decision: undefined });
    this.fork(
      Effect.flatMap(Automations.Service, (service) =>
        service.setEnabled({ automation: id, enabled }),
      ).pipe(
        Effect.match({
          onSuccess: (updated) => this.replace(updated),
          onFailure: () =>
            this.row(id, { error: "That automation isn't there." }),
        }),
        Effect.catchCause(() =>
          Effect.sync(() =>
            this.row(id, { error: "The server didn't answer." }),
          ),
        ),
        Effect.ensuring(Effect.sync(() => this.clearBusy(id))),
      ),
    );
  }

  private clearBusy(id: AutomationId) {
    const { busy: _busy, ...rest } = this.rows[id] ?? {};

    this.rows = { ...this.rows, [id]: rest };
  }

  private form(id: AutomationId): Form {
    return this.forms[id] ?? { repo: "", target: "" };
  }

  private edit(id: AutomationId, patch: Partial<Form>) {
    this.forms = { ...this.forms, [id]: { ...this.form(id), ...patch } };
  }

  private queued(id: AutomationId, queued: Queued, tried: boolean) {
    const run = queued.run;

    if (run !== undefined)
      this.runsOf = {
        ...this.runsOf,
        [id]: upserted(this.runsOf[id] ?? [], run, (each) => each.id),
      };

    if (!tried) {
      this.row(id, { decision: queued.decision });

      return;
    }

    this.row(id, {
      decision: queued.decision,
      trial: { kind: "queued", decision: queued.decision },
    });

    if (run === undefined) return;

    const previous = this.trials.get(id);

    if (previous !== undefined) void Effect.runFork(Fiber.interrupt(previous));

    const watching = this.fork(this.watchTrial(id, queued.decision, run.id));

    if (watching !== undefined) {
      this.trials.set(id, watching);
      watching.addObserver(() => {
        if (this.trials.get(id) === watching) this.trials.delete(id);
      });
    }
  }

  /**
   * Waits for the trial run's end row in the Log and shows what it came to,
   * then lets the Log stream go: it stops as soon as the end is shown.
   */
  private watchTrial(id: AutomationId, decision: GateDecision, run: RunId) {
    const ended = (entry: Entry) => {
      const result = endedOf(entry);

      if (result === undefined) return false;

      this.row(id, { trial: { kind: "ended", decision, ended: result } });

      return true;
    };

    const read: Read = { run, limit: 20 };

    return Effect.scoped(
      Effect.gen(function* () {
        const log = yield* Log.Service;
        const settled = yield* Deferred.make<void>();

        // Subscribe before reading, so an end that lands between the two isn't missed
        yield* log.tail(read).pipe(
          Stream.runForEach((entry) =>
            Effect.sync(() => ended(entry)).pipe(
              Effect.flatMap((done) =>
                done ? Deferred.succeed(settled, undefined) : Effect.void,
              ),
            ),
          ),
          Effect.ensuring(Deferred.succeed(settled, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );

        const found = (yield* log.read(read)).entries.some(ended);

        if (found) yield* Deferred.succeed(settled, undefined);

        yield* Deferred.await(settled);
      }),
    ).pipe(Effect.catchCause(() => Effect.void));
  }

  private runByHand(automation: Automation) {
    const id = automation.definition.id;
    const form = this.form(id);

    const repo =
      form.repo.trim() === "" ? undefined : decodeRepo(form.repo.trim());

    if (repo !== undefined && Option.isNone(repo)) {
      this.row(id, {
        error: "That isn't a repository: write it as owner/repo.",
      });

      return;
    }

    const bindings = targetBindings(form.target);

    this.row(id, { busy: "run", error: undefined });
    this.fork(
      Effect.flatMap(Runs.Service, (runs) =>
        runs.queue({
          automation: id,
          fired: Fired.cases.ByHand.make({
            by: "dashboard",
            ...(repo !== undefined && { repo: repo.value }),
            ...(bindings !== undefined && { bindings }),
          }),
        }),
      ).pipe(
        Effect.match({
          onSuccess: (queued) => this.queued(id, queued, false),
          onFailure: () =>
            this.row(id, { error: "That automation isn't there." }),
        }),
        Effect.catchCause(() =>
          Effect.sync(() =>
            this.row(id, { error: "The server didn't answer." }),
          ),
        ),
        Effect.ensuring(Effect.sync(() => this.clearBusy(id))),
      ),
    );
  }

  private tryIt(automation: Automation) {
    const id = automation.definition.id;
    const text = this.form(id).repo.trim();
    const repo = text === "" ? undefined : decodeRepo(text);

    if (repo !== undefined && Option.isNone(repo)) {
      this.row(id, {
        error: "That isn't a repository: write it as owner/repo.",
      });

      return;
    }

    this.row(id, { busy: "try", error: undefined });
    this.fork(
      Effect.flatMap(Automations.Service, (service) =>
        service.tryIt({
          automation: id,
          ...(repo !== undefined && { repo: repo.value }),
        }),
      ).pipe(
        Effect.match({
          onSuccess: (queued) => this.queued(id, queued, true),
          onFailure: () =>
            this.row(id, { error: "That automation isn't there." }),
        }),
        Effect.catchCause(() =>
          Effect.sync(() =>
            this.row(id, { error: "The server didn't answer." }),
          ),
        ),
        Effect.ensuring(Effect.sync(() => this.clearBusy(id))),
      ),
    );
  }

  private openEditor(automation: Automation) {
    const id = automation.definition.id;
    const path = automation.path;

    this.editor = {
      id,
      path,
      load: "loading",
      saved: "",
      draft: "",
      saving: false,
      checked: undefined,
      failure: undefined,
    };

    const show = (patch: Partial<Editor>) => {
      if (this.editor?.id === id) this.editor = { ...this.editor, ...patch };
    };

    this.fork(
      Effect.flatMap(Wiki.Service, (wiki) =>
        wiki.page({ path: WikiPath.make(path.replace(/\.md$/, "")) }),
      ).pipe(
        Effect.match({
          onSuccess: (page) =>
            show({ load: "ready", saved: page.markdown, draft: page.markdown }),
          onFailure: () => show({ load: "missing" }),
        }),
        Effect.catchCause(() => Effect.sync(() => show({ load: "failed" }))),
      ),
    );
  }

  private validate(editor: Editor) {
    // The draft may be edited while the server checks the one it was sent
    const show = (patch: Partial<Editor>) => {
      if (this.editor?.id === editor.id && this.editor.draft === editor.draft)
        this.editor = { ...this.editor, ...patch };
    };

    this.fork(
      Effect.flatMap(Automations.Service, (service) =>
        service.validate({ path: editor.path, text: editor.draft }),
      ).pipe(
        Effect.match({
          onSuccess: () => show({ checked: "valid" }),
          onFailure: (error) => show({ checked: error.issues }),
        }),
        Effect.catchCause(() =>
          Effect.sync(() =>
            show({
              failure: { kind: "failed", message: "The server didn't answer." },
            }),
          ),
        ),
      ),
    );
  }

  private save(editor: Editor) {
    if (editor.saving) return;

    const show = (patch: Partial<Editor>) => {
      if (this.editor?.id === editor.id)
        this.editor = { ...this.editor, ...patch };
    };

    show({ saving: true, failure: undefined, checked: undefined });
    this.fork(
      Effect.flatMap(Automations.Service, (service) =>
        service.save({ path: editor.path, text: editor.draft }),
      ).pipe(
        Effect.match({
          onSuccess: (saved) => {
            this.replace(saved);
            show({ saving: false, saved: editor.draft, failure: undefined });
          },
          onFailure: (error) =>
            show({
              saving: false,
              failure: Predicate.isTagged(error, "InvalidDefinition")
                ? { kind: "invalid", issues: error.issues }
                : { kind: "failed", message: error.message },
            }),
        }),
        Effect.catchCause(() =>
          Effect.sync(() =>
            show({
              saving: false,
              failure: { kind: "failed", message: "The server didn't answer." },
            }),
          ),
        ),
      ),
    );
  }

  private trialView(automation: Automation, trial: Trial) {
    const id = automation.definition.id;

    if (trial.kind === "queued")
      return html`<gw-alert
        tone="info"
        data-row=${`trial:${id}`}
        data-state="queued"
        data-decision=${trial.decision._tag}
      >
        <strong>Try it: ${decisionWords(trial.decision)}.</strong>
        ${
          GateDecision.guards.Refused(trial.decision)
            ? nothing
            : html`<span class="muted">
                Waiting for a worker. Every output will be held.
              </span>`
        }
      </gw-alert>`;

    const { ended } = trial;
    const decided = decidingStep(ended);
    const step = automation.definition.steps[decided];

    return html`<gw-alert
      tone="info"
      data-row=${`trial:${id}`}
      data-state="ended"
      data-result=${ended.result}
      data-agent=${ended.agent}
      data-held=${ended.outputs.length}
      data-decided=${step?._tag ?? ""}
    >
      <strong>Try it: ${ended.result}.</strong>
      ${ended.agent ? "An agent started." : "no agent"}
      ${
        step === undefined
          ? nothing
          : html`<p>
              Step ${decided + 1} of ${automation.definition.steps.length},
              ${step._tag}, decided.
            </p>`
      }
      ${
        ended.outputs.length === 0
          ? html`<p class="muted" data-outputs="none">Nothing was held.</p>`
          : html`<p>Every output was held, none was made:</p>
              <ul data-outputs>
                ${ended.outputs.map((output) => html`<li>${outputWords(output)}</li>`)}
              </ul>`
      }
    </gw-alert>`;
  }

  private editorView(automation: Automation) {
    const editor = this.editor;

    if (editor?.id !== automation.definition.id)
      return html`<gw-button
        appearance="outlined"
        variant="neutral"
        size="small"
        data-action="edit"
        @click=${() => this.openEditor(automation)}
        >Edit the definition</gw-button
      >`;

    if (editor.load === "loading")
      return html`<gw-skeleton-lines
        lines="6"
        aria-busy="true"
      ></gw-skeleton-lines>`;

    if (editor.load === "missing")
      return html`<gw-alert tone="warning" data-editor="missing">
        ${editor.path} isn't in the wiki yet.
      </gw-alert>`;

    if (editor.load === "failed")
      return html`<gw-alert tone="danger" data-editor="failed">
        The server didn't answer for ${editor.path}.
      </gw-alert>`;

    const issues = this.issuesOf(editor.path, editor.draft);
    const dirty = editor.draft !== editor.saved;

    return html`<section
      class="editor"
      data-row=${`editor:${editor.id}`}
      data-editor=${editor.id}
      data-dirty=${dirty}
    >
      <header class="row">
        <h3 class="grow">${editor.path}</h3>
        <gw-button
          appearance="outlined"
          variant="neutral"
          size="small"
          @click=${() => (this.editor = undefined)}
          >Close</gw-button
        >
      </header>
      <gw-input
        multiline
        monospace
        rows="14"
        label="Definition"
        label-hidden
        data-input="definition"
        .value=${editor.draft}
        @input=${(event: Event) => {
          if (this.editor?.id === editor.id)
            this.editor = {
              ...this.editor,
              draft: valueOf(event),
              checked: undefined,
              failure: undefined,
            };
        }}
      ></gw-input>
      ${
        issues.length === 0
          ? html`<p
              class="muted"
              data-row=${`parse:${editor.id}`}
              data-issues="0"
            >
              This definition parses.
            </p>`
          : html`<ul data-issues=${issues.length}>
              ${issues.map(
                (issue) =>
                  html`<li
                    data-row=${`issue:${issue.path}`}
                    data-message=${issue.message}
                  >
                    ${issue.path === "" ? "" : `${issue.path}: `}${issue.message}
                  </li>`,
              )}
            </ul>`
      }
      <div class="row">
        <gw-button
          appearance="outlined"
          size="small"
          data-action="validate"
          @click=${() => this.validate(editor)}
          >Check on the server</gw-button
        >
        <gw-button
          size="small"
          data-action="save"
          ?disabled=${!dirty}
          ?loading=${editor.saving}
          @click=${() => this.save(editor)}
          >Save</gw-button
        >
      </div>
      ${
        editor.checked === "valid"
          ? html`<gw-alert
              tone="success"
              data-row="checked"
              data-checked="valid"
            >
              The server accepts it.
            </gw-alert>`
          : editor.checked === undefined
            ? nothing
            : html`<gw-alert
                tone="danger"
                data-row="checked"
                data-checked="invalid"
              >
                <ul>
                  ${editor.checked.map(
                    (issue) =>
                      html`<li>
                        ${issue.path === "" ? "" : `${issue.path}: `}${issue.message}
                      </li>`,
                  )}
                </ul>
              </gw-alert>`
      }
      ${
        editor.failure === undefined
          ? nothing
          : editor.failure.kind === "invalid"
            ? html`<gw-alert
                tone="danger"
                data-row="failure"
                data-failure="invalid"
              >
                It wasn't saved. The server found
                ${editor.failure.issues.length === 1 ? "a problem" : "problems"}:
                ${editor.failure.issues.map(
                  (issue) =>
                    html`<div>
                      ${issue.path === "" ? "" : `${issue.path}: `}${issue.message}
                    </div>`,
                )}
              </gw-alert>`
            : html`<gw-alert
                tone="danger"
                data-row="failure"
                data-failure="failed"
              >
                It wasn't saved: ${editor.failure.message}
              </gw-alert>`
      }
    </section>`;
  }

  private details(automation: Automation, now: number) {
    const id = automation.definition.id;
    const state = this.rows[id];
    const form = this.form(id);
    const fields = bound(automation);
    const own = this.runsOf[id] ?? [];

    return html`<div
      class="details"
      data-row=${`details:${id}`}
      data-details=${id}
      data-fields=${fields.join(",")}
    >
      <div class="row">
        <gw-button
          appearance="outlined"
          variant="neutral"
          size="small"
          data-action="history"
          @click=${() =>
            this.open.value?.open({ area: "log", params: { automation: id } })}
          >History in the Log</gw-button
        >
      </div>
      <div class="row">
        ${
          fields.includes("repo")
            ? html`<gw-input
                size="small"
                class="grow"
                placeholder="owner/repo"
                label="Repository"
                label-hidden
                data-input="repo"
                .value=${form.repo}
                @input=${(event: Event) =>
                  this.edit(id, { repo: valueOf(event) })}
              ></gw-input>`
            : nothing
        }
        ${
          fields.includes("target")
            ? html`<gw-input
                size="small"
                class="grow"
                placeholder="Pull request, branch or range"
                label="Pull request, branch or range"
                label-hidden
                data-input="target"
                .value=${form.target}
                @input=${(event: Event) =>
                  this.edit(id, { target: valueOf(event) })}
              ></gw-input>`
            : nothing
        }
        <gw-button
          size="small"
          data-action="run"
          ?loading=${state?.busy === "run"}
          @click=${() => this.runByHand(automation)}
          >Run by hand</gw-button
        >
        <gw-button
          appearance="outlined"
          size="small"
          data-action="try"
          ?loading=${state?.busy === "try"}
          @click=${() => this.tryIt(automation)}
          >Try it</gw-button
        >
      </div>
      ${
        state?.decision === undefined
          ? nothing
          : html`<gw-alert
              tone=${GateDecision.guards.Refused(state.decision) ? "warning" : "info"}
              data-row=${`decision:${id}`}
              data-decision=${state.decision._tag}
              data-reason=${GateDecision.guards.Refused(state.decision) ? state.decision.reason : ""}
            >
              ${decisionWords(state.decision)}
            </gw-alert>`
      }
      ${state?.trial === undefined ? nothing : this.trialView(automation, state.trial)}
      ${
        state?.error === undefined
          ? nothing
          : html`<gw-alert tone="danger" data-row=${`error:${id}`}
              >${state.error}</gw-alert
            >`
      }
      <h3>Open runs</h3>
      ${
        own.length === 0
          ? html`<p class="muted" data-empty="runs">No open runs.</p>`
          : html`<ul>
              ${own.map(
                (run) =>
                  html`<li
                    data-row=${`open-run:${run.id}`}
                    data-state=${run.state}
                  >
                    ${run.id}, ${run.state}, queued
                    ${since(DateTime.toEpochMillis(run.queuedAt), now)} ago
                  </li>`,
              )}
            </ul>`
      }
      ${this.editorView(automation)}
    </div>`;
  }

  private automationRow(automation: Automation, now: number) {
    const { definition } = automation;
    const id = definition.id;
    const state = this.rows[id];
    const open = this.expanded === id;

    return html`<li
      class="card"
      data-row=${id}
      data-title=${definition.title}
      data-enabled=${automation.enabled}
      data-source=${definition.source ?? ""}
      data-coordinator=${definition.coordinator}
      data-next=${automation.nextRun === undefined ? "" : DateTime.formatIso(automation.nextRun)}
      data-last=${automation.lastRun === undefined ? "" : DateTime.formatIso(automation.lastRun)}
    >
      <div class="row">
        <gw-switch
          class="grow"
          label=${definition.title}
          .checked=${live(automation.enabled)}
          ?disabled=${state?.busy === "switch"}
          @change=${(event: Event) =>
            this.setEnabled(automation, checkedOf(event))}
        ></gw-switch>
        ${
          definition.source === undefined
            ? nothing
            : html`<gw-chip tone="warning"
                >Imported from ${definition.source}</gw-chip
              >`
        }
      </div>
      <div class="muted">${definition.description}</div>
      <div class="muted">
        ${definition.triggers.map(triggerWords).join("; ")} ·
        ${whenWords(definition.when)} · ${coalesceWords(definition.coalesce)}
      </div>
      <div class="muted">
        ${
          automation.lastRun === undefined
            ? "Never run"
            : `Last ran ${since(DateTime.toEpochMillis(automation.lastRun), now)} ago`
        }${
          automation.nextRun === undefined
            ? ""
            : `, next ${DateTime.toDate(automation.nextRun).toLocaleString()}`
        }
      </div>
      <gw-expansion
        heading="Details"
        data-action="details"
        ?open=${open}
        @toggle=${(event: Event) => {
          // Its toggle event bubbles out to the sheet, which reads it as its own and closes
          event.stopPropagation();

          if (
            event.currentTarget instanceof GwExpansion &&
            event.currentTarget.open !== (this.expanded === id)
          )
            this.toggle(id);
        }}
      >
        ${open ? this.details(automation, now) : nothing}
      </gw-expansion>
    </li>`;
  }

  override render() {
    const now = Date.now();
    const groups = this.grouped(this.automations);

    return html`<div class="stack">
      ${
        this.load === "unreachable"
          ? html`<gw-alert tone="warning" urgent
              >The server didn't answer. Trying again.</gw-alert
            >`
          : nothing
      }
      ${
        this.parks.length === 0
          ? nothing
          : html`<section class="stack" data-parks>
              <h3>Parked</h3>
              <ul class="stack">
                ${this.parks.map(
                  (park) =>
                    html`<li
                      data-row=${`park:${park.repo}:${park.automation ?? ""}`}
                    >
                      <gw-alert tone="warning">
                        ${park.repo}${park.automation === undefined ? "" : `, ${park.automation}`}:
                        ${park.reason}
                      </gw-alert>
                    </li>`,
                )}
              </ul>
            </section>`
      }
      ${
        groups.length === 0
          ? this.load === "loading"
            ? html`<gw-skeleton-lines
                lines="4"
                data-empty
                aria-busy="true"
              ></gw-skeleton-lines>`
            : html`<gw-empty-state data-empty heading="No automations"
                >Definitions in the wiki show here.</gw-empty-state
              >`
          : groups.map(
              (group) =>
                html`<section class="stack" data-group=${group.owner}>
                  <h3>
                    ${
                      group.owner === "by-repo"
                        ? "By repository"
                        : (this.names[group.owner] ?? group.owner)
                    }
                  </h3>
                  <ul class="stack">
                    ${repeat(
                      group.automations,
                      (automation) => automation.definition.id,
                      (automation) => this.automationRow(automation, now),
                    )}
                  </ul>
                </section>`,
            )
      }
    </div>`;
  }

  override updated() {
    this.dataset["load"] = this.load;
  }
}

customElements.define("upkeep-automations", AutomationsSheet);
