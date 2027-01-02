/**
 * The Settings sheet's browser suite, over the baseline store with model
 * profiles set. Its actions change one setting and save it, change a model,
 * edit a coordinator's remit and press Save (which shows the routing preview,
 * then saves), issue a token and dismiss its secret, revoke a token this suite
 * issued, and take a backup. Each of those first goes to the section that holds
 * the setting, from the list of sections, and a section with edits that aren't
 * saved is discarded to get there. It checks that every field the page shows is
 * what the server holds once saved, that the routing preview says where the
 * server's own routing sends each sample now, that a remit that shares an
 * entry warns with the other coordinator named and a refused save names the
 * entry and its owner, that a token's secret is only ever in the element that
 * issued it, and that the page's tokens and backups are the server's.
 *
 * Each role's Recommended button opens its dialog, which draws the server's
 * models by where they stand against that role's list and counts those to
 * add. Add changes the list, and Escape, Close or a press on the backdrop
 * closes only the dialog, keeps the edit and gives the button the focus back.
 *
 * The sheet's own navigation is driven too: picking a section, searching
 * across all of them and jumping to a result, going back from a section's page
 * with the chevron, Escape or the browser's Back, the arrow keys on the list,
 * and closing the sheet. After each the page must be where it says it is: a
 * section with unsaved edits is never left or closed without asking first, a
 * section is in the address while it is shown, a search finds what the
 * setting list holds for it, a jump marks its setting in its own section, and
 * the sections are a list and a page of their own below the width where they
 * don't fit side by side.
 *
 * Every check here is on what an answer to the page's own call put on it, so
 * all of them hold whatever has been pressed. Two seeded full devices each have
 * a switch per group of pushes (one never chose, so it has every group but
 * Live updates), and turning one on or off leaves the page showing exactly
 * the groups the server sends that device. A light user's phone and one whose
 * token was revoked have no switches, and say what they get. A browser never
 * shows the Android app's own controls (Change address, the switch for this
 * phone).
 */
import { expect } from "@anomaly/tear/mbt";
import { CurrentCaller } from "@upkeep/api/auth";
import { route } from "@upkeep/api/coordinators/route";
import { Coordinator } from "@upkeep/api/coordinators/Schema";
import { MachineId, RepoSlug } from "@upkeep/api/ids";
import * as Machines from "@upkeep/api/machines/Service";
import { protocol } from "@upkeep/api/protocol";
import * as Infra from "@upkeep/api/infra/Service";
import { Recommendations } from "@upkeep/api/infra/Recommendations";
import {
  AccessToken,
  Backup,
  Profiles,
  Settings,
} from "@upkeep/api/infra/Schema";
import {
  Category,
  Computer,
  computerCategories,
  Subscribed,
} from "@upkeep/api/notifier/Schema";
import * as Notifier from "@upkeep/api/notifier/Service";
import { roles } from "./settings/form.ts";
import {
  addedText,
  modelOf,
  placeText,
  positionsOf,
} from "./settings/recommended.ts";
import { patched } from "./search/patched.ts";
import { parseRemit } from "./settings/remit.ts";
import {
  find,
  sectionIds,
  type SectionId,
  settingsOf,
} from "./settings/sections.ts";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import { Effect, Option, Predicate, Schema } from "effect";
import { SqlClient } from "effect/sql";
import * as Held from "@upkeep/api/held/Service";
import { drive, sheetTest, step } from "./search/suite.ts";
import { connect } from "./chat/standin.ts";
import { initScript, serverView } from "./system-harness.ts";

const slug = Schema.decodeUnknownOption(RepoSlug);

const profile = "github-copilot/model-one";

/** What model-check last wrote: each role's one listed model, and two others, one served by two providers. */
const recommended = Schema.decodeUnknownSync(Recommendations)({
  checkedAt: "2026-12-21T09:00:00.000Z",
  sources: [
    {
      id: "frontiercode",
      label: "FrontierCode 2.0",
      url: "https://cognition.com/frontiercode",
      date: "2026-12-20",
      checkedAt: "2026-12-21T09:00:00.000Z",
    },
    {
      id: "livebench",
      label: "LiveBench 2.0",
      url: "https://livebench.ai",
      date: "2026-12-16",
      checkedAt: "2026-12-21T09:00:00.000Z",
    },
  ],
  roles: roles.map((role) => ({
    role,
    tasks: ["coding"],
    ...(role === "reviewer" && {
      note: "No independent ranking for code review exists. Coding is shown as a stand-in, ordered by FrontierCode.",
    }),
    listed: [
      {
        name: "Model One",
        models: [profile],
        listed: [profile],
        scores: [
          { task: "coding", source: "frontiercode", value: 40, rank: 3, of: 9 },
          { task: "coding", source: "livebench", value: 70, rank: 3, of: 9 },
        ],
        context: 200_000,
      },
    ],
    others: [
      {
        name: "Model Two",
        models: ["github-copilot/model-two", "claude-agent/model-two"],
        listed: [],
        scores: [
          { task: "coding", source: "frontiercode", value: 50, rank: 1, of: 9 },
          { task: "coding", source: "livebench", value: 80, rank: 1, of: 9 },
        ],
        context: 1_000_000,
      },
      {
        name: "Model Three",
        models: ["github-copilot/model-three"],
        listed: [],
        scores: [],
      },
    ],
  })),
  unmapped: [{ source: "livebench", name: "model-nine", rank: 4 }],
});

