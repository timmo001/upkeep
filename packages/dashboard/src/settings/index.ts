/**
 * The Settings sheet, `<upkeep-settings>`: every time and rule as a setting,
 * the model profiles, each coordinator's description, remit and workers'
 * machines, tokens and
 * pairing, the machines (a card each, `<upkeep-machine-cards>`, and the load
 * limits), backups and notification subscriptions. It is as wide as
 * the window and still over it, with the sections in a list on the left (each
 * with its icon, a line of what is in it and a count where one helps) and the
 * picked one on the right; below 60rem the list fills the sheet and a section
 * opens as a page of its own with a back chevron. A search above the list
 * finds one setting by its label or help across every section, and jumps to
 * it. The picked section is in the address (`?section=`) and is the sheet's
 * own place in history, so Back steps out of it where it is a page.
 *
 * It loads what it shows once when opened and writes through the server's
 * own calls; nothing here picks a model or invents a default. The fields hold
 * text and are decoded against the real schemas on save (`form.ts`), so a
 * field can't say more than the server accepts. Each form saves on its own; a
 * section with edits that aren't saved has a dot in the list, and leaving it
 * or closing the sheet asks first. A remit change shows where
 * `coordinators.route` sends a sample of repos, paths and machines now and
 * after, and warns of a clash before saving; `RemitClash` from the server
 * shows too. An issued token's secret shows once, in this element's memory
 * only. Inside the Android app Notifications also shows the server address
 * with Change address, and switches this phone's notifications through the
 * app (which subscribes with its own token) where a browser subscribes itself.
 */
