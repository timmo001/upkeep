/**
 * The Notifications part of Settings, for this device alone: whether it gets
 * pushes at all, then each kind of notification with its switch and how long
 * it stays before it closes itself. The kinds are kept on the server by the
 * push client id this browser or the Android app keeps, so each device has
 * its own, and save as they change. Running tasks, permission prompts and
 * Inbox questions are on by default; the status updates are off.
 */
import {
  pushState,
  subscribePush,
  unsubscribePush,
  type PushServiceOptions,
  type PushState,
} from "@timmo001/groundwork-pwa/view";
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-select.ts";
import { GwSelect } from "@timmo001/groundwork-ui/gw-select.ts";
import { Domain } from "@upkeep/api";
import { AsyncResult, Atom } from "effect/reactivity";
import { css, html, LitElement, nothing, type PropertyValues } from "lit";
import { AtomController, registry } from "./AtomController.ts";
import { androidApp } from "./android-app.ts";
import { pwa } from "./pwa.ts";
import {
  apiUrl,
  notificationSettings,
  saveNotificationSettings,
  token,
} from "./upkeep.ts";

const pushClientIdKey = "upkeep-push-client-id";

/** This device's push client id, made once and kept in the browser. */
const pushClientId = (): string => {
  const existing = localStorage.getItem(pushClientIdKey);

  if (existing !== null && existing !== "") return existing;

  const created = crypto.randomUUID();

  localStorage.setItem(pushClientIdKey, created);

  return created;
};

const pushHint = (state: PushState): string => {
  switch (state) {
    case "subscribed":
      return "Notifications are turned on for this device.";

    case "default":
      return "Get notifications on this device while Upkeep isn't open.";

    case "denied":
      return "Notifications are blocked. Allow them in your browser or system settings.";

    case "unsupported":
      return window.isSecureContext
        ? "This browser cannot receive push notifications."
        : "Push notifications require HTTPS.";
  }
};

/** Each kind as Settings names it, in the order it lists them. */
const kinds: ReadonlyArray<{
  readonly category: Domain.NotificationCategory;
  readonly label: string;
  readonly hint: string;
}> = [
  {
    category: "runningTasks",
    label: "Running tasks",
    hint: "A live update for each task while it runs, gone the moment it ends. Closes after this long with no update.",
  },
  {
    category: "prompts",
    label: "Permission prompts",
    hint: "Allow or reject what an agent asks for, from the notification.",
  },
  {
    category: "questions",
    label: "Inbox questions",
    hint: "Questions you can answer with the notification's buttons.",
  },
  {
    category: "runningWorkers",
    label: "Running agent sessions",
    hint: "A live update for each session while it works, gone the moment it stops. Closes after this long with no update.",
  },
  {
    category: "blockedSessions",
    label: "Blocked sessions",
    hint: "A session waiting on a question it can't be answered from here.",
  },
  {
    category: "needsYouTasks",
    label: "Tasks that need you",
    hint: "A task waiting on you, with nothing to press in the notification.",
  },
  {
    category: "attention",
    label: "Needs you items",
    hint: "Releases, skill changes, proposals and other items waiting on you.",
  },
  {
    category: "inboxMessages",
    label: "Other Inbox messages",
    hint: "Inbox threads waiting on you with no question to answer from the notification.",
  },
];

const closeChoices = [5, 15, 30, 60, 120, 240, 480, 720, 1440];

const closeLabel = (minutes: number) =>
  minutes === 1440
    ? "1 day"
    : minutes >= 60
      ? `${minutes / 60} ${minutes === 60 ? "hour" : "hours"}`
      : `${minutes} minutes`;

const closeOptions = closeChoices.map((minutes) => ({
  value: String(minutes),
  label: closeLabel(minutes),
}));

const idleSettings = Atom.make(
  AsyncResult.initial<Domain.NotificationSettings>(),
);

export class UpkeepNotificationSettings extends LitElement {
  static override properties = { active: { attribute: false } };

