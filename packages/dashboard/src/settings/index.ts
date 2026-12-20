/**
 * The Settings sheet, `<upkeep-settings>`: every time and rule as a setting,
 * the model profiles, each coordinator's description and remit, tokens and
 * pairing, machines, backups and notification subscriptions. It loads what it
 * shows once when opened and writes through the server's own calls; nothing
 * here picks a model or invents a default. The fields hold text and are
 * decoded against the real schemas on save (`form.ts`), so a field can't say
 * more than the server accepts. A remit change shows where `coordinators.route`
 * sends a sample of repos, paths and machines now and after, and warns of a
 * clash before saving; `RemitClash` from the server shows too. An issued
 * token's secret shows once, in this element's memory only. Inside the Android
 * app it also shows the server address with Change address, and switches this
 * phone's notifications through the app (which subscribes with its own token)
 * where a browser subscribes itself.
 */
import type {
  Coordinator,
  UpdateCoordinator,
} from "@upkeep/api/coordinators/Schema";
import { route } from "@upkeep/api/coordinators/route";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import type { CoordinatorId } from "@upkeep/api/ids";
import type {
  AccessToken,
  Backup,
  IssuedToken,
  Pairing,
  Profiles,
  Settings,
  TokenScope,
} from "@upkeep/api/infra/Schema";
import {
  NewToken,
  Profiles as ProfilesSchema,
  Settings as SettingsSchema,
  StartPairing,
} from "@upkeep/api/infra/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import type { Machine } from "@upkeep/api/machines/Schema";
import * as Machines from "@upkeep/api/machines/Service";
import { Category, type Subscribed } from "@upkeep/api/notifier/Schema";
import * as Notifier from "@upkeep/api/notifier/Service";
import { DateTime, Effect, Option, Predicate, Redacted, Schema } from "effect";
import { patched } from "../search/patched.ts";
import {
  androidApp,
  appAddress,
  appPush,
  changeAppAddress,
} from "../android-app.ts";
import type { ShellPushState } from "@timmo001/groundwork-mobile/view";
import { pairingLink } from "./pairing.ts";
import { css, html, nothing } from "lit";
import { live } from "lit/directives/live.js";
import { ref } from "lit/directives/ref.js";
import "./chat.ts";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-control-group.ts";
import "@timmo001/groundwork-ui/define/gw-copy.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-pairing.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-select.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import "@timmo001/groundwork-ui/define/gw-table.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import type { TableColumn } from "@timmo001/groundwork-ui/gw-table.ts";
import {
  checkedOf,
  type Services,
  Sheet,
  sheetStyles,
  valueOf,
} from "../search/sheet.ts";
import { buildVersion } from "../shell/build-version.ts";
import { serverUrl } from "../shell/contexts.ts";
import type { Remote } from "../shell/remote.ts";
import { serverVersion } from "../shell/version.ts";
import {
  candidate,
  type ProfilesForm,
  profilesCandidate,
  roles,
  type SettingsForm,
  toForm,
  toProfilesForm,
  weekdays,
} from "./form.ts";
import {
  clashes,
  parseRemit,
  type RemitTexts,
  remitTexts,
  samples,
  sameRemit,
  subjectText,
} from "./remit.ts";

interface Note {
  readonly tone: "ok" | "bad";
  readonly text: string;
}

interface CoordForm {
  readonly name: string;
  readonly description: string;
  readonly texts: RemitTexts;
}

interface PreviewRow {
  readonly subject: string;
  readonly now: string;
  readonly after: string;
  readonly changes: boolean;
}

type Preview =
  | { readonly step: "loading" }
  | { readonly step: "ready"; readonly rows: ReadonlyArray<PreviewRow> };

interface Scoped {
  readonly scope: string;
  readonly machine: string;
}

/** A confirmation open at a button: what it asks, its confirming button's label, and what that does. */
interface Asking {
  readonly heading: string;
  readonly text: string;
  readonly label: string;
  readonly run: () => void;
}

const previewColumns: Array<TableColumn> = [
  { id: "subject", header: "Sample", wide: true },
  { id: "now", header: "Now" },
  { id: "after", header: "After" },
  {
    id: "changes",
    header: "Moves",
    cell: (row) => (row.changes === true ? "Moves" : "Stays"),
  },
];

/** What each group of pushes is called beside its switch. */
const categoryLabels: Readonly<Record<Category, string>> = {
  permissions: "Permissions",
  decisions: "Decisions",
  failures: "Failures",
  live: "Live updates",
  reports: "Reports",
};

/** What this phone's notification switch says beside it, by where the app says its pushes stand. */
const phoneHints: Readonly<Record<ShellPushState, string>> = {
  subscribed: "This phone gets the groups switched on below.",
  default: "Get notifications on this phone while Upkeep isn't open.",
  denied: "Notifications are blocked. Allow them in the phone's settings.",
  unsupported: "This phone can't receive notifications.",
};

const scopes: ReadonlyArray<TokenScope> = [
  "dashboard",
  "cli",
  "plugin",
  "worker",
];

const decodeSettings = Schema.decodeUnknownOption(SettingsSchema);
const decodeProfiles = Schema.decodeUnknownOption(ProfilesSchema);
const decodeToken = Schema.decodeUnknownOption(NewToken);
const decodePairing = Schema.decodeUnknownOption(StartPairing);

const scopeOptions = scopes.map((scope) => ({ value: scope, label: scope }));