import type {
  Coordinator,
  UpdateCoordinator,
} from "@upkeep/api/coordinators/Schema";
import { route } from "@upkeep/api/coordinators/route";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import type { CoordinatorId } from "@upkeep/api/ids";
import { AutomationId, MachineId } from "@upkeep/api/ids";
import type {
  Ranked,
  Recommendations,
  RoleRecommendation,
  Task,
} from "@upkeep/api/infra/Recommendations";
import type {
  AccessToken,
  Backup,
  IssuedToken,
  LoadLimits,
  Pairing,
  Profiles,
  Settings,
  TokenScope,
} from "@upkeep/api/infra/Schema";
import {
  defaultLoadLimits,
  defaultMinFreeDiskGb,
  NewToken,
  Profiles as ProfilesSchema,
  SettingsSave,
  StartPairing,
} from "@upkeep/api/infra/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import type { Machine } from "@upkeep/api/machines/Schema";
import * as Machines from "@upkeep/api/machines/Service";
import {
  Category,
  DeviceKind,
  type Subscribed,
  type Computer,
  computerCategories,
} from "@upkeep/api/notifier/Schema";
import * as Notifier from "@upkeep/api/notifier/Service";
import type { Home } from "@upkeep/api/requests/Schema";
import * as Requests from "@upkeep/api/requests/Service";
import { Fired } from "@upkeep/api/runs/Schema";
import * as Runs from "@upkeep/api/runs/Service";
import type { ModelInfo, Role } from "@upkeep/api/sessions/Schema";
import {
  DateTime,
  Effect,
  Match,
  Option,
  Predicate,
  Redacted,
  Schema,
  Struct,
} from "effect";
import { patched } from "../search/patched.ts";
import {
  androidApp,
  appAddress,
  appPush,
  changeAppAddress,
} from "../android-app.ts";
import type { ShellPushState } from "@timmo001/groundwork-mobile/view";
import { sheetQuery } from "@timmo001/groundwork-ui/adaptive.ts";
import { withViewTransition } from "@timmo001/groundwork-ui/motion.ts";
import { pairingLink } from "./pairing.ts";
import { css, html, LitElement, nothing, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { repeat } from "lit/directives/repeat.js";
import { ifDefined } from "lit/directives/if-defined.js";
import { createRef, ref } from "lit/directives/ref.js";
import "./chat.ts";
import "./saved-answers.ts";
import "./sign-ins.ts";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-control-group.ts";
import "@timmo001/groundwork-ui/define/gw-copy.ts";
import "@timmo001/groundwork-ui/define/gw-dialog.ts";
import "@timmo001/groundwork-ui/define/gw-dot.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-pairing.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-select.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import "@timmo001/groundwork-ui/define/gw-sortable.ts";
import { GwSortable } from "@timmo001/groundwork-ui/gw-sortable.ts";
import "@timmo001/groundwork-ui/define/gw-table.ts";
import type { GwDialog } from "@timmo001/groundwork-ui/gw-dialog.ts";
import { GwSelect } from "@timmo001/groundwork-ui/gw-select.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import type { TableColumn } from "@timmo001/groundwork-ui/gw-table.ts";
import { memoised, since } from "../live/support.ts";
import {
  phArrowDown,
  phArrowUp,
  phCaretLeft,
  phPlus,
  phTrash,
} from "../icons.ts";
import {
  checkedOf,
  foundStyles,
  markedMs,
  type Services,
  Sheet,
  sheetStyles,
  valueOf,
} from "../search/sheet.ts";
import { buildVersion } from "../shell/build-version.ts";
import { serverUrl } from "../shell/contexts.ts";
import type { Guard } from "../shell/guard.ts";
import "../machines/cards.ts";
import type { Remote } from "../shell/remote.ts";
import { ContextConsumer } from "@lit/context";
import { inOrder } from "../shell/order.ts";
import { homeContext } from "../shell/home.ts";
import { markFor, marksContext } from "../shell/marks.ts";
import { movingContext } from "../shell/moves.ts";
import "@timmo001/groundwork-ui/define/gw-split-layout.ts";
import {
  carryWidth,
  Leaving,
  pagedQuery,
  splitLayoutStyles,
} from "../shell/split-pages.ts";
import { serverVersion } from "../shell/version.ts";
import "../sessions/rename.ts";
import type { RenameDialog } from "../sessions/rename.ts";
import "./machine-limits.ts";
import type { MachineLimitsDialog } from "./machine-limits.ts";
import { loadFirst } from "../models/load.ts";
import { askOrder, nameOf } from "../models/pick.ts";
import "../models/picker.ts";
import type { ModelPick } from "../models/picker.ts";
import {
  candidate,
  fromLimitsForm,
  type LimitsForm,
  type Lists,
  type ProfilesForm,
  profilesCandidate,
  roles,
  sameProfilesForm,
  type SettingsForm,
  toForm,
  toLimitsForm,
  toProfilesForm,
  weekdays,
  withEntry,
  withEntryAt,
  withEntryMoved,
  withoutEntry,
} from "./form.ts";
import {
  addedText,
  appliedText,
  contextText,
  orderText,
  places,
  placeText,
  positionsOf,
  scoreLines,
  sourceName,
  sourceText,
  standingIn,
  unorderedText,
  withModelAt,
} from "./recommended.ts";
import {
  clashes,
  parseRemit,
  type RemitTexts,
  remitTexts,
  samples,
  sameRemit,
  subjectText,
} from "./remit.ts";
import {
  categoryHelp,
  find,
  isSection,
  type SectionId,
  sectionIds,
  sections,
  type Setting,
  settingsOf,
} from "./sections.ts";
import { pushDetail, pushRow } from "../shell/entry.ts";

interface Note {
  readonly tone: "ok" | "bad";
  readonly text: string;
}

/** The models Settings offers, and the machine they came from, or why none could be listed. */
interface ModelList {
  readonly machine: string | undefined;
  readonly models: ReadonlyArray<ModelInfo> | undefined;
  readonly problem: string | undefined;
  readonly loading: boolean;
}

/** One list of models in the Models form: a role's global list, or what a coordinator or repository sets for a role. */
type ListRef =
  | { readonly where: "roles"; readonly role: Role }
  | {
      readonly where: "overrides" | "repos";
      readonly key: string;
      readonly role: Role;
    };

interface CoordForm {
  readonly name: string;
  readonly description: string;
  readonly texts: RemitTexts;
  /** The machines its workers use, in order. */
  readonly machines: ReadonlyArray<MachineId>;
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
  /** A light user's Home Assistant person, or blank. */
  readonly person: string;
}

/** A pairing names a light user or Home Assistant before the code is redeemed. */
interface Pairs extends Scoped {
  readonly name: string;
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
  "light",
  "home-assistant",
];

const scopeLabel = (scope: string) =>
  scope === "home-assistant" ? "Home Assistant" : scope;

const homeAssistantCan =
  "Sends requests, and sees what needs you and what's working. It can't read your work or answer for you.";

const decodeSettings = Schema.decodeUnknownOption(SettingsSave);
const decodeProfiles = Schema.decodeUnknownOption(ProfilesSchema);
const decodeToken = Schema.decodeUnknownOption(NewToken);
const decodePairing = Schema.decodeUnknownOption(StartPairing);

const scopeOptions = scopes.map((scope) => ({
  value: scope,
  label: scopeLabel(scope),
}));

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

const widthKey = "upkeep.settings.list.width";

const sameOrder = (
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string> | undefined,
) => JSON.stringify(a) === JSON.stringify(b ?? []);

/** How long a jump from the search waits for its setting to be drawn, or for the answer to the question before it. */
const markWaitMs = 5000;

/** What a section page leaves on its history entry, so Back returns to the list. */
const fromList = "upkeepSettingsFromList";

const pushedByList = () =>
  Option.isSome(
    Schema.decodeUnknownOption(
      Schema.Struct({ [fromList]: Schema.Literal(true) }),
    )(history.state),
  );

const sectionIn = (url: URL) => {
  const asked = url.searchParams.get("section");

  return isSection(asked) ? asked : undefined;
};

/** The keys that move between the sections. */
const moves: ReadonlyArray<string> = ["ArrowUp", "ArrowDown", "Home", "End"];

const slide = (from: SectionId | undefined, to: SectionId | undefined) =>
  to === undefined ||
  (from !== undefined && sectionIds.indexOf(to) < sectionIds.indexOf(from))
    ? "gw-back"
    : "gw-forward";

export class SettingsSheet extends Sheet implements Guard {
  static override readonly properties = {
    loaded: { state: true },
    saved: { state: true },
    form: { state: true },
    limits: { state: true },
    profilesForm: { state: true },
    recommendations: { state: true },
    recommending: { state: true },
    added: { state: true },
    applyAt: { state: true },
    applyModel: { state: true },
    refresh: { state: true },
    modelList: { state: true },
    openBlocks: { state: true },
    repoToAdd: { state: true },
    coordinators: { state: true },
    coordForms: { state: true },
    previews: { state: true },
    tokens: { state: true },
    home: { state: true },
    me: { state: true },
    backups: { state: true },
    machines: { state: true },
    subscriptions: { state: true },
    computers: { state: true },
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
    section: { state: true },
    coordinator: { state: true },
    query: { state: true },
    cursor: { state: true },
    narrow: { state: true },
  };

  static override readonly styles = [
    sheetStyles,
    foundStyles,
    css`
      :host {
        display: flex;
        flex: 1 1 auto;
        flex-direction: column;
        min-height: 0;
        padding: 0;
      }

      /* A bottom sheet has no height of its own to fill: the panes scroll in what it allows */
      :host([data-bottom]) {
        flex: none;
        block-size: var(
          --gw-sheet-body-height,
          calc(min(var(--gw-sheet-height, 85vh), 100dvh) - 3.5rem)
        );
      }

      ${splitLayoutStyles}

      /* Named only while a section is changing, so no other transition
         (the sheet's own) has this page in it */
      :host([data-moving]) gw-split-layout[paged] > [slot],
      :host([data-moving]) gw-split-layout:not([paged]) > [slot="detail"] {
        view-transition-name: upkeep-settings-page;
        view-transition-class: gw-page;
      }

      .list {
        display: flex;
        flex-direction: column;
        block-size: 100%;
        min-height: 0;
      }
      .search {
        flex: none;
        padding: var(--gw-space-1) var(--gw-space-2) var(--gw-space-2);
      }

      .rows {
        display: grid;
        flex: 1;
        gap: 2px;
        align-content: start;
        min-height: 0;
        padding: 0 var(--gw-space-2) var(--gw-space-4);
        overflow: hidden auto;
        overscroll-behavior: contain;
      }

      /* The sidebar's rows and the coordinators beside theirs, not a section's row of buttons */
      :is(.rows, .picker) > .row {
        display: grid;
        grid-template-columns: auto minmax(0, 1fr) auto;
        grid-template-areas:
          "icon title end"
          "icon hint end";
        column-gap: var(--gw-space-3);
        align-items: center;
        width: 100%;
        min-height: var(--gw-target-min, 2.75rem);
        padding: var(--gw-space-2) var(--gw-space-3);
        font: inherit;
        color: var(--gw-color-text-primary);
        text-align: start;
        cursor: pointer;
        background: none;
        border: 0;
        border-radius: var(--gw-radius-control);
      }

      :is(.rows, .picker) > .row:hover {
        background: var(--gw-color-fill-neutral-hovered);
      }

      :is(.rows, .picker) > .row[aria-current="true"] {
        background: var(--gw-color-fill-accent-quiet);
      }

      :is(.rows, .picker) > .row:focus-visible {
        outline: var(--gw-focus-width) solid var(--gw-color-focus);
        outline-offset: calc(-1 * var(--gw-focus-width));
      }

      .row svg {
        grid-area: icon;
        inline-size: 1.25rem;
        block-size: 1.25rem;
        fill: currentColor;
        color: var(--gw-color-text-secondary);
      }

      .row[aria-current="true"] svg {
        color: var(--gw-color-accent);
      }

      .row .title {
        grid-area: title;
        min-width: 0;
        overflow: hidden;
        color: var(--gw-color-text-strong);
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .row[aria-current="true"] .title {
        font-weight: var(--gw-font-weight-strong);
      }

      .row .hint {
        grid-area: hint;
        min-width: 0;
        overflow: hidden;
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .row .end {
        display: flex;
        grid-area: end;
        gap: var(--gw-space-2);
        align-items: center;
        font-size: var(--gw-font-size-s);
        font-variant-numeric: tabular-nums;
        color: var(--gw-color-text-secondary);
      }

      .none {
        padding: var(--gw-space-4) var(--gw-space-3);
        color: var(--gw-color-text-secondary);
      }

      .page-title {
        position: sticky;
        inset-block-start: 0;
        z-index: 1;
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1) var(--gw-space-2);
        align-items: center;
        margin-block-end: var(--gw-space-3);
        padding-block: var(--gw-space-2);
        background: var(--gw-sheet-background, var(--gw-color-surface-overlay));
        border-block-end: var(--gw-border-width) solid
          var(--gw-color-border-quiet);
      }

      .page-title h2 {
        flex: 1 1 8rem;
        min-width: 0;
        margin: 0;
        font-size: var(--gw-font-size-l);
        color: var(--gw-color-text-strong);
        overflow-wrap: anywhere;
      }

      .back {
        flex: none;
      }

      section {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        max-width: 56rem;
        container-type: inline-size;
        gap: var(--gw-space-4);
      }

      h3 {
        padding-block-start: var(--gw-space-2);
      }

      .group {
        display: grid;
        gap: var(--gw-space-3);
        padding-block-end: var(--gw-space-3);
        border-block-end: var(--gw-border-width) solid
          var(--gw-color-border-quiet);
      }

      .group:last-of-type {
        border-block-end: 0;
      }

      /* On a narrow page the days are single letters, so all seven fit on one row */
      .short {
        display: none;
      }

      @container (max-width: 26rem) {
        .full {
          display: none;
        }

        .short {
          display: inline;
        }
      }

      .fields {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr));
        gap: var(--gw-space-3);
        align-items: start;
      }

      .pick-label {
        font-size: var(--gw-font-size-s);
        font-weight: var(--gw-font-weight-strong);
      }

      .pick-hint {
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-xs);
      }

      /* Models: each role's list, then the overrides that open */
      .roles,
      .overrides,
      .override-lists {
        display: grid;
        gap: var(--gw-space-4);
      }

      .roles {
        grid-template-columns: repeat(auto-fit, minmax(min(20rem, 100%), 1fr));
        align-items: start;
      }

      .models {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-2);
        min-inline-size: 0;
      }

      .entries {
        display: grid;
        gap: var(--gw-space-2);
        margin: 0;
        padding: 0;
        list-style: none;
      }

      .entry {
        display: grid;
        grid-template-columns: auto minmax(0, 1fr) auto;
        align-items: center;
        gap: var(--gw-space-2);
        min-inline-size: 0;
      }

      .rank {
        min-inline-size: 1.25rem;
        color: var(--gw-color-text-secondary);
        font-size: var(--gw-font-size-s);
        text-align: center;
      }

      .entry-tools {
        display: flex;
        gap: max(var(--gw-space-1), calc(var(--gw-target-min, 0px) - 2rem));
      }

      /* Where the row is too narrow for the tools beside the model, they go under it */
      @container (max-width: 32rem) {
        .entry {
          grid-template-columns: auto minmax(0, 1fr);
        }

        .entry-tools {
          grid-column: 2;
        }
      }

      .entry-add {
        display: flex;
      }

      .override {
        border: var(--gw-border-width) solid var(--gw-color-border-quiet);
        border-radius: var(--gw-radius-control);
        padding: var(--gw-space-2) var(--gw-space-3);
      }

      .override summary {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--gw-space-1) var(--gw-space-3);
        min-block-size: max(var(--gw-target-min, 0px), var(--gw-space-8));
        cursor: pointer;
      }

      .override summary:focus-visible {
        outline: var(--gw-focus-width) solid var(--gw-color-focus);
        outline-offset: 2px;
      }

      .override-name {
        font-weight: var(--gw-font-weight-strong);
      }

      .override-lists {
        padding-block: var(--gw-space-3) var(--gw-space-1);
      }

      .repo-add {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        align-items: end;
      }

      /* Recommended: where the lists stand on the rankings, from each role's heading into a dialog */
      .role-head {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--gw-space-2) var(--gw-space-3);
      }

      .group.rankings {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--gw-space-2) var(--gw-space-3);
      }

      .sources,
      .ranked-list,
      .figures {
        display: grid;
        gap: var(--gw-space-1);
        margin: 0;
        padding: 0;
        list-style: none;
      }

      .recommended-body {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: var(--gw-space-3);
      }

      .ranked-list {
        grid-template-columns: minmax(0, 1fr);
        gap: var(--gw-space-3);
        min-inline-size: 0;
      }

      .ranked-list > li + li {
        padding-block-start: var(--gw-space-3);
        border-block-start: var(--gw-border-width) solid
          var(--gw-color-border-quiet);
      }

      .apply > gw-select {
        flex: 1 1 10rem;
        min-inline-size: 0;
      }

      /* A provider's ids are long, so it has a line of its own */
      .apply > gw-select[data-apply-model] {
        flex-basis: 100%;
      }

      .ranked {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: var(--gw-space-1);
        min-inline-size: 0;
      }

      .ranked-head {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--gw-space-1) var(--gw-space-2);
      }

      .ranked-name {
        font-weight: var(--gw-font-weight-strong);
      }

      .apply,
      .refresh {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        align-items: end;
      }

      .refresh {
        align-items: center;
      }

      /* Where Save is: in the detail's header row, in view as the form scrolls */
      .save {
        display: flex;
        flex: 0 1 auto;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        align-items: center;
        justify-content: flex-end;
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

      /* In the switches' place, on a device that has none */
      .gets {
        flex: 1 0 100%;
      }

      /* Coordinators: a list beside the one being edited, and a menu above it where there is no room */
      .coordinators {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: var(--gw-space-4);
        align-items: start;
      }

      .coordinators > .picker {
        display: none;
      }

      @container (min-width: 44rem) {
        .coordinators {
          grid-template-columns: 14rem minmax(0, 1fr);
        }

        .coordinators > .picker {
          display: grid;
          gap: 2px;
        }

        .coordinators > .menu {
          display: none;
        }
      }

      .coordinator {
        display: grid;
        gap: var(--gw-space-3);
        min-width: 0;
      }

      .picker .row {
        grid-template-columns: minmax(0, 1fr) auto;
        grid-template-areas: "title end";
      }
    `,
  ];

  declare private loaded: boolean;
  declare private saved: Settings | undefined;
  declare private form: SettingsForm | undefined;
  /** Unsaved edits to the load limits; without any, the fields show what's saved. */
  declare private limits: LimitsForm | undefined;
  declare private profilesForm: ProfilesForm | undefined;
  /** What model-check last wrote: how each role's models and the best few others score. Read-only; only Add puts one in a list. */
  declare private recommendations: Recommendations | undefined;
  /** The role the recommendations dialog was last opened for. */
  declare private recommending: Role | undefined;
  /** The models added from the dialog since it opened, by name. */
  declare private added: ReadonlySet<string>;
  /** Where a recommended model is put in its role's list, and which of its providers, where the person changed them; by role and name. */
  declare private applyAt: ReadonlyMap<string, string>;
  declare private applyModel: ReadonlyMap<string, string>;
  /** Refresh: asked of the server and not answered yet, or what it said. */
  declare private refresh: "idle" | "asking" | "queued" | "waiting";
  declare private modelList: ModelList;
  /** Which coordinator and repository blocks of Models are open, where the person opened or closed one; the rest are open when they set a list. */
  declare private openBlocks: ReadonlyMap<string, boolean>;
  /** The repository picked to get an override of its own, until Add. */
  declare private repoToAdd: string;
  declare private coordinators: ReadonlyArray<Coordinator>;
  declare private coordForms: ReadonlyMap<CoordinatorId, CoordForm>;
  declare private previews: ReadonlyMap<CoordinatorId, Preview>;
  declare private tokens: ReadonlyArray<AccessToken>;
  /** Home Assistant's people and satellites, to pick from. */
  declare private home: Home;
  /** The token this page is using, which can't make itself light. */
  declare private me: string | undefined;
  declare private backups: ReadonlyArray<Backup>;
  declare private machines: ReadonlyArray<Machine>;
  declare private subscriptions: ReadonlyArray<Subscribed>;
  declare private computers: ReadonlyArray<Computer>;
  declare private running: string | undefined;
  declare private deviceName: string;
  declare private issued: IssuedToken | undefined;
  declare private pairing: Pairing | undefined;
  declare private tokenForm: Scoped;
  declare private tokenName: string;
  declare private pairForm: Pairs;
  declare private notes: ReadonlyMap<string, Note>;
  declare private asking: Asking | undefined;
  /** Where the Android app says this phone's pushes stand; unknown outside the app and until it answers. */
  declare private phonePush: ShellPushState | undefined;
  declare private phoneBusy: boolean;
  /** The server address the Android app opens. */
  declare private appUrl: string | undefined;
  /** The section the address names: none is the list of them, where there's no room to show both. */
  declare private section: SectionId | undefined;
  /** The coordinator being edited in Coordinators: the first until another is picked. */
  declare private coordinator: CoordinatorId | undefined;
  declare private query: string;
  /** The row the arrow keys are on. */
  declare private cursor: string | undefined;
  declare private narrow: boolean;

  private profiles: Profiles | undefined;
  private reads = 0;
  private confirmation: GwPopover | undefined;
  private readonly renamer = createRef<RenameDialog>();
  private readonly limiter = createRef<MachineLimitsDialog>();
  private readonly recommender = createRef<GwDialog>();

  /** The row to put the focus back on once the list is shown again. */
  private returnTo: string | undefined;
  private focusBack = false;
  /** The target of the jump that was last read, so a jump is read once. */
  private seenTarget: unknown;
  /** The setting a search jumped to, once its section is drawn. */
  private toMark: string | undefined;
  private markedId: string | undefined;
  private markUntil = 0;
  private marking: ReturnType<typeof setTimeout> | undefined;

  private readonly moving = new ContextConsumer(this, {
    context: movingContext,
    subscribe: true,
  });

  /** `coordinators` is kept in the page's order, which everything here lists them in. */
  private readonly marks = new ContextConsumer(this, {
    context: marksContext,
    subscribe: true,
  });
  private readonly homeCoordinator = new ContextConsumer(this, {
    context: homeContext,
    subscribe: true,
    callback: (home) => {
      this.coordinators = inOrder(this.coordinators ?? [], home);
    },
  });

  private readonly leaving = new Leaving(this);
  private readonly screen = window.matchMedia(pagedQuery);
  private readonly bottom = window.matchMedia(sheetQuery());

  /** Every setting there is, for the coordinators and kind of device, only when either changes. */
  private readonly index = memoised(
    (coordinators: ReadonlyArray<Coordinator>, app: boolean) => {
      const all = settingsOf(coordinators, app);

      return {
        all,
        byId: new Map(all.map((setting) => [setting.id, setting])),
      };
    },
  );

  private readonly keepPopover = (element: Element | undefined) => {
    this.confirmation = element instanceof GwPopover ? element : undefined;
  };

  /** Asks first, in a popover at `anchor` (in the middle without one); the action runs only when its confirm button closed the popover. */
  private ask(asking: Asking, anchor?: Element) {
    // Back and the sheet's close can ask while the dialog is up, over the question
    this.recommender.value?.close();
    this.asking = asking;
    this.confirmation?.show(anchor);
  }

  private confirm(event: Event, asking: Asking) {
    this.ask(
      asking,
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
    this.limits = undefined;
    this.profilesForm = undefined;
    this.recommendations = undefined;
    this.recommending = undefined;
    this.added = new Set();
    this.applyAt = new Map();
    this.applyModel = new Map();
    this.refresh = "idle";
    this.modelList = {
      machine: undefined,
      models: undefined,
      problem: undefined,
      loading: true,
    };
    this.coordinators = [];
    this.openBlocks = new Map();
    this.repoToAdd = "";
    this.coordForms = new Map();
    this.previews = new Map();
    this.tokens = [];
    this.home = { people: [], speakers: [] };
    this.me = undefined;
    this.backups = [];
    this.machines = [];
    this.subscriptions = [];
    this.computers = [];
    this.running = undefined;
    this.deviceName = "";
    this.issued = undefined;
    this.pairing = undefined;
    this.tokenForm = { scope: "cli", machine: "", person: "" };
    this.tokenName = "";
    this.pairForm = { scope: "dashboard", machine: "", name: "", person: "" };
    this.notes = new Map();
    this.asking = undefined;
    this.phonePush = undefined;
    this.phoneBusy = false;
    this.appUrl = undefined;
    this.section = sectionIn(new URL(location.href));
    this.coordinator = undefined;
    this.query = "";
    this.cursor = undefined;
    this.narrow = this.screen.matches;
    this.addEventListener("keydown", this.onKey);
    carryWidth(widthKey);
  }

  override connectedCallback() {
    super.connectedCallback();
    this.screen.addEventListener("change", this.onScreen);
    this.bottom.addEventListener("change", this.onScreen);
    window.addEventListener("popstate", this.onPop);
    this.onScreen();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.screen.removeEventListener("change", this.onScreen);
    this.bottom.removeEventListener("change", this.onScreen);
    window.removeEventListener("popstate", this.onPop);
    clearTimeout(this.marking);

    // The address names the section only while the sheet is open
    const url = new URL(location.href);

    if (url.searchParams.get("sheet") !== "settings") {
      url.searchParams.delete("section");
      history.replaceState(history.state, "", url);
    }
  }

  private readonly onScreen = () => {
    this.narrow = this.screen.matches;
    this.toggleAttribute("data-bottom", this.bottom.matches);
  };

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
        // A server older than this dashboard dies on a request it doesn't know
        Effect.ignoreCause,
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
            Effect.flatMap(Infra.Service, (service) =>
              service.recommendations(),
            ),
            (recommendations) => {
              this.recommendations = recommendations;
            },
          ),
          part(
            Effect.flatMap(Coordinators.Service, (service) => service.list()),
            (list) => {
              this.coordinators = inOrder(
                list.filter((found) => found.state === "active"),
                this.homeCoordinator.value,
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
            Effect.flatMap(Infra.Service, (service) => service.whoami()),
            (me) => {
              this.me = me.token;
            },
          ),
          part(
            Effect.flatMap(Requests.Service, (service) => service.home()),
            (home) => {
              this.home = home;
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
              this.readModels(remote);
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
            Effect.flatMap(Notifier.Service, (service) => service.computers()),
            (computers) => {
              this.computers = computers;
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
      data-find=${name}
      type=${extra.type ?? "text"}
      hint=${extra.hint ?? ""}
      ?multiline=${extra.multiline === true}
      rows=${extra.multiline === true ? 3 : 1}
      .value=${value}
      @input=${(event: Event) => set(valueOf(event))}
    ></gw-input>`;
  }

  /** What a setting is called and says it does, from the one list a search reads too. */
  private about(id: string) {
    const found = this.settingList().byId.get(id);

    return { label: found?.label ?? id, help: found?.help ?? "" };
  }

  private settingList() {
    return this.index(this.coordinators, androidApp !== undefined);
  }

  /** A text field of the settings or models, with its label and help from the list. */
  private field(
    id: string,
    value: string,
    set: (value: string) => void,
    extra: Omit<Field, "hint"> = {},
  ) {
    const { label, help } = this.about(id);

    return this.text(id, label, value, set, { ...extra, hint: help });
  }

  private check(name: string, value: boolean, set: (checked: boolean) => void) {
    const { label, help } = this.about(name);

    return html`<gw-switch
      label=${label}
      hint=${help}
      data-field=${name}
      data-find=${name}
      .checked=${live(value)}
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
      // The form keeps the edit, and a refusal says why
      (error) =>
        Predicate.isTagged(error, "SettingsRefused")
          ? error.message
          : "Not saved.",
    );
  }

  private settingsDirty() {
    return (
      this.form !== undefined &&
      (this.saved === undefined ||
        JSON.stringify(this.form) !== JSON.stringify(toForm(this.saved)))
    );
  }

  private limitsDirty() {
    return (
      this.limits !== undefined &&
      (this.saved === undefined ||
        JSON.stringify(this.limits) !==
          JSON.stringify(
            toLimitsForm(this.saved.loadLimits ?? defaultLoadLimits),
          ))
    );
  }

  private settingsSection(form: SettingsForm) {
    return html`<section data-section="times">
      <div class="group">
        <h3>Checks</h3>
        <div class="fields">
          ${this.check("check-on", form.checkOn, (checkOn) => this.edit({ checkOn }))}
          ${this.field("check-cron", form.checkCron, (checkCron) => this.edit({ checkCron }))}
          ${this.field("batch-entries", form.batchEntries, (batchEntries) => this.edit({ batchEntries }), { type: "number" })}
          ${this.field("batch-hours", form.batchHours, (batchHours) => this.edit({ batchHours }), { type: "number" })}
        </div>
      </div>
      <div class="group">
        <h3>Work time</h3>
        ${this.check("follows", form.follows, (follows) => this.edit({ follows }))}
        <gw-control-group label="Work days" data-days data-find="day-mon">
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
          ${this.field("start", form.start, (start) => this.edit({ start }), { type: "time" })}
          ${this.field("end", form.end, (end) => this.edit({ end }), { type: "time" })}
        </div>
      </div>
      <div class="group">
        <h3>Sessions and backups</h3>
        <div class="fields">
          ${this.coordinatorMachineField(form)}
          ${this.field("opener", form.opener, (opener) => this.edit({ opener }))}
          ${this.field("fresh", form.fresh, (fresh) => this.edit({ fresh }), { type: "number" })}
          ${this.field("kept", form.kept, (kept) => this.edit({ kept }), { type: "number" })}
        </div>
      </div>
      <div class="group">
        <h3>Herdr spaces</h3>
        <div class="fields" data-spaces>
          ${this.coordinators.map((found) =>
            this.field(
              `space-${found.id}`,
              form.spaces[found.id] ?? "",
              (space) =>
                this.edit({ spaces: { ...form.spaces, [found.id]: space } }),
            ),
          )}
        </div>
      </div>
      <div class="group">
        <h3>What Upkeep follows</h3>
        <div class="fields">
          ${this.field("repos", form.repos, (repos) => this.edit({ repos }), { multiline: true })}
          ${this.field("push-first", form.pushFirst, (pushFirst) => this.edit({ pushFirst }), { multiline: true })}
          ${this.field("interests", form.interests, (interests) => this.edit({ interests }), { multiline: true })}
        </div>
      </div>
      <div class="group">
        <h3>Requests from home</h3>
        <div class="fields">
          ${this.homeCoordinatorField(form)}
          ${this.field("owner", form.owner, (owner) => this.edit({ owner }))}
          ${this.personField(
            "owner-person",
            form.ownerPerson,
            (ownerPerson) => this.edit({ ownerPerson }),
            this.about("owner-person"),
          )}
          ${this.speakersField(form)}
        </div>
      </div>
    </section>`;
  }

  private homeCoordinatorField(form: SettingsForm) {
    const { label, help } = this.about("home-coordinator");
    const picked = form.homeCoordinator;

    const others = this.coordinators.filter((found) => found.id !== "general");

    return html`<gw-select
      label=${label}
      hint=${help}
      data-field="home-coordinator"
      data-find="home-coordinator"
      .value=${picked}
      .options=${[
        {
          value: "",
          label: "General",
          mark: markFor(this.marks.value, "general", "General"),
        },
        ...others.map((found) => ({
          value: found.id,
          label: found.name,
          mark: markFor(this.marks.value, found.id, found.name),
        })),
        // A retired one stays listed, so it can be seen and changed
        ...(picked === "" || others.some((found) => found.id === picked)
          ? []
          : [
              {
                value: picked,
                label: `${picked} (retired)`,
                mark: markFor(this.marks.value, picked, picked),
              },
            ]),
      ]}
      @change=${(event: Event) => {
        this.edit({ homeCoordinator: valueOf(event) });
      }}
    ></gw-select>`;
  }

  private speakersField(form: SettingsForm) {
    const { label, help } = this.about("speakers");
    const named = this.home.speakers;

    // One Home Assistant no longer names stays listed, so it can be taken off
    const gone = form.speakers.filter(
      (entity) => !named.some((speaker) => speaker.entity === entity),
    );

    return html`<gw-select
      multiple
      label=${label}
      hint=${help}
      data-field="speakers"
      data-find="speakers"
      placeholder="None"
      .values=${form.speakers}
      .options=${[
        ...named.map((speaker) => ({
          value: speaker.entity,
          label: speaker.name,
        })),
        ...gone.map((entity) => ({ value: entity, label: entity })),
      ]}
      @change=${(event: Event) => {
        if (event.target instanceof GwSelect)
          this.edit({ speakers: event.target.values });
      }}
    ></gw-select>`;
  }

  private editModels(part: Partial<ProfilesForm>) {
    if (this.profilesForm === undefined) return;

    this.profilesForm = { ...this.profilesForm, ...part };
    this.say("models", undefined);
  }

  private listIn(form: ProfilesForm, list: ListRef): ReadonlyArray<string> {
    if (list.where === "roles") return form.roles[list.role] ?? [];

    return form[list.where][list.key]?.[list.role] ?? [];
  }

  /** Changes one list of models, and nothing else. */
  private changeList(
    list: ListRef,
    change: (entries: ReadonlyArray<string>) => ReadonlyArray<string>,
  ) {
    const form = this.profilesForm;

    if (form === undefined) return;

    const entries = change(this.listIn(form, list));

    if (list.where === "roles")
      this.editModels({ roles: { ...form.roles, [list.role]: entries } });
    else if (list.where === "overrides")
      this.editModels({
        overrides: {
          ...form.overrides,
          [list.key]: { ...form.overrides[list.key], [list.role]: entries },
        },
      });
    else
      this.editModels({
        repos: {
          ...form.repos,
          [list.key]: { ...form.repos[list.key], [list.role]: entries },
        },
      });
  }

  private addRepo() {
    const form = this.profilesForm;

    if (form === undefined || this.repoToAdd === "") return;

    this.editModels({ repos: { ...form.repos, [this.repoToAdd]: {} } });
    this.openBlocks = new Map(this.openBlocks).set(
      `repos:${this.repoToAdd}`,
      true,
    );
    this.repoToAdd = "";
  }

  private removeRepo(slug: string) {
    const form = this.profilesForm;

    if (form === undefined) return;

    this.editModels({
      repos: Object.fromEntries(
        Object.entries(form.repos).filter(([each]) => each !== slug),
      ),
    });
  }

  private saveModels() {
    if (this.profilesForm === undefined) return;

    const decoded = decodeProfiles(profilesCandidate(this.profilesForm));

    if (Option.isNone(decoded)) {
      this.say("models", {
        tone: "bad",
        text: "Every role needs a model, written provider/model, with #variant if it has one.",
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

  private modelsDirty() {
    return (
      this.profilesForm !== undefined &&
      (this.profiles === undefined ||
        !sameProfilesForm(this.profilesForm, toProfilesForm(this.profiles)))
    );
  }

  private recommend(role: Role) {
    this.recommending = role;
    this.added = new Set();
    this.say("recommended", undefined);
    void this.updateComplete.then(() => this.recommender.value?.show());
  }

  /** Puts a recommended model into its role's global list at the place picked, as an edit the person still has to Save. */
  private applyRecommended(role: Role, ranked: Ranked) {
    const form = this.profilesForm;

    if (form === undefined) return;

    const key = `${role}:${ranked.name}`;
    const list = form.roles[role] ?? [];
    const model = this.applyModel.get(key) ?? ranked.models[0];

    const next = withModelAt(
      list,
      model,
      Number(this.applyAt.get(key) ?? list.length),
    );

    this.editModels({ roles: { ...form.roles, [role]: next } });
    this.say("models", {
      tone: "ok",
      text: appliedText(ranked.name, role, next, model),
    });
    this.added = new Set(this.added).add(ranked.name);

    // Its row, and the focus with it, is gone: what replaced it takes the focus
    void this.updateComplete.then(() =>
      this.found(`[data-added="${CSS.escape(ranked.name)}"]`)?.focus(),
    );
  }

  /** Queues model-check by hand, then reads the recommendations again until its run has written them. */
  private refreshRecommended() {
    const remote = this.remote.value;

    if (remote === undefined || this.refresh === "asking") return;

    this.refresh = "asking";
    this.say("recommended", undefined);

    const before = this.recommendations?.checkedAt;

    const poll = (tries: number): Effect.Effect<void, never, Services> =>
      tries >= 40
        ? Effect.sync(() => {
            this.refresh = "idle";
            this.say("recommended", {
              tone: "bad",
              text: "It hasn't finished yet. Check again in a few minutes.",
            });
          })
        : Effect.sleep("3 seconds").pipe(
            Effect.andThen(
              Effect.flatMap(Infra.Service, (service) =>
                service.recommendations(),
              ),
            ),
            Effect.flatMap((next) =>
              next.checkedAt !== undefined &&
              (before === undefined ||
                DateTime.toEpochMillis(next.checkedAt) >
                  DateTime.toEpochMillis(before))
                ? Effect.sync(() => {
                    this.recommendations = next;
                    this.refresh = "idle";
                    this.say("recommended", { tone: "ok", text: "Updated." });
                  })
                : poll(tries + 1),
            ),
          );

    const waitFor = poll(0);

    this.calls.run(
      remote,
      Effect.flatMap(Runs.Service, (runs) =>
        runs.queue({
          automation: AutomationId.make("model-check"),
          fired: Fired.cases.ByHand.make({ by: "dashboard" }),
        }),
      ).pipe(
        Effect.flatMap((queued) =>
          Effect.suspend(() =>
            Match.value(queued.decision).pipe(
              Match.tag("Refused", (decision) => {
                this.refresh = "idle";
                this.say("recommended", {
                  tone: "bad",
                  text: `Not started: model-check is ${decision.reason}.`,
                });

                return Effect.void;
              }),
              Match.tag("Deferred", () => {
                this.refresh = "idle";
                this.say("recommended", {
                  tone: "ok",
                  text: "Queued for work time. The figures update when it has run.",
                });

                return Effect.void;
              }),
              Match.orElse(() => {
                this.refresh = "waiting";
                this.say("recommended", {
                  tone: "ok",
                  text: "Checking now. The figures update when it finishes.",
                });

                return waitFor;
              }),
            ),
          ),
        ),
        Effect.catchTag("AutomationNotFound", () =>
          Effect.sync(() => {
            this.refresh = "idle";
            this.say("recommended", {
              tone: "bad",
              text: "This server has no model-check automation to run.",
            });
          }),
        ),
        Effect.catchCause(() =>
          Effect.sync(() => {
            this.refresh = "idle";
            this.say("recommended", {
              tone: "bad",
              text: "The server didn't answer.",
            });
          }),
        ),
      ),
    );
  }

  /** How long ago `at` was, as Settings says times. */
  private agoText(at: DateTime.Utc) {
    const ago = since(DateTime.toEpochMillis(at), Date.now());

    return ago === "now" ? "just now" : `${ago} ago`;
  }

  /** Refresh and what it said, on the page and in the dialog. */
  private refreshControl() {
    const busy = this.refresh === "asking" || this.refresh === "waiting";

    return html`<gw-button
        size="small"
        appearance="outlined"
        variant="neutral"
        data-refresh-recommended
        ?disabled=${busy}
        @click=${() => this.refreshRecommended()}
        >${busy ? "Checking" : "Refresh"}</gw-button
      >
      ${this.note("recommended")}`;
  }

  /** When the rankings were last read, a Refresh, and the names the table doesn't map. */
  private rankingsBlock() {
    const found = this.recommendations;

    return html`<div
      class="group rankings"
      data-recommended-status
      data-find="recommended-models"
      tabindex="-1"
    >
      ${
        found === undefined || found.checkedAt === undefined
          ? html`<span class="muted" data-recommended-empty
              >Recommended: nothing yet. Model check reads the rankings once a
              week.</span
            >`
          : html`<span class="muted" data-checked
              >Recommended: sources checked
              ${this.agoText(found.checkedAt)}</span
            >`
      }
      ${this.refreshControl()}
      ${
        found === undefined || found.unmapped.length === 0
          ? nothing
          : html`<span class="pick-hint" data-unmapped>
              Not mapped:
              ${found.unmapped
                .map(
                  (each) =>
                    `${each.name} (${sourceName(each.source)}, ${each.rank})`,
                )
                .join(", ")}.
            </span>`
      }
    </div>`;
  }

  private recommendationFor(role: Role) {
    return this.recommendations?.roles.find((found) => found.role === role);
  }

  /** A role heading's way into its recommendations, with how many there are to add. */
  private recommendButton(role: Role, form: ProfilesForm) {
    const entry = this.recommendationFor(role);

    if (entry === undefined) return nothing;

    const count = standingIn(form.roles[role] ?? [], entry).outside.length;

    return html`<gw-button
      size="small"
      appearance="outlined"
      data-recommend=${role}
      label=${`Recommended for ${role}${count === 0 ? "" : `, ${count} to add`}`}
      @click=${() => this.recommend(role)}
      >Recommended${
        count === 0
          ? nothing
          : html` <gw-chip size="xs" tone="accent" data-to-add
              >${count} to add</gw-chip
            >`
      }</gw-button
    >`;
  }

  /** One recommended model: its place in the role's list where it has one, its figures, and Add where it is offered. */
  private rankedRow(
    role: Role,
    ranked: Ranked,
    tasks: ReadonlyArray<Task>,
    list: ReadonlyArray<string>,
    offered: boolean,
  ) {
    const key = `${role}:${ranked.name}`;
    const lines = scoreLines(ranked.scores);
    const unordered = unorderedText(tasks, ranked.scores);
    const at = positionsOf(list, ranked.models);
    const choices = places(list);
    const model = this.applyModel.get(key) ?? ranked.models[0];

    return html`<li class="ranked" data-ranked=${key}>
      <div class="ranked-head">
        <span class="ranked-name">${ranked.name}</span>
        ${
          at.length === 0
            ? nothing
            : html`<gw-chip size="small" tone="accent" data-place
                >${placeText(at)}</gw-chip
              >`
        }
        ${
          ranked.problem === undefined
            ? nothing
            : html`<gw-chip size="small" tone="warning" data-problem
                >${ranked.problem === "retired" ? "Retired" : "Not served"}</gw-chip
              >`
        }
        ${
          ranked.context === undefined
            ? nothing
            : html`<span class="pick-hint"
                >${contextText(ranked.context)} context</span
              >`
        }
      </div>
      ${
        lines.length === 0
          ? html`<span class="pick-hint">No figures</span>`
          : html`<ul class="figures">
              ${lines.map(
                (line) =>
                  html`<li class="pick-hint" data-figures=${line.source}>
                    ${line.label}: ${line.text}
                  </li>`,
              )}
            </ul>`
      }
      ${
        lines.length === 0 || unordered === undefined
          ? nothing
          : html`<span class="pick-hint" data-unordered>${unordered}</span>`
      }
      ${
        !offered
          ? nothing
          : html`<div class="apply">
              ${
                ranked.models.length < 2
                  ? nothing
                  : html`<gw-select
                      label="Provider"
                      data-apply-model=${key}
                      .value=${model}
                      .options=${ranked.models.map((each) => ({
                        value: each,
                        label: each,
                      }))}
                      @change=${(event: Event) => {
                        this.applyModel = new Map(this.applyModel).set(
                          key,
                          valueOf(event),
                        );
                      }}
                    ></gw-select>`
              }
              <gw-select
                label="Put it"
                data-apply-at=${key}
                .value=${this.applyAt.get(key) ?? String(choices.length - 1)}
                .options=${choices}
                @change=${(event: Event) => {
                  this.applyAt = new Map(this.applyAt).set(key, valueOf(event));
                }}
              ></gw-select>
              <gw-button
                data-apply=${key}
                label=${`Add ${ranked.name}`}
                @click=${() => this.applyRecommended(role, ranked)}
                >Add</gw-button
              >
            </div>`
      }
    </li>`;
  }

  /** A role's models as the rankings see them: those to add first, then those in its list. */
  private recommendedBody(
    role: Role,
    entry: RoleRecommendation,
    list: ReadonlyArray<string>,
  ) {
    const found = this.recommendations;
    const { outside, inList, elsewhere } = standingIn(list, entry);
    const offered = new Set(outside);

    // A model just added leaves what it did where its row was
    const toAdd = entry.others.filter(
      (each) => offered.has(each) || this.added.has(each.name),
    );

    const rows = (models: ReadonlyArray<Ranked>) =>
      html`<ul class="ranked-list">
        ${models.map((each) => this.rankedRow(role, each, entry.tasks, list, false))}
      </ul>`;

    return html`<div class="recommended-body">
      <p class="pick-hint" data-recommended-order>${orderText(entry.tasks)}</p>
      ${
        entry.note === undefined
          ? nothing
          : html`<p class="pick-hint" data-recommended-note>${entry.note}</p>`
      }
      ${
        found === undefined || found.checkedAt === undefined
          ? nothing
          : html`<ul class="sources">
              ${found.sources.map(
                (source) =>
                  html`<li class="pick-hint" data-source=${source.id}>
                    ${sourceText(source)}
                  </li>`,
              )}
              <li class="pick-hint">
                Checked ${this.agoText(found.checkedAt)}
              </li>
            </ul>`
      }
      <div class="refresh">${this.refreshControl()}</div>
      <h3>Not in the list</h3>
      ${
        toAdd.length === 0
          ? html`<span class="pick-hint">None to suggest.</span>`
          : html`<ul class="ranked-list">
              ${repeat(
                toAdd,
                (each) => each.name,
                (each) =>
                  offered.has(each)
                    ? this.rankedRow(role, each, entry.tasks, list, true)
                    : html`<li>
                        <gw-alert
                          tone="success"
                          heading=${each.name}
                          data-added=${each.name}
                          tabindex="-1"
                          >${addedText(positionsOf(list, each.models)[0] ?? 0)}</gw-alert
                        >
                      </li>`,
              )}
            </ul>`
      }
      <h3>In the list</h3>
      ${
        inList.length === 0
          ? html`<span class="pick-hint">None of these is in it.</span>`
          : rows(inList)
      }
      ${
        elsewhere.length === 0
          ? nothing
          : html`<h3>In other lists</h3>
              ${rows(elsewhere)}`
      }
    </div>`;
  }

  /** Escape and Tab in the dialog are its own: the sheet around it would close on the one and move the focus on the other. */
  private readonly onRecommenderKey = (event: KeyboardEvent) => {
    if (event.key === "Escape" || event.key === "Tab") event.stopPropagation();
  };

  private recommendedDialog() {
    const role = this.recommending;

    const entry = role === undefined ? undefined : this.recommendationFor(role);

    // Its close is its own, not the sheet's around it. `live`, as closing keeps what Add did and so has nothing to discard
    return html`<gw-dialog
      ${ref(this.recommender)}
      live
      heading=${role === undefined ? "" : `Recommended for ${role}`}
      data-recommended=${role ?? nothing}
      @close=${(event: Event) => event.stopPropagation()}
      @keydown=${this.onRecommenderKey}
    >
      ${
        role === undefined || entry === undefined
          ? nothing
          : this.recommendedBody(
              role,
              entry,
              this.profilesForm?.roles[role] ?? [],
            )
      }
    </gw-dialog>`;
  }

  /** Reads the models of the first connected machine that can list some, newest read wins. */
  private readModels(remote: Remote | undefined = this.remote.value) {
    if (remote === undefined) return;

    const mine = ++this.reads;

    this.modelList = { ...this.modelList, loading: true };

    void loadFirst(
      remote,
      askOrder(this.machines).map((machine) => machine.id),
    ).then((loaded) => {
      if (mine !== this.reads) return;

      this.modelList =
        "models" in loaded
          ? {
              machine: loaded.machine,
              models: loaded.models,
              problem: undefined,
              loading: false,
            }
          : {
              machine: undefined,
              models: undefined,
              problem: loaded.problem,
              loading: false,
            };
    });
  }

  /** A model in a list: a picker of the machine's models, or the text it is written as when none could be listed. */
  private modelField(
    id: string,
    label: string,
    value: string,
    set: (value: string) => void,
  ) {
    const list = this.modelList;

    if (list.models === undefined && !list.loading)
      return this.text(id, label, value, set);

    return html`<upkeep-model-picker
      appearance="field"
      data-field=${id}
      label=${label}
      empty="Choose a model"
      .value=${value}
      .models=${list.models}
      ?loading=${list.loading}
      .problem=${list.problem}
      @model-open=${() => this.readModels()}
      @model-pick=${(event: CustomEvent<ModelPick>) => {
        event.stopPropagation();
        set(event.detail.value);
      }}
    ></upkeep-model-picker>`;
  }

  /**
   * One role's models in order: each a picker with its place in the order, and
   * buttons to move it up or down or take it out, then a button to add one.
   * Left empty, an override says it uses the list one level up.
   */
  private modelLists(
    list: ListRef,
    id: string,
    label: string,
    help: string,
    required: boolean,
    find?: string,
    action: TemplateResult | typeof nothing = nothing,
  ) {
    const form = this.profilesForm;
    const entries = form === undefined ? [] : this.listIn(form, list);
    const last = entries.length - 1;

    const tool = (
      op: "up" | "down" | "remove",
      index: number,
      icon: string,
      words: string,
      disabled: boolean,
      run: () => void,
    ) =>
      html`<gw-button
        size="small"
        appearance="plain"
        variant="neutral"
        labels="hide"
        label=${`${words} ${label} model ${index + 1}`}
        title=${words}
        icon=${icon}
        data-op=${op}
        data-list=${id}
        data-index=${index}
        ?disabled=${disabled}
        @click=${run}
        >${words}</gw-button
      >`;

    return html`<div
      class="models"
      role="group"
      aria-label=${label}
      tabindex=${ifDefined(find === undefined ? undefined : "-1")}
      data-find=${ifDefined(find)}
    >
      <div class="role-head">
        <span class="pick-label">${label}</span>
        ${action}
      </div>
      ${help === "" ? nothing : html`<span class="pick-hint">${help}</span>`}
      ${
        entries.length === 0
          ? html`<span class="pick-hint" data-uses-global>
              Uses the global list
            </span>`
          : html`<ol class="entries">
              ${entries.map(
                (entry, index) =>
                  html`<li class="entry" data-entry=${`${id}-${index}`}>
                    <span class="rank" aria-hidden="true">${index + 1}</span>
                    ${this.modelField(
                      `${id}-${index}`,
                      `${label}, model ${index + 1}`,
                      entry,
                      (value) =>
                        this.changeList(list, (each) =>
                          withEntryAt(each, index, value),
                        ),
                    )}
                    <div class="entry-tools">
                      ${tool(
                        "up",
                        index,
                        phArrowUp,
                        "Move up",
                        index === 0,
                        () =>
                          this.changeList(list, (each) =>
                            withEntryMoved(each, index, -1),
                          ),
                      )}
                      ${tool(
                        "down",
                        index,
                        phArrowDown,
                        "Move down",
                        index === last,
                        () =>
                          this.changeList(list, (each) =>
                            withEntryMoved(each, index, 1),
                          ),
                      )}
                      ${tool(
                        "remove",
                        index,
                        phTrash,
                        "Remove",
                        required && entries.length === 1,
                        () =>
                          this.changeList(list, (each) =>
                            withoutEntry(each, index),
                          ),
                      )}
                    </div>
                  </li>`,
              )}
            </ol>`
      }
      <div class="entry-add">
        <gw-button
          size="small"
          appearance="plain"
          icon=${phPlus}
          data-op="add"
          data-list=${id}
          @click=${() => this.changeList(list, withEntry)}
          >${entries.length === 0 ? "Set a list" : "Add a model"}</gw-button
        >
      </div>
    </div>`;
  }

  /** What a coordinator or repository changes, in a block that opens: its name and what it sets, then a list for each role. */
  private overrideBlock(
    key: string,
    where: "overrides" | "repos",
    name: string,
    found: Lists,
    find: string | undefined,
    remove?: () => void,
  ) {
    const set = roles.filter((role) => (found[role]?.length ?? 0) > 0);
    const blockKey = `${where}:${key}`;

    return html`<details
      class="override"
      data-override=${blockKey}
      ?open=${this.openBlocks.get(blockKey) ?? set.length > 0}
      @toggle=${(event: Event) => {
        const { currentTarget } = event;

        if (currentTarget instanceof HTMLDetailsElement)
          this.openBlocks = new Map(this.openBlocks).set(
            blockKey,
            currentTarget.open,
          );
      }}
    >
      <summary data-find=${ifDefined(find)}>
        <span class="override-name">${name}</span>
        <span class="pick-hint" data-sets>
          ${set.length === 0 ? "Uses the global lists" : `Sets ${set.join(", ")}`}
        </span>
      </summary>
      <div class="override-lists">
        ${roles.map((role) =>
          this.modelLists(
            { where, key, role },
            `${where === "overrides" ? "override" : "repo"}-${key}-${role}`,
            role.charAt(0).toUpperCase() + role.slice(1),
            "",
            false,
          ),
        )}
        ${
          remove === undefined
            ? nothing
            : html`<gw-button
                size="small"
                appearance="plain"
                variant="danger"
                data-remove-repo=${key}
                @click=${remove}
                >Remove this override</gw-button
              >`
        }
      </div>
    </details>`;
  }

  private modelsSection(form: ProfilesForm) {
    const { machine, models } = this.modelList;

    const from = this.machines.find((each) => each.id === machine);

    const addable = [
      ...new Set([
        ...(this.saved?.repos ?? []),
        ...this.coordinators.flatMap((found) => found.remit.repos),
      ]),
    ]
      .filter((slug) => form.repos[slug] === undefined)
      .toSorted();

    return html`<section data-section="models">
      <p class="muted">
        Each role has its models in order, and a session starts on the first it
        can use. A repository's list wins over its coordinator's, which wins
        over the global list. Nothing here picks one for you.
      </p>
      ${
        models === undefined || from === undefined
          ? nothing
          : html`<p class="muted" data-models-from>
              Models from ${nameOf(from)}, where coordinators run by default.
            </p>`
      }
      ${
        models === undefined && !this.modelList.loading
          ? html`<p class="muted" data-models-problem>
              ${this.modelList.problem ?? "No model list."} Write a model as
              provider/model, with #variant if it has one.
            </p>`
          : nothing
      }
      ${this.rankingsBlock()}
      <div class="group">
        <h3>Roles</h3>
        <div class="roles">
          ${roles.map((role) => {
            const { label, help } = this.about(`role-${role}`);

            return this.modelLists(
              { where: "roles", role },
              `role-${role}`,
              label,
              help,
              true,
              `role-${role}`,
              this.recommendButton(role, form),
            );
          })}
        </div>
      </div>
      <div class="group">
        <h3>Coordinator overrides</h3>
        <p class="muted">
          A coordinator's own list for any role, for its sessions and its
          workers. A role left empty uses the global list.
        </p>
        <div class="overrides">
          ${this.coordinators.map((found) =>
            this.overrideBlock(
              found.id,
              "overrides",
              found.name,
              form.overrides[found.id] ?? {},
              `override-${found.id}`,
            ),
          )}
        </div>
      </div>
      <div class="group">
        <h3>Repository overrides</h3>
        <p class="muted">
          For a repository that needs different models, such as one reviewed on
          another provider. Wins over the coordinator's list.
        </p>
        <div class="overrides">
          ${Object.entries(form.repos)
            .toSorted(([a], [b]) => a.localeCompare(b))
            .map(([slug, lists]) =>
              this.overrideBlock(slug, "repos", slug, lists, undefined, () =>
                this.removeRepo(slug),
              ),
            )}
        </div>
        <div class="repo-add" data-find="repo-overrides">
          <gw-select
            label="Repository"
            data-repo-add
            .value=${this.repoToAdd}
            .options=${[
              { value: "", label: "Choose a repository" },
              ...addable.map((slug) => ({
                value: slug,
                label: slug,
                mark: markFor(this.marks.value, slug, slug),
              })),
            ]}
            @change=${(event: Event) => {
              this.repoToAdd = valueOf(event);
            }}
          ></gw-select>
          <gw-button
            size="small"
            data-add-repo
            ?disabled=${this.repoToAdd === ""}
            @click=${() => this.addRepo()}
            >Add override</gw-button
          >
        </div>
      </div>
    </section>`;
  }

  private coordForm(found: Coordinator): CoordForm {
    return (
      this.coordForms.get(found.id) ?? {
        name: found.name,
        description: found.description,
        texts: remitTexts(found.remit),
        machines: found.workerMachines ?? [],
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

    // The form edits the five lists, and the rest of the remit stays as it was
    if (!sameRemit(remit, found.remit))
      patch = patched(patch, {
        remit: Object.assign({}, found.remit, remit),
      });

    if (!sameOrder(form.machines, found.workerMachines))
      patch = patched(patch, { workerMachines: form.machines });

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
          : Predicate.isTagged(error, "BadMachineList")
            ? `Refused: ${this.machineName(error.machine)} is ${error.reason === "repeated" ? "on the list twice" : "not a known machine"}.`
            : "That coordinator no longer exists.",
    );
  }

  private machineName(id: MachineId) {
    const found = this.machines.find((each) => each.id === id);

    return found === undefined ? id : nameOf(found);
  }

  /** The machines a coordinator's workers use, first first, each removable, with one to add. */
  private workerMachinesField(found: Coordinator, form: CoordForm) {
    const { label, help } = this.about("worker-machines");

    const rest = this.machines.filter(
      (each) => !form.machines.includes(each.id),
    );

    const set = (machines: ReadonlyArray<MachineId>) =>
      this.editCoordinator(found, { machines });

    return html`<div class="group" data-find="worker-machines">
      <h3>${label}</h3>
      <p class="muted">${help}</p>
      <gw-sortable
        label=${label}
        empty-label="Any machine with room"
        .items=${form.machines.map((id) => ({
          value: id,
          label: this.machineName(id),
        }))}
        @change=${(event: Event) => {
          if (event.target instanceof GwSortable)
            set(event.target.items.map((item) => MachineId.make(item.value)));
        }}
      >
        ${repeat(
          form.machines,
          (id) => id,
          (id) =>
            html`<gw-button
              slot="end-${id}"
              size="small"
              variant="neutral"
              appearance="plain"
              label="Remove ${this.machineName(id)}"
              data-remove-machine=${id}
              @click=${() => set(form.machines.filter((each) => each !== id))}
              >Remove</gw-button
            >`,
        )}
      </gw-sortable>
      ${
        rest.length === 0
          ? nothing
          : html`<gw-select
              label="Add a machine"
              data-add-machine
              .value=${live("")}
              .options=${[
                { value: "", label: "Choose a machine" },
                ...rest.map((each) => ({
                  value: each.id,
                  label: nameOf(each),
                })),
              ]}
              @change=${(event: Event) => {
                const picked = valueOf(event);

                if (picked !== "")
                  set([...form.machines, MachineId.make(picked)]);
              }}
            ></gw-select>`
      }
    </div>`;
  }

  /** Where every coordinator's session starts, among the settings. */
  private coordinatorMachineField(form: SettingsForm) {
    const { label, help } = this.about("coordinator-machine");
    const picked = form.coordinatorMachine;

    return html`<gw-select
      label=${label}
      hint=${help}
      data-field="coordinator-machine"
      data-find="coordinator-machine"
      .value=${picked}
      .options=${[
        { value: "", label: "Any machine with room" },
        ...this.machines.map((each) => ({
          value: each.id,
          label: nameOf(each),
        })),
        // A forgotten one stays listed, so it can be seen and changed
        ...(picked === "" || this.machines.some((each) => each.id === picked)
          ? []
          : [{ value: picked, label: picked }]),
      ]}
      @change=${(event: Event) => {
        this.edit({ coordinatorMachine: valueOf(event) });
      }}
    ></gw-select>`;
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

  /** Whether the coordinator's name, description or remit has been edited from what the server holds; a remit that doesn't parse counts. */
  private coordinatorChanged(found: Coordinator) {
    const form = this.coordForms.get(found.id);

    if (form === undefined) return false;

    const parsed = parseRemit(form.texts);

    return (
      form.name !== found.name ||
      form.description !== found.description ||
      parsed.remit === undefined ||
      !sameRemit(parsed.remit, found.remit) ||
      !sameOrder(form.machines, found.workerMachines)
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

    return html`<div class="coordinator" data-coordinator=${found.id}>
      <div class="fields">
        ${this.text("name", "Name", form.name, (name) => this.editCoordinator(found, { name }))}
        ${this.text("description", "Description", form.description, (description) => this.editCoordinator(found, { description }), { multiline: true })}
      </div>
      ${this.workerMachinesField(found, form)}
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
    </div>`;
  }

  /** The coordinator being edited: the one picked, else the first. */
  private pickedCoordinator() {
    return (
      this.coordinators.find((found) => found.id === this.coordinator) ??
      this.coordinators[0]
    );
  }

  /** Save and what it said, in the header row of the section it saves, in view as the form scrolls. */
  private saving(id: SectionId) {
    const save = (
      scope: string,
      note: string,
      disabled: boolean,
      label: string,
      run: () => void,
    ) =>
      html`<div class="save">
        <gw-button
          size="small"
          data-save=${scope}
          ?disabled=${disabled}
          @click=${run}
          >${label}</gw-button
        >
        ${this.note(note)}
      </div>`;

    switch (id) {
      case "times":
        return this.form === undefined
          ? nothing
          : save("settings", "settings", !this.settingsDirty(), "Save", () =>
              this.saveSettings(),
            );
      case "models":
        return this.profilesForm === undefined
          ? nothing
          : save("models", "models", !this.modelsDirty(), "Save", () =>
              this.saveModels(),
            );
      case "coordinators": {
        const found = this.pickedCoordinator();

        if (found === undefined) return nothing;

        const form = this.coordForm(found);
        const parsed = parseRemit(form.texts);

        const changed =
          form.name !== found.name ||
          form.description !== found.description ||
          (parsed.remit !== undefined &&
            !sameRemit(parsed.remit, found.remit)) ||
          !sameOrder(form.machines, found.workerMachines);

        return save(
          "coordinator",
          found.id,
          !changed || parsed.remit === undefined,
          this.previews.get(found.id)?.step === "ready"
            ? "Save these changes"
            : "Save",
          () => this.saveCoordinator(found),
        );
      }

      default:
        return nothing;
    }
  }

  /** The coordinators as a list beside the one being edited, and as a menu above it where there is no room. */
  private coordinatorsSection() {
    const picked = this.pickedCoordinator();

    return html`<section data-section="coordinators">
      <div class="coordinators">
        <div class="picker" role="group" aria-label="Coordinators">
          ${this.coordinators.map(
            (found) =>
              html`<button
                type="button"
                class="row"
                data-find=${`coordinator-${found.id}`}
                data-pick=${found.id}
                aria-current=${found.id === picked?.id ? "true" : "false"}
                @click=${() => {
                  this.coordinator = found.id;
                }}
              >
                <span class="title">${found.name}</span>
                <span class="end"
                  >${this.coordinatorChanged(found) ? this.unsavedDot() : nothing}</span
                >
              </button>`,
          )}
        </div>
        <gw-select
          class="menu"
          label="Coordinator"
          data-pick-menu
          .value=${picked?.id ?? ""}
          .options=${this.coordinators.map((found) => ({
            value: found.id,
            label: this.coordinatorChanged(found)
              ? `${found.name} (unsaved)`
              : found.name,
            mark: markFor(this.marks.value, found.id, found.name),
          }))}
          @change=${(event: Event) => {
            this.coordinator = this.coordinators.find(
              (found) => found.id === valueOf(event),
            )?.id;
          }}
        ></gw-select>
        ${picked === undefined ? nothing : this.coordinatorBlock(picked)}
      </div>
    </section>`;
  }

  private unsavedDot() {
    return html`<gw-dot tone="accent" label="Unsaved changes"></gw-dot>`;
  }

  private tokenBody(form: Scoped, name: string) {
    switch (form.scope) {
      case "worker":
        return { name, scope: form.scope, machine: form.machine.trim() };
      case "light":
        return {
          name,
          scope: form.scope,
          ...(form.person !== "" && { person: form.person }),
        };
      default:
        return { name, scope: form.scope };
    }
  }

  private issue() {
    const decoded = decodeToken(
      this.tokenBody(this.tokenForm, this.tokenName.trim()),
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
        this.readDevices();

        return `Revoked ${token.name}`;
      },
      () => {
        remove();

        return `${token.name} was already gone.`;
      },
    );
  }

  private setScope(token: AccessToken, scope: "light" | "dashboard") {
    this.call(
      "tokens",
      Effect.flatMap(Infra.Service, (service) =>
        service.setTokenScope({ id: token.id, scope }),
      ),
      (changed) => {
        this.tokens = this.tokens.map((each) =>
          each.id === changed.id ? changed : each,
        );
        this.readDevices();

        return `${changed.name} is ${scope === "light" ? "light" : "full"} from their next load`;
      },
      () => `${token.name} is gone.`,
    );
  }

  private scopeButton(token: AccessToken) {
    if (token.scope !== "light" && token.scope !== "dashboard") return nothing;

    if (token.id === this.me) return nothing;

    const light = token.scope === "light";

    return html`<gw-button
      size="xs"
      appearance="outlined"
      variant="neutral"
      data-switch-scope
      @click=${(event: Event) =>
        this.confirm(event, {
          heading: light
            ? `Give ${token.name} the full dashboard?`
            : `Make ${token.name} light?`,
          text: light
            ? "They'll see everything and can do anything you can."
            : "They'll only be able to send requests and read their own replies.",
          label: light ? "Give full access" : "Make light",
          run: () => this.setScope(token, light ? "dashboard" : "light"),
        })}
      >${light ? "Give full access" : "Make light"}</gw-button
    >`;
  }

  private pair() {
    const form = this.pairForm;

    const decoded = decodePairing(
      Match.value(form.scope).pipe(
        Match.when("light", (scope) => ({
          scope,
          name: form.name.trim(),
          ...(form.person !== "" && { person: form.person }),
        })),
        Match.when("home-assistant", (scope) => ({
          scope,
          name: form.name.trim(),
        })),
        Match.when("worker", (scope) => ({
          scope,
          machine: form.machine.trim(),
        })),
        Match.orElse((scope) => ({ scope })),
      ),
    );

    if (Option.isNone(decoded)) {
      this.say("pairing", {
        tone: "bad",
        text: Match.value(form.scope).pipe(
          Match.when("light", () => "Pairing a light user needs their name."),
          Match.when(
            "home-assistant",
            () => "Pairing Home Assistant needs a name.",
          ),
          Match.orElse(() => "Pairing a worker needs the machine it is for."),
        ),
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

  /** A person picker; a setting of its own brings its label and help, and a search finds it. */
  private personField(
    name: string,
    value: string,
    set: (person: string) => void,
    setting?: { readonly label: string; readonly help: string },
  ) {
    const { people } = this.home;

    // One Home Assistant no longer names stays listed, so it isn't lost
    const gone =
      value === "" || people.some((person) => person.entity === value)
        ? []
        : [{ value, label: value }];

    return html`<gw-select
      label=${setting?.label ?? "Home Assistant person"}
      hint=${setting?.help ?? "Optional. Tells Upkeep whether they're home."}
      data-field=${name}
      data-find=${ifDefined(setting === undefined ? undefined : name)}
      .value=${value}
      .options=${[
        { value: "", label: "Nobody" },
        ...people.map((person) => ({
          value: person.entity,
          label: person.name,
        })),
        ...gone,
      ]}
      @change=${(event: Event) => set(valueOf(event))}
    ></gw-select>`;
  }

  private accessSection() {
    const token = this.tokenForm;
    const pair = this.pairForm;

    return html`<section data-section="access">
      <div class="group" data-find="sign-ins">
        <upkeep-sign-ins></upkeep-sign-ins>
      </div>
      <div class="group">
        <h3>Tokens</h3>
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
        <ul data-tokens data-find="tokens">
          ${this.tokens.map(
            (each) =>
              html`<li class="item" data-token=${each.id}>
                <strong>${each.name}</strong>
                <gw-chip size="small">${scopeLabel(each.scope)}</gw-chip>
                ${
                  each.scope === "home-assistant"
                    ? html`<span class="muted">${homeAssistantCan}</span>`
                    : nothing
                }
                ${
                  each.machine === undefined
                    ? nothing
                    : html`<span class="muted"
                        >${this.machines.find((machine) => machine.id === each.machine)?.name ?? each.machine}</span
                      >`
                }
                ${
                  each.person === undefined
                    ? nothing
                    : html`<span class="muted"
                        >${this.home.people.find((person) => person.entity === each.person)?.name ?? each.person}</span
                      >`
                }
                ${this.scopeButton(each)}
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
          ${this.text(
            "token-name",
            "New token name",
            this.tokenName,
            (value) => {
              this.tokenName = value;
            },
          )}
          <gw-select
            label="Scope"
            data-field="token-scope"
            hint=${token.scope === "home-assistant" ? homeAssistantCan : ""}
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
          ${
            token.scope === "light"
              ? this.personField("token-person", token.person, (person) => {
                  this.tokenForm = { ...token, person };
                })
              : nothing
          }
        </div>
        <div class="row">
          <gw-button size="small" data-issue @click=${() => this.issue()}
            >Issue token</gw-button
          >
          ${this.note("tokens")}
        </div>
      </div>
      <div class="group">
        <h3>Pair a phone, machine, light user or Home Assistant</h3>
        <div class="fields">
          <gw-select
            label="Scope"
            data-field="pair-scope"
            data-find="pair-scope"
            hint=${pair.scope === "home-assistant" ? homeAssistantCan : ""}
            .value=${pair.scope}
            .options=${scopeOptions}
            @change=${(event: Event) => {
              this.pairForm = { ...pair, scope: valueOf(event) };
            }}
          ></gw-select>
          ${
            pair.scope === "worker"
              ? this.text(
                  "pair-machine",
                  "Machine",
                  pair.machine,
                  (machine) => {
                    this.pairForm = { ...pair, machine };
                  },
                )
              : nothing
          }
          ${
            pair.scope === "light"
              ? [
                  this.text("pair-name", "Their name", pair.name, (name) => {
                    this.pairForm = { ...this.pairForm, name };
                  }),
                  this.personField("pair-person", pair.person, (person) => {
                    this.pairForm = { ...this.pairForm, person };
                  }),
                ]
              : nothing
          }
          ${
            pair.scope === "home-assistant"
              ? this.text("pair-name", "Its name", pair.name, (name) => {
                  this.pairForm = { ...this.pairForm, name };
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
                label=${`Pairing code for ${scopeLabel(this.pairing.scope)}`}
              ></gw-pairing>`
        }
      </div>
    </section>`;
  }

  private machinesSection() {
    return html`<section data-section="machines">
      <p class="muted" data-versions data-find="machines">
        Server ${this.running ?? "unknown"}, this dashboard ${buildVersion}
      </p>
      ${this.note("machines")}
      ${
        // A card grows by a line where a start went elsewhere, so they're drawn once that's known
        this.moving.value?.wishedListed === true
          ? html`<upkeep-machine-cards
                .rename=${(machine: Machine) =>
                  void this.renameMachine(machine)}
                .limits=${(machine: Machine) => void this.limitMachine(machine)}
              ></upkeep-machine-cards>
              ${this.loadLimitsGroup()}`
          : html`<gw-skeleton-lines
              lines="6"
              aria-busy="true"
            ></gw-skeleton-lines>`
      }
    </section>`;
  }

  /** When a machine counts as busy or stressed, saved on its own rather than with Times and rules. */
  private loadLimitsGroup() {
    if (this.saved === undefined) return nothing;

    const form =
      this.limits ?? toLimitsForm(this.saved.loadLimits ?? defaultLoadLimits);

    const limit = (id: string, key: keyof LimitsForm) =>
      this.field(
        id,
        form[key],
        (value) => {
          this.limits = { ...form, [key]: value };
          this.say("limits", undefined);
        },
        { type: "number" },
      );

    return html`<div class="group" data-load-limits>
      <h3>When a machine is busy or stressed</h3>
      <div class="fields">
        ${limit("busy-memory", "busyMemory")} ${limit("busy-swap", "busySwap")}
        ${limit("stressed-memory", "stressedMemory")}
        ${limit("stressed-swap", "stressedSwap")}
        ${limit("processor-waiting", "processorWaiting")}
        ${limit("opencode-answer", "opencodeAnswer")}
        ${limit("min-free-disk", "minFreeDisk")}
      </div>
      ${this.note("limits")}
      <div class="save">
        <gw-button
          size="small"
          appearance="outlined"
          variant="neutral"
          data-default-limits
          ?disabled=${this.saved.loadLimits === undefined && this.limits === undefined}
          @click=${() => this.saveLimits(null)}
          >Use defaults</gw-button
        >
        <gw-button
          size="small"
          data-save-limits
          ?disabled=${this.limits === undefined}
          @click=${() => {
            const limits = fromLimitsForm(
              form,
              this.saved?.loadLimits ?? defaultLoadLimits,
            );

            if (limits === undefined)
              this.say("limits", {
                tone: "bad",
                text: "Every limit needs a number.",
              });
            else this.saveLimits(limits);
          }}
          >Save limits</gw-button
        >
      </div>
    </div>`;
  }

  /** Saves the limits over the settings as the server has them now; `null` goes back to the defaults, but for the machines' own. */
  private saveLimits(loadLimits: LoadLimits | null) {
    this.call(
      "limits",
      Effect.flatMap(Infra.Service, (service) =>
        Effect.flatMap(service.settings(), (current) => {
          const machines = current.loadLimits?.machines;

          return service.setSettings(
            Object.assign({}, current, {
              loadLimits:
                loadLimits === null && machines !== undefined
                  ? Struct.assign(defaultLoadLimits, {
                      minFreeDiskGb: defaultMinFreeDiskGb,
                      machines,
                    })
                  : loadLimits,
            }),
          );
        }),
      ),
      (saved) => {
        // Unsaved edits to the other settings stay as they are
        if (!this.settingsDirty()) this.form = toForm(saved);

        this.saved = saved;
        this.limits = undefined;

        return "Saved";
      },
      (error) =>
        Predicate.isTagged(error, "SettingsRefused")
          ? error.message
          : "Not saved.",
    );
  }

  /** Asks for a machine's own limits and saves them over the settings as the server has them now. */
  private async limitMachine(machine: Machine) {
    const own = await this.limiter.value?.ask(
      machine,
      this.saved?.loadLimits ?? defaultLoadLimits,
    );

    if (own === undefined) return;

    this.call(
      "machines",
      Effect.flatMap(Infra.Service, (service) =>
        Effect.flatMap(service.settings(), (current) => {
          const loadLimits = current.loadLimits ?? defaultLoadLimits;

          const { [machine.id]: _before, ...others } =
            loadLimits.machines ?? {};

          return service.setSettings(
            Object.assign({}, current, {
              // Named even when empty, as the server keeps what a save leaves out
              loadLimits: Struct.assign(loadLimits, {
                machines:
                  Object.keys(own).length === 0
                    ? others
                    : { ...others, [machine.id]: own },
              }),
            }),
          );
        }),
      ),
      (saved) => {
        // Unsaved edits to the other settings stay as they are
        if (!this.settingsDirty()) this.form = toForm(saved);

        this.saved = saved;

        return `Limits for ${nameOf(machine)} saved`;
      },
      (error) =>
        Predicate.isTagged(error, "SettingsRefused")
          ? error.message
          : "Not saved.",
    );
  }

  /** Asks for a machine's name and saves it on the server, which every part of the page that names a machine then reads. Emptying it shows the id again. */
  private async renameMachine(machine: Machine) {
    const name = await this.renamer.value?.ask(machine.name ?? "", {
      heading: "Rename machine",
      label: "Name",
      placeholder: machine.id,
      hint: "Leave empty to show the id",
      clearable: true,
    });

    if (name === undefined) return;

    this.call(
      "machines",
      Effect.flatMap(Machines.Service, (service) =>
        service.setName({
          machine: machine.id,
          ...(name !== "" && { name }),
        }),
      ),
      (changed) => {
        this.machines = this.machines.map((each) =>
          each.id === changed.id ? changed : each,
        );

        return name === ""
          ? `${machine.id} shows its id again`
          : `${machine.id} is now called ${name}`;
      },
      () => `${machine.id} is no longer known, so it can't be renamed.`,
    );
  }

  private backupsSection() {
    return html`<section data-section="backups">
      <div class="row">
        <gw-button
          size="small"
          data-backup-now
          data-find="backup-now"
          @click=${() => this.backUp()}
          >Back up now</gw-button
        >
        ${this.note("backups")}
      </div>
      <ul data-backups data-find="backups">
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
        this.readDevices();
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

  /** Reads the devices again, after something else changed the server's list or what a device is sent. */
  private readDevices() {
    this.call(
      "notifications",
      Effect.flatMap(Notifier.Service, (service) =>
        Effect.all([
          service.subscriptions(),
          service.computers().pipe(Effect.catchCause(() => Effect.succeed([]))),
        ]),
      ),
      ([subscriptions, computers]) => {
        this.subscriptions = subscriptions;
        this.computers = computers;

        return undefined;
      },
      () => "Couldn't read the devices.",
    );
  }

  /** What this phone's own switch says of its pushes. */
  private phoneControls() {
    return html`<div class="fields">
      <gw-button
        data-phone-push
        data-find="phone-push"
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

  /** Saves which pop-ups a computer shows. */
  private setComputer(computer: Computer) {
    this.call(
      "notifications",
      Effect.flatMap(Notifier.Service, (service) =>
        service.setComputer(computer),
      ),
      (saved) => {
        this.computers = this.computers.map((each) =>
          each.machine === saved.machine ? saved : each,
        );

        return undefined;
      },
      () => "That computer is no longer there.",
    );
  }

  /** A computer in the list of devices: whether it shows pop-ups, and which. */
  private computerItem(computer: Computer, find: string | undefined) {
    const { on, categories } = computer;
    const machine = this.machines.find((each) => each.id === computer.machine);

    const save = (change: Partial<Pick<Computer, "on" | "categories">>) =>
      this.setComputer({
        machine: computer.machine,
        on,
        categories,
        ...change,
      });

    return html`<li
      class="item"
      data-computer=${computer.machine}
      data-find=${ifDefined(find)}
    >
      <strong>${this.machineName(computer.machine)}</strong>
      <span class="muted">Computer</span>
      ${
        machine?.connected === false
          ? html`<span class="muted" data-away>Not connected</span>`
          : nothing
      }
      <gw-switch
        label="Pop-ups"
        data-popups
        .checked=${live(on)}
        @change=${(event: Event) => save({ on: checkedOf(event) })}
      ></gw-switch>
      <div class="categories" data-categories>
        ${computerCategories.map(
          (category) =>
            html`<gw-switch
              label=${categoryLabels[category]}
              hint=${categoryHelp[category]}
              data-category=${category}
              ?disabled=${!on}
              .checked=${live(categories.includes(category))}
              @change=${(event: Event) =>
                save({
                  categories: computerCategories.filter((each) =>
                    each === category
                      ? checkedOf(event)
                      : categories.includes(each),
                  ),
                })}
            ></gw-switch>`,
        )}
      </div>
    </li>`;
  }

  private notificationsSection() {
    return html`<section data-section="notifications">
      ${
        androidApp === undefined
          ? html`<div class="fields">
              ${this.field("device-name", this.deviceName, (value) => {
                this.deviceName = value;
              })}
              <gw-button
                data-subscribe-here
                data-find="subscribe-here"
                @click=${() => this.subscribeHere()}
                >Subscribe this device</gw-button
              >
            </div>`
          : html`<div class="item" data-app-address data-find="app-address">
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
              </div>
              ${this.phoneControls()}`
      }
      <ul data-subscriptions data-find="subscriptions">
        ${this.subscriptions.map(
          (subscription) =>
            html`<li class="item" data-subscription=${subscription.id}>
              <strong
                >${subscription.label === "" ? subscription.id : subscription.label}</strong
              >
              ${
                Predicate.isTagged(subscription.kind, "Light")
                  ? html`<span class="muted" data-person
                      >${subscription.kind.name}</span
                    >`
                  : nothing
              }
              <span class="muted"
                >Subscribed ${this.agoText(subscription.at)}</span
              >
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
              ${this.deviceGets(subscription)}
            </li>`,
        )}
        ${this.computers.map((computer, index) =>
          this.computerItem(
            computer,
            index === 0 ? "desktop-popups" : undefined,
          ),
        )}
      </ul>
      ${
        this.subscriptions.length === 0 && this.computers.length === 0
          ? html`<gw-empty-state heading="No device is subscribed"
              >Subscribe this device above, or another from its own
              dashboard.</gw-empty-state
            >`
          : nothing
      }
      ${this.note("notifications")}
    </section>`;
  }

  /** A full device's group switches, or what a device without them is sent. */
  private deviceGets(subscription: Subscribed) {
    return DeviceKind.match(
      subscription.kind ?? DeviceKind.cases.Full.make({}),
      {
        Full: () =>
          html`<div class="categories" data-categories>
            ${Category.literals.map(
              (category) =>
                html`<gw-switch
                  label=${categoryLabels[category]}
                  hint=${categoryHelp[category]}
                  data-category=${category}
                  data-find=${`category-${category}`}
                  .checked=${live((subscription.categories ?? []).includes(category))}
                  @change=${(event: Event) =>
                    this.setCategory(subscription, category, checkedOf(event))}
                ></gw-switch>`,
            )}
          </div>`,
        Light: () =>
          html`<span class="muted gets"
            >Light user: only gets replies to their requests</span
          >`,
        Revoked: () =>
          html`<span class="muted gets"
            >Its token was revoked, so it gets nothing</span
          >`,
      },
    );
  }

  /** The section being shown: where there is room for both, one is always picked. */
  private shownSection(): SectionId | undefined {
    return this.narrow ? this.section : (this.section ?? "times");
  }

  /** The sections with edits that aren't saved. */
  private unsavedIn(): ReadonlyArray<SectionId> {
    return sectionIds.filter((id) => {
      switch (id) {
        case "times":
          return this.settingsDirty();
        case "models":
          return this.modelsDirty();
        case "coordinators":
          return this.coordinators.some((found) =>
            this.coordinatorChanged(found),
          );
        case "machines":
          return this.limitsDirty();
        default:
          return false;
      }
    });
  }

  get unsaved() {
    return this.unsavedIn().length > 0;
  }

  /** Puts a section's fields back to what the server holds. */
  private discard(id: SectionId) {
    if (id === "times" && this.saved !== undefined) {
      this.form = toForm(this.saved);
      this.say("settings", undefined);
    }

    if (id === "models" && this.profiles !== undefined) {
      this.profilesForm = toProfilesForm(this.profiles);
      this.say("models", undefined);
    }

    if (id === "machines") {
      this.limits = undefined;
      this.say("limits", undefined);
    }

    if (id === "coordinators") {
      this.coordForms = new Map();
      this.previews = new Map();

      for (const found of this.coordinators) this.say(found.id, undefined);
    }
  }

  /** Closing the sheet, asked of the shell's guard: edits that aren't saved are asked about first. */
  leave(proceed: () => void) {
    const held = this.unsavedIn();

    if (held.length === 0) {
      proceed();

      return;
    }

    this.ask({
      heading: "Close Settings?",
      text: `Your changes to ${held.map((id) => sections[id].title).join(" and ")} aren't saved. Closing discards them.`,
      label: "Discard",
      run: () => {
        for (const id of held) this.discard(id);

        proceed();
      },
    });
  }

  /** Goes to a section, or back to the list: asks first when the one being left has edits that aren't saved. */
  private select(id: SectionId | undefined, anchor?: Element) {
    const left = this.shownSection();

    if (left !== undefined && id !== left && this.unsavedIn().includes(left)) {
      this.ask(
        {
          heading: `Leave ${sections[left].title}?`,
          text: "Its changes aren't saved. Leaving discards them.",
          label: "Discard",
          run: () => {
            this.discard(left);
            this.go(id);
          },
        },
        anchor,
      );

      return;
    }

    this.go(id);
  }

  private go(id: SectionId | undefined) {
    // Confirmed after the search was used: the mark waits from now
    if (this.toMark !== undefined) this.markUntil = Date.now() + markWaitMs;

    if (id === undefined) this.back();
    else this.pick(id);
  }

  /** What picking or leaving a section shows: on a narrow screen the layout swaps the list and the section as pages, else the detail slides in here. */
  private show(id: SectionId | undefined, type: "gw-forward" | "gw-back") {
    this.recommender.value?.close();
    this.markedId = undefined;

    const swaps =
      this.narrow && (id === undefined) !== (this.section === undefined);

    if (this.narrow) {
      if (id === undefined) this.returnTo = this.section;

      // Coming from the list, the layout says when the page can take the focus
      this.focusBack = id !== undefined && this.section !== undefined;
    }

    if (swaps) {
      this.section = id;

      return;
    }

    this.toggleAttribute("data-moving", true);

    void withViewTransition(
      async () => {
        this.section = id;
        await this.updateComplete;
      },
      { types: [type] },
    ).finally(() => this.toggleAttribute("data-moving", false));
  }

  private readonly onBack = (event: Event) => {
    if (event.target !== event.currentTarget) return;

    event.preventDefault();
    this.select(undefined);
  };

  /** The layout is about to move the focus: the chevron on the way in, the row on the way back. */
  private readonly onBeforeFocus = (
    event: CustomEvent<{ readonly page: "list" | "detail" }>,
  ) => {
    if (event.target !== event.currentTarget) return;

    if (event.detail.page === "detail") {
      // After the layout has put the page in view, at its top: a setting a search jumped to is marked there
      queueMicrotask(() => {
        if (this.toMark === undefined) this.found("[data-back]")?.focus();
        else this.requestUpdate();
      });

      return;
    }

    const id = this.returnTo;

    if (id === undefined) return;

    event.preventDefault();

    this.cursor = id;
    this.found(`.rows > [data-key="${id}"]`)?.focus();
    this.returnTo = undefined;
  };

  /** A section is picked: it is in the address, with an entry of its own to go back through on a narrow screen. */
  private pick(id: SectionId) {
    if (id === this.section) return;

    const url = new URL(location.href);

    url.searchParams.set("section", id);

    if (this.narrow && this.section === undefined)
      pushRow({ [fromList]: true }, url);
    else history.replaceState(history.state, "", url);

    this.show(id, slide(this.shownSection(), id));
  }

  /** Back to the list: a step back through history when the list pushed the section, else the list takes the entry's place. */
  private back() {
    if (this.section === undefined) return;

    if (pushedByList()) {
      history.back();

      return;
    }

    const url = new URL(location.href);

    url.searchParams.delete("section");
    history.replaceState(history.state, "", url);
    this.show(undefined, "gw-back");
  }

  /** Back and Forward: the address says which section is open, and the history entry already is; edits that aren't saved are asked about first, over a step that is put back. */
  private readonly onPop = () => {
    if (new URL(location.href).searchParams.get("sheet") !== "settings") return;

    const asked = sectionIn(new URL(location.href));

    if (asked === this.section) return;

    const left = this.shownSection();

    if (
      left !== undefined &&
      asked !== left &&
      this.unsavedIn().includes(left)
    ) {
      const url = new URL(location.href);

      if (this.section === undefined) url.searchParams.delete("section");
      else url.searchParams.set("section", this.section);

      pushDetail({ [fromList]: true }, url);
      this.ask({
        heading: `Leave ${sections[left].title}?`,
        text: "Its changes aren't saved. Leaving discards them.",
        label: "Discard",
        run: () => {
          this.discard(left);
          history.back();
        },
      });

      return;
    }

    this.show(asked, slide(this.shownSection(), asked));
  };

  /** Escape closes a section's page before it closes the sheet, which hears the key after this. */
  private readonly onKey = (event: KeyboardEvent) => {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      !this.narrow ||
      this.section === undefined
    )
      return;

    event.preventDefault();
    event.stopPropagation();
    this.select(undefined);
  };

  /** A jump the shell made, such as to a section from the command menu, is read once. */
  override willUpdate() {
    const target = this.open.value?.target;

    if (target === this.seenTarget) return;

    this.seenTarget = target;

    if (target?.area === "settings" && target.params.section !== undefined)
      this.select(target.params.section);
  }

  /** The element in the sheet that matches, for the keys and focus to reach it. */
  private found(selector: string) {
    const found = this.renderRoot.querySelector(selector);

    return found instanceof HTMLElement ? found : undefined;
  }

  /** What a setting is drawn as, in a section or in the Chat element's own root. */
  private markTarget(id: string) {
    const selector = `[data-find="${CSS.escape(id)}"]`;

    const shown = (element: Element | null | undefined) =>
      element instanceof HTMLElement && element.getClientRects().length > 0
        ? element
        : undefined;

    return (
      shown(this.found(selector)) ??
      shown(
        this.renderRoot
          .querySelector("upkeep-chat-settings")
          ?.shadowRoot?.querySelector(selector),
      ) ??
      (id.startsWith("coordinator-")
        ? this.found("[data-pick-menu]")
        : undefined)
    );
  }

  /** Marks a setting a search jumped to for a moment, and puts the focus on it. */
  private mark(element: HTMLElement) {
    clearTimeout(this.marking);
    this.renderRoot
      .querySelector("[data-found]")
      ?.removeAttribute("data-found");
    element.setAttribute("data-found", "");
    element.scrollIntoView({ block: "center" });

    const control =
      element.localName === "gw-setting-row"
        ? element.querySelector("gw-segmented, gw-switch")
        : null;

    (control instanceof HTMLElement ? control : element).focus({
      preventScroll: true,
    });
    this.marking = setTimeout(() => {
      element.removeAttribute("data-found");
    }, markedMs);
  }

  /** A setting is picked from the search: its section opens with it marked. */
  private jump(setting: Setting, anchor?: Element) {
    this.toMark = setting.id;
    this.markUntil = Date.now() + markWaitMs;

    if (setting.coordinator !== undefined)
      this.coordinator = this.coordinators.find(
        (found) => found.id === setting.coordinator,
      )?.id;

    if (setting.id.startsWith("override-"))
      this.openBlocks = new Map(this.openBlocks).set(
        `overrides:${setting.id.slice("override-".length)}`,
        true,
      );

    this.select(setting.section, anchor);

    // Already in that section: nothing changes, so it is drawn again to be marked
    this.requestUpdate();
  }

  private readonly onFocus = (event: Event) => {
    const row = event
      .composedPath()
      .find(
        (each) => each instanceof HTMLElement && each.hasAttribute("data-key"),
      );

    if (row instanceof HTMLElement) this.cursor = row.dataset["key"];
  };

  private rowElements() {
    return [...this.renderRoot.querySelectorAll(".rows > .row")].filter(
      (each) => each instanceof HTMLElement,
    );
  }

  /** The arrow keys move between the rows, Home and End to the ends; Enter opens the one the focus is on. */
  private readonly onListKey = (event: KeyboardEvent) => {
    if (!moves.includes(event.key)) return;

    const rows = this.rowElements();
    const at = rows.findIndex((row) => row === this.shadowRoot?.activeElement);
    const last = rows.length - 1;
    const step = event.key === "ArrowDown" ? 1 : -1;

    const next = Match.value(event.key).pipe(
      Match.when("Home", () => 0),
      Match.when("End", () => last),
      Match.orElse(() => Math.min(last, Math.max(0, at + step))),
    );

    event.preventDefault();
    rows[next]?.focus();
  };

  /** Down from the search goes to the rows; Escape clears it first. */
  private readonly onSearchKey = (event: KeyboardEvent) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      (
        this.found('.rows > .row[tabindex="0"]') ?? this.rowElements()[0]
      )?.focus();
    } else if (event.key === "Escape" && this.query !== "") {
      event.preventDefault();
      event.stopPropagation();
      this.query = "";
    }
  };

  /** What each section's row shows at its end, where a number helps. */
  private countOf(id: SectionId) {
    switch (id) {
      case "coordinators":
        return this.coordinators.length;
      case "access":
        return this.tokens.length;
      case "machines":
        return this.machines.length;
      case "backups":
        return this.backups.length;
      case "notifications":
        return this.subscriptions.length + this.computers.length;
      default:
        return undefined;
    }
  }

  private readonly findings = memoised(
    (query: string, all: ReadonlyArray<Setting>) => find(query, all),
  );

  private rows(unsaved: ReadonlyArray<SectionId>) {
    const query = this.query.trim();

    const hits =
      query === "" ? undefined : this.findings(query, this.settingList().all);

    const shown = this.shownSection();
    const keys = hits?.map((hit) => hit.id) ?? sectionIds;

    const tabbable =
      keys.find((key) => key === this.cursor) ??
      keys.find((key) => key === shown) ??
      keys[0];

    if (hits !== undefined)
      return html`<div
        class="rows"
        data-results
        role="group"
        aria-label="Settings found"
        @keydown=${this.onListKey}
        @focusin=${this.onFocus}
      >
        ${hits.map(
          (hit) =>
            html`<button
              type="button"
              class="row"
              data-key=${hit.id}
              data-result=${hit.id}
              tabindex=${hit.id === tabbable ? 0 : -1}
              @click=${(event: Event) =>
                this.jump(
                  hit,
                  event.currentTarget instanceof Element
                    ? event.currentTarget
                    : undefined,
                )}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d=${sections[hit.section].icon}></path>
              </svg>
              <span class="title">${hit.label}</span>
              <span class="hint">${hit.help}</span>
              <span class="end"
                ><gw-chip size="xs"
                  >${sections[hit.section].title}</gw-chip
                ></span
              >
            </button>`,
        )}
        ${
          hits.length === 0
            ? html`<p class="none" data-none>No setting matches “${query}”.</p>`
            : nothing
        }
      </div>`;

    return html`<nav
      class="rows"
      aria-label="Settings sections"
      @keydown=${this.onListKey}
      @focusin=${this.onFocus}
    >
      ${sectionIds.map((id) => {
        const info = sections[id];
        const count = this.countOf(id);

        return html`<button
          type="button"
          class="row"
          data-key=${id}
          data-row=${id}
          tabindex=${id === tabbable ? 0 : -1}
          aria-current=${!this.narrow && id === shown ? "true" : "false"}
          @click=${(event: Event) =>
            this.select(
              id,
              event.currentTarget instanceof Element
                ? event.currentTarget
                : undefined,
            )}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d=${info.icon}></path>
          </svg>
          <span class="title">${info.title}</span>
          <span class="hint">${info.hint}</span>
          <span class="end"
            >${unsaved.includes(id) ? this.unsavedDot() : nothing}${count === undefined ? nothing : html`<span data-count>${count}</span>`}</span
          >
        </button>`;
      })}
    </nav>`;
  }

  private body(id: SectionId) {
    switch (id) {
      case "times":
        return this.form === undefined
          ? nothing
          : this.settingsSection(this.form);
      case "models":
        return this.profilesForm === undefined
          ? nothing
          : this.modelsSection(this.profilesForm);
      case "chat":
        return html`<upkeep-chat-settings></upkeep-chat-settings>`;
      case "coordinators":
        return this.coordinatorsSection();
      case "answers":
        return html`<section data-section="answers">
          <div class="group" data-find="saved-answers">
            <upkeep-saved-answers
              .confirm=${(event: Event, asking: Asking) =>
                this.confirm(event, asking)}
            ></upkeep-saved-answers>
          </div>
        </section>`;
      case "access":
        return this.accessSection();
      case "machines":
        return this.machinesSection();
      case "backups":
        return this.backupsSection();
      case "notifications":
        return this.notificationsSection();
    }
  }

  override render() {
    if (!this.loaded)
      return html`<gw-skeleton-lines
        lines="6"
        aria-busy="true"
      ></gw-skeleton-lines>`;

    const shown = this.shownSection();

    return html`<gw-split-layout
        page=${this.section === undefined ? "list" : "detail"}
        storage-key=${widthKey}
        list-label="Settings sections"
        detail-label="Section's settings"
        @back=${this.onBack}
        @before-focus=${this.onBeforeFocus}
        @toggle=${this.leaving.onToggle}
      >
        <div class="list" slot="list" data-pane="list">
          <gw-input
            class="search"
            type="search"
            size="small"
            label="Search settings"
            label-hidden
            placeholder="Search settings"
            data-search
            .value=${this.query}
            @input=${(event: Event) => {
              this.query = valueOf(event);
            }}
            @keydown=${this.onSearchKey}
          ></gw-input>
          ${this.rows(this.unsavedIn())}
        </div>
        <div slot="detail" data-pane="detail">
          ${this.leaving.draw(
            this.narrow && this.section === undefined,
            shown === undefined
              ? nothing
              : html`<div class="page-title">
                    ${
                      this.narrow
                        ? html`<gw-button
                            class="back"
                            size="small"
                            appearance="plain"
                            variant="neutral"
                            labels="hide"
                            label="Back to the sections"
                            title="Back to the sections"
                            icon=${phCaretLeft}
                            data-back
                            @click=${() => this.select(undefined)}
                            >Back to the sections</gw-button
                          >`
                        : nothing
                    }
                    <h2>${sections[shown].title}</h2>
                    ${this.saving(shown)}
                  </div>
                  ${this.body(shown)}`,
          )}
        </div>
      </gw-split-layout>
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
      ${this.recommendedDialog()}
      <upkeep-rename-dialog ${ref(this.renamer)}></upkeep-rename-dialog>
      <upkeep-machine-limits-dialog
        ${ref(this.limiter)}
      ></upkeep-machine-limits-dialog>`;
  }

  override updated() {
    // Only this section's cards show where starts went, so it's what asks
    if (this.shownSection() === "machines") this.moving.value?.listWished();

    this.dataset["section"] = this.shownSection() ?? "";
    this.dataset["page"] = this.narrow
      ? this.section === undefined
        ? "list"
        : "detail"
      : "split";
    this.dataset["query"] = this.query;
    this.dataset["unsaved"] = this.unsavedIn().join(",");
    this.dataset["asking"] = String(this.asking !== undefined);

    if (this.markedId === undefined) delete this.dataset["marked"];
    else this.dataset["marked"] = this.markedId;

    if (this.toMark !== undefined && Date.now() > this.markUntil)
      this.toMark = undefined;

    // A setting a search jumped to is marked as soon as it is drawn
    if (this.toMark !== undefined) {
      const element = this.markTarget(this.toMark);

      // Not while its page is still out of sight
      if (
        element !== undefined &&
        getComputedStyle(element).visibility !== "hidden"
      ) {
        this.markedId = this.toMark;
        this.dataset["marked"] = this.markedId;
        this.toMark = undefined;
        this.focusBack = false;
        this.mark(element);

        return;
      }

      // Chat's rows are its own element's, which draws after this one
      const chat = this.renderRoot.querySelector("upkeep-chat-settings");

      if (chat instanceof LitElement && chat.isUpdatePending)
        void chat.updateComplete.then(() => this.requestUpdate());
    }

    // Another section from a section's page: the page keeps the focus, so Escape reaches it
    if (this.focusBack && this.narrow && this.section !== undefined) {
      this.focusBack = false;
      this.found("[data-back]")?.focus();
    }
  }
}

if (customElements.get("upkeep-settings") === undefined)
  customElements.define("upkeep-settings", SettingsSheet);
