/**
 * The unified Settings dialog, opened from the chat header's ⋮: Chat display settings,
 * Push notifications (both inside the Android app and in a browser/PWA), and
 * Phone & tokens (one-time phone pairing via `<gw-pairing>`, admin token list
 * and revocation, and the Android app's server address).
 */
import {
  pushState,
  subscribePush,
  unsubscribePush,
  type PushServiceOptions,
  type PushState,
} from "@timmo001/groundwork-pwa/view";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-dialog.ts";
import "@timmo001/groundwork-ui/define/gw-pairing.ts";
import "@timmo001/groundwork-ui/define/gw-range.ts";
import { GwDialog } from "@timmo001/groundwork-ui/gw-dialog.ts";
import {
  GwPairing,
  type PairingOffer,
} from "@timmo001/groundwork-ui/gw-pairing.ts";
import { Api, Domain } from "@upkeep/api";
import { Schema } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { css, html, LitElement, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import { AtomController, registry } from "./AtomController.ts";
import { androidApp, type AndroidApp } from "./android-app.ts";
import {
  chatSettings,
  changeChatSettings,
  followChatSettings,
} from "./chat-settings.ts";
import { pwa } from "./pwa.ts";
import {
  adminTokens,
  apiUrl,
  refreshAdminTokens,
  revokeAdminToken,
  token,
} from "./upkeep.ts";

const pushClientIdKey = "upkeep-push-client-id";

const getPushClientId = (): string => {
  const existing = localStorage.getItem(pushClientIdKey);

  if (existing !== null && existing !== "") return existing;

  const created = crypto.randomUUID();

  localStorage.setItem(pushClientIdKey, created);

  return created;
};

const browserClientName = (): string => {
  const platform = navigator.platform || "Browser";

  return `Upkeep (${platform})`;
};

/** Pass on a switch's new state. */
const toggled = (event: Event, then: (on: boolean) => void) => {
  if (event.target instanceof HTMLInputElement) then(event.target.checked);
};

/** Pass on a slider's new value. */
const slid = (event: Event, then: (value: number) => void) => {
  if (event.target instanceof HTMLInputElement)
    then(event.target.valueAsNumber);
};

const pushHint = (state: PushState): string => {
  switch (state) {
    case "subscribed":
      return "Notifications are turned on for this device.";

    case "default":
      return "Get alerts on this device when something needs you.";

    case "denied":
      return "Notifications are blocked. Allow them in your browser or system settings.";

    case "unsupported":
      return window.isSecureContext
        ? "This browser cannot receive push notifications."
        : "Push notifications require HTTPS.";
  }
};

const decodePairingCode = Schema.decodeUnknownPromise(Api.PairingCode);

const dateFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
});

const idleTokens = Atom.make(AsyncResult.initial<ReadonlyArray<Api.Token>>());

export class UpkeepChatSettings extends LitElement {
  static override styles = css`
    .sections {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-5);
    }

    .section {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-3);
    }

    .section + .section {
      padding-top: var(--gw-space-4);
      border-top: 1px solid var(--gw-border-subtle);
    }

    h3 {
      margin: 0;
      font-size: var(--gw-font-size-sm);
      font-weight: var(--gw-font-weight-semibold);
      color: var(--gw-fg-muted);
      letter-spacing: 0.02em;
    }

    .group {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-3);
    }

    .hint {
      margin: 0;
      font-size: var(--gw-font-size-sm);
      color: var(--gw-fg-muted);
    }

    .row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--gw-space-3);
    }

    .pairing-box {
      padding: var(--gw-space-3);
      border: 1px solid var(--gw-border-subtle);
      border-radius: var(--gw-radius-md);
      background: var(--gw-surface-subtle);
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-3);
      align-items: center;
    }

    .token-list {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-2);
      margin: 0;
      padding: 0;
      list-style: none;
    }

    .token-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--gw-space-3);
      padding: var(--gw-space-2) var(--gw-space-3);
      border: 1px solid var(--gw-border-subtle);
      border-radius: var(--gw-radius-sm);
    }

    .token-meta {
      display: flex;
      flex-direction: column;
      min-width: 0;
    }

    .token-name {
      font-family: var(--gw-font-mono);
      font-size: var(--gw-font-size-sm);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .token-date,
    .address-value {
      font-size: var(--gw-font-size-xs);
      color: var(--gw-fg-muted);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  `;

