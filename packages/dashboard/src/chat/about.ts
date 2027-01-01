/**
 * The chat header's About, `<upkeep-about>`: a button that opens a Groundwork
 * popover with what used to fill the right column's coordinator panel and the
 * left column's descriptions. For a coordinator: its description, its remit
 * as facts, the model its session runs on, its unread messages and its knowledge pages (each opens in the
 * wiki sheet). For an agent that's selected: its state and what it's doing,
 * role, machine, model, work and who owns it. The messages and the knowledge
 * are read when the popover opens, so a closed one asks the server nothing.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-facts.ts";
import "@timmo001/groundwork-ui/define/gw-nav-list.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import type { Fact } from "@timmo001/groundwork-ui/gw-facts.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import type { Coordinator, Message } from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import type { CoordinatorId } from "@upkeep/api/ids";
import { waitsForRoom, type Session } from "@upkeep/api/sessions/Schema";
import { movedText } from "@upkeep/api/sessions/moved";
import { wishedText } from "@upkeep/api/sessions/placed";
import type { Work } from "@upkeep/api/work/Schema";
import type { BriefPages } from "@upkeep/api/wiki/Schema";
import * as Wiki from "@upkeep/api/wiki/Service";
import { ContextConsumer } from "@lit/context";
import { Effect } from "effect";
import { css, html, nothing } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { phInfo } from "../icons.ts";
import { modelOf, watchModels } from "../models/picked.ts";
import { Sheet } from "../search/sheet.ts";
import { heldContext } from "../shell/held.ts";
import { movingContext } from "../shell/moves.ts";
import { namesOf, savedFacts } from "../sessions/moves.ts";
import { answeringBy, stateWords, waitingFor } from "../sessions/nav.ts";
import { capitalised } from "../sessions/title.ts";

/** The remit's non-empty parts, as facts. */
export const remitFacts = (coordinator: Coordinator): ReadonlyArray<Fact> => {
  const { remit } = coordinator;

  const parts: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
    ["Repositories", remit.repos],
    ["Owners", remit.ownerGlobs],
    ["Paths", remit.paths.map((each) => `${each.repo}: ${each.path}`)],
    ["Machines", remit.machines],
    ["Topics", remit.topics],
  ];

  return parts.flatMap(([label, values]) =>
    values.length > 0 ? [{ label, value: values.join(", ") }] : [],
  );
};

export class About extends Sheet {
  static override readonly properties = {
    coordinator: { attribute: false },
    session: { attribute: false },
    work: { attribute: false },
    own: { attribute: false },
    inMenu: { type: Boolean, reflect: true },
    messages: { state: true },
    brief: { state: true },
  };

  static override readonly styles = css`
    :host {
      display: inline-flex;
    }

    .body {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-3);
      min-width: min(22rem, 80vw);
      width: 24rem;
      max-width: 80vw;
      max-height: 60dvh;
      overflow: auto;
      font-size: var(--gw-font-size-s);
      /* Drawn in the header, whose text doesn't wrap */
      white-space: normal;
    }

    p {
      margin: 0;
    }

    h4 {
      margin: 0;
      color: var(--gw-color-text-secondary);
      font-size: var(--gw-font-size-xs);
      letter-spacing: 0.06em;
      text-transform: uppercase;
    }
  `;

  declare coordinator: Coordinator | undefined;
  declare session: Session | undefined;
  declare work: Work | undefined;
  /** The coordinator's own session, once it has one, for the model it runs on. */
  declare own: Session | undefined;
  /** Whether About is an item of the chat's menu, so its own button isn't drawn. */
  declare inMenu: boolean;
  declare private messages: ReadonlyArray<Message>;
  declare private brief: BriefPages | undefined;

  private readonly panel = createRef<GwPopover>();

  private readonly moving = new ContextConsumer(this, {
    context: movingContext,
    subscribe: true,
  });

  private readonly held = new ContextConsumer(this, {
    context: heldContext,
    subscribe: true,
  });
  constructor() {
    super();
    this.messages = [];
    this.inMenu = false;
    this.brief = undefined;
  }

  protected override opened() {}

  private unwatch: (() => void) | undefined;

  override connectedCallback() {
    super.connectedCallback();
    this.unwatch = watchModels(() => this.requestUpdate());
  }

  private load(coordinator: CoordinatorId) {
    const remote = this.remote.value;

    if (remote === undefined) return;

    this.calls.stop();
    this.calls.run(
      remote,
      Effect.gen({ self: this }, function* () {
        const coordinators = yield* Coordinators.Service;
        const wiki = yield* Wiki.Service;

        const [messages, brief] = yield* Effect.all([
          coordinators.messages({ coordinator, unreadOnly: true }),
          wiki.brief({ coordinator }),
        ]);

        this.messages = messages;
        this.brief = brief;
      }).pipe(Effect.ignore),
    );
  }