const seed = Effect.gen(function* () {
  const infra = yield* Infra.Service;

  yield* infra.setRecommendations(recommended);

  yield* infra.setProfiles(
    Schema.decodeUnknownSync(Profiles)({
      roles: Object.fromEntries(roles.map((role) => [role, [profile]])),
      coordinators: {},
      repos: {},
    }),
  );

  const notifier = yield* Notifier.Service;

  // One device that never chose, so it has every group but Live updates, and one that did; neither has a token, so both are full
  yield* notifier.subscribe({
    endpoint: "https://push.example/suite-phone",
    keys: { p256dh: "p256dh", auth: "auth" },
    label: "Suite phone",
  });

  yield* notifier.subscribe({
    endpoint: "https://push.example/suite-laptop",
    keys: { p256dh: "p256dh", auth: "auth" },
    label: "Suite laptop",
    categories: ["permissions", "live"],
  });

  // A light user's phone, and a phone whose token was revoked
  const lightPhone = yield* infra.issueToken({ name: "Sam", scope: "light" });

  const gonePhone = yield* infra.issueToken({
    name: "Suite gone",
    scope: "dashboard",
  });

  for (const [{ token }, name] of [
    [lightPhone, "light"],
    [gonePhone, "gone"],
  ] as const)
    yield* notifier
      .subscribe({
        endpoint: `https://push.example/suite-${name}`,
        keys: { p256dh: "p256dh", auth: "auth" },
        label: `Suite ${name}`,
      })
      .pipe(
        Effect.provideService(CurrentCaller, {
          token: token.id,
          scope: token.scope,
        }),
      );

  yield* infra.revokeToken({ id: gonePhone.token.id });

  // Saved permission answers in two repositories and everywhere
  const sql = yield* SqlClient.SqlClient;

  for (const [id, reach, repo] of [
    ["standing_demo", "repos", "example/demo"],
    ["standing_other", "repos", "example/other"],
    ["standing_all", "everywhere", undefined],
  ] as const)
    yield* sql`INSERT INTO standing_answers (
      id, match, action, kinds, reach, repos, label, source, created_at
    ) VALUES (
      ${id}, 'kind', 'shell', '["shell git push"]', ${reach},
      ${repo === undefined ? null : JSON.stringify([repo])},
      ${`Always allow \`git push\` in ${repo ?? "every repository"}`},
      'dashboard', '2026-12-30T12:00:00.000Z'
    )`;

  // Two computers that can show pop-ups, both away
  for (const id of ["suite-desktop", "suite-station"])
    yield* (yield* Machines.Service).hello({
      machine: MachineId.make(id),
      protocol,
      version: "1.0.0",
      instance: "suite",
      capabilities: {
        os: "linux",
        arch: "x64",
        runners: [],
        tools: ["notify-send"],
        steps: [],
      },
    });

  // A machine that lists models, so the pickers are shown rather than text
  yield* connect([]);
}).pipe(Effect.orDie);

/** Whether the database refuses to take a saved answer back. */
type Act = { readonly refuseRemove: boolean };

const act = ({ refuseRemove }: Act) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    if (refuseRemove)
      yield* sql`CREATE TRIGGER refuse_remove BEFORE UPDATE ON standing_answers
        BEGIN SELECT RAISE(ABORT, 'refused'); END`;
    else yield* sql`DROP TRIGGER refuse_remove`;
  }).pipe(Effect.orDie);

const ServerView = Schema.Struct({
  settings: Settings,
  profiles: Profiles,
  recommendations: Recommendations,
  coordinators: Schema.Array(Coordinator),
  tokens: Schema.Array(AccessToken),
  backups: Schema.Array(Backup),
  subscriptions: Schema.Array(Subscribed),
  computers: Schema.Array(Computer),
  /** The saved answers not removed. */
  standing: Schema.Array(Schema.String),
  refusingRemove: Schema.Boolean,
});

const observe = Effect.gen(function* () {
  const infra = yield* Infra.Service;
  const held = yield* Held.Service;
  const sql = yield* SqlClient.SqlClient;

  const refusal = yield* sql`SELECT name FROM sqlite_master
    WHERE type = 'trigger' AND name = 'refuse_remove'`;

  return {
    refusingRemove: refusal.length > 0,
    standing: (yield* held.standing()).map((answer) => answer.id),
    settings: Schema.encodeSync(Settings)(yield* infra.settings()),
    profiles: Schema.encodeSync(Profiles)(yield* infra.profiles()),
    recommendations: Schema.encodeSync(Recommendations)(
      yield* infra.recommendations(),
    ),
    coordinators: Schema.encodeSync(Schema.Array(Coordinator))(
      yield* (yield* Coordinators.Service).list(),
    ),
    tokens: Schema.encodeSync(Schema.Array(AccessToken))(yield* infra.tokens()),
    backups: Schema.encodeSync(Schema.Array(Backup))(yield* infra.backups()),
    subscriptions: Schema.encodeSync(Schema.Array(Subscribed))(
      yield* (yield* Notifier.Service).subscriptions(),
    ),
    computers: Schema.encodeSync(Schema.Array(Computer))(
      yield* (yield* Notifier.Service).computers(),
    ),
  };
});

const Note = Schema.NullOr(
  Schema.Struct({ tone: Schema.String, text: Schema.String }),
);

const Fields = Schema.Record(Schema.String, Schema.String);

const Form = Schema.Struct({
  fields: Fields,
  saveDisabled: Schema.Boolean,
  note: Note,
});

const ViewSchema = Schema.Struct({
  present: Schema.Boolean,
  /** The saved permission answers where their section is drawn: each heading's rows, and what failed. */
  answers: Schema.NullOr(
    Schema.Struct({
      headings: Schema.Array(Schema.String),
      rows: Schema.Array(Schema.String),
      failed: Schema.String,
      /** How many Removes have been confirmed. */
      tries: Schema.Number,
    }),
  ),
  settings: Schema.NullOr(Form),
  models: Schema.NullOr(Form),
  /** Each role heading's way into its recommendations, and how many it says there are to add. */
  buttons: Schema.Array(
    Schema.Struct({
      role: Schema.String,
      toAdd: Schema.NullOr(Schema.String),
    }),
  ),
  /** The recommendations dialog, while it is open: what it draws and what it offers. */
  dialog: Schema.NullOr(
    Schema.Struct({
      role: Schema.String,
      ranked: Schema.Array(Schema.String),
      applyable: Schema.Array(Schema.String),
      places: Schema.Record(Schema.String, Schema.String),
      added: Schema.Record(Schema.String, Schema.String),
      sources: Schema.Array(Schema.String),
      note: Schema.NullOr(Schema.String),
    }),
  ),
  /** Whether the focus is in the dialog, and the role whose button has it. */
  focusInDialog: Schema.Boolean,
  focusedButton: Schema.NullOr(Schema.String),
  /** The lists as they were when the dialog was last closed, said once. */
  kept: Schema.NullOr(Schema.String),
  /** The recommended entry the last Add was pressed on, said once. */
  applied: Schema.NullOr(Schema.String),
  /** The page's line on the rankings, and whether Refresh can be pressed; none while it isn't drawn. */
  rankings: Schema.NullOr(
    Schema.Struct({
      checked: Schema.NullOr(Schema.String),
      refreshDisabled: Schema.Boolean,
      unmapped: Schema.Boolean,
    }),
  ),
  coordinators: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      fields: Fields,
      saveDisabled: Schema.Boolean,
      remitError: Schema.NullOr(Schema.String),
      warnings: Schema.Array(
        Schema.Struct({ other: Schema.String, text: Schema.String }),
      ),
      preview: Schema.NullOr(
        Schema.Array(
          Schema.Struct({
            subject: Schema.String,
            now: Schema.String,
            after: Schema.String,
            changes: Schema.Boolean,
          }),
        ),
      ),
      note: Note,
    }),
  ),
  tokens: Schema.Array(
    Schema.Struct({ id: Schema.String, name: Schema.String }),
  ),
  secret: Schema.NullOr(Schema.String),
  issuedHere: Schema.Boolean,
  tokenNote: Note,
  backups: Schema.Number,
  devices: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      categories: Schema.Record(Schema.String, Schema.Boolean),
      /** A light user's name, and the line a device without switches has in their place. */
      person: Schema.NullOr(Schema.String),
      gets: Schema.NullOr(Schema.String),
    }),
  ),
  computers: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      on: Schema.Boolean,
      away: Schema.Boolean,
      categories: Schema.Record(Schema.String, Schema.Boolean),
    }),
  ),
  /** Whether any of the Android app's own controls (Change address, this phone's push switch) is drawn: none outside the app. */
  appControls: Schema.Boolean,
  /** The Machines section's stressed memory field, and whether its limits say they're saved. */
  limits: Schema.NullOr(
    Schema.Struct({
      memory: Schema.String,
      inUseMemory: Schema.String,
      inUseWaiting: Schema.String,
      disk: Schema.String,
      saved: Schema.Boolean,
    }),
  ),
  /** The section shown (none on a list), the page it is on and whether the width puts them on pages of their own. */
  section: Schema.String,
  page: Schema.String,
  narrow: Schema.Boolean,
  back: Schema.Boolean,
  /** The sections the sheet says have edits that aren't saved, and which of the list's rows show the dot. */
  unsaved: Schema.Array(Schema.String),
  dots: Schema.Array(Schema.String),
  asking: Schema.Boolean,
  /** What each row of the list counts. */
  counts: Schema.Record(Schema.String, Schema.Number),
  query: Schema.String,
  /** The settings the search found, in order; none while there's no search. */
  results: Schema.NullOr(Schema.Array(Schema.String)),
  address: Schema.NullOr(Schema.String),
  /** Whether the page's own history entry was pushed by the list. */
  pushed: Schema.Boolean,
  marked: Schema.NullOr(Schema.String),
  focusKey: Schema.NullOr(Schema.String),
  /** Where the last navigation action said the page would be. */
  expect: Schema.NullOr(Schema.String),
});

type Scope = string;

type DriveAct =
  | {
      readonly kind: "change";
      readonly scope: "settings" | "models";
      readonly field: string;
      readonly value: string;
    }
  | {
      readonly kind: "remit";
      readonly scope: string;
      readonly value: string;
    }
  | {
      readonly kind: "list";
      readonly op: "add" | "up" | "down" | "remove";
      readonly list: string;
      readonly index: number;
    }
  | { readonly kind: "repo"; readonly slug: string }
  | { readonly kind: "recommend"; readonly role: string }
  | {
      readonly kind: "closeDialog";
      readonly by: "escape" | "close" | "backdrop";
    }
  | {
      readonly kind: "apply";
      readonly key: string;
      readonly at: "first" | "last";
    }
  | { readonly kind: "refresh" }
  | { readonly kind: "unrepo"; readonly slug: string }
  | { readonly kind: "save"; readonly scope: string }
  | { readonly kind: "limits"; readonly memory: number }
  | { readonly kind: "issue"; readonly name: string; readonly scope: string }
  | { readonly kind: "done" }
  | { readonly kind: "answers" }
  | { readonly kind: "removeAnswer"; readonly id: string }
  | { readonly kind: "revoke"; readonly token: string }
  | { readonly kind: "backup" }
  | {
      readonly kind: "category";
      readonly device: string;
      readonly category: string;
      readonly on: boolean;
    }
  | {
      /** A computer's Pop-ups switch, or one of its groups when `category` is set. */
      readonly kind: "computer";
      readonly computer: string;
      readonly category?: string;
      readonly on: boolean;
    }
  | { readonly kind: "pick"; readonly id: SectionId }
  | { readonly kind: "search"; readonly query: string }
  | {
      readonly kind: "jump";
      readonly id: string;
      readonly section: SectionId;
    }
  | { readonly kind: "back" }
  | { readonly kind: "escape" }
  | { readonly kind: "escapeOutside" }
  | { readonly kind: "history" }
  | {
      readonly kind: "arrow";
      readonly key: "ArrowDown" | "ArrowUp" | "Home" | "End";
    }
  | { readonly kind: "answer"; readonly yes: boolean }
  | { readonly kind: "closeSheet"; readonly by: "escape" | "close" }
  | { readonly kind: "coordinator"; readonly id: string };

const arrowKeys: ReadonlyArray<Extract<DriveAct, { kind: "arrow" }>["key"]> = [
  "ArrowDown",
  "ArrowUp",
  "Home",
  "End",
];

const searches = [
  "backup",
  "work time",
  "decision check",
  "pairing",
  "address",
  "stream",
  "kestrel",
  "zzzz",
  "",
];

/** Carries out one of the sheet's navigation actions in the page, and says in `data-tear-settings-expect` where it should leave it. */
const navigate = (action: {
  readonly kind: string;
  readonly id?: string;
  readonly section?: string;
  readonly query?: string;
  readonly key?: string;
  readonly yes?: boolean;
  readonly by?: string;
  readonly coordinator?: string;
}) => {
  const sheet = () => {
    const found = document
      .querySelector("upkeep-app")
      ?.shadowRoot?.querySelector("upkeep-settings");

    return found instanceof HTMLElement ? found : undefined;
  };

  const data = (name: string) => sheet()?.dataset[name] ?? "";

  const unsaved = () =>
    data("unsaved")
      .split(",")
      .filter((each) => each !== "");

  const click = (selector: string) => {
    const target = sheet()?.shadowRoot?.querySelector(selector);

    if (target instanceof HTMLElement) target.click();

    return target instanceof HTMLElement;
  };

  const expecting = (value: string) => {
    document.documentElement.dataset["tearSettingsExpect"] = value;
  };

  const cancel = () => {
    // The fields' info popovers come before the question in the page
    const popover = sheet()?.shadowRoot?.querySelector("gw-popover[confirm]");

    if (
      popover != null &&
      "close" in popover &&
      popover.close instanceof Function
    )
      popover.close.call(popover);
  };

  const search = (query: string) => {
    const input = sheet()?.shadowRoot?.querySelector("[data-search]");

    if (!(input instanceof HTMLElement)) return;

    Object.assign(input, { value: query });
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };

  /** What leaving the section shown for `to` does: it asks when edits aren't saved. */
  const leaving = (to: string) => {
    const shown = data("section");

    return shown !== "" && shown !== to && unsaved().includes(shown);
  };

  switch (action.kind) {
    case "coordinator": {
      const menu = sheet()?.shadowRoot?.querySelector("[data-pick-menu]");
      const id = action.coordinator ?? "";

      if (menu instanceof HTMLElement && "value" in menu && menu.value !== id) {
        Object.assign(menu, { value: id });
        menu.dispatchEvent(new Event("change", { bubbles: true }));
      }

      return;
    }

    case "pick": {
      const id = action.id ?? "";
      const asks = leaving(id);

      if (data("query") !== "") return;

      cancel();
      expecting(asks ? `ask:${data("section")}` : `section:${id}`);
      click(`.rows > [data-row="${id}"]`);

      return;
    }

    case "search":
      search(action.query ?? "");

      return;

    case "jump": {
      const id = action.id ?? "";
      const asks = leaving(action.section ?? "");

      cancel();
      expecting(asks ? `ask:${data("section")}` : `marked:${id}`);
      click(`[data-result="${id}"]`);

      return;
    }

    case "back":
    case "escape":
    case "history": {
      const shown = data("section");
      const dirty = unsaved().includes(shown);

      cancel();
      expecting(dirty ? `ask:${shown}` : "list");

      if (action.kind === "back") click("[data-back]");
      else if (action.kind === "history") history.back();
      else
        sheet()?.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            composed: true,
            cancelable: true,
          }),
        );

      return;
    }

    case "arrow": {
      const root = sheet()?.shadowRoot;

      const rows = [...(root?.querySelectorAll(".rows > .row") ?? [])].filter(
        (each) => each instanceof HTMLElement,
      );

      const current =
        root?.querySelector('.rows > .row[tabindex="0"]') ?? rows[0];

      if (!(current instanceof HTMLElement)) return;

      current.focus();

      const last = rows.length - 1;
      const at = rows.indexOf(current);
      const key = action.key ?? "ArrowDown";

      let next = Math.min(
        last,
        Math.max(0, at + (key === "ArrowDown" ? 1 : -1)),
      );

      if (key === "Home") next = 0;

      if (key === "End") next = last;

      expecting(`focus:${rows[next]?.getAttribute("data-key") ?? ""}`);
      current.dispatchEvent(
        new KeyboardEvent("keydown", {
          key,
          bubbles: true,
          composed: true,
          cancelable: true,
        }),
      );

      return;
    }

    case "answer":
      if (action.yes === true) click("[data-confirm]");
      else cancel();

      return;

    case "prepareEscape":
    case "prepareClose": {
      let active = document.activeElement;

      while (active?.shadowRoot?.activeElement != null)
        active = active.shadowRoot.activeElement;

      if (active instanceof HTMLElement) active.blur();

      cancel();

      if (action.kind === "prepareEscape") {
        const shown = data("section");

        expecting(unsaved().includes(shown) ? `ask:${shown}` : "list");

        return;
      }

      expecting(unsaved().length > 0 ? "ask-close" : "closed");

      if (action.by === "close") {
        const button = sheet()
          ?.closest("gw-sheet")
          ?.shadowRoot?.querySelector('[part~="close"]');

        if (button instanceof HTMLElement) button.click();
      }

      return;
    }
  }
};

type Nav = Parameters<typeof navigate>[0];

type Edit = readonly [field: string, values: ReadonlyArray<string>];

const settingEdits: ReadonlyArray<Edit> = [
  ["check-on", ["true", "false"]],
  ["check-cron", ["0 9 * * *", "*/15 * * * *"]],
  ["batch-entries", ["5", "12"]],
  ["batch-hours", ["2", "6"]],
  ["follows", ["true", "false"]],
  ["day-sat", ["true", "false"]],
  ["start", ["06:00", "08:00"]],
  ["end", ["20:00", "22:30"]],
  ["opener", ["", "foot"]],
  ["fresh", ["3", "14"]],
  ["kept", ["3", "9"]],
  ["repos", ["timmo001/upkeep", "timmo001/upkeep\ntimmo001/skills"]],
  ["push-first", ["", "timmo001/upkeep"]],
  ["interests", ["", "Home Assistant news"]],
  ["owner", ["", "Sam"]],
  // Seeded coordinators: blank is General
  ["home-coordinator", ["", "upkeep"]],
  // Nothing here names a person, so it's one Home Assistant no longer has
  ["owner-person", ["", "person.sam"]],
  ["space-general", ["", "general-space"]],
  ["batch-entries", ["abc"]],
];

const modelEdits: ReadonlyArray<Edit> = [
  [
    "role-coordinator-0",
    [profile, "github-copilot/model-two#high", "stand-in/starred#low"],
  ],
  ["role-quick-0", [profile, "github-copilot/model-three", "stand-in/plain"]],
  ["role-builder-0", ["not a model"]],
];

/** The lists the suite adds to, takes from and reorders: two global, one coordinator's and one repository's. */
const editedLists = [
  "role-builder",
  "role-reviewer",
  "override-general-reviewer",
  "override-kestrel-builder",
  "repo-timmo001/upkeep-reviewer",
];

const overrideRepos = ["timmo001/upkeep", "timmo001/skills"];

const remitEdits: ReadonlyArray<
  readonly [coordinator: string, values: ReadonlyArray<string>]
> = [
  [
    "kestrel",
    [
      "timmo001/kestrel",
      "timmo001/kestrel\ntimmo001/kestrel-android",
      "timmo001/upkeep",
      "not a repo",
    ],
  ],
  [
    "groundwork",
    ["timmo001/groundwork", "timmo001/groundwork\ntimmo001/kestrel"],
  ],
];

const tokenScopes = ["cli", "plugin", "dashboard", "worker"];

const suiteToken = "Suite token";

const weekdays = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

const lines = (list: ReadonlyArray<string>) => list.join("\n");

type View = typeof ViewSchema.Type;

/** The sheet's own navigation, from where it is now: only what can be pressed. */
const navigation = (
  view: View,
  coordinators: ReadonlyArray<typeof Coordinator.Type>,
) => {
  const out: Array<ReturnType<typeof step<DriveAct, Act>>> = [];

  const add = (action: DriveAct) =>
    out.push(step(drive<DriveAct, Act>(action)));

  if (view.asking) {
    add({ kind: "answer", yes: true });
    add({ kind: "answer", yes: false });
  }

  if (view.results === null)
    for (const id of sectionIds) add({ kind: "pick", id });

  for (const query of searches) add({ kind: "search", query });

  const all = settingsOf(coordinators, false);

  for (const id of view.results?.slice(0, 8) ?? []) {
    const setting = all.find((each) => each.id === id);

    if (setting !== undefined)
      add({ kind: "jump", id, section: setting.section });
  }

  if (view.narrow && view.page === "detail") {
    add({ kind: "back" });
    add({ kind: "escape" });
  }

  if (view.pushed && view.page === "detail") {
    add({ kind: "history" });
    add({ kind: "escapeOutside" });
  }

  if (view.page !== "detail")
    for (const key of arrowKeys) add({ kind: "arrow", key });

  // Escape leaves a section's own page before it closes the sheet
  add({
    kind: "closeSheet",
    by: view.page === "detail" ? "close" : "escape",
  });

  return out;
};

const settingsFields = (
  settings: typeof Settings.Type,
  coordinators: ReadonlyArray<typeof Coordinator.Type>,
) => ({
  "check-on": String(settings.decisionCheck.enabled),
  "check-cron": settings.decisionCheck.cron,
  "batch-entries": String(settings.wikiBatch.entries),
  "batch-hours": String(settings.wikiBatch.hours),
  follows: String(settings.quietFollowsWorkTime),
  ...Object.fromEntries(
    weekdays.map((day) => [
      `day-${day}`,
      String(settings.workTime.days.some((each) => each === day)),
    ]),
  ),
  start: settings.workTime.start,
  end: settings.workTime.end,
  opener: settings.terminalOpener ?? "",
  "coordinator-machine": settings.coordinatorMachine ?? "",
  fresh: String(settings.freshSessionDays),
  kept: String(settings.backupsKept),
  repos: lines(settings.repos),
  "push-first": lines(settings.pushFirst),
  interests: lines(settings.interests),
  owner: settings.ownerName ?? "",
  "owner-person": settings.ownerPerson ?? "",
  "home-coordinator": settings.homeCoordinator ?? "",
  speakers: lines(settings.speakers ?? []),
  ...Object.fromEntries(
    coordinators.flatMap((found) =>
      found.state === "active"
        ? [[`space-${found.id}`, settings.herdrSpaces[found.id] ?? ""]]
        : [],
    ),
  ),
});

/** A list's entries as the page names their fields: `<prefix>-<role>-<place>`. */
const listFields = (
  prefix: string,
  lists: Readonly<
    Partial<Record<(typeof roles)[number], ReadonlyArray<string>>>
  >,
) =>
  Object.fromEntries(
    roles.flatMap((role) =>
      (lists[role] ?? []).map((entry, place) => [
        `${prefix}-${role}-${place}`,
        entry,
      ]),
    ),
  );

const modelFields = (
  profiles: typeof Profiles.Type,
  coordinators: ReadonlyArray<typeof Coordinator.Type>,
) => ({
  ...listFields("role", profiles.roles),
  ...Object.fromEntries(
    coordinators.flatMap((found) =>
      found.state === "active"
        ? Object.entries(
            listFields(
              `override-${found.id}`,
              profiles.coordinators[found.id] ?? {},
            ),
          )
        : [],
    ),
  ),
  ...Object.fromEntries(
    Object.entries(profiles.repos).flatMap(([slug, lists]) =>
      Object.entries(listFields(`repo-${slug}`, lists)),
    ),
  ),
});

const coordinatorFields = (found: typeof Coordinator.Type) => ({
  name: found.name,
  description: found.description,
  "remit-repos": lines(found.remit.repos),
  "remit-ownerGlobs": lines(found.remit.ownerGlobs),
  "remit-paths": lines(
    found.remit.paths.map((entry) => `${entry.repo}:${entry.path}`),
  ),
  "remit-machines": lines(found.remit.machines),
  "remit-topics": lines(found.remit.topics),
});

const lowered = (list: ReadonlyArray<string>) =>
  list.map((entry) => entry.toLowerCase());

const refusedAs = /^Refused: (.+) is already in (.+)'s remit\.$/;

/** What the sheet's own navigation must always hold, and where the last navigation action said it would be. */
const expectNavigation = (view: View, server: typeof ServerView.Type) => {
  if (view.narrow) {
    expect(
      view.page === "list" || view.page === "detail",
      "a-narrow-sheet-is-the-list-or-a-section-as-a-page",
    ).toEqual(true);
    expect(view.page === "list", "the-list-page-has-no-section-open").toEqual(
      view.section === "",
    );
  } else {
    expect(view.page, "a-wide-sheet-shows-both-side-by-side").toEqual("split");
    expect(view.section === "", "a-wide-sheet-always-has-a-section").toEqual(
      false,
    );
  }

  expect(
    view.back,
    "the-back-chevron-is-on-a-section-page-and-nowhere-else",
  ).toEqual(view.page === "detail");

  if (view.address !== null)
    expect(view.section, "the-section-shown-is-the-one-in-the-address").toEqual(
      view.address,
    );

  if (view.settings !== null)
    expect(
      view.unsaved.includes("times"),
      "a-times-form-with-edits-is-marked-unsaved",
    ).toEqual(!view.settings.saveDisabled);

  if (view.models !== null)
    expect(
      view.unsaved.includes("models"),
      "a-models-form-with-edits-is-marked-unsaved",
    ).toEqual(!view.models.saveDisabled);

  if (view.coordinators.some((block) => !block.saveDisabled))
    expect(
      view.unsaved.includes("coordinators"),
      "a-coordinator-with-edits-is-marked-unsaved",
    ).toEqual(true);

  const all = settingsOf(server.coordinators, false);

  if (view.query.trim() === "")
    expect(view.results, "no-search-shows-the-sections").toEqual(null);
  else
    expect(view.results, "a-search-finds-what-the-settings-say-of-it").toEqual(
      find(view.query.trim(), all).map((setting) => setting.id),
    );

  if (view.results === null) {
    expect(
      view.dots.toSorted(),
      "the-list-marks-the-sections-with-unsaved-edits",
    ).toEqual(view.unsaved.toSorted());

    const counts = {
      coordinators: server.coordinators.length,
      access: server.tokens.length,
      backups: server.backups.length,
      notifications: server.subscriptions.length + server.computers.length,
    };

    for (const [id, count] of Object.entries(counts))
      expect(view.counts[id], `the-list-counts-${id}`).toEqual(count);
  }

  if (view.marked !== null) {
    const markedIn: string =
      all.find((setting) => setting.id === view.marked)?.section ?? "";

    expect(markedIn, "a-marked-setting-is-in-the-section-shown").toEqual(
      view.section,
    );
  }

  if (view.limits?.saved === true) {
    const { stressed, inUse, minFreeDiskGb } = server.settings.loadLimits ?? {};

    expect(
      [stressed?.memory, inUse?.memory, inUse?.processorWaiting, minFreeDiskGb],
      "saved-load-limits-are-the-servers",
    ).toEqual(
      [
        view.limits.memory,
        view.limits.inUseMemory,
        view.limits.inUseWaiting,
        view.limits.disk,
      ].map(Number),
    );
  }

  if (view.expect === null) return;

  const [kind = "", arg = ""] = view.expect.split(/:(.*)/s);

  switch (kind) {
    case "section":
      expect(view.section, "a-picked-section-is-shown").toEqual(arg);
      expect(view.asking, "a-clean-section-is-left-without-asking").toEqual(
        false,
      );
      break;
    case "ask":
      expect(view.dialog, "leaving-a-section-closes-its-dialog").toEqual(null);
      expect(
        view.asking,
        "a-section-with-unsaved-edits-is-not-left-without-asking",
      ).toEqual(true);
      expect(view.section, "the-section-stays-until-the-answer").toEqual(arg);
      break;
    case "list":
      expect(view.dialog, "leaving-a-section-closes-its-dialog").toEqual(null);
      expect(view.page, "back-returns-to-the-list").toEqual("list");
      break;
    case "dialog":
      expect(view.dialog?.role, "a-roles-button-opens-its-dialog").toEqual(arg);
      expect(view.focusInDialog, "the-focus-moves-into-the-dialog").toEqual(
        true,
      );
      break;
    case "dialog-closed":
      expect(view.dialog, "closing-closes-the-dialog").toEqual(null);
      expect(
        [view.present, view.section],
        "closing-closes-only-the-dialog",
      ).toEqual([true, "models"]);
      expect(view.focusedButton, "the-focus-returns-to-the-button").toEqual(
        arg,
      );
      expect(
        JSON.stringify(view.models?.fields),
        "closing-the-dialog-keeps-the-edits",
      ).toEqual(String(view.kept));
      break;
    case "focus":
      expect(
        view.focusKey,
        "the-arrow-keys-move-the-focus-on-the-list",
      ).toEqual(arg);
      break;
    case "marked":
      expect(view.marked, "a-search-result-is-marked-where-it-is").toEqual(arg);
      break;
  }
};

export default sheetTest<DriveAct, Act, typeof ViewSchema.Type>({
  id: "settings",
  // The harness holds frames while an action runs, so a page change can't run as a View Transition there: it changes straight away, as it does with none
  initScript: `${initScript}\n  document.startViewTransition = undefined;\n`,
  maxSteps: 20,
  sheet: "settings",
  seed,
  act,
  observe,
  view: ViewSchema,
  look: (page) =>
    page.evaluate(() => {
      const root = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-settings")?.shadowRoot;

      const text = (element: Element | null | undefined) =>
        element?.textContent?.trim() ?? null;

      const fieldsOf = (scope: Element | null | undefined) =>
        Object.fromEntries(
          [...(scope?.querySelectorAll("[data-field]") ?? [])].map((each) => {
            const field: unknown = each;

            if (field instanceof HTMLElement && field.hasAttribute("toggle"))
              return [
                each.getAttribute("data-field") ?? "",
                String(field.hasAttribute("pressed")),
              ];

            if (field instanceof HTMLElement && "checked" in field)
              return [
                each.getAttribute("data-field") ?? "",
                String(field.checked),
              ];

            return [
              each.getAttribute("data-field") ?? "",
              field instanceof HTMLElement && "value" in field
                ? String(field.value)
                : "",
            ];
          }),
        );

      const noteOf = (scope: Element | null | undefined) => {
        const note = scope?.querySelector("[data-note]");

        return note == null
          ? null
          : {
              tone: note.getAttribute("data-tone") ?? "",
              text: text(note) ?? "",
            };
      };

      const formOf = (name: string, save: string) => {
        const section = root?.querySelector(`[data-section="${name}"]`);

        return section == null
          ? null
          : {
              fields: fieldsOf(section),
              saveDisabled:
                root
                  ?.querySelector(`[data-save="${save}"]`)
                  ?.hasAttribute("disabled") ?? true,
              note: noteOf(root?.querySelector(".page-title")),
            };
      };

      const host = root?.host;
      const data = (name: string) => host?.getAttribute(`data-${name}`) ?? "";

      const results =
        root?.querySelector(".rows[data-results]") == null
          ? null
          : [...(root?.querySelectorAll("[data-result]") ?? [])].map(
              (each) => each.getAttribute("data-result") ?? "",
            );

      const active = root?.activeElement;

      const focused: Array<Element> = [];

      for (
        let at = document.activeElement;
        at !== null;
        at = at.shadowRoot?.activeElement ?? null
      )
        focused.push(at);

      const dialog = root?.querySelector("gw-dialog[data-recommended][open]");

      const said = (name: string) => {
        const value = document.documentElement.dataset[name];

        delete document.documentElement.dataset[name];

        return value ?? null;
      };

      return {
        present: root != null,
        answers: (() => {
          const list = root?.querySelector("upkeep-saved-answers")?.shadowRoot;

          if (list == null) return null;

          const rows = [...list.querySelectorAll("li[data-standing]")];

          return {
            headings: [...list.querySelectorAll("h3")].map(
              // A mark beside a name is joined to it by a word joiner
              (each) => each.textContent?.replaceAll("\u2060", "").trim() ?? "",
            ),
            rows: rows.map((each) => each.getAttribute("data-standing") ?? ""),
            failed:
              list.querySelector("[role=alert]")?.textContent?.trim() ?? "",
            tries: Number(document.body.dataset["tries"] ?? "0"),
          };
        })(),
        settings: formOf("times", "settings"),
        models: formOf("models", "models"),
        buttons: [...(root?.querySelectorAll("[data-recommend]") ?? [])].map(
          (button) => ({
            role: button.getAttribute("data-recommend") ?? "",
            toAdd: text(button.querySelector("[data-to-add]")),
          }),
        ),
        dialog:
          dialog == null
            ? null
            : {
                role: dialog.getAttribute("data-recommended") ?? "",
                ranked: [...dialog.querySelectorAll("[data-ranked]")].map(
                  (each) => each.getAttribute("data-ranked") ?? "",
                ),
                applyable: [...dialog.querySelectorAll("[data-apply]")].map(
                  (each) => each.getAttribute("data-apply") ?? "",
                ),
                places: Object.fromEntries(
                  [...dialog.querySelectorAll("[data-ranked]")].flatMap(
                    (row) => {
                      const place = text(row.querySelector("[data-place]"));

                      return place === null
                        ? []
                        : [[row.getAttribute("data-ranked") ?? "", place]];
                    },
                  ),
                ),
                added: Object.fromEntries(
                  [...dialog.querySelectorAll("[data-added]")].map((each) => [
                    each.getAttribute("data-added") ?? "",
                    text(each) ?? "",
                  ]),
                ),
                sources: [...dialog.querySelectorAll("[data-source]")].map(
                  (each) => text(each) ?? "",
                ),
                note: text(dialog.querySelector("[data-recommended-note]")),
              },
        focusInDialog:
          dialog != null &&
          focused.some((each) => each === dialog || dialog.contains(each)),
        focusedButton:
          focused
            .find((each) => each.hasAttribute("data-recommend"))
            ?.getAttribute("data-recommend") ?? null,
        kept: said("tearSettingsKept"),
        rankings:
          root?.querySelector("[data-recommended-status]") == null
            ? null
            : {
                checked: text(root.querySelector("[data-checked]")),
                refreshDisabled:
                  root
                    .querySelector("[data-refresh-recommended]")
                    ?.hasAttribute("disabled") ?? true,
                unmapped: root.querySelector("[data-unmapped]") != null,
              },
        applied: said("tearSettingsApplied"),
        coordinators: [
          ...(root?.querySelectorAll("[data-coordinator]") ?? []),
        ].map((block) => {
          const table = block.querySelector("[data-preview]");

          const rows =
            table !== null && "rows" in table && Array.isArray(table.rows)
              ? table.rows
              : [];

          return {
            id: block.getAttribute("data-coordinator") ?? "",
            fields: fieldsOf(block),
            saveDisabled:
              root
                ?.querySelector('[data-save="coordinator"]')
                ?.hasAttribute("disabled") ?? true,
            remitError: text(block.querySelector("[data-remit-error]")),
            warnings: [...block.querySelectorAll("[data-clash]")].map(
              (each) => ({
                other: each.getAttribute("data-other") ?? "",
                text: text(each) ?? "",
              }),
            ),
            preview:
              table === null
                ? null
                : rows.map(
                    (row: {
                      subject: string;
                      now: string;
                      after: string;
                      changes: boolean;
                    }) => ({
                      subject: row.subject,
                      now: row.now,
                      after: row.after,
                      changes: row.changes,
                    }),
                  ),
            note: noteOf(root?.querySelector(".page-title")),
          };
        }),
        tokens: [...(root?.querySelectorAll("li[data-token]") ?? [])].map(
          (li) => ({
            id: li.getAttribute("data-token") ?? "",
            name: text(li.querySelector("strong")) ?? "",
          }),
        ),
        secret:
          root?.querySelector("[data-secret] gw-copy")?.getAttribute("value") ??
          null,
        issuedHere: root?.host.hasAttribute("data-tear-issued") ?? false,
        tokenNote: noteOf(root?.querySelector('[data-section="access"]')),
        backups: root?.querySelectorAll("li[data-backup]").length ?? 0,
        devices: [
          ...(root?.querySelectorAll("li[data-subscription]") ?? []),
        ].map((li) => ({
          id: li.getAttribute("data-subscription") ?? "",
          categories: Object.fromEntries(
            [...li.querySelectorAll("[data-category]")].map((each) => [
              each.getAttribute("data-category") ?? "",
              "checked" in each && each.checked === true,
            ]),
          ),
          person: text(li.querySelector("[data-person]")),
          gets: text(li.querySelector(".gets")),
        })),
        computers: [...(root?.querySelectorAll("li[data-computer]") ?? [])].map(
          (li) => {
            const checked = (each: Element | null) =>
              each !== null && "checked" in each && each.checked === true;

            return {
              id: li.getAttribute("data-computer") ?? "",
              on: checked(li.querySelector("[data-popups]")),
              away: li.querySelector("[data-away]") !== null,
              categories: Object.fromEntries(
                [...li.querySelectorAll("[data-category]")].map((each) => [
                  each.getAttribute("data-category") ?? "",
                  checked(each),
                ]),
              ),
            };
          },
        ),
        appControls:
          root?.querySelector("[data-change-address], [data-phone-push]") !=
          null,
        limits: (() => {
          const value = (name: string) => {
            const field: unknown = root?.querySelector(
              `[data-load-limits] [data-field="${name}"]`,
            );

            return field instanceof HTMLElement && "value" in field
              ? String(field.value)
              : null;
          };

          const memory = value("stressed-memory");

          if (memory === null) return null;

          return {
            memory,
            inUseMemory: value("in-use-memory") ?? "",
            inUseWaiting: value("in-use-processor-waiting") ?? "",
            disk: value("min-free-disk") ?? "",
            saved:
              root?.querySelector('[data-note="limits"][data-tone="ok"]') !=
              null,
          };
        })(),
        section: data("section"),
        page: data("page"),
        narrow: window.matchMedia("(width < 60rem)").matches,
        back: root?.querySelector("[data-back]") != null,
        unsaved: data("unsaved")
          .split(",")
          .filter((each) => each !== ""),
        dots: [
          ...(root?.querySelectorAll("nav.rows > [data-row]") ?? []),
        ].flatMap((row) =>
          row.querySelector("gw-dot") == null
            ? []
            : [row.getAttribute("data-row") ?? ""],
        ),
        asking: data("asking") === "true",
        counts: Object.fromEntries(
          [...(root?.querySelectorAll("nav.rows > [data-row]") ?? [])].flatMap(
            (row) => {
              const count = row.querySelector("[data-count]");

              return count === null
                ? []
                : [
                    [
                      row.getAttribute("data-row") ?? "",
                      Number(count.textContent),
                    ],
                  ];
            },
          ),
        ),
        query: data("query"),
        results,
        address: new URL(location.href).searchParams.get("section"),
        pushed: history.state?.upkeepSettingsFromList === true,
        marked: host?.getAttribute("data-marked") ?? null,
        focusKey: active?.getAttribute("data-key") ?? null,
        expect: (() => {
          // Said once, right after the action that set it
          const said = document.documentElement.dataset["tearSettingsExpect"];

          delete document.documentElement.dataset["tearSettingsExpect"];

          return said ?? null;
        })(),
      };
    }),
  drive: async (page, action) => {
    const scopeOf = (scope: Scope) =>
      scope === "settings" || scope === "models"
        ? {
            section: `[data-section="${scope === "settings" ? "times" : scope}"]`,
            save: `[data-save="${scope}"]`,
          }
        : {
            section: `[data-coordinator="${scope}"]`,
            save: '[data-save="coordinator"]',
          };

    const nav = (kind: Nav["kind"], more: Omit<Nav, "kind"> = {}) =>
      page.evaluate(navigate, { kind, ...more });

    const set = (section: string, field: string, value: string) =>
      page.evaluate(
        ({ section, field, value }) => {
          const target = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-settings")
            ?.shadowRoot?.querySelector(section)
            ?.querySelector(`[data-field="${field}"]`);

          const element: unknown = target;

          if (!(element instanceof HTMLElement)) return;

          if (element.hasAttribute("toggle")) {
            if (element.hasAttribute("pressed") !== (value === "true"))
              element.click();
          } else if (element.localName === "upkeep-model-picker") {
            element.dispatchEvent(
              new CustomEvent("model-pick", {
                detail: { value },
                bubbles: true,
                composed: true,
              }),
            );
          } else if ("checked" in element) {
            Object.assign(element, { checked: value === "true" });
            element.dispatchEvent(new Event("change", { bubbles: true }));
          } else {
            Object.assign(element, { value });
            element.dispatchEvent(
              new Event(
                element.localName === "gw-select" ? "change" : "input",
                {
                  bubbles: true,
                },
              ),
            );
          }
        },
        { section, field, value },
      );

    const press = (selector: string, within?: string) =>
      page.evaluate(
        ({ selector, within }) => {
          const root = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-settings")?.shadowRoot;

          const target = (
            within === undefined ? root : root?.querySelector(within)
          )?.querySelector(selector);

          if (target instanceof HTMLElement && !target.hasAttribute("disabled"))
            target.click();
        },
        { selector, within },
      );

    switch (action.kind) {
      case "change": {
        const { section, save } = scopeOf(action.scope);

        await set(section, action.field, action.value);

        return press(save);
      }

      case "remit":
        return set(scopeOf(action.scope).section, "remit-repos", action.value);

      case "list":
        return press(
          `[data-op="${action.op}"][data-list="${action.list}"]${action.op === "add" ? "" : `[data-index="${action.index}"]`}`,
        );

      case "repo":
        await page.evaluate((slug) => {
          const picker: unknown = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-settings")
            ?.shadowRoot?.querySelector("[data-repo-add]");

          if (!(picker instanceof HTMLElement)) return;

          Object.assign(picker, { value: slug });
          picker.dispatchEvent(new Event("change", { bubbles: true }));
        }, action.slug);

        return press("[data-add-repo]");

      case "unrepo":
        return press(`[data-remove-repo="${action.slug}"]`);

      case "recommend":
        return page.evaluate((role) => {
          const button = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-settings")
            ?.shadowRoot?.querySelector(`[data-recommend="${role}"]`);

          if (!(button instanceof HTMLElement)) return;

          button.focus();
          button.click();
          document.documentElement.dataset["tearSettingsExpect"] =
            `dialog:${role}`;
        }, action.role);

      case "closeDialog":
        await page.evaluate((by) => {
          const root = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-settings")?.shadowRoot;

          const dialog = root?.querySelector(
            "gw-dialog[data-recommended][open]",
          );

          if (dialog == null) return;

          const fields = [
            ...(root
              ?.querySelector('[data-section="models"]')
              ?.querySelectorAll("[data-field]") ?? []),
          ].map((each) => [
            each.getAttribute("data-field") ?? "",
            "value" in each ? String(each.value) : "",
          ]);

          document.documentElement.dataset["tearSettingsKept"] = JSON.stringify(
            Object.fromEntries(fields),
          );
          document.documentElement.dataset["tearSettingsExpect"] =
            `dialog-closed:${dialog.getAttribute("data-recommended")}`;

          // A press on the backdrop is one on the native dialog itself
          const target = dialog.shadowRoot?.querySelector(
            by === "close" ? ".close" : "dialog",
          );

          if (by !== "escape" && target instanceof HTMLElement) target.click();
        }, action.by);

        return action.by === "escape"
          ? page.keyboard.press("Escape")
          : undefined;

      case "apply":
        return page.evaluate(({ key, at }) => {
          const root = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-settings")?.shadowRoot;

          const place: unknown = root?.querySelector(
            `[data-apply-at="${key}"]`,
          );

          const button = root?.querySelector(`[data-apply="${key}"]`);

          if (
            !(place instanceof HTMLElement) ||
            !(button instanceof HTMLElement)
          )
            return;

          const options = "options" in place ? place.options : undefined;
          const last = Array.isArray(options) ? options.length - 1 : 0;

          Object.assign(place, { value: at === "first" ? "0" : String(last) });
          place.dispatchEvent(new Event("change", { bubbles: true }));
          button.click();
          document.documentElement.dataset["tearSettingsApplied"] = key;
        }, action);

      case "refresh":
        return press("[data-refresh-recommended]");

      case "save": {
        const { save } = scopeOf(action.scope);

        return press(save);
      }

      case "limits":
        for (const [field, value] of [
          ["stressed-memory", action.memory],
          ["in-use-memory", 60],
          ["in-use-processor-waiting", 12],
          ["min-free-disk", 10],
        ] as const)
          await set('[data-section="machines"]', field, String(value));

        return press("[data-save-limits]");

      case "issue": {
        await set('[data-section="access"]', "token-name", action.name);
        await set('[data-section="access"]', "token-scope", action.scope);
        await page.evaluate(() => {
          document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-settings")
            ?.setAttribute("data-tear-issued", "");
        });

        return press("[data-issue]");
      }

      case "done":
        return press("[data-secret-done]");

      case "answers":
        return page.evaluate(() => {
          const app = document.querySelector("upkeep-app");

          if (app !== null && "go" in app && app.go instanceof Function)
            app.go({ area: "settings", params: { section: "answers" } });
        });

      case "removeAnswer":
        await page.evaluate((id) => {
          const remove = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-settings")
            ?.shadowRoot?.querySelector("upkeep-saved-answers")
            ?.shadowRoot?.querySelector(
              `[data-standing="${id}"] [data-remove]`,
            );

          document.body.dataset["tries"] = String(
            Number(document.body.dataset["tries"] ?? "0") + 1,
          );

          if (remove instanceof HTMLElement) remove.click();
        }, action.id);

        return press("[data-confirm]");

      case "revoke":
        await press("[data-revoke]", `[data-token="${action.token}"]`);

        return press("[data-confirm]");

      case "backup":
        return press("[data-backup-now]");

      case "category":
        return page.evaluate(({ device, category, on }) => {
          const target = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-settings")
            ?.shadowRoot?.querySelector(
              `[data-subscription="${device}"] [data-category="${category}"]`,
            );

          if (target === null || target === undefined) return;

          Object.assign(target, { checked: on });
          target.dispatchEvent(new Event("change", { bubbles: true }));
        }, action);

      case "computer":
        return page.evaluate(({ computer, category, on }) => {
          const control =
            category === undefined
              ? "[data-popups]"
              : `[data-category="${category}"]`;

          const target = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-settings")
            ?.shadowRoot?.querySelector(
              `[data-computer="${computer}"] ${control}:not([disabled])`,
            );

          if (target === null || target === undefined) return;

          Object.assign(target, { checked: on });
          target.dispatchEvent(new Event("change", { bubbles: true }));
        }, action);

      case "coordinator":
        return nav("coordinator", { coordinator: action.id });

      case "pick":
        return nav("pick", { id: action.id });

      case "search":
        return nav("search", { query: action.query });

      case "jump":
        return nav("jump", { id: action.id, section: action.section });

      case "back":
      case "escape":
      case "history":
        return nav(action.kind);

      case "answer":
        return nav("answer", { yes: action.yes });

      case "arrow":
        return nav("arrow", { key: action.key });

      // A real key with the focus outside the sheet, which reaches it as the browser's close request
      case "escapeOutside":
        await nav("prepareEscape");

        return page.keyboard.press("Escape");

      case "closeSheet":
        await nav("prepareClose", { by: action.by });

        return action.by === "escape"
          ? page.keyboard.press("Escape")
          : undefined;
    }
  },
  choices: (w, _snap, view) => {
    // Saved answers first, in every run: a Remove the database refuses, then one it takes
    const { standing, refusingRemove } = serverView(w, ServerView);

    if (standing.includes("standing_demo")) {
      if (view.answers === null)
        return [step(drive<DriveAct, Act>({ kind: "answers" }))];

      // The refusal goes on before the first try, and off once it has been said
      return [
        refusingRemove === (view.answers.failed !== "")
          ? step<DriveAct, Act>({
              server: { refuseRemove: !refusingRemove },
            })
          : step(
              drive<DriveAct, Act>({
                kind: "removeAnswer",
                id: "standing_demo",
              }),
            ),
      ];
    }

    const out: Array<ReturnType<typeof step<DriveAct, Act>>> = [
      step({ page: { kind: "resize", to: "wide" } }),
      step({ page: { kind: "resize", to: "narrow" } }),
      step({ page: { kind: "resize", to: "phone" } }),
      step({ page: { kind: "open", sheet: "settings" } }),
      step({ page: { kind: "close" } }),
    ];

    if (!view.present) return out;

    const add = (action: DriveAct, times = 1) => {
      for (let each = 0; each < times; each += 1)
        out.push(step(drive<DriveAct, Act>(action)));
    };

    // The dialog is modal: only what it holds can be pressed, and Back
    if (view.dialog !== null) {
      for (const key of view.dialog.applyable)
        for (const at of ["first", "last"] as const)
          add({ kind: "apply", key, at }, 3);

      for (const by of ["escape", "close", "backdrop"] as const)
        add({ kind: "closeDialog", by });

      add({ kind: "refresh" });

      if (view.pushed && view.page === "detail") add({ kind: "history" });

      return out;
    }

    out.push(...navigation(view, serverView(w, ServerView).coordinators));

    // The Models section holds the most to check, so reach it often
    add({ kind: "pick", id: "models" }, 3);

    if (view.section === "coordinators") {
      const block = view.coordinators[0];

      for (const [scope] of remitEdits) add({ kind: "coordinator", id: scope });

      if (block !== undefined) {
        for (const [scope, values] of remitEdits)
          if (scope === block.id)
            for (const value of values) add({ kind: "remit", scope, value }, 6);

        if (!block.saveDisabled || block.warnings.length > 0)
          add({ kind: "save", scope: block.id }, 3);
      }
    }

    if (view.section === "times")
      for (const [field, values] of settingEdits)
        for (const value of values)
          add({ kind: "change", scope: "settings", field, value });

    if (view.section === "models") {
      for (const [field, values] of modelEdits)
        for (const value of values)
          add({ kind: "change", scope: "models", field, value });

      const places = (list: string) =>
        Object.keys(view.models?.fields ?? {}).filter((field) =>
          new RegExp(`^${list.replace(/[/.]/g, "\\$&")}-\\d+$`).test(field),
        ).length;

      for (const list of editedLists) {
        add({ kind: "list", op: "add", list, index: 0 }, 2);

        for (let index = 0; index < places(list); index += 1)
          for (const op of ["up", "down", "remove"] as const)
            add({ kind: "list", op, list, index });
      }

      for (const slug of overrideRepos) {
        add({ kind: "repo", slug });
        add({ kind: "unrepo", slug });
      }

      for (const button of view.buttons)
        add({ kind: "recommend", role: button.role }, 3);

      add({ kind: "refresh" });

      if (view.models?.saveDisabled === false)
        add({ kind: "save", scope: "models" }, 4);
    }

    if (view.section === "access") {
      for (const scope of tokenScopes)
        add({ kind: "issue", name: `${suiteToken} ${scope}`, scope });

      if (view.secret !== null) add({ kind: "done" });

      for (const token of view.tokens)
        if (token.name.startsWith(suiteToken))
          add({ kind: "revoke", token: token.id });
    }

    add({ kind: "pick", id: "machines" });

    if (view.section === "machines") add({ kind: "limits", memory: 90 }, 4);

    if (view.section === "backups") add({ kind: "backup" });

    if (view.section === "notifications")
      for (const device of view.devices)
        for (const category of Category.literals)
          for (const on of [true, false])
            add({ kind: "category", device: device.id, category, on });

    if (view.section === "notifications")
      for (const computer of view.computers)
        for (const on of [true, false]) {
          add({ kind: "computer", computer: computer.id, on });

          for (const category of computerCategories)
            add({ kind: "computer", computer: computer.id, category, on });
        }

    return out;
  },
  check: (w, _snap, view) => {
    const server = serverView(w, ServerView);

    if (view.expect === "ask-close")
      expect(
        view.present && view.asking,
        "a-sheet-with-unsaved-edits-is-not-closed-without-asking",
      ).toEqual(true);

    if (view.expect === "closed")
      expect(view.present, "a-clean-sheet-closes").toEqual(false);

    if (view.expect === "list")
      expect(view.present, "going-back-to-the-list-keeps-the-sheet").toEqual(
        true,
      );

    // Saved answers by repository, then everywhere, and a removed one is gone
    if (view.answers !== null) {
      const { standing } = serverView(w, ServerView);

      const listed = (
        [
          ["example/demo", "standing_demo"],
          ["example/other", "standing_other"],
          ["Everywhere", "standing_all"],
        ] as const
      ).filter(([, id]) => standing.includes(id));

      expect(
        [view.answers.headings, view.answers.rows],
        "saved-answers-are-listed-by-repository",
      ).toEqual([
        listed.map(([heading]) => heading),
        listed.map(([, id]) => id),
      ]);

      // The first Remove is refused: it says so in plain words and keeps the answer. The second takes it
      if (view.answers.tries === 1)
        expect(
          [view.answers.failed, standing.includes("standing_demo")],
          "a-refused-remove-says-so",
        ).toEqual(["Couldn't remove this answer. Try again.", true]);

      if (view.answers.tries === 2)
        expect(
          [view.answers.failed, standing.includes("standing_demo")],
          "a-removed-answer-is-gone",
        ).toEqual(["", false]);
    }

    if (!view.present) return;

    expect(
      view.appControls,
      "the-apps-own-controls-are-not-in-a-browser",
    ).toEqual(false);

    expectNavigation(view, server);

    if (view.settings?.saveDisabled === true)
      expect(
        view.settings.fields,
        "saved-settings-show-what-the-server-holds",
      ).toEqual(settingsFields(server.settings, server.coordinators));

    if (view.models !== null)
      for (const role of roles)
        expect(
          view.models.fields[`role-${role}-0`] !== undefined,
          "every-role-shows-a-first-model",
        ).toEqual(true);

    if (view.models?.saveDisabled === true)
      expect(
        view.models.fields,
        "saved-models-show-what-the-server-holds",
      ).toEqual(modelFields(server.profiles, server.coordinators));

    const listOf = (role: string) =>
      Object.entries(view.models?.fields ?? {}).flatMap(([field, value]) =>
        field.startsWith(`role-${role}-`) && value !== "" ? [value] : [],
      );

    const outsideOf = (role: string) => {
      const held = new Set(listOf(role).map(modelOf));

      return (
        server.recommendations.roles.find((each) => each.role === role)
          ?.others ?? []
      ).filter(
        (each) => !each.models.some((model) => held.has(modelOf(model))),
      );
    };

    if (view.models !== null) {
      expect(
        view.buttons.map((button) => button.role).toSorted(),
        "every-role-with-recommendations-has-a-button-in-its-heading",
      ).toEqual(
        server.recommendations.roles.map((each) => each.role).toSorted(),
      );

      for (const button of view.buttons) {
        const count = outsideOf(button.role).length;

        expect(
          button.toAdd,
          "a-roles-button-counts-the-models-outside-its-list",
        ).toEqual(count === 0 ? null : `${count} to add`);
      }
    }

    if (view.dialog !== null) {
      const { dialog } = view;

      const found = server.recommendations.roles.find(
        (each) => each.role === dialog.role,
      );

      const all = [...(found?.listed ?? []), ...(found?.others ?? [])];
      const list = listOf(dialog.role);

      expect(
        dialog.ranked.toSorted(),
        "a-roles-dialog-draws-each-of-the-servers-models-once",
      ).toEqual(all.map((each) => `${dialog.role}:${each.name}`).toSorted());

      expect(
        dialog.applyable.toSorted(),
        "only-a-model-outside-the-list-has-an-add",
      ).toEqual(
        outsideOf(dialog.role)
          .map((each) => `${dialog.role}:${each.name}`)
          .toSorted(),
      );

      expect(dialog.places, "a-model-in-the-list-says-its-place").toEqual(
        Object.fromEntries(
          all.flatMap((each) => {
            const at = positionsOf(list, each.models);

            return at.length === 0
              ? []
              : [[`${dialog.role}:${each.name}`, placeText(at)]];
          }),
        ),
      );

      for (const [name, said] of Object.entries(dialog.added)) {
        const model = found?.others.find((each) => each.name === name);

        expect(
          said.includes(
            addedText(positionsOf(list, model?.models ?? [])[0] ?? 0),
          ),
          "an-added-model-says-its-place",
        ).toEqual(true);
      }

      expect(
        dialog.sources.length,
        "the-dialog-shows-each-source-the-server-read",
      ).toEqual(server.recommendations.sources.length);
    }

    if (view.rankings !== null) {
      expect(
        view.rankings.checked?.includes("sources checked"),
        "the-rankings-say-when-they-were-read",
      ).toEqual(true);
      expect(
        view.rankings.unmapped,
        "the-rankings-name-what-is-not-mapped",
      ).toEqual(server.recommendations.unmapped.length > 0);
    }

    if (view.applied !== null && view.models !== null) {
      const split = view.applied.indexOf(":");
      const role = view.applied.slice(0, split);
      const name = view.applied.slice(split + 1);

      const entry = server.recommendations.roles
        .find((each) => each.role === role)
        ?.others.find((each) => each.name === name);

      expect(
        listOf(role).some((model) =>
          entry?.models.some((each) => each === model),
        ),
        "add-puts-the-model-in-the-roles-list",
      ).toEqual(true);
      expect(
        view.dialog?.added[name] !== undefined,
        "the-dialog-stays-open-and-says-what-add-did",
      ).toEqual(true);
    }

    for (const block of view.coordinators) {
      const found = server.coordinators.find((each) => each.id === block.id);

      expect(found === undefined, "shown-coordinator-is-the-servers").toEqual(
        false,
      );

      if (found === undefined) continue;

      if (
        block.saveDisabled &&
        block.remitError === null &&
        block.warnings.length === 0 &&
        block.preview === null
      )
        expect(
          block.fields,
          "saved-coordinator-shows-what-the-server-holds",
        ).toEqual(coordinatorFields(found));

      const parsedRemit = parseRemit({
        repos: block.fields["remit-repos"] ?? "",
        ownerGlobs: block.fields["remit-ownerGlobs"] ?? "",
        paths: block.fields["remit-paths"] ?? "",
        machines: block.fields["remit-machines"] ?? "",
        topics: block.fields["remit-topics"] ?? "",
      });

      expect(
        block.remitError,
        "an-invalid-remit-says-why-save-is-blocked",
      ).toEqual(parsedRemit.error ?? null);

      const typed = (block.fields["remit-repos"] ?? "")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "");

      const others = server.coordinators.filter(
        (each) => each.id !== block.id && each.state === "active",
      );

      const wanted = others
        .filter(
          (other) =>
            parsedRemit.error === undefined &&
            typed.some((entry) =>
              lowered(other.remit.repos).includes(entry.toLowerCase()),
            ),
        )
        .map((other) => other.id)
        .toSorted();

      expect(
        [...new Set(block.warnings.map((warning) => warning.other))].toSorted(),
        "a-remit-that-shares-a-repo-warns-and-names-the-other",
      ).toEqual(wanted);

      for (const warning of block.warnings)
        expect(
          warning.text.includes(
            others.find((other) => other.id === warning.other)?.name ?? "?",
          ),
          "the-warning-names-the-other-coordinator",
        ).toEqual(true);

      const refused = refusedAs.exec(block.note?.text ?? "");

      if (refused !== null) {
        const owner = server.coordinators.find(
          (each) => each.name === refused[2],
        );

        expect(
          lowered(owner?.remit.repos ?? []).includes(
            (refused[1] ?? "").toLowerCase(),
          ),
          "a-refused-save-names-the-entry-and-who-holds-it",
        ).toEqual(true);
      }

      for (const row of block.preview ?? []) {
        expect(
          row.changes,
          "preview-marks-exactly-the-rows-that-change",
        ).toEqual(row.now !== row.after);

        if (!/^[^ ]+\/[^ ]+$/.test(row.subject)) continue;

        const repo = Option.getOrUndefined(slug(row.subject));

        if (repo === undefined) continue;

        expect(
          row.now,
          "preview-now-is-where-the-servers-routing-sends-it",
        ).toEqual(
          server.coordinators.find(
            (each) =>
              each.id ===
              route({
                subject: { repo },
                coordinators: server.coordinators,
                openWork: [],
              }).coordinator,
          )?.name ?? "",
        );

        if (parsedRemit.remit !== undefined) {
          const typedRemit = parsedRemit.remit;

          expect(
            row.after,
            "preview-after-is-the-routing-of-the-remit-now-typed",
          ).toEqual(
            server.coordinators.find(
              (each) =>
                each.id ===
                route({
                  subject: { repo },
                  coordinators: server.coordinators.map((each) =>
                    each.id === found.id
                      ? patched(each, { remit: typedRemit })
                      : each,
                  ),
                  openWork: [],
                }).coordinator,
            )?.name ?? "",
          );
        }

        if (typed.includes(row.subject) && !wanted.length)
          expect(row.after, "preview-after-is-the-edited-coordinator").toEqual(
            found.name,
          );
      }
    }

    if (view.section === "access")
      expect(
        view.tokens.map((token) => token.id).toSorted(),
        "tokens-shown-are-the-servers",
      ).toEqual(server.tokens.map((token) => token.id).toSorted());

    if (view.secret !== null) {
      expect(
        view.issuedHere,
        "a-secret-only-shows-where-it-was-issued",
      ).toEqual(true);
      expect(view.secret.length > 8, "the-secret-is-shown-whole").toEqual(true);
    }

    if (view.section === "backups")
      expect(view.backups, "backups-shown-are-the-servers").toEqual(
        server.backups.length,
      );

    if (view.section === "notifications")
      expect(
        view.devices.map((device) => device.id).toSorted(),
        "devices-shown-are-the-servers",
      ).toEqual(server.subscriptions.map((each) => each.id).toSorted());

    if (view.section === "notifications")
      expect(
        view.computers.map((computer) => computer.id).toSorted(),
        "computers-shown-are-the-servers",
      ).toEqual(server.computers.map((each) => `${each.machine}`).toSorted());

    for (const computer of view.computers) {
      const held = server.computers.find(
        (each) => each.machine === computer.id,
      );

      expect(
        {
          on: computer.on,
          groups: Object.entries(computer.categories)
            .filter(([, on]) => on)
            .map(([category]) => category)
            .toSorted(),
          away: computer.away,
        },
        "a-computers-switches-show-what-the-server-keeps",
      ).toEqual({
        on: held?.on === true,
        groups: held?.categories.toSorted() ?? [],
        away: true,
      });
    }

    for (const device of view.devices) {
      const held = server.subscriptions.find((each) => each.id === device.id);
      const kind = held?.kind;

      expect(
        Object.entries(device.categories)
          .filter(([, on]) => on)
          .map(([category]) => category)
          .toSorted(),
        "a-devices-switches-show-the-groups-the-server-sends-it",
      ).toEqual(
        Predicate.isTagged(kind, "Full")
          ? (held?.categories ?? []).toSorted()
          : [],
      );

      expect(
        {
          switches: Object.keys(device.categories).length,
          person: device.person,
          gets: device.gets,
        },
        "a-device-says-what-its-token-gets",
      ).toEqual(
        Predicate.isTagged(kind, "Light")
          ? {
              switches: 0,
              person: kind.name,
              gets: "Light user: only gets replies to their requests",
            }
          : Predicate.isTagged(kind, "Revoked")
            ? {
                switches: 0,
                person: null,
                gets: "Its token was revoked, so it gets nothing",
              }
            : {
                switches: Category.literals.length,
                person: null,
                gets: null,
              },
      );
    }
  },
});
