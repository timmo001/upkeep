/**
 * The composer's model button, `<upkeep-session-model>`: the model, and
 * variant, the session a message goes to runs on, with the shared picker to
 * switch it. The session menu's Switch model opens the same one with `menu`
 * set, which has no button of its own. The models are the session's machine's
 * OpenCode's, read through the server when the session is shown and again when
 * the picker opens (what was read last shows meanwhile); a machine whose
 * worker can't list them says so in the popover. A pick goes through
 * `models/switch.ts`: a session in a turn is on it from its next step, and an
 * idle one the next time it runs.
 */
import { ContextConsumer } from "@lit/context";
import type { ModelInfo, Session } from "@upkeep/api/sessions/Schema";
import { html, LitElement, nothing, type PropertyValues } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { loadModels } from "../models/load.ts";
import "../models/picker.ts";
import type { ModelPick, ModelPicker } from "../models/picker.ts";
import { knownModels, rememberModels, switchModel } from "../models/switch.ts";
import { modelOf, settleModel, watchModels } from "../models/picked.ts";
import { inTurn } from "../sessions/menu.ts";
import { remoteContext } from "../shell/contexts.ts";

export class SessionModel extends LitElement {
  static override readonly properties = {
    session: { attribute: false },
    menu: { type: Boolean },
    models: { state: true },
    problem: { state: true },
    loading: { state: true },
  };

  /** The session a message goes to, or none while there isn't one. */
  declare session: Session | undefined;
  /** Opened from a session's menu through `open`, with no button of its own. */
  declare menu: boolean;
  declare private models: ReadonlyArray<ModelInfo> | undefined;
  declare private problem: string | undefined;
  declare private loading: boolean;

  private readonly remote = new ContextConsumer(this, {
    context: remoteContext,
    subscribe: true,
  });

  private readonly picker = createRef<ModelPicker>();
  private unwatch: (() => void) | undefined;
  private read = 0;

  constructor() {
    super();
    this.session = undefined;
    this.menu = false;
    this.models = undefined;
    this.problem = undefined;
    this.loading = false;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.unwatch = watchModels(() => this.requestUpdate());
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.unwatch?.();
  }

  /** Opens the picker for `session`, next to `anchor`, which gets the focus back. */
  async open(session: Session, anchor?: Element) {
    this.session = session;
    await this.updateComplete;
    this.picker.value?.open(anchor);
  }

  private load() {
    const remote = this.remote.value;
    const session = this.session;

    if (remote === undefined || session === undefined) return;

    const mine = ++this.read;
    const machine = session.machine;

    this.models = knownModels.get(machine) ?? this.models;
    this.loading = true;

    void loadModels(remote, { session: session.id }).then((loaded) => {
      if (mine !== this.read) return;

      this.loading = false;

      if ("models" in loaded) {
        rememberModels(machine, loaded.models);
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

    // The menu's copy is the server's answer, which the page may not have heard yet
    if (session !== undefined && !this.menu) settleModel(session);

    if (before?.id !== session?.id || before?.machine !== session?.machine) {
      this.models = undefined;
      this.problem = undefined;

      // In a menu the picker reads them as it opens
      if (!this.menu) this.load();
    }
  }

  private readonly onPick = (event: CustomEvent<ModelPick>) => {
    event.stopPropagation();

    const remote = this.remote.value;
    const session = this.session;

    if (remote === undefined || session === undefined) return;

    void switchModel(remote, session, event.detail.value).then((updated) => {
      // Nothing else updates the menu's copy, which a variant picked next reads
      if (this.menu && updated !== undefined && this.session?.id === updated.id)
        this.session = updated;
    });
  };

  override render() {
    const { session } = this;

    if (session === undefined) return nothing;

    return html`<upkeep-model-picker
      ${ref(this.picker)}
      appearance=${this.menu ? "menu" : "toolbar"}
      label=${this.menu ? "Switch model" : "Model"}
      empty="Model"
      .value=${modelOf(session)}
      .models=${this.models}
      .problem=${this.problem}
      .note=${inTurn(session.state) ? "It's in a turn: a new model applies from its next step." : undefined}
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