  readonly #settings = new AtomController(this, () => chatSettings);

  readonly #tokens = new AtomController(this, () =>
    this.#opened ? adminTokens : idleTokens,
  );

  readonly #revoking = new AtomController(this, () => revokeAdminToken);

  #dialog: GwDialog | undefined;

  #opened = false;

  #android: AndroidApp | undefined;

  #pushState: PushState = "default";

  #pushBusy = false;

  #pairingOpen = false;

  #pairingElement: GwPairing | undefined;

  #revokingName: string | null = null;

  /** Open the Settings dialog. */
  show() {
    this.#opened = true;
    followChatSettings();
    this.requestUpdate();
    this.#dialog?.show();
    registry.set(refreshAdminTokens, undefined);
    void this.#syncPushAndAndroid();
  }

  async #syncPushAndAndroid() {
    const app = await androidApp;

    this.#android = app;

    this.#pushState =
      app !== undefined
        ? await app.mobile.pushState().catch((): PushState => "unsupported")
        : await pushState(await pwa.worker).catch(
            (): PushState => "unsupported",
          );

    this.requestUpdate();
  }

  #browserPushOptions(): PushServiceOptions {
    const bearer = registry.get(token);

    return {
      service: new URL("./", apiUrl("")).href,
      client: {
        id: getPushClientId(),
        name: browserClientName(),
        platform: "web",
      },
      ...(bearer !== "" && {
        headers: { Authorization: `Bearer ${bearer}` },
      }),
    };
  }

  async #togglePush(on: boolean) {
    if (this.#pushBusy) return;

    this.#pushBusy = true;
    this.requestUpdate();

    try {
      const app = await androidApp;
      const clientId = getPushClientId();

      if (app !== undefined) {
        const options = app.pushOptions(clientId);

        if (on) {
          this.#pushState = await app.mobile.subscribePush(options);
        } else {
          await app.mobile.unsubscribePush(options);
          this.#pushState = await app.mobile.pushState();
        }
      } else {
        const worker = await pwa.worker;
        const options = this.#browserPushOptions();

        if (on) {
          this.#pushState = await subscribePush(worker, options);
        } else {
          await unsubscribePush(worker, options);
          this.#pushState = await pushState(worker);
        }
      }
    } catch {
      await this.#syncPushAndAndroid();
    } finally {
      this.#pushBusy = false;
      this.requestUpdate();
    }
  }

  readonly #makePairingCode = async (): Promise<PairingOffer> => {
    const bearer = registry.get(token);

    const response = await fetch(apiUrl("api/pairing/code"), {
      method: "POST",
      headers: {
        ...(bearer !== "" && { Authorization: `Bearer ${bearer}` }),
      },
    });

    if (!response.ok) {
      throw new Error(`Pairing code request failed (${response.status})`);
    }

    const made = await decodePairingCode(await response.json());

    return {
      code: made.code,
      link: made.link,
      expires: made.expires,
    };
  };

  #togglePairing() {
    this.#pairingOpen = !this.#pairingOpen;
    this.requestUpdate();

    if (!this.#pairingOpen) {
      registry.set(refreshAdminTokens, undefined);
    }
  }

  #revokeToken(name: string) {
    this.#revokingName = name;
    registry.set(revokeAdminToken, name);
    this.requestUpdate();
  }

  override render() {
    const settings = this.#settings.value;
    const tokensResult = this.#tokens.value;
    const revokingWaiting = AsyncResult.isWaiting(this.#revoking.value);

    if (!revokingWaiting && this.#revokingName !== null) {
      this.#revokingName = null;
    }

    const pushDisabled =
      this.#pushBusy ||
      this.#pushState === "unsupported" ||
      this.#pushState === "denied";

    // Every control saves as it changes, so closing never asks to discard and
    // a press on the backdrop always closes it
    return html`<gw-dialog
      heading="Settings"
      live
      ${ref((element) => {
        this.#dialog = element instanceof GwDialog ? element : undefined;
      })}
    >
      <div class="sections">
        <section class="section">
          <h3>Chat</h3>
          <div class="group">
            <gw-switch
              label="Open thinking while it streams"
              ?checked=${settings.openThinking}
              @change=${(event: Event) =>
                toggled(event, (openThinking) =>
                  changeChatSettings({ openThinking }),
                )}
            ></gw-switch>
            <gw-switch
              label="Open tools while they run"
              ?checked=${settings.openTools}
              @change=${(event: Event) =>
                toggled(event, (openTools) =>
                  changeChatSettings({ openTools }),
                )}
            ></gw-switch>
          </div>
          <div class="group">
            <gw-range
              label="Keep finished items open for"
              hint="How long thinking and tools stay open once done."
              unit="s"
              readout
              min="0"
              max=${Domain.maxChatHoldSeconds}
              step="1"
              .value=${settings.holdSeconds}
              @input=${(event: Event) =>
                slid(event, (holdSeconds) =>
                  changeChatSettings({ holdSeconds }),
                )}
            ></gw-range>
            <gw-range
              label="Close slowly over"
              hint="How long a finished item takes to fold away."
              unit="ms"
              readout
              min="0"
              max=${Domain.maxChatCloseMs}
              step="100"
              .value=${settings.closeMs}
              @input=${(event: Event) =>
                slid(event, (closeMs) => changeChatSettings({ closeMs }))}
            ></gw-range>
          </div>
        </section>

        <section class="section">
          <h3>Notifications</h3>
          <gw-switch
            label="Push notifications"
            ?checked=${this.#pushState === "subscribed"}
            ?disabled=${pushDisabled}
            @change=${(event: Event) =>
              toggled(event, (on) => void this.#togglePush(on))}
          ></gw-switch>
          <p class="hint">${pushHint(this.#pushState)}</p>
        </section>

        <section class="section">
          <div class="row">
            <h3>Phone &amp; tokens</h3>
            <gw-button
              size="small"
              appearance="outlined"
              variant="neutral"
              @click=${() => this.#togglePairing()}
              >${this.#pairingOpen ? "Hide pairing" : "Pair phone"}</gw-button
            >
          </div>

          ${
            this.#pairingOpen
              ? html`<div class="pairing-box">
                  <gw-pairing
                    instructions-label="Scan this with your phone, or enter the code in the Upkeep Android app."
                    ${ref((element) => {
                      const pairing =
                        element instanceof GwPairing ? element : undefined;

                      if (
                        pairing !== undefined &&
                        pairing !== this.#pairingElement
                      ) {
                        this.#pairingElement = pairing;
                        pairing.make = this.#makePairingCode;
                      } else if (pairing === undefined) {
                        this.#pairingElement = undefined;
                      }
                    })}
                    @done=${() => {
                      this.#pairingOpen = false;
                      registry.set(refreshAdminTokens, undefined);
                      this.requestUpdate();
                    }}
                  ></gw-pairing>
                </div>`
              : nothing
          }
          ${
            this.#android !== undefined
              ? html`<div class="token-row">
                  <div class="token-meta">
                    <span class="token-name">Server address</span>
                    <span class="address-value">${this.#android.address}</span>
                  </div>
                  <gw-button
                    size="small"
                    appearance="outlined"
                    variant="neutral"
                    @click=${() => void this.#android?.changeAddress()}
                    >Change</gw-button
                  >
                </div>`
              : nothing
          }
          ${
            AsyncResult.isSuccess(tokensResult)
              ? tokensResult.value.length === 0
                ? html`<p class="hint">
                    No paired phones or admin tokens yet.
                  </p>`
                : html`<ul class="token-list">
                    ${tokensResult.value.map(
                      (each) =>
                        html`<li class="token-row">
                          <div class="token-meta">
                            <span class="token-name">${each.name}</span>
                            <span class="token-date"
                              >Added
                              ${dateFormatter.format(each.createdAt)}</span
                            >
                          </div>
                          <gw-button
                            size="small"
                            appearance="plain"
                            variant="danger"
                            ?disabled=${
                              revokingWaiting &&
                              this.#revokingName === each.name
                            }
                            @click=${() => this.#revokeToken(each.name)}
                            >Revoke</gw-button
                          >
                        </li>`,
                    )}
                  </ul>`
              : nothing
          }
        </section>
      </div>
    </gw-dialog>`;
  }
}

customElements.define("upkeep-chat-settings", UpkeepChatSettings);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-chat-settings": UpkeepChatSettings;
  }
}