const remitFields: ReadonlyArray<{
  readonly key: keyof RemitTexts;
  readonly label: string;
  readonly hint: string;
}> = [
  { key: "repos", label: "Repos", hint: "owner/repo, one per line" },
  { key: "ownerGlobs", label: "Owner globs", hint: "owner/*, one per line" },
  { key: "paths", label: "Paths", hint: "owner/repo:folder, one per line" },
  { key: "machines", label: "Machines", hint: "one per line" },
  { key: "topics", label: "Topics", hint: "one per line" },
];

interface Field {
  readonly type?: string;
  readonly hint?: string;
  readonly multiline?: boolean;
}

export class SettingsSheet extends Sheet {
  static override readonly properties = {
    loaded: { state: true },
    saved: { state: true },
    form: { state: true },
    profilesForm: { state: true },
    coordinators: { state: true },
    coordForms: { state: true },
    previews: { state: true },
    tokens: { state: true },
    backups: { state: true },
    machines: { state: true },
    subscriptions: { state: true },
    running: { state: true },
    deviceName: { state: true },
    issued: { state: true },
    pairing: { state: true },
    tokenForm: { state: true },
    tokenName: { state: true },
    pairForm: { state: true },
    notes: { state: true },
    asking: { state: true },
    phonePush: { state: true },
    phoneBusy: { state: true },
    appUrl: { state: true },
  };

  static override readonly styles = [
    sheetStyles,
    css`
      section {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        container-type: inline-size;
        gap: var(--gw-space-3);
        padding: var(--gw-space-4);
        background: var(--gw-color-surface-raised);
        border: 1px solid var(--gw-color-border-normal);
        border-radius: var(--gw-radius-panel);
      }

      /* The days stay on one row at any width: equal buttons, and on a
         narrow card single letters, the row running to the card's edges so
         each is still big enough to press */
      gw-control-group[data-days] {
        display: grid;
        grid-template-columns: repeat(7, minmax(0, 1fr));
        max-width: 100%;
      }

      gw-control-group[data-days] gw-button {
        min-width: 0;
      }

      .short {
        display: none;
      }

      @container (max-width: 22rem) {
        gw-control-group[data-days] {
          margin-inline: calc(var(--gw-space-4) * -1);
          max-width: none;
        }

        .full {
          display: none;
        }

        .short {
          display: inline;
        }
      }

      .fields {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));
        gap: var(--gw-space-3);
        align-items: end;
      }

      .item {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--gw-space-2);
        padding: var(--gw-space-2) 0;
        border-top: 1px solid var(--gw-color-border-normal);
        overflow-wrap: anywhere;
      }

      .categories {
        display: flex;
        flex: 1 0 100%;
        flex-wrap: wrap;
        gap: var(--gw-space-2) var(--gw-space-4);
      }

      .coordinator {
        display: grid;
        gap: var(--gw-space-3);
        padding-top: var(--gw-space-3);
        border-top: 1px solid var(--gw-color-border-normal);
      }
    `,
  ];

  declare private loaded: boolean;
  declare private saved: Settings | undefined;
  declare private form: SettingsForm | undefined;
  declare private profilesForm: ProfilesForm | undefined;
  declare private coordinators: ReadonlyArray<Coordinator>;
  declare private coordForms: ReadonlyMap<CoordinatorId, CoordForm>;
  declare private previews: ReadonlyMap<CoordinatorId, Preview>;
  declare private tokens: ReadonlyArray<AccessToken>;
  declare private backups: ReadonlyArray<Backup>;
  declare private machines: ReadonlyArray<Machine>;
  declare private subscriptions: ReadonlyArray<Subscribed>;
  declare private running: string | undefined;
  declare private deviceName: string;
  declare private issued: IssuedToken | undefined;
  declare private pairing: Pairing | undefined;
  declare private tokenForm: Scoped;
  declare private tokenName: string;
  declare private pairForm: Scoped;
  declare private notes: ReadonlyMap<string, Note>;
  declare private asking: Asking | undefined;
  /** Where the Android app says this phone's pushes stand; unknown outside the app and until it answers. */
  declare private phonePush: ShellPushState | undefined;
  declare private phoneBusy: boolean;
  /** The server address the Android app opens. */
  declare private appUrl: string | undefined;

  private profiles: Profiles | undefined;
  private confirmation: GwPopover | undefined;

  private readonly keepPopover = (element: Element | undefined) => {
    this.confirmation = element instanceof GwPopover ? element : undefined;
  };

  /** Asks first, in a popover at the button that was pressed; the action runs only when its confirm button closed the popover. */
  private confirm(event: Event, asking: Asking) {
    this.asking = asking;
    this.confirmation?.show(
      event.currentTarget instanceof Element ? event.currentTarget : undefined,
    );
  }

  private readonly answered = () => {
    if (this.confirmation?.returnValue === "confirm") this.asking?.run();

    this.asking = undefined;
  };

  /** Which preview of a coordinator's remit is the latest; an older reply is dropped. */
  private previewing = new Map<CoordinatorId, number>();
  constructor() {
    super();
    this.loaded = false;
    this.saved = undefined;
    this.form = undefined;
    this.profilesForm = undefined;
    this.coordinators = [];
    this.coordForms = new Map();
    this.previews = new Map();
    this.tokens = [];
    this.backups = [];
    this.machines = [];
    this.subscriptions = [];
    this.running = undefined;
    this.deviceName = "";
    this.issued = undefined;
    this.pairing = undefined;
    this.tokenForm = { scope: "cli", machine: "" };
    this.tokenName = "";
    this.pairForm = { scope: "dashboard", machine: "" };
    this.notes = new Map();
    this.asking = undefined;
    this.phonePush = undefined;
    this.phoneBusy = false;
    this.appUrl = undefined;
  }

