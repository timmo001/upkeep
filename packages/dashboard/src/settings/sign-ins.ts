/**
 * `<upkeep-sign-ins>`, in Settings: which sign-ins can approve a pull request
 * opened in the user's name, making another one count from one that does, and
 * the one-time choice of older ones. It reads for itself, so it's right after
 * a change made anywhere.
 */
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import type { AccessToken, Whoami } from "@upkeep/api/infra/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import { DateTime, Effect, Schedule } from "effect";
import { css, html, nothing } from "lit";
import { checkedOf, Sheet } from "../search/sheet.ts";
import type { Remote } from "../shell/remote.ts";

const when = (at: DateTime.Utc) =>
  new Date(DateTime.toEpochMillis(at)).toLocaleString([], {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

export class SignIns extends Sheet {
  static override readonly properties = {
    tokens: { state: true },
    me: { state: true },
    picked: { state: true },
    asking: { state: true },
    busy: { state: true },
    failure: { state: true },
  };

  static override readonly styles = css`
    :host {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-2);
      min-width: 0;
      overflow-wrap: anywhere;
    }
    h3,
    p {
      margin: 0;
    }
    ul {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-2);
    }
    li {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--gw-space-2);
    }
    .muted {
      color: var(--gw-color-text-secondary);
      font-size: var(--gw-font-size-s);
    }
    .failed {
      color: var(--gw-color-danger);
    }
  `;

  declare private tokens: ReadonlyArray<AccessToken> | undefined;
  declare private me: Whoami | undefined;
  declare private picked: ReadonlySet<string>;
  /** The choice is being confirmed, as it's only asked once. */
  declare private asking: boolean;
  declare private busy: boolean;
  declare private failure: string | undefined;

  constructor() {
    super();
    this.picked = new Set();
    this.asking = false;
    this.busy = false;
  }

  protected override opened(remote: Remote) {
    this.calls.run(
      remote,
      this.load().pipe(Effect.ignore, Effect.repeat(Schedule.spaced("10 seconds"))),
    );
  }

  private load() {
    return Effect.gen({ self: this }, function* () {
      const infra = yield* Infra.Service;

      this.tokens = yield* infra.tokens();
      this.me = yield* infra.whoami();
    });
  }

  private change(effect: Effect.Effect<unknown, unknown, Infra.Service>) {
    const remote = this.remote.value;

    if (remote === undefined || this.busy) return;

    this.busy = true;
    this.failure = undefined;
    this.calls.run(
      remote,
      effect.pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            this.picked = new Set();
            this.asking = false;
          }),
        ),
        Effect.andThen(this.load()),
        Effect.catch((error) =>
          Effect.sync(() => {
            this.failure =
              typeof error === "object" &&
              error !== null &&
              "message" in error &&
              typeof error.message === "string"
                ? error.message
                : "It didn't go through. Try again.";
          }),
        ),
        Effect.ensuring(Effect.sync(() => (this.busy = false))),
      ),
    );
  }

  private row(token: AccessToken, choosing: boolean) {
    const me = this.me;

    return html`<li data-sign-in=${token.id}>
      ${
        choosing
          ? html`<gw-checkbox
              ?checked=${this.picked.has(token.id)}
              @change=${(event: Event) => {
                const picked = new Set(this.picked);

                if (checkedOf(event)) picked.add(token.id);
                else picked.delete(token.id);

                this.picked = picked;
                this.asking = false;
              }}
              ><strong>${token.name}</strong></gw-checkbox
            >`
          : html`<strong>${token.name}</strong>`
      }
      ${token.id === me?.token ? html`<span class="muted">This one</span>` : nothing}
      <gw-chip size="small">${token.approves === true ? "Counts" : "Doesn't count"}</gw-chip>
      <span class="muted"
        >Made ${when(token.createdAt)},
        ${token.lastUsed === undefined ? "never used" : `last used ${when(token.lastUsed)}`}</span
      >
      ${
        !choosing && token.approves !== true && me?.approves === true
          ? html`<gw-button
              size="xs"
              appearance="outlined"
              variant="neutral"
              data-count
              ?disabled=${this.busy}
              @click=${() =>
                this.change(
                  Effect.flatMap(Infra.Service, (infra) => infra.countToken({ id: token.id })),
                )}
              >Make this one count</gw-button
            >`
          : nothing
      }
    </li>`;
  }

  override render() {
    const tokens = this.tokens?.filter((token) => token.scope === "dashboard");

    if (tokens === undefined) return nothing;

    const claims = this.me?.claims === true;
    const older = tokens.filter((token) => token.approves === undefined);
    const choices = !claims
      ? []
      : older.length > 0
        ? older
        : tokens.filter((token) => token.approves !== true);
    const rest = tokens.filter((token) => !choices.includes(token));
    const names = choices.filter((token) => this.picked.has(token.id)).map((token) => token.name);
    const [first, ...others] = choices
      .filter((token) => this.picked.has(token.id))
      .map((token) => token.id);

    return html`<h3>Sign-ins that can approve pull requests</h3>
      <p class="muted">
        Upkeep opens a pull request in your name only when you approve it from a sign-in you made.
        One an agent could have made doesn't count. This makes a faked approval harder, not
        impossible.
      </p>
      ${
        choices.length === 0
          ? nothing
          : html`<gw-alert tone="warning" data-claim>
                Which of these did you make yourself? Tick only those. You're asked this once, and
                the ones you don't tick stay as they are.
              </gw-alert>
              <ul>
                ${choices.map((token) => this.row(token, true))}
              </ul>
              ${
                this.asking
                  ? html`<p role="status">
                      These will count: ${names.join(", ")}. This can't be asked again.
                    </p>`
                  : nothing
              }
              <div>
                <gw-button
                  appearance="accent"
                  variant="brand"
                  data-claim-picked
                  ?disabled=${first === undefined || this.busy}
                  @click=${() => {
                    if (!this.asking) this.asking = true;
                    else if (first !== undefined)
                      this.change(
                        Effect.flatMap(Infra.Service, (infra) =>
                          infra.claimTokens({ ids: [first, ...others] }),
                        ),
                      );
                  }}
                  >${this.asking ? "Yes, these are mine" : "These are mine"}</gw-button
                >
              </div>`
      }
      ${
        this.failure === undefined
          ? nothing
          : html`<p class="failed" role="alert">${this.failure}</p>`
      }
      <ul>
        ${rest.map((token) => this.row(token, false))}
      </ul>`;
  }
}

if (customElements.get("upkeep-sign-ins") === undefined)
  customElements.define("upkeep-sign-ins", SignIns);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-sign-ins": SignIns;
  }
}
