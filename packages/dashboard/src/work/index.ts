/**
 * The Work sheet, `<upkeep-work>`: the work tree, Project › Goal › work, and
 * a board of the same work by state. Both draw from one memoised model: the
 * tree is loaded once with `work.projects`, `work.goals` and `work.list`,
 * then `work.changes` is applied one piece of work at a time through
 * `applyWork`, so a change moves one row and nothing refetches or polls. Each
 * piece of work shows only its own stages, its flow options, links and
 * branch claims, and can be created, edited, moved on, linked and unlinked.
 * Starting work is the coordinator's, never the dashboard's.
 */
import type { CoordinatorId, GoalId, RepoSlug, WorkId } from "@upkeep/api/ids";
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import { unauthorized } from "@upkeep/api/remote";
import type {
  BranchClaim,
  Goal,
  GoalNotFound,
  Kind,
  Stage,
  StageNotAllowed,
  State,
  Work,
  WorkNotFound,
  WorkPatch,
} from "@upkeep/api/work/Schema";
import * as WorkService from "@upkeep/api/work/Service";
import {
  DateTime,
  Effect,
  Fiber,
  Match,
  Option,
  Predicate,
  Schedule,
  Stream,
} from "effect";
import { css, html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-control-bar.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import "@timmo001/groundwork-ui/define/gw-select.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import { GwExpansion } from "@timmo001/groundwork-ui/gw-expansion.ts";
import { checkedOf, Sheet, sheetStyles, valueOf } from "../search/sheet.ts";
import type { Remote } from "../shell/remote.ts";
import { linkKinds, type LinkKind, linkText, parseLink } from "./link.ts";
import {
  applyWork,
  buildTree,
  columns,
  everyWork,
  type Filter,
  needsGoals,
  noFilter,
  shown,
  stateLabel,
  states,
  type Tree,
} from "./tree.ts";

const kinds: ReadonlyArray<Kind> = ["task", "bug", "feature", "research"];

const allStages: ReadonlyArray<Stage> = ["research", "spec", "build", "review"];

const everything = "all";

/** What he's typing into one piece of work's editor. */
interface Draft {
  readonly title: string;
  readonly body: string;
}

interface Creating {
  readonly title: string;
  readonly kind: Kind;
  readonly stages: ReadonlyArray<Stage>;
  readonly goal: GoalId | undefined;
}

const options = (list: ReadonlyArray<{ value: string; label: string }>) => list;

const emptyCreating: Creating = {
  title: "",
  kind: "task",
  stages: ["build"],
  goal: undefined,
};

export class WorkSheet extends Sheet {
  static override readonly properties = {
    tree: { state: true },
    loaded: { state: true },
    problem: { state: true },
    mode: { state: true },
    pick: { state: true },
    state: { state: true },
    kind: { state: true },
    repo: { state: true },
    coordinators: { state: true },
    claims: { state: true },
    expanded: { state: true },
    drafts: { state: true },
    errors: { state: true },
    busy: { state: true },
    creating: { state: true },
    linking: { state: true },
  };

  static override readonly styles = [
    sheetStyles,
    css`
      .board {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(15rem, 1fr));
        gap: var(--gw-space-3);
        align-items: start;
      }

      .column,
      .goal {
        display: grid;
        gap: var(--gw-space-2);
        align-content: start;
      }

      .column > h3,
      .goal > h4 {
        margin: 0;
      }

      .goal > h4 {
        font-size: var(--gw-font-size-s);
        color: var(--gw-color-text-secondary);
      }

      .project {
        display: grid;
        gap: var(--gw-space-3);
      }

      .work {
        display: grid;
        gap: var(--gw-space-2);
        padding: var(--gw-space-3);
        background: var(--gw-color-surface-raised);
        border: 1px solid var(--gw-color-border-normal);
        border-radius: var(--gw-radius-panel);
      }

      .work[data-target] {
        outline: 2px solid var(--gw-color-border-accent);
      }

      .work h5 {
        margin: 0;
        font-size: var(--gw-font-size-s);
        color: var(--gw-color-text-strong);
        overflow-wrap: anywhere;
      }

      .head {
        display: grid;
        gap: var(--gw-space-2);
      }

      .detail {
        display: grid;
        gap: var(--gw-space-3);
      }

      .links {
        display: grid;
        gap: var(--gw-space-1);
      }

      .links li {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--gw-space-2);
        overflow-wrap: anywhere;
      }
    `,
  ];

  declare private tree: Tree;
  declare private loaded: boolean;
  declare private problem: string | undefined;
  declare private mode: "tree" | "board";
  declare private pick: CoordinatorId | typeof everything | undefined;
  declare private state: State | undefined;
  declare private kind: Kind | undefined;
  declare private repo: RepoSlug | undefined;
  declare private coordinators: ReadonlyArray<Coordinator>;
  declare private claims: ReadonlyArray<BranchClaim>;
  declare private expanded: WorkId | undefined;
  declare private drafts: ReadonlyMap<WorkId, Draft>;
  declare private errors: ReadonlyMap<WorkId, string>;
  declare private busy: ReadonlySet<WorkId>;
  declare private creating: Creating | undefined;
  declare private linking: ReadonlyMap<
    WorkId,
    { readonly kind: LinkKind; readonly text: string }
  >;

  private goals: ReadonlyArray<Goal> = [];
  private createError: string | undefined;
  private scrolled: WorkId | undefined;

  private memo:
    | {
        readonly tree: Tree;
        readonly filter: Filter;
        readonly shown: Tree;
        readonly columns: ReturnType<typeof columns>;
      }
    | undefined;

  constructor() {
    super();
    this.tree = buildTree([], [], []);
    this.loaded = false;
    this.problem = undefined;
    this.mode = "tree";
    this.pick = undefined;
    this.state = undefined;
    this.kind = undefined;
    this.repo = undefined;
    this.coordinators = [];
    this.claims = [];
    this.expanded = undefined;
    this.drafts = new Map();
    this.errors = new Map();
    this.busy = new Set();
    this.creating = undefined;
    this.linking = new Map();
  }

  protected override opened(remote: Remote) {
    this.calls.run(remote, this.follow());
    this.calls.run(remote, this.loadCoordinators());
  }

  /** The tree once, then every change to its work; a dropped stream reconnects and loads again. */
  private follow() {
    return Effect.gen({ self: this }, function* () {
      const work = yield* WorkService.Service;
      const early: Array<Work> = [];
      let listed = false;

      const following = yield* work.changes().pipe(
        Stream.runForEach((item) =>
          Effect.sync(() => (listed ? this.take(item) : early.push(item))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );

      const [projects, goals, list, claims] = yield* Effect.all(
        [work.projects(), work.goals({}), work.list({}), work.claims({})],
        { concurrency: "unbounded" },
      );

      this.goals = goals;
      this.claims = claims;
      this.tree = buildTree(projects, goals, list);
      this.loaded = true;
      this.problem = undefined;

      for (const item of early) this.take(item);

      listed = true;

      yield* Fiber.join(following);
    }).pipe(
      Effect.scoped,
      Effect.tapCause((cause) =>
        Effect.sync(() => {
          this.problem = Option.isSome(unauthorized(cause))
            ? "The server refused this page's token. Pair it again."
            : "The server isn't answering. Trying again.";
        }),
      ),
      Effect.sandbox,
      Effect.retry({
        schedule: Schedule.spaced("5 seconds"),
        while: (cause) => Option.isNone(unauthorized(cause)),
      }),
      Effect.repeat(Schedule.spaced("1 second")),
      Effect.ignore,
    );
  }

  /** One change, placed in the tree; goals are read again only when it names one the tree doesn't hold, and claims when it touches work that shows or holds them (reaching done frees them). */
  private take(item: Work) {
    const unknown = needsGoals(this.tree, item);

    this.tree = applyWork(this.tree, item);

    if (
      this.expanded === item.id ||
      this.claims.some((claim) => claim.work === item.id)
    )
      this.refreshClaims();

    const remote = this.remote.value;

    if (unknown && remote !== undefined)
      this.calls.run(
        remote,
        Effect.gen({ self: this }, function* () {
          const work = yield* WorkService.Service;

          const projects = yield* work.projects();

          this.goals = yield* work.goals({});
          this.tree = buildTree(projects, this.goals, [
            ...this.tree.byId.values(),
          ]);
        }).pipe(Effect.ignore),
      );
  }

  private refreshClaims() {
    const remote = this.remote.value;

    if (remote === undefined) return;

    this.calls.run(
      remote,
      Effect.flatMap(WorkService.Service, (work) => work.claims({})).pipe(
        Effect.tap((claims) =>
          Effect.sync(() => {
            this.claims = claims;
          }),
        ),
        Effect.ignore,
      ),
    );
  }

  private loadCoordinators() {
    return Effect.flatMap(Coordinators.Service, (service) =>
      service.list(),
    ).pipe(
      Effect.tap((list) =>
        Effect.sync(() => {
          this.coordinators = list.filter((found) => found.state === "active");
        }),
      ),
      Effect.ignore,
    );
  }

  private nameOf(id: CoordinatorId) {
    return this.coordinators.find((found) => found.id === id)?.name ?? id;
  }

  private filter(): Filter {
    const selected = this.selected.value?.coordinator;

    return {
      ...noFilter,
      coordinator:
        this.pick === everything ? undefined : (this.pick ?? selected),
      state: this.state,
      kind: this.kind,
      repo: this.repo,
    };
  }

  /** The tree and the board under the filter, recomputed only when the tree or the filter changes. */
  private model(filter: Filter) {
    const last = this.memo;

    if (
      last !== undefined &&
      last.tree === this.tree &&
      last.filter.coordinator === filter.coordinator &&
      last.filter.state === filter.state &&
      last.filter.kind === filter.kind &&
      last.filter.repo === filter.repo
    )
      return last;

    const model = {
      tree: this.tree,
      filter,
      shown: shown(this.tree, filter),
      columns: columns(this.tree, filter),
    };

    this.memo = model;

    return model;
  }

  private repos() {
    return [
      ...new Set(everyWork(this.tree).flatMap((work) => work.repos)),
    ].toSorted();
  }

  private flag(id: WorkId, on: boolean) {
    const next = new Set(this.busy);

    if (on) next.add(id);
    else next.delete(id);

    this.busy = next;
  }

  private fail(id: WorkId, message: string | undefined) {
    const next = new Map(this.errors);

    if (message === undefined) next.delete(id);
    else next.set(id, message);

    this.errors = next;
  }

  /** Runs one change to a piece of work, applies what the server answers, and shows what it refuses. */
  private change(
    work: Work,
    run: (
      service: WorkService.Interface,
    ) => Effect.Effect<Work, StageNotAllowed | WorkNotFound | GoalNotFound>,
  ) {
    const remote = this.remote.value;

    if (remote === undefined || this.busy.has(work.id)) return;

    this.flag(work.id, true);
    this.fail(work.id, undefined);

    this.calls.run(
      remote,
      Effect.flatMap(WorkService.Service, run).pipe(
        Effect.match({
          onSuccess: (changed) => this.take(changed),
          onFailure: (error) =>
            Match.value(error).pipe(
              Match.tagsExhaustive({
                StageNotAllowed: (refused) =>
                  this.fail(
                    work.id,
                    `${refused.stage} isn't a stage this work can move to. It has: ${refused.stages.length === 0 ? "none" : refused.stages.join(", ")}.`,
                  ),
                WorkNotFound: () =>
                  this.fail(work.id, "The server no longer has this work."),
                GoalNotFound: () =>
                  this.fail(work.id, "That goal no longer exists."),
              }),
            ),
        }),
        Effect.catchCause(() =>
          Effect.sync(() =>
            this.fail(work.id, "The server didn't answer. Try again."),
          ),
        ),
        Effect.ensuring(Effect.sync(() => this.flag(work.id, false))),
      ),
    );
  }

  private patch(work: Work, patch: WorkPatch) {
    this.change(work, (service) => service.update({ work: work.id, patch }));
  }

  /** Saves the title and body, then drops the draft so the saved work shows, and later remote changes aren't masked. */
  private save(work: Work, patch: WorkPatch) {
    this.change(work, (service) =>
      service.update({ work: work.id, patch }).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            const next = new Map(this.drafts);

            next.delete(work.id);
            this.drafts = next;
          }),
        ),
      ),
    );
  }

  private advance(work: Work, to: Stage | undefined) {
    this.change(work, (service) =>
      service.advance(
        to === undefined ? { work: work.id } : { work: work.id, to },
      ),
    );
  }

  private link(work: Work) {
    const form = this.linking.get(work.id);

    if (form === undefined) return;

    const link = parseLink(form.kind, form.text);

    if (link === undefined) {
      this.fail(
        work.id,
        `That isn't a ${linkKinds.find((found) => found.id === form.kind)?.hint ?? "link"}.`,
      );

      return;
    }

    this.linking = new Map(this.linking).set(work.id, { ...form, text: "" });
    this.change(work, (service) => service.link({ work: work.id, link }));
  }

  private create(form: Creating) {
    const remote = this.remote.value;
    const coordinator = this.selected.value?.coordinator;

    if (remote === undefined || coordinator === undefined) return;

    this.createError = undefined;

    const base = {
      kind: form.kind,
      title: form.title.trim(),
      stages: form.stages,
      coordinator,
    };

    this.calls.run(
      remote,
      Effect.flatMap(WorkService.Service, (service) =>
        service.create(
          form.goal === undefined ? base : { ...base, goal: form.goal },
        ),
      ).pipe(
        Effect.match({
          onSuccess: (created) => {
            this.take(created);
            this.creating = undefined;
            this.expanded = created.id;
          },
          onFailure: (error) => {
            this.createError = Predicate.isTagged(error, "StageNotAllowed")
              ? `${error.stage} isn't allowed here: stages run research, spec, build, review, each once.`
              : "That goal no longer exists.";
            this.requestUpdate();
          },
        }),
        Effect.catchCause(() =>
          Effect.sync(() => {
            this.createError = "The server didn't answer. Try again.";
            this.requestUpdate();
          }),
        ),
      ),
    );
  }

  private toggle(id: WorkId) {
    this.expanded = this.expanded === id ? undefined : id;

    if (this.expanded === id) this.refreshClaims();
  }

  private draftOf(work: Work): Draft {
    return this.drafts.get(work.id) ?? { title: work.title, body: work.body };
  }

  private setDraft(work: Work, part: Partial<Draft>) {
    this.drafts = new Map(this.drafts).set(work.id, {
      ...this.draftOf(work),
      ...part,
    });
  }

  private card(work: Work, target: WorkId | undefined) {
    const open = this.expanded === work.id;

    return html`<li
      class="work"
      data-work=${work.id}
      data-kind=${work.kind}
      data-state=${work.state}
      ?data-stale=${work.stale}
      ?data-target=${work.id === target}
    >
      <div class="head">
        <h5 class="grow">${work.title}</h5>
        <span class="row">
          <gw-chip size="small">${work.kind}</gw-chip>
          <gw-chip
            size="small"
            tone=${work.state === "todo" ? "important" : "neutral"}
            data-state-chip
            >${stateLabel[work.state]}</gw-chip
          >
          ${
            work.stale
              ? html`<gw-chip size="small" tone="warning" data-stale-chip
                  >Go back to it</gw-chip
                >`
              : nothing
          }
          <span class="muted">${this.nameOf(work.coordinator)}</span>
        </span>
        <span class="row" data-stages>
          ${work.stages.map(
            (stage) =>
              html`<gw-chip
                size="small"
                tone=${work.stage === stage ? "accent" : "neutral"}
                data-stage=${stage}
                ?data-current=${work.stage === stage}
                >${stage}</gw-chip
              >`,
          )}
        </span>
      </div>
      <gw-expansion
        heading="Details"
        data-toggle
        ?open=${open}
        @toggle=${(event: Event) => {
          // Its toggle event bubbles out to the sheet, which reads it as its own and closes
          event.stopPropagation();

          if (
            event.currentTarget instanceof GwExpansion &&
            event.currentTarget.open !== (this.expanded === work.id)
          )
            this.toggle(work.id);
        }}
      >
        ${open ? this.detail(work) : nothing}
      </gw-expansion>
    </li>`;
  }

  private detail(work: Work) {
    const draft = this.draftOf(work);
    const busy = this.busy.has(work.id);
    const error = this.errors.get(work.id);

    const form = this.linking.get(work.id) ?? {
      kind: "issue" as const,
      text: "",
    };

    const held = this.claims.filter((claim) => claim.work === work.id);
    const dirty = draft.title !== work.title || draft.body !== work.body;

    return html`<div class="detail" data-detail>
      <gw-input
        label="Title"
        data-field="title"
        .value=${draft.title}
        @input=${(event: Event) => this.setDraft(work, { title: valueOf(event) })}
      ></gw-input>
      <gw-input
        label="Body"
        multiline
        rows="3"
        data-field="body"
        .value=${draft.body}
        @input=${(event: Event) => this.setDraft(work, { body: valueOf(event) })}
      ></gw-input>
      <div class="row">
        <gw-button
          size="small"
          data-save
          ?disabled=${busy || !dirty || draft.title.trim() === ""}
          @click=${() =>
            this.save(work, { title: draft.title.trim(), body: draft.body })}
          >Save</gw-button
        >
        <gw-select
          size="small"
          label="State"
          data-field="state"
          .value=${work.state}
          .options=${options(states.map((state) => ({ value: state, label: stateLabel[state] })))}
          @change=${(event: Event) => {
            const state = states.find((found) => found === valueOf(event));

            if (state !== undefined && state !== work.state)
              this.patch(work, { state });
          }}
        ></gw-select>
        <gw-button
          size="small"
          appearance="outlined"
          data-advance
          ?disabled=${busy}
          @click=${() => this.advance(work, undefined)}
          >Advance</gw-button
        >
        <gw-select
          size="small"
          label="Move to stage"
          data-field="stage"
          .value=${work.stage ?? ""}
          .options=${options(allStages.map((stage) => ({ value: stage, label: stage })))}
          @change=${(event: Event) => {
            const stage = allStages.find((found) => found === valueOf(event));

            if (stage !== undefined && stage !== work.stage)
              this.advance(work, stage);
          }}
        ></gw-select>
      </div>
      ${
        error === undefined
          ? nothing
          : html`<gw-alert tone="danger" data-error>${error}</gw-alert>`
      }
      <p data-flow class="muted">
        Research ${work.flow.research};
        ${work.flow.agents === "one" ? "one agent" : "separate agents"};
        ${work.flow.review ? "with a review" : "no review"};
        ${work.flow.push === "push" ? "push" : "commit only"}
      </p>
      <ul class="links" data-links>
        ${work.links.map(
          (link) =>
            html`<li>
              <span>${linkText(link)}</span>
              <gw-button
                size="xs"
                appearance="outlined"
                variant="neutral"
                data-unlink
                ?disabled=${busy}
                @click=${() =>
                  this.change(work, (service) =>
                    service.unlink({ work: work.id, link }),
                  )}
                >Unlink</gw-button
              >
            </li>`,
        )}
      </ul>
      <div class="row">
        <gw-select
          size="small"
          label="Link a"
          data-field="link-kind"
          .value=${form.kind}
          .options=${options(linkKinds.map((found) => ({ value: found.id, label: found.label })))}
          @change=${(event: Event) => {
            const kind = linkKinds.find((found) => found.id === valueOf(event));

            if (kind !== undefined)
              this.linking = new Map(this.linking).set(work.id, {
                ...form,
                kind: kind.id,
              });
          }}
        ></gw-select>
        <gw-input
          class="grow"
          size="small"
          label="Link"
          data-field="link-text"
          placeholder=${linkKinds.find((found) => found.id === form.kind)?.hint ?? ""}
          .value=${form.text}
          @input=${(event: Event) =>
            (this.linking = new Map(this.linking).set(work.id, {
              ...form,
              text: valueOf(event),
            }))}
        ></gw-input>
        <gw-button
          size="small"
          data-link
          ?disabled=${busy || form.text.trim() === ""}
          @click=${() => this.link(work)}
          >Link</gw-button
        >
      </div>
      ${
        held.length === 0
          ? nothing
          : html`<ul class="links" data-claims>
              ${held.map(
                (claim) =>
                  html`<li data-claim>
                    Holds ${claim.repo}@${claim.branch} since
                    ${DateTime.formatIso(claim.since)}
                  </li>`,
              )}
            </ul>`
      }
      <div class="row">
        <gw-button
          size="small"
          appearance="outlined"
          variant="neutral"
          data-now
          @click=${() =>
            this.open.value?.open({ area: "live", params: { work: work.id } })}
          >Open in Now</gw-button
        >
      </div>
    </div>`;
  }

  private newWork() {
    const form = this.creating;

    if (form === undefined) return nothing;

    const set = (part: Partial<Creating>) => {
      this.creating = { ...form, ...part };
    };

    return html`<div class="card" data-create>
      <gw-input
        label="Title"
        data-field="new-title"
        .value=${form.title}
        @input=${(event: Event) => set({ title: valueOf(event) })}
      ></gw-input>
      <div class="row">
        <gw-select
          size="small"
          label="Kind"
          data-field="new-kind"
          .value=${form.kind}
          .options=${options(kinds.map((kind) => ({ value: kind, label: kind })))}
          @change=${(event: Event) => {
            const kind = kinds.find((found) => found === valueOf(event));

            if (kind !== undefined) set({ kind });
          }}
        ></gw-select>
        <gw-select
          size="small"
          label="Goal"
          data-field="new-goal"
          .value=${form.goal ?? everything}
          .options=${options([
            { value: everything, label: "No goal" },
            ...this.goals.map((goal) => ({
              value: goal.id,
              label: goal.title,
            })),
          ])}
          @change=${(event: Event) =>
            set({
              goal: this.goals.find((goal) => goal.id === valueOf(event))?.id,
            })}
        ></gw-select>
      </div>
      <div class="row">
        ${allStages.map(
          (stage) =>
            html`<gw-checkbox
              label=${stage}
              data-new-stage=${stage}
              ?checked=${form.stages.includes(stage)}
              @change=${(event: Event) =>
                set({
                  stages: allStages.filter((each) =>
                    each === stage
                      ? checkedOf(event)
                      : form.stages.includes(each),
                  ),
                })}
            ></gw-checkbox>`,
        )}
      </div>
      ${
        this.createError === undefined
          ? nothing
          : html`<gw-alert tone="danger" data-create-error
              >${this.createError}</gw-alert
            >`
      }
      <div class="row">
        <gw-button
          size="small"
          data-create-submit
          ?disabled=${form.title.trim() === ""}
          @click=${() => this.create(form)}
          >Create</gw-button
        >
        <gw-button
          size="small"
          appearance="outlined"
          variant="neutral"
          @click=${() => {
            this.creating = undefined;
          }}
          >Cancel</gw-button
        >
      </div>
    </div>`;
  }

  private treeView(tree: Tree, target: WorkId | undefined) {
    if (tree.projects.length === 0 && tree.loose.length === 0) return nothing;

    return html`<div class="stack" data-tree>
      ${tree.projects.map(
        (node) =>
          html`<section class="project" data-project=${node.project.id}>
            <h3>${node.project.title}</h3>
            ${node.goals.map(
              (item) =>
                html`<div class="goal" data-goal=${item.goal.id}>
                  <h4>${item.goal.title}</h4>
                  <ul class="stack">
                    ${repeat(
                      item.work,
                      (work) => work.id,
                      (work) => this.card(work, target),
                    )}
                  </ul>
                </div>`,
            )}
          </section>`,
      )}
      ${
        tree.loose.length === 0
          ? nothing
          : html`<section class="goal" data-loose>
              <h4>No goal</h4>
              <ul class="stack">
                ${repeat(
                  tree.loose,
                  (work) => work.id,
                  (work) => this.card(work, target),
                )}
              </ul>
            </section>`
      }
    </div>`;
  }

  private boardView(
    list: ReturnType<typeof columns>,
    target: WorkId | undefined,
  ) {
    return html`<div class="board" data-board>
      ${list.map(
        (column) =>
          html`<section class="column" data-column=${column.state}>
            <h3>
              ${stateLabel[column.state]}
              <gw-chip size="small">${column.work.length}</gw-chip>
            </h3>
            <ul class="stack">
              ${repeat(
                column.work,
                (work) => work.id,
                (work) => this.card(work, target),
              )}
            </ul>
          </section>`,
      )}
    </div>`;
  }

  protected override updated() {
    const target = this.open.value?.target;
    const wanted = target?.area === "work" ? target.params.work : undefined;

    if (wanted === undefined || this.scrolled === wanted) return;

    if (this.tree.byId.has(wanted) && this.expanded !== wanted) {
      this.expanded = wanted;
      this.refreshClaims();

      return;
    }

    const card = this.renderRoot.querySelector(`[data-work="${wanted}"]`);

    if (card instanceof HTMLElement) {
      this.scrolled = wanted;
      card.scrollIntoView({ block: "nearest" });
    }
  }

  override render() {
    const filter = this.filter();
    const model = this.model(filter);
    const target = this.open.value?.target;
    const asked = target?.area === "work" ? target.params.work : undefined;
    const total = everyWork(model.shown).length;

    return html`<div class="stack">
      <gw-control-bar data-bar label="Work filters">
        <gw-segmented
          slot="start"
          size="small"
          label="View"
          data-view
          .value=${this.mode}
          .options=${[
            { value: "tree", label: "Tree" },
            { value: "board", label: "Board" },
          ]}
          @change=${(event: Event) => {
            this.mode = valueOf(event) === "board" ? "board" : "tree";
          }}
        ></gw-segmented>
        <gw-select
          size="small"
          label="Coordinator"
          data-filter="coordinator"
          .value=${filter.coordinator ?? everything}
          .options=${options([
            { value: everything, label: "Every coordinator" },
            ...this.coordinators.map((found) => ({
              value: found.id,
              label: found.name,
            })),
          ])}
          @change=${(event: Event) => {
            const id = this.coordinators.find(
              (found) => found.id === valueOf(event),
            )?.id;

            this.pick = id ?? everything;
          }}
        ></gw-select>
        <gw-select
          size="small"
          label="State"
          data-filter="state"
          .value=${filter.state ?? everything}
          .options=${options([
            { value: everything, label: "Any state" },
            ...states.map((state) => ({
              value: state,
              label: stateLabel[state],
            })),
          ])}
          @change=${(event: Event) => {
            this.state = states.find((found) => found === valueOf(event));
          }}
        ></gw-select>
        <gw-select
          size="small"
          label="Kind"
          data-filter="kind"
          .value=${filter.kind ?? everything}
          .options=${options([
            { value: everything, label: "Any kind" },
            ...kinds.map((kind) => ({ value: kind, label: kind })),
          ])}
          @change=${(event: Event) => {
            this.kind = kinds.find((found) => found === valueOf(event));
          }}
        ></gw-select>
        <gw-select
          size="small"
          label="Repo"
          data-filter="repo"
          .value=${filter.repo ?? everything}
          .options=${options([
            { value: everything, label: "Any repo" },
            ...this.repos().map((repo) => ({ value: repo, label: repo })),
          ])}
          @change=${(event: Event) => {
            this.repo = this.repos().find((found) => found === valueOf(event));
          }}
        ></gw-select>
        <gw-chip slot="end" size="small" data-count
          >${total} ${total === 1 ? "item" : "items"}</gw-chip
        >
        <gw-button
          slot="end"
          size="small"
          data-new
          @click=${() => {
            this.createError = undefined;
            this.creating =
              this.creating === undefined ? emptyCreating : undefined;
          }}
          >New work</gw-button
        >
      </gw-control-bar>
      ${
        this.problem === undefined
          ? nothing
          : html`<gw-alert tone="warning" data-problem
              >${this.problem}</gw-alert
            >`
      }
      ${this.newWork()}
      ${
        total === 0 && !this.loaded
          ? html`<gw-skeleton-lines
              lines="5"
              aria-busy="true"
            ></gw-skeleton-lines>`
          : total === 0
            ? html`<gw-empty-state heading="No work here"
                >Nothing matches this view.</gw-empty-state
              >`
            : this.mode === "board"
              ? this.boardView(model.columns, asked)
              : this.treeView(model.shown, asked)
      }
    </div>`;
  }
}

if (customElements.get("upkeep-work") === undefined)
  customElements.define("upkeep-work", WorkSheet);
