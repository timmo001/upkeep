/**
 * The composer's model button, `<upkeep-session-model>`: the model, and
 * variant, the session a message goes to runs on, with the shared picker to
 * switch it. The models are the session's machine's OpenCode's, read through
 * the server when the session is shown and again when the picker opens (what
 * was read last shows meanwhile); a machine whose worker can't list them says
 * so in the popover. A pick is shown at once, goes to OpenCode through the
 * server, which saves it as the session's profile, so About and the peek show
 * it, and applies from the session's next message; one that fails is undone
 * and said in a toast.
 */
import { ContextConsumer } from "@lit/context";
import type { ModelInfo, Session } from "@upkeep/api/sessions/Schema";
import * as SessionsService from "@upkeep/api/sessions/Service";
import { unauthorized } from "@upkeep/api/remote";
import { toast } from "@timmo001/groundwork-ui/gw-toast.ts";
import { Effect, Option } from "effect";
import { html, LitElement, nothing, type PropertyValues } from "lit";
import { loadModels } from "../models/load.ts";
import { labelOf, parseProfile } from "../models/pick.ts";
import "../models/picker.ts";
import type { ModelPick } from "../models/picker.ts";
import { remoteContext } from "../shell/contexts.ts";

/** What was read last for each machine, to show while it's read again. */
const known = new Map<string, ReadonlyArray<ModelInfo>>();

export class SessionModel extends LitElement {
  static override readonly properties = {
    session: { attribute: false },
    models: { state: true },
    problem: { state: true },
    loading: { state: true },
    pending: { state: true },
  };

  /** The session a message goes to, or none while there isn't one. */
  declare session: Session | undefined;
  declare private models: ReadonlyArray<ModelInfo> | undefined;
  declare private problem: string | undefined;
  declare private loading: boolean;
  /** The pick on its way to the server, shown until the session says it. */
  declare private pending: string | undefined;

  private readonly remote = new ContextConsumer(this, {
    context: remoteContext,
    subscribe: true,
  });

  private read = 0;

  constructor() {
    super();
    this.session = undefined;
    this.models = undefined;
    this.problem = undefined;
    this.loading = false;
    this.pending = undefined;
  }

  private load() {
    const remote = this.remote.value;
    const session = this.session;

    if (remote === undefined || session === undefined) return;

    const mine = ++this.read;
    const machine = session.machine;

    this.models = known.get(machine) ?? this.models;
    this.loading = true;

    void loadModels(remote, { session: session.id }).then((loaded) => {
      if (mine !== this.read) return;

      this.loading = false;

      if ("models" in loaded) {
        known.set(machine, loaded.models);
        this.models = loaded.models;
        this.problem = undefined;
      } else {
        this.problem = loaded.problem;
      }
    });
  }

  override willUpdate(changed: PropertyValues<this>) {
    if (!changed.has("session")) return;

    const before = changed.get("session");
    const session = this.session;

    if (before?.id !== session?.id || before?.machine !== session?.machine) {
      this.pending = undefined;
      this.models = undefined;
      this.problem = undefined;
      this.load();
    } else if (this.pending !== undefined && session?.profile === this.pending)
      this.pending = undefined;
  }

  private readonly onPick = (event: CustomEvent<ModelPick>) => {
    event.stopPropagation();

    const remote = this.remote.value;
    const session = this.session;
    const model = parseProfile(event.detail.value);

    if (remote === undefined || session === undefined || model === undefined)
      return;

    const value = event.detail.value;
    const label = labelOf(value, this.models, value);

    this.pending = value;

    void remote
      .runPromise(
        SessionsService.Service.use((sessions) =>
          sessions.setModel({ session: session.id, model }),
        ).pipe(
          Effect.as(undefined),
          Effect.catchTags({
            WorkerOutdated: (outdated) => Effect.succeed(outdated.message),
            SessionNotFound: () => Effect.succeed("the session is gone"),
            SessionEnded: () => Effect.succeed("the session has ended"),
            NoRunner: () => Effect.succeed("its machine isn't connected"),
          }),
          Effect.catchCause((cause) =>
            Effect.succeed(
              Option.isSome(unauthorized(cause))
                ? "the server refused this page"
                : "the server didn't answer",
            ),
          ),
        ),
      )
      .then((reason) => {
        // The chip already says the new model, so only a failure needs saying
        if (reason === undefined) return;

        if (this.pending === value) this.pending = undefined;

        toast(`Couldn't switch to ${label}: ${reason}`, {
          tone: "danger",
          key: "model",
        });
      });
  };

  override render() {
    const { session } = this;

    if (session === undefined) return nothing;

    return html`<upkeep-model-picker
      label="Model"
      empty="Model"
      .value=${this.pending ?? session.profile}
      .models=${this.models}
      .problem=${this.problem}
      ?loading=${this.loading}
      @model-open=${() => this.load()}
      @model-pick=${this.onPick}
    ></upkeep-model-picker>`;
  }
}

customElements.define("upkeep-session-model", SessionModel);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-session-model": SessionModel;
  }
}