  protected override opened(remote: Remote) {
    // Inside the Android app, what it says of this phone: its address and its pushes
    void appAddress()
      .then((url) => {
        this.appUrl = url;
      })
      .catch(() => undefined);
    void appPush
      ?.state()
      .then((state) => {
        this.phonePush = state;
      })
      .catch(() => undefined);

    const part = <A>(
      effect: Effect.Effect<A, never, Services>,
      apply: (value: A) => void,
    ) =>
      effect.pipe(
        Effect.tap((value) => Effect.sync(() => apply(value))),
        Effect.ignore,
      );

    this.calls.run(
      remote,
      Effect.all(
        [
          part(
            Effect.flatMap(Infra.Service, (service) => service.settings()),
            (settings) => {
              this.saved = settings;
              this.form = toForm(settings);
            },
          ),
          part(
            Effect.flatMap(Infra.Service, (service) => service.profiles()),
            (profiles) => {
              this.profiles = profiles;
              this.profilesForm = toProfilesForm(profiles);
            },
          ),
          part(
            Effect.flatMap(Coordinators.Service, (service) => service.list()),
            (list) => {
              this.coordinators = list.filter(
                (found) => found.state === "active",
              );
            },
          ),
          part(
            Effect.flatMap(Infra.Service, (service) => service.tokens()),
            (tokens) => {
              this.tokens = tokens;
            },
          ),
          part(
            Effect.flatMap(Infra.Service, (service) => service.backups()),
            (backups) => {
              this.backups = backups;
            },
          ),
          part(
            Effect.flatMap(Machines.Service, (service) => service.list()),
            (machines) => {
              this.machines = machines;
            },
          ),
          part(
            Effect.flatMap(Notifier.Service, (service) =>
              service.subscriptions(),
            ),
            (subscriptions) => {
              this.subscriptions = subscriptions;
            },
          ),
          part(
            Effect.promise(() => serverVersion(serverUrl(location))),
            (version) => {
              this.running = version;
            },
          ),
        ],
        { concurrency: "unbounded", discard: true },
      ).pipe(
        Effect.andThen(
          Effect.sync(() => {
            this.loaded = true;
          }),
        ),
      ),
    );
  }

  private say(key: string, note: Note | undefined) {
    const next = new Map(this.notes);

    if (note === undefined) next.delete(key);
    else next.set(key, note);

    this.notes = next;
  }

  /** One call: what it answers becomes a note under `key`, what the server refuses another; a reply that is no longer wanted (`live` false) is dropped. */
  private call<A, E>(
    key: string,
    effect: Effect.Effect<A, E, Services>,
    ok: (value: A) => string | undefined,
    bad: (error: E) => string,
    live: () => boolean = () => true,
  ) {
    const remote = this.remote.value;

    if (remote === undefined) return;

    this.calls.run(
      remote,
      effect.pipe(
        Effect.match({
          onSuccess: (value) => {
            if (!live()) return;

            const text = ok(value);

            this.say(
              key,
              text === undefined ? undefined : { tone: "ok", text },
            );
          },
          onFailure: (error) => {
            if (live()) this.say(key, { tone: "bad", text: bad(error) });
          },
        }),
        Effect.catchCause(() =>
          Effect.sync(() => {
            if (live())
              this.say(key, { tone: "bad", text: "The server didn't answer." });
          }),
        ),
      ),
    );
  }

  private nameOf(id: CoordinatorId) {
    return this.coordinators.find((found) => found.id === id)?.name ?? id;
  }

  private note(key: string) {
    const note = this.notes.get(key);

    return note === undefined
      ? nothing
      : html`<gw-alert
          tone=${note.tone === "ok" ? "success" : "danger"}
          data-note=${key}
          data-tone=${note.tone}
          >${note.text}</gw-alert
        >`;
  }

  private text(
    name: string,
    label: string,
    value: string,
    set: (value: string) => void,
    extra: Field = {},
  ) {
    return html`<gw-input
      label=${label}
      data-field=${name}
      type=${extra.type ?? "text"}
      hint=${extra.hint ?? ""}
      ?multiline=${extra.multiline === true}
      rows=${extra.multiline === true ? 3 : 1}
      .value=${value}
      @input=${(event: Event) => set(valueOf(event))}
    ></gw-input>`;
  }

  private check(
    name: string,
    label: string,
    checked: boolean,
    set: (checked: boolean) => void,
  ) {
    return html`<gw-switch
      label=${label}
      data-field=${name}
      .checked=${live(checked)}
      @change=${(event: Event) => set(checkedOf(event))}
    ></gw-switch>`;
  }

  private edit(part: Partial<SettingsForm>) {
    if (this.form === undefined) return;

    this.form = { ...this.form, ...part };
    this.say("settings", undefined);
  }

  private saveSettings() {
    if (this.form === undefined) return;

    const decoded = decodeSettings(candidate(this.form));

    if (Option.isNone(decoded)) {
      this.say("settings", {
        tone: "bad",
        text: "A field isn't valid. Check the numbers, times and repos.",
      });

      return;
    }

    this.call(
      "settings",
      Effect.flatMap(Infra.Service, (service) =>
        service.setSettings(decoded.value),
      ),
      (saved) => {
        this.saved = saved;
        this.form = toForm(saved);

        return "Saved";
      },
      () => "Not saved.",
    );
  }