  static override styles = css`
    :host {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-3);
    }

    .hint {
      margin: 0;
      font-size: var(--gw-font-size-sm);
      color: var(--gw-fg-muted);
    }

    .kinds {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-3);
      margin: 0;
      padding: 0;
      list-style: none;
    }

    .kind {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      align-items: start;
      gap: var(--gw-space-3);
    }

    .kind gw-select {
      min-width: 9rem;
    }
  `;

  /** Whether Settings is open, which is when this device's settings are read. */
  declare active: boolean;

  readonly #client = pushClientId();

  readonly #saved = new AtomController(this, () =>
    this.active ? notificationSettings(this.#client) : idleSettings,
  );

  /** This device's settings as last changed here, ahead of the server's copy. */
  #changed: Domain.NotificationSettings | undefined;

  #pushState: PushState = "default";

  #pushBusy = false;

  constructor() {
    super();
    this.active = false;
  }

  protected override willUpdate(changed: PropertyValues<this>) {
    if (changed.has("active") && this.active) this.reload();
  }

  /**
   * Read this device's push state and settings afresh, as Settings opens.
   * Changes made here stay as they are, as only this device changes its own.
   */
  reload() {
    registry.refresh(notificationSettings(this.#client));
    void this.#syncPush();
  }

  async #syncPush() {
    const app = await androidApp;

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
        id: this.#client,
        name: `Upkeep (${navigator.platform || "Browser"})`,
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

      if (app !== undefined) {
        const options = app.pushOptions(this.#client);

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
      await this.#syncPush();
    } finally {
      this.#pushBusy = false;
      this.requestUpdate();
    }
  }

  #change(
    settings: Domain.NotificationSettings,
    category: Domain.NotificationCategory,
    rule: Partial<Domain.NotificationRule>,
  ) {
    const next = {
      ...settings,
      [category]: { ...settings[category], ...rule },
    };

    this.#changed = next;
    registry.set(saveNotificationSettings, {
      client: this.#client,
      settings: next,
    });
    this.requestUpdate();
  }

  #renderKinds(settings: Domain.NotificationSettings) {
    return html`<ul class="kinds">
      ${kinds.map(({ category, label, hint }) => {
        const rule = settings[category];

        return html`<li class="kind" data-kind=${category}>
          <gw-switch
            label=${label}
            hint=${hint}
            ?checked=${rule.on}
            @change=${(event: Event) => {
              if (event.target instanceof HTMLInputElement)
                this.#change(settings, category, { on: event.target.checked });
            }}
          ></gw-switch>
          <gw-select
            size="small"
            label="Close after"
            label-hidden
            .value=${String(rule.closeMinutes)}
            .options=${closeOptions}
            ?disabled=${!rule.on}
            @change=${(event: Event) => {
              const target = event.currentTarget;

              if (target instanceof GwSelect)
                this.#change(settings, category, {
                  closeMinutes: Number(target.value),
                });
            }}
          ></gw-select>
        </li>`;
      })}
    </ul>`;
  }

  override render() {
    const saved = this.#saved.value;

    const settings =
      this.#changed ?? (AsyncResult.isSuccess(saved) ? saved.value : undefined);

    const reachable =
      this.#pushState === "subscribed" || this.#pushState === "default";

    return html`<gw-switch
        label="Notifications on this device"
        ?checked=${this.#pushState === "subscribed"}
        ?disabled=${this.#pushBusy || !reachable}
        @change=${(event: Event) => {
          if (event.target instanceof HTMLInputElement)
            void this.#togglePush(event.target.checked);
        }}
      ></gw-switch>
      <p class="hint">${pushHint(this.#pushState)}</p>
      ${
        settings !== undefined
          ? html`<p class="hint">
                What this device is told about, and how long each stays before
                it closes itself. Changes save as you make them.
              </p>
              ${this.#renderKinds(settings)}`
          : nothing
      }`;
  }
}

customElements.define(
  "upkeep-notification-settings",
  UpkeepNotificationSettings,
);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-notification-settings": UpkeepNotificationSettings;
  }
}
