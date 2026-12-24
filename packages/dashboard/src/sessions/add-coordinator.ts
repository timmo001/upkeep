/**
 * Add coordinator, from the Agents menu, in Groundwork's dialog: a name, what
 * it looks after, its repositories and topics. The id comes from the name. The
 * rest of a remit keeps its defaults. `ask` resolves with the new coordinator,
 * or undefined when it was left.
 */
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-dialog.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import { GwDialog } from "@timmo001/groundwork-ui/gw-dialog.ts";
import type { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import type {
  Coordinator,
  NewCoordinator,
} from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import { Effect, Option, Schema } from "effect";
import { css, html, LitElement, nothing } from "lit";
import { createRef, ref } from "lit/directives/ref.js";

/** Added, or why not and the field that says so. */
export type Added =
  | { readonly coordinator: Coordinator }
  | { readonly field: "name" | "repos" | "form"; readonly error: string };

const decodeId = Schema.decodeUnknownOption(CoordinatorId);
const isRepo = Schema.is(RepoSlug);

export const idOf = (name: string) =>
  decodeId(
    name
      .normalize("NFKD")
      .replaceAll(/\p{Mark}/gu, "")
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-|-$/g, ""),
  );

const listed = (text: string, between: RegExp) => [
  ...new Set(
    text
      .split(between)
      .map((each) => each.trim())
      .filter((each) => each !== ""),
  ),
];

const sameList = (one: ReadonlyArray<string>, other: ReadonlyArray<string>) =>
  one.join("\n") === other.join("\n");

/**
 * Creates it once. A press whose answer was lost and is tried again finds the
 * coordinator it made, which is that press's success rather than a taken id.
 */
export const addCoordinator = (
  input: NewCoordinator,
  nameOf: (coordinator: CoordinatorId) => string,
) =>
  Effect.gen(function* () {
    const coordinators = yield* Coordinators.Service;

    return yield* coordinators.create(input).pipe(
      Effect.map((coordinator): Added => ({ coordinator })),
      Effect.catchTags({
        RemitClash: (clash) =>
          Effect.succeed<Added>({
            field: "repos",
            error: `${clash.entry} already belongs to ${nameOf(clash.other)}`,
          }),
        CoordinatorExists: () =>
          coordinators
            .get({ coordinator: input.id })
            .pipe(
              Effect.map((found): Added =>
                found.state === "active" &&
                found.name === input.name &&
                found.description === input.description &&
                sameList(found.remit.repos, input.remit.repos) &&
                sameList(found.remit.topics, input.remit.topics)
                  ? { coordinator: found }
                  : { field: "name", error: `The id ${input.id} is taken` },
              ),
            ),
      }),
    );
  }).pipe(
    Effect.catchCause(() =>
      Effect.succeed<Added>({
        field: "form",
        error: "Couldn't add it. Check the connection, then press Add again.",
      }),
    ),
  );

export class AddCoordinatorDialog extends LitElement {
  static override readonly styles = css`
    .fields {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-3, 0.75rem);
    }
  `;

  static override readonly properties = {
    name: { state: true },
    what: { state: true },
    repos: { state: true },
    topics: { state: true },
    known: { state: true },
    adding: { state: true },
    checked: { state: true },
    failed: { state: true },
  };

  // A state property can't be `title` or another of the element's own
  declare private name: string;
  declare private what: string;
  declare private repos: string;
  declare private topics: string;
  declare private known: ReadonlyArray<Coordinator>;
  declare private adding: boolean;
  declare private checked: boolean;
  declare private failed: Extract<Added, { error: string }> | undefined;

  private readonly dialog = createRef<GwDialog>();
  private readonly field = createRef<GwInput>();
  private add: ((input: NewCoordinator) => Promise<Added>) | undefined;
  private answer: ((added: Coordinator | undefined) => void) | undefined;

  constructor() {
    super();
    this.known = [];
    this.clear();
  }

  private clear() {
    this.name = "";
    this.what = "";
    this.repos = "";
    this.topics = "";
    this.adding = false;
    this.checked = false;
    this.failed = undefined;
  }

  /** Opens the dialog empty; resolves with the coordinator added. */
  async ask(
    known: ReadonlyArray<Coordinator>,
    add: (input: NewCoordinator) => Promise<Added>,
  ) {
    this.answer?.(undefined);
    this.clear();
    this.known = known;
    this.add = add;
    await this.updateComplete;

    return new Promise<Coordinator | undefined>((resolve) => {
      this.answer = resolve;
      this.dialog.value?.show();
      void this.dialog.value?.updateComplete.then(async () => {
        await this.field.value?.updateComplete;
        this.field.value?.focus();
      });
    });
  }