  private settingsSection(form: SettingsForm) {
    const dirty =
      this.saved === undefined ||
      JSON.stringify(form) !== JSON.stringify(toForm(this.saved));

    return html`<section data-section="settings">
      <h3>Times and rules</h3>
      <div class="fields">
        ${this.check(
          "summary-on",
          "Daily summary",
          form.summaryOn,
          (summaryOn) => this.edit({ summaryOn }),
        )}
        ${this.text("summary-at", "Summary time", form.summaryAt, (summaryAt) => this.edit({ summaryAt }), { type: "time" })}
        ${this.check("check-on", "Decision check", form.checkOn, (checkOn) =>
          this.edit({ checkOn }),
        )}
        ${this.text("check-cron", "Check schedule (cron)", form.checkCron, (checkCron) => this.edit({ checkCron }))}
        ${this.text("batch-entries", "Wiki batch: entries", form.batchEntries, (batchEntries) => this.edit({ batchEntries }), { type: "number" })}
        ${this.text("batch-hours", "Wiki batch: hours", form.batchHours, (batchHours) => this.edit({ batchHours }), { type: "number" })}
      </div>
      ${this.check(
        "follows",
        "The personal and work split follows work time",
        form.follows,
        (follows) => this.edit({ follows }),
      )}
      <gw-control-group label="Work days" data-days>
        ${weekdays.map(
          (day) =>
            html`<gw-button
              toggle
              size="small"
              appearance="outlined"
              variant="brand"
              label=${day.name}
              data-field=${`day-${day.id}`}
              ?pressed=${form.days.includes(day.id)}
              @click=${() =>
                this.edit({
                  days: weekdays
                    .map((each) => each.id)
                    .filter((id) =>
                      id === day.id
                        ? !form.days.includes(id)
                        : form.days.includes(id),
                    ),
                })}
              ><span class="full">${day.label}</span
              ><span class="short" aria-hidden="true"
                >${day.label.charAt(0)}</span
              ></gw-button
            >`,
        )}
      </gw-control-group>
      <div class="fields">
        ${this.text("start", "Work starts", form.start, (start) => this.edit({ start }), { type: "time" })}
        ${this.text("end", "Work ends", form.end, (end) => this.edit({ end }), { type: "time" })}
        ${this.text("opener", "Terminal opener (optional)", form.opener, (opener) => this.edit({ opener }))}
        ${this.text("fresh", "Fresh session after (days)", form.fresh, (fresh) => this.edit({ fresh }), { type: "number" })}
        ${this.text("kept", "Backups kept", form.kept, (kept) => this.edit({ kept }), { type: "number" })}
      </div>
      <div class="fields" data-spaces>
        ${this.coordinators.map((found) =>
          this.text(
            `space-${found.id}`,
            `${found.name}'s Herdr space`,
            form.spaces[found.id] ?? "",
            (space) =>
              this.edit({ spaces: { ...form.spaces, [found.id]: space } }),
          ),
        )}
      </div>
      <div class="fields">
        ${this.text("repos", "Repositories Upkeep follows", form.repos, (repos) => this.edit({ repos }), { multiline: true, hint: "owner/repo, one per line" })}
        ${this.text("push-first", "Push first, review after", form.pushFirst, (pushFirst) => this.edit({ pushFirst }), { multiline: true, hint: "owner/repo, one per line" })}
        ${this.text("interests", "Catch-up interests", form.interests, (interests) => this.edit({ interests }), { multiline: true, hint: "one per line" })}
      </div>
      <div class="row">
        <gw-button
          size="small"
          data-save="settings"
          ?disabled=${!dirty}
          @click=${() => this.saveSettings()}
          >Save</gw-button
        >
        ${this.note("settings")}
      </div>
    </section>`;
  }

  private editModels(part: Partial<ProfilesForm>) {
    if (this.profilesForm === undefined) return;

    this.profilesForm = { ...this.profilesForm, ...part };
    this.say("models", undefined);
  }

  private saveModels() {
    if (this.profilesForm === undefined) return;

    const decoded = decodeProfiles(profilesCandidate(this.profilesForm));

    if (Option.isNone(decoded)) {
      this.say("models", {
        tone: "bad",
        text: "A model must read provider/model, with #variant if it has one.",
      });

      return;
    }

    this.call(
      "models",
      Effect.flatMap(Infra.Service, (service) =>
        service.setProfiles(decoded.value),
      ),
      (saved) => {
        this.profiles = saved;
        this.profilesForm = toProfilesForm(saved);

        return "Saved";
      },
      () => "Not saved.",
    );
  }

  private modelsSection(form: ProfilesForm) {
    const dirty =
      this.profiles === undefined ||
      JSON.stringify(form) !== JSON.stringify(toProfilesForm(this.profiles));

    return html`<section data-section="models">
      <h3>Models</h3>
      <p class="muted">One model per role. Nothing here picks one for you.</p>
      <div class="fields">
        ${roles.map((role) =>
          this.text(`role-${role}`, role, form.roles[role] ?? "", (value) =>
            this.editModels({ roles: { ...form.roles, [role]: value } }),
          ),
        )}
      </div>
      <div class="fields">
        ${this.coordinators.map((found) =>
          this.text(
            `override-${found.id}`,
            `${found.name} override (optional)`,
            form.overrides[found.id] ?? "",
            (value) =>
              this.editModels({
                overrides: { ...form.overrides, [found.id]: value },
              }),
          ),
        )}
      </div>
      <div class="row">
        <gw-button
          size="small"
          data-save="models"
          ?disabled=${!dirty}
          @click=${() => this.saveModels()}
          >Save</gw-button
        >
        ${this.note("models")}
      </div>
    </section>`;
  }

  private coordForm(found: Coordinator): CoordForm {
    return (
      this.coordForms.get(found.id) ?? {
        name: found.name,
        description: found.description,
        texts: remitTexts(found.remit),
      }
    );
  }

  private editCoordinator(found: Coordinator, part: Partial<CoordForm>) {
    this.coordForms = new Map(this.coordForms).set(found.id, {
      ...this.coordForm(found),
      ...part,
    });

    const previews = new Map(this.previews);

    previews.delete(found.id);
    this.previews = previews;
    this.supersede(found.id);
    this.say(found.id, undefined);
  }

  /** Counts a new latest preview, so an in-flight one for an older remit can't land. */
  private supersede(id: CoordinatorId) {
    const generation = (this.previewing.get(id) ?? 0) + 1;

    this.previewing.set(id, generation);

    return generation;
  }

  private saveCoordinator(found: Coordinator) {
    const form = this.coordForm(found);
    const parsed = parseRemit(form.texts);

    if (parsed.remit === undefined) {
      this.say(found.id, { tone: "bad", text: parsed.error });

      return;
    }

    const { remit } = parsed;

    if (
      !sameRemit(remit, found.remit) &&
      this.previews.get(found.id)?.step !== "ready"
    ) {
      this.preview(found, remit);

      return;
    }

    const name = form.name.trim();
    let patch: UpdateCoordinator = { coordinator: found.id };

    if (name !== "" && name !== found.name) patch = patched(patch, { name });

    if (form.description !== found.description)
      patch = patched(patch, { description: form.description });

    if (!sameRemit(remit, found.remit)) patch = patched(patch, { remit });

    const update = patch;

    this.call(
      found.id,
      Effect.flatMap(Coordinators.Service, (service) => service.update(update)),
      (updated) => {
        this.coordinators = this.coordinators.map((each) =>
          each.id === updated.id ? updated : each,
        );

        const forms = new Map(this.coordForms);
        const previews = new Map(this.previews);

        forms.delete(found.id);
        previews.delete(found.id);
        this.coordForms = forms;
        this.previews = previews;

        return "Saved";
      },
      (error) =>
        Predicate.isTagged(error, "RemitClash")
          ? `Refused: ${error.entry} is already in ${this.nameOf(error.other)}'s remit.`
          : "That coordinator no longer exists.",
    );
  }

  /** Asks the server where the sample goes now, and the same routing over the edited remit for after. */
  private preview(found: Coordinator, remit: Coordinator["remit"]) {
    const subjects = samples(found.remit, remit, this.saved?.repos ?? []);

    const edited = this.coordinators.map((each) =>
      each.id === found.id ? patched(each, { remit }) : each,
    );

    this.previews = new Map(this.previews).set(found.id, { step: "loading" });

    const generation = this.supersede(found.id);

    this.call(
      found.id,
      Effect.flatMap(Coordinators.Service, (service) =>
        Effect.forEach(subjects, (subject) => service.route(subject), {
          concurrency: "unbounded",
        }),
      ),
      (now) => {
        const rows = subjects.map((subject, index): PreviewRow => {
          const before = now[index];
          const after = route({ subject, coordinators: edited, openWork: [] });

          return {
            subject: subjectText(subject),
            now:
              before === undefined
                ? "unknown"
                : this.nameOf(before.coordinator),
            after: this.nameOf(after.coordinator),
            changes: before?.coordinator !== after.coordinator,
          };
        });

        this.previews = new Map(this.previews).set(found.id, {
          step: "ready",
          rows,
        });

        return undefined;
      },
      () => "Couldn't check the routing.",
      () => this.previewing.get(found.id) === generation,
    );
  }

  private coordinatorBlock(found: Coordinator) {
    const form = this.coordForm(found);
    const parsed = parseRemit(form.texts);
    const preview = this.previews.get(found.id);

    const warnings =
      parsed.remit === undefined
        ? []
        : clashes(found.id, parsed.remit, this.coordinators);

    const changed =
      form.name !== found.name ||
      form.description !== found.description ||
      (parsed.remit !== undefined && !sameRemit(parsed.remit, found.remit));

    return html`<div class="coordinator" data-coordinator=${found.id}>
      <h4>${found.name}</h4>
      <div class="fields">
        ${this.text("name", "Name", form.name, (name) => this.editCoordinator(found, { name }))}
        ${this.text("description", "Description", form.description, (description) => this.editCoordinator(found, { description }), { multiline: true })}
      </div>
      <div class="fields">
        ${remitFields.map((field) =>
          this.text(
            `remit-${field.key}`,
            field.label,
            form.texts[field.key],
            (value) =>
              this.editCoordinator(found, {
                texts: { ...form.texts, [field.key]: value },
              }),
            { multiline: true, hint: field.hint },
          ),
        )}
      </div>
      ${
        parsed.error === undefined
          ? nothing
          : html`<gw-alert tone="warning" data-remit-error
              >${parsed.error}</gw-alert
            >`
      }
      ${warnings.map(
        (clash) =>
          html`<gw-alert tone="warning" data-clash data-other=${clash.other}>
            ${clash.entry} is already in ${this.nameOf(clash.other)}'s remit.
            The server will refuse this.
          </gw-alert>`,
      )}
      ${
        preview === undefined
          ? nothing
          : preview.step === "loading"
            ? html`<gw-skeleton-lines
                lines="3"
                aria-busy="true"
              ></gw-skeleton-lines>`
            : html`<gw-table
                data-preview
                label="Routing preview"
                search="never"
                .columns=${previewColumns}
                .rows=${preview.rows.map((row) => ({ ...row }))}
              ></gw-table>`
      }
      <div class="row">
        <gw-button
          size="small"
          data-save="coordinator"
          ?disabled=${!changed || parsed.remit === undefined}
          @click=${() => this.saveCoordinator(found)}
          >${preview?.step === "ready" ? "Save these changes" : "Save"}</gw-button
        >
        ${this.note(found.id)}
      </div>
    </div>`;
  }

  private tokenBody(scope: string, name: string, machine: string) {
    return scope === "worker"
      ? { name, scope, machine: machine.trim() }
      : { name, scope };
  }

  private issue() {
    const decoded = decodeToken(
      this.tokenBody(
        this.tokenForm.scope,
        this.tokenName.trim(),
        this.tokenForm.machine,
      ),
    );

    if (Option.isNone(decoded)) {
      this.say("tokens", {
        tone: "bad",
        text: "A token needs a name, and a worker token the machine it is for.",
      });

      return;
    }

    this.call(
      "tokens",
      Effect.flatMap(Infra.Service, (service) =>
        service.issueToken(decoded.value),
      ),
      (issued) => {
        this.issued = issued;
        this.tokens = [...this.tokens, issued.token];
        this.tokenName = "";

        return undefined;
      },
      () => "Couldn't issue the token.",
    );
  }

  private revoke(token: AccessToken) {
    const remove = () => {
      this.tokens = this.tokens.filter((each) => each.id !== token.id);
    };

    this.call(
      "tokens",
      Effect.flatMap(Infra.Service, (service) =>
        service.revokeToken({ id: token.id }),
      ),
      () => {
        remove();

        return `Revoked ${token.name}`;
      },
      () => {
        remove();

        return `${token.name} was already gone.`;
      },
    );
  }

  private pair() {
    const decoded = decodePairing(
      this.pairForm.scope === "worker"
        ? { scope: "worker", machine: this.pairForm.machine.trim() }
        : { scope: this.pairForm.scope },
    );

    if (Option.isNone(decoded)) {
      this.say("pairing", {
        tone: "bad",
        text: "Pairing a worker needs the machine it is for.",
      });

      return;
    }

    this.call(
      "pairing",
      Effect.flatMap(Infra.Service, (service) =>
        service.startPairing(decoded.value),
      ),
      (pairing) => {
        this.pairing = pairing;

        return undefined;
      },
      () => "Couldn't start pairing.",
    );
  }

  private backUp() {
    this.call(
      "backups",
      Effect.flatMap(Infra.Service, (service) => service.backup()),
      (backup) => {
        this.backups = [backup, ...this.backups];

        return "Backed up";
      },
      (error) => `Backup failed: ${error.message}`,
    );
  }

  private unsubscribe(subscription: Subscribed) {
    const remove = () => {
      this.subscriptions = this.subscriptions.filter(
        (each) => each.id !== subscription.id,
      );
    };

    this.call(
      "notifications",
      Effect.flatMap(Notifier.Service, (service) =>
        service.unsubscribe({ id: subscription.id }),
      ),
      () => {
        remove();

        return undefined;
      },
      () => {
        remove();

        return "That device was already unsubscribed.";
      },
    );
  }

  private accessSection() {
    const token = this.tokenForm;
    const pair = this.pairForm;

    return html`<section data-section="access">
      <h3>Tokens and pairing</h3>
      ${
        androidApp === undefined
          ? nothing
          : html`<div class="item" data-app-address>
              <strong>Server address</strong>
              <span class="muted">${this.appUrl ?? ""}</span>
              <gw-button
                size="xs"
                appearance="outlined"
                variant="neutral"
                data-change-address
                @click=${() => void changeAppAddress()}
                >Change address</gw-button
              >
            </div>`
      }
      ${
        this.issued === undefined
          ? nothing
          : html`<gw-alert
              tone="success"
              data-secret
              heading=${`${this.issued.token.name}: copy this now`}
            >
              It won't be shown again.
              <gw-copy value=${Redacted.value(this.issued.secret)}></gw-copy>
              <gw-button
                slot="actions"
                size="small"
                appearance="outlined"
                variant="neutral"
                data-secret-done
                @click=${() => {
                  this.issued = undefined;
                }}
                >Done</gw-button
              >
            </gw-alert>`
      }
      <ul data-tokens>
        ${this.tokens.map(
          (each) =>
            html`<li class="item" data-token=${each.id}>
              <strong>${each.name}</strong>
              <gw-chip size="small">${each.scope}</gw-chip>
              ${
                each.machine === undefined
                  ? nothing
                  : html`<span class="muted">${each.machine}</span>`
              }
              <gw-button
                size="xs"
                appearance="outlined"
                variant="danger"
                data-revoke
                @click=${(event: Event) =>
                  this.confirm(event, {
                    heading: `Revoke ${each.name}?`,
                    text: "Anything using this token stops working.",
                    label: "Revoke",
                    run: () => this.revoke(each),
                  })}
                >Revoke</gw-button
              >
            </li>`,
        )}
      </ul>
      <div class="fields">
        ${this.text("token-name", "New token name", this.tokenName, (value) => {
          this.tokenName = value;
        })}
        <gw-select
          label="Scope"
          data-field="token-scope"
          .value=${token.scope}
          .options=${scopeOptions}
          @change=${(event: Event) => {
            this.tokenForm = { ...token, scope: valueOf(event) };
          }}
        ></gw-select>
        ${
          token.scope === "worker"
            ? this.text(
                "token-machine",
                "Machine",
                token.machine,
                (machine) => {
                  this.tokenForm = { ...token, machine };
                },
              )
            : nothing
        }
      </div>
      <div class="row">
        <gw-button size="small" data-issue @click=${() => this.issue()}
          >Issue token</gw-button
        >
        ${this.note("tokens")}
      </div>
      <h4>Pair a phone or machine</h4>
      <div class="fields">
        <gw-select
          label="Scope"
          data-field="pair-scope"
          .value=${pair.scope}
          .options=${scopeOptions}
          @change=${(event: Event) => {
            this.pairForm = { ...pair, scope: valueOf(event) };
          }}
        ></gw-select>
        ${
          pair.scope === "worker"
            ? this.text("pair-machine", "Machine", pair.machine, (machine) => {
                this.pairForm = { ...pair, machine };
              })
            : nothing
        }
      </div>
      <div class="row">
        <gw-button size="small" data-pair @click=${() => this.pair()}
          >Start pairing</gw-button
        >
        ${this.note("pairing")}
      </div>
      ${
        this.pairing === undefined
          ? nothing
          : html`<gw-pairing
              data-pairing
              code=${this.pairing.code}
              link=${pairingLink(
                new URL(location.href).searchParams.get("server") ??
                  document.baseURI,
                this.pairing.code,
              )}
              expires=${DateTime.formatIso(this.pairing.expiresAt)}
              label=${`Pairing code for ${this.pairing.scope}`}
            ></gw-pairing>`
      }
    </section>`;
  }

  private machinesSection() {
    return html`<section data-section="machines">
      <h3>Machines</h3>
      <p class="muted" data-versions>
        Server ${this.running ?? "unknown"}, this dashboard ${buildVersion}
      </p>
      <ul data-machines>
        ${this.machines.map(
          (machine) =>
            html`<li class="item" data-machine=${machine.id}>
              <strong>${machine.id}</strong>
              <gw-chip
                size="small"
                tone=${machine.connected ? "success" : "neutral"}
                >${machine.connected ? "Connected" : "Offline"}</gw-chip
              >
              <span class="muted"
                >${machine.version},
                ${machine.capabilities.runners.join(" and ")},
                ${machine.placement.lanes} lanes</span
              >
            </li>`,
        )}
      </ul>
    </section>`;
  }

  private backupsSection() {
    return html`<section data-section="backups">
      <h3>Backups</h3>
      <div class="row">
        <gw-button size="small" data-backup-now @click=${() => this.backUp()}
          >Back up now</gw-button
        >
        ${this.note("backups")}
      </div>
      <ul data-backups>
        ${this.backups.map(
          (backup) =>
            html`<li class="item" data-backup=${backup.id}>
              <span>${DateTime.formatIso(backup.at)}</span>
              <span class="muted">${backup.bytes} bytes</span>
              <gw-chip
                size="small"
                tone=${backup.integrity === "ok" ? "success" : "danger"}
                >${backup.integrity === "ok" ? "Integrity ok" : "Integrity failed"}</gw-chip
              >
            </li>`,
        )}
      </ul>
    </section>`;
  }

  /** Subscribes this browser to pushes: asks for permission, then subscribes with the server's key (replacing one made with another) and tells the server. */
  private subscribeHere() {
    if (
      !("serviceWorker" in navigator) ||
      !("PushManager" in window) ||
      !("Notification" in window)
    ) {
      this.say("notifications", {
        tone: "bad",
        text: "This browser can't receive notifications.",
      });

      return;
    }

    const label = this.deviceName.trim() || "This browser";

    // Only a press may ask for permission, so it asks before anything else runs
    void Notification.requestPermission().then((permission) => {
      if (permission !== "granted") {
        this.say("notifications", {
          tone: "bad",
          text: "Notifications are blocked for this site in the browser.",
        });

        return;
      }

      this.call(
        "notifications",
        Effect.gen(function* () {
          const service = yield* Notifier.Service;
          const key = yield* service.publicKey();

          const registration = yield* Effect.tryPromise({
            try: () => navigator.serviceWorker.getRegistration(),
            catch: () => "The browser has no service worker for this page.",
          });

          if (registration === undefined)
            return yield* Effect.fail(
              "The browser has no service worker for this page.",
            );

          const made = yield* Effect.tryPromise({
            try: async () => {
              // One made with another key, such as the server's last, can't be reused
              await (
                await registration.pushManager.getSubscription()
              )?.unsubscribe();

              return registration.pushManager.subscribe({
                userVisibleOnly: true,
                applicationServerKey: key,
              });
            },
            catch: () => "The browser couldn't subscribe to pushes.",
          });

          const { endpoint, keys } = made.toJSON();
          const p256dh = keys?.["p256dh"];
          const auth = keys?.["auth"];

          if (
            endpoint === undefined ||
            p256dh === undefined ||
            auth === undefined
          )
            return yield* Effect.fail("The browser gave no push keys.");

          return yield* service.subscribe({
            endpoint,
            keys: { p256dh, auth },
            label,
          });
        }),
        (subscribed) => {
          this.subscriptions = [
            ...this.subscriptions.filter((each) => each.id !== subscribed.id),
            subscribed,
          ];

          return "This device is subscribed.";
        },
        (error) => error,
      );
    });
  }

  /** Turns this phone's pushes on or off through the Android app, which subscribes with its own token; then reads the devices again, as the app has changed the server's list. */
  private togglePhonePush() {
    if (appPush === undefined || this.phoneBusy) return;

    this.phoneBusy = true;

    void (
      this.phonePush === "subscribed"
        ? appPush.unsubscribe()
        : appPush.subscribe()
    )
      .then((state) => {
        this.phonePush = state;
        this.call(
          "notifications",
          Effect.flatMap(Notifier.Service, (service) =>
            service.subscriptions(),
          ),
          (subscriptions) => {
            this.subscriptions = subscriptions;

            return undefined;
          },
          () => "Couldn't read the devices.",
        );
      })
      .catch(() => {
        // The app changed nothing, so the list stays as it is and the note stays up
        this.say("notifications", {
          tone: "bad",
          text: "The app couldn't change this phone's notifications.",
        });
      })
      .finally(() => {
        this.phoneBusy = false;
      });
  }

  /** What this phone's own switch says of its pushes. */
  private phoneControls() {
    return html`<div class="fields">
      <gw-button
        data-phone-push
        ?loading=${this.phoneBusy}
        ?disabled=${
          this.phonePush === undefined ||
          this.phonePush === "denied" ||
          this.phonePush === "unsupported"
        }
        @click=${() => this.togglePhonePush()}
        >${
          this.phonePush === "subscribed"
            ? "Turn off notifications on this phone"
            : "Turn on notifications on this phone"
        }</gw-button
      >
      <span class="muted">${phoneHints[this.phonePush ?? "default"]}</span>
    </div>`;
  }

  /** Turns one group of pushes on or off for one device. */
  private setCategory(
    subscription: Subscribed,
    category: Category,
    on: boolean,
  ) {
    const now = subscription.categories ?? [];

    const categories = Category.literals.filter((each) =>
      each === category ? on : now.includes(each),
    );

    this.call(
      "notifications",
      Effect.flatMap(Notifier.Service, (service) =>
        service.setCategories({ id: subscription.id, categories }),
      ),
      (subscribed) => {
        this.subscriptions = this.subscriptions.map((each) =>
          each.id === subscribed.id ? subscribed : each,
        );

        return undefined;
      },
      () => "That device is no longer subscribed.",
    );
  }

  private notificationsSection() {
    return html`<section data-section="notifications">
      <h3>Notifications</h3>
      ${
        androidApp === undefined
          ? html`<div class="fields">
              ${this.text(
                "device-name",
                "This device's name",
                this.deviceName,
                (value) => {
                  this.deviceName = value;
                },
                { hint: "Shown in this list. Defaults to This browser." },
              )}
              <gw-button
                data-subscribe-here
                @click=${() => this.subscribeHere()}
                >Subscribe this device</gw-button
              >
            </div>`
          : this.phoneControls()
      }
      <ul data-subscriptions>
        ${this.subscriptions.map(
          (subscription) =>
            html`<li class="item" data-subscription=${subscription.id}>
              <strong
                >${subscription.label === "" ? subscription.id : subscription.label}</strong
              >
              <span class="muted">${DateTime.formatIso(subscription.at)}</span>
              <gw-button
                size="xs"
                appearance="outlined"
                variant="danger"
                data-unsubscribe
                @click=${(event: Event) =>
                  this.confirm(event, {
                    heading: "Unsubscribe this device?",
                    text: "It stops getting notifications until it subscribes again.",
                    label: "Unsubscribe",
                    run: () => this.unsubscribe(subscription),
                  })}
                >Unsubscribe</gw-button
              >
              <div class="categories" data-categories>
                ${Category.literals.map(
                  (category) =>
                    html`<gw-switch
                      label=${categoryLabels[category]}
                      data-category=${category}
                      .checked=${live(
                        (subscription.categories ?? []).includes(category),
                      )}
                      @change=${(event: Event) =>
                        this.setCategory(
                          subscription,
                          category,
                          checkedOf(event),
                        )}
                    ></gw-switch>`,
                )}
              </div>
            </li>`,
        )}
      </ul>
      ${
        this.subscriptions.length === 0
          ? html`<gw-empty-state heading="No device is subscribed"
              >Subscribe this device above, or another from its own
              dashboard.</gw-empty-state
            >`
          : nothing
      }
      ${this.note("notifications")}
    </section>`;
  }

  override render() {
    if (!this.loaded)
      return html`<gw-skeleton-lines
        lines="6"
        aria-busy="true"
      ></gw-skeleton-lines>`;

    return html`<div class="stack">
      ${this.form === undefined ? nothing : this.settingsSection(this.form)}
      ${
        this.profilesForm === undefined
          ? nothing
          : this.modelsSection(this.profilesForm)
      }
      <upkeep-chat-settings></upkeep-chat-settings>
      <section data-section="coordinators">
        <h3>Coordinators</h3>
        ${this.coordinators.map((found) => this.coordinatorBlock(found))}
      </section>
      ${this.accessSection()} ${this.machinesSection()} ${this.backupsSection()}
      ${this.notificationsSection()}
      <gw-popover
        confirm
        heading=${this.asking?.heading ?? ""}
        ${ref(this.keepPopover)}
        @close=${this.answered}
      >
        <p>${this.asking?.text}</p>
        <gw-button
          slot="actions"
          size="small"
          variant="danger"
          value="confirm"
          data-confirm
          >${this.asking?.label ?? "Confirm"}</gw-button
        >
      </gw-popover>
    </div>`;
  }
}

if (customElements.get("upkeep-settings") === undefined)
  customElements.define("upkeep-settings", SettingsSheet);