  private readonly show = (event: Event) =>
    this.showAt(
      event.currentTarget instanceof Element ? event.currentTarget : undefined,
    );

  /** Redraws each minute while it's open, so how long ago things were moves on. */
  private ticking: ReturnType<typeof setInterval> | undefined;

  private stopTicking() {
    clearInterval(this.ticking);
    this.ticking = undefined;
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.unwatch?.();
    this.stopTicking();
  }

  /** Opens the popover at an element: the About button, or the chat menu's button where About is one of its items. */
  showAt(anchor: Element | undefined) {
    this.panel.value?.toggle(anchor);
    this.stopTicking();

    if (this.panel.value?.open === true) {
      this.requestUpdate();
      this.ticking = setInterval(() => this.requestUpdate(), 60_000);
    }

    if (this.session === undefined && this.coordinator !== undefined)
      this.load(this.coordinator.id);
  }

  /** Its machine's name, and why it isn't on the one it asked for. */
  private machineText({ machine, wished }: Session) {
    const names = namesOf(this.moving.value?.machines ?? []);
    const name = (id: string) => names.get(id) ?? id;

    return wished === undefined || wished.machine === machine
      ? name(machine)
      : wishedText(wished, machine, name);
  }

  private agentFacts(session: Session): ReadonlyArray<Fact> {
    const answerer =
      session.state === "waiting"
        ? answeringBy(this.held.value?.items ?? []).get(session.id)
        : undefined;

    return [
      {
        label: "State",
        value:
          answerer !== undefined
            ? waitingFor(
                this.coordinator?.id === answerer
                  ? this.coordinator.name
                  : answerer,
              )
            : session.state === "idle" && session.stopped !== undefined
              ? `stopped with an error: ${session.stopped.message}`
              : session.queued === true && !waitsForRoom(session)
                ? stateWords(session)
                : session.until === undefined
                  ? session.state
                  : `${session.state}: ${session.until}`,
      },
      { label: "Doing", value: session.why },
      { label: "Role", value: session.role },
      ...(session.queued === true
        ? []
        : [{ label: "Machine", value: this.machineText(session) }]),
      { label: "Model", value: modelOf(session) },
      ...(session.moved === undefined
        ? []
        : [{ label: "Moved", value: movedText(session.moved) }]),
      ...savedFacts(
        session,
        this.moving.value?.keeper,
        namesOf(this.moving.value?.machines ?? []),
        Date.now(),
      ),
      ...(this.work === undefined
        ? []
        : [{ label: "Work", value: this.work.title }]),
      {
        label: "Owner",
        value: this.coordinator?.name ?? session.owner.coordinator,
      },
    ];
  }

  private body() {
    const { coordinator, session } = this;

    if (session !== undefined)
      return html`<div class="body" data-about="agent">
        <gw-facts .items=${this.agentFacts(session)}></gw-facts>
      </div>`;

    if (coordinator === undefined) return nothing;

    const facts = remitFacts(coordinator);

    return html`<div class="body" data-about="coordinator">
      ${coordinator.description === "" ? nothing : html`<p data-description>${coordinator.description}</p>`}
      <gw-facts
        .items=${[
          ...facts,
          ...(this.own === undefined
            ? []
            : [{ label: "Model", value: modelOf(this.own) }]),
          {
            label: "Messages",
            value:
              this.messages.length === 0
                ? "Nothing unread"
                : `${this.messages.length} unread`,
          },
        ]}
      ></gw-facts>
      ${
        this.brief === undefined || this.brief.pages.length === 0
          ? nothing
          : html`<h4>Knowledge</h4>
              <gw-nav-list
                label="Knowledge"
                .items=${this.brief.pages.map((page) => ({
                  label: page.title,
                  value: page.path,
                }))}
                @pick=${(event: CustomEvent<{ value: string }>) => {
                  const page = this.brief?.pages.find(
                    (each) => each.path === event.detail.value,
                  );

                  if (page === undefined) return;

                  this.panel.value?.close();
                  this.open.value?.open({
                    area: "wiki",
                    params: { path: page.path },
                  });
                }}
              ></gw-nav-list>`
      }
    </div>`;
  }

  override render() {
    const { coordinator, session } = this;

    const name =
      session === undefined
        ? (coordinator?.name ?? "")
        : capitalised(session.title);

    return html`${
        this.inMenu
          ? nothing
          : html`<gw-button
              size="small"
              appearance="plain"
              variant="neutral"
              label="About"
              icon=${phInfo}
              data-about-button
              @click=${this.show}
              >About</gw-button
            >`
      }
      <gw-popover
        heading=${`About ${name}`}
        live
        fit
        ${ref(this.panel)}
        @close=${() => this.stopTicking()}
      >
        ${this.body()}
      </gw-popover>`;
  }
}

customElements.define("upkeep-about", About);