  /** The id the name makes, and why it can't be used. */
  private identity() {
    const id = Option.getOrUndefined(idOf(this.name));
    const taken = this.known.find((each) => each.id === id);

    // Its own, once the press that made it has reached the list
    if (this.adding || taken === undefined)
      return {
        id,
        problem:
          id === undefined && this.name.trim() !== ""
            ? "Use letters or numbers, so it can have an id"
            : undefined,
      };

    return {
      id,
      problem:
        taken.state === "retired"
          ? `The id ${id} is taken by a retired coordinator`
          : `The id ${id} is taken`,
    };
  }

  private badRepos() {
    return listed(this.repos, /[\s,]+/).filter((each) => !isRepo(each));
  }

  private readonly submit = async () => {
    const { id, problem } = this.identity();
    const description = this.what.trim();

    if (this.adding || id === undefined || problem !== undefined) return;

    if (description === "" || this.add === undefined) return;

    this.checked = true;

    if (this.badRepos().length > 0) return;

    this.adding = true;
    this.failed = undefined;

    const added = await this.add({
      id,
      name: this.name.trim(),
      description,
      remit: {
        repos: listed(this.repos, /[\s,]+/).filter(isRepo),
        ownerGlobs: [],
        paths: [],
        machines: [],
        topics: listed(this.topics, /[,\n]/),
      },
    });

    this.adding = false;

    if (!("coordinator" in added)) {
      this.failed = added;

      return;
    }

    const answer = this.answer;

    this.answer = undefined;
    this.dialog.value?.close("added");
    answer?.(added.coordinator);
  };

  private readonly onClose = (event: Event) => {
    // Its close is its own, not the column's around it
    event.stopPropagation();

    this.answer?.(undefined);
    this.answer = undefined;
  };

  private readonly onInput = (event: Event) => {
    const field = event.currentTarget;

    if (!(field instanceof HTMLElement) || !("value" in field)) return;

    const value = String(field.value);

    switch (field.dataset["field"]) {
      case "name":
        this.name = value;

        if (this.failed?.field === "name") this.failed = undefined;

        break;
      case "what":
        this.what = value;
        break;
      case "repos":
        this.repos = value;

        if (this.failed?.field === "repos") this.failed = undefined;

        break;
      default:
        this.topics = value;
    }
  };

  /** Enter adds from a one-line field; in the description it starts a line. */
  private readonly onKeydown = (event: KeyboardEvent) => {
    if (event.key !== "Enter" || event.isComposing) return;

    event.preventDefault();
    event.stopPropagation();
    void this.submit();
  };

  private errorOf(field: "name" | "repos") {
    return this.failed?.field === field ? this.failed.error : "";
  }

  override render() {
    const { id, problem } = this.identity();
    const bad = this.checked ? this.badRepos() : [];

    return html`<gw-dialog
      heading="Add coordinator"
      ${ref(this.dialog)}
      @close=${this.onClose}
    >
      <div class="fields">
        <gw-input
          label="Name"
          required
          autocomplete="off"
          data-field="name"
          hint=${id === undefined ? "Its id comes from the name" : `Id: ${id}`}
          error=${problem ?? this.errorOf("name")}
          .value=${this.name}
          ${ref(this.field)}
          @input=${this.onInput}
          @keydown=${this.onKeydown}
        ></gw-input>
        <gw-input
          label="What it looks after"
          required
          multiline
          data-field="what"
          .value=${this.what}
          @input=${this.onInput}
        ></gw-input>
        <gw-input
          label="Repositories"
          optional
          autocomplete="off"
          data-field="repos"
          hint="owner/name, with commas or spaces between"
          error=${
            bad.length > 0
              ? `Not owner/name: ${bad.join(", ")}`
              : this.errorOf("repos")
          }
          .value=${this.repos}
          @input=${this.onInput}
          @change=${() => {
            this.checked = true;
          }}
          @keydown=${this.onKeydown}
        ></gw-input>
        <gw-input
          label="Topics"
          optional
          autocomplete="off"
          data-field="topics"
          hint="What work is routed to it by, with commas between"
          .value=${this.topics}
          @input=${this.onInput}
          @keydown=${this.onKeydown}
        ></gw-input>
        ${
          this.failed?.field === "form"
            ? html`<gw-alert tone="danger">${this.failed.error}</gw-alert>`
            : nothing
        }
      </div>
      <gw-button slot="actions" appearance="plain" variant="neutral" value=""
        >Cancel</gw-button
      >
      <gw-button
        slot="actions"
        data-add-coordinator
        ?loading=${this.adding}
        ?disabled=${
          id === undefined || problem !== undefined || this.what.trim() === ""
        }
        @click=${this.submit}
        >Add</gw-button
      >
    </gw-dialog>`;
  }
}

customElements.define("upkeep-add-coordinator-dialog", AddCoordinatorDialog);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-add-coordinator-dialog": AddCoordinatorDialog;
  }
}
