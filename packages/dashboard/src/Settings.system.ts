/**
 * The Settings sheet's browser suite, over the baseline store with model
 * profiles set. Its actions change one setting and save it, change a model,
 * edit a coordinator's remit and press Save (which shows the routing preview,
 * then saves), issue a token and dismiss its secret, revoke a token this suite
 * issued, and take a backup. It checks that every field the page shows is what
 * the server holds once saved, that the routing preview says where the
 * server's own routing sends each sample now, that a remit that shares an
 * entry warns with the other coordinator named and a refused save names the
 * entry and its owner, that a token's secret is only ever in the element that
 * issued it, and that the page's tokens and backups are the server's.
 *
 * Every check here is on what an answer to the page's own call put on it, so
 * all of them hold whatever has been pressed. Two seeded devices each have
 * a switch per group of pushes (one never chose, so it has every group but
 * Live updates), and turning one on or off leaves the page showing exactly
 * the groups the server sends that device. A browser never shows the Android
 * app's own controls (Change address, the switch for this phone).
 */
import { expect } from "@anomaly/tear/mbt";
import { route } from "@upkeep/api/coordinators/route";
import { Coordinator } from "@upkeep/api/coordinators/Schema";
import { RepoSlug } from "@upkeep/api/ids";
import * as Infra from "@upkeep/api/infra/Service";
import {
  AccessToken,
  Backup,
  Profiles,
  Settings,
} from "@upkeep/api/infra/Schema";
import { Category, Subscribed } from "@upkeep/api/notifier/Schema";
import * as Notifier from "@upkeep/api/notifier/Service";
import { roles } from "./settings/form.ts";
import { patched } from "./search/patched.ts";
import { parseRemit } from "./settings/remit.ts";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import { Effect, Option, Schema } from "effect";
import { drive, sheetTest, step } from "./search/suite.ts";
import { serverView } from "./system-harness.ts";

const slug = Schema.decodeUnknownOption(RepoSlug);

const profile = "github-copilot/model-one";

const seed = Effect.gen(function* () {
  const infra = yield* Infra.Service;

  yield* infra.setProfiles(
    Schema.decodeUnknownSync(Profiles)({
      roles: Object.fromEntries(roles.map((role) => [role, profile])),
      coordinators: {},
    }),
  );

  const notifier = yield* Notifier.Service;

  // One device that never chose, so it has every group but Live updates, and one that did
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
}).pipe(Effect.orDie);

type Act = never;

const ServerView = Schema.Struct({
  settings: Settings,
  profiles: Profiles,
  coordinators: Schema.Array(Coordinator),
  tokens: Schema.Array(AccessToken),
  backups: Schema.Array(Backup),
  subscriptions: Schema.Array(Subscribed),
});

const observe = Effect.gen(function* () {
  const infra = yield* Infra.Service;

  return {
    settings: Schema.encodeSync(Settings)(yield* infra.settings()),
    profiles: Schema.encodeSync(Profiles)(yield* infra.profiles()),
    coordinators: Schema.encodeSync(Schema.Array(Coordinator))(
      yield* (yield* Coordinators.Service).list(),
    ),
    tokens: Schema.encodeSync(Schema.Array(AccessToken))(yield* infra.tokens()),
    backups: Schema.encodeSync(Schema.Array(Backup))(yield* infra.backups()),
    subscriptions: Schema.encodeSync(Schema.Array(Subscribed))(
      yield* (yield* Notifier.Service).subscriptions(),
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
  settings: Schema.NullOr(Form),
  models: Schema.NullOr(Form),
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
    }),
  ),
  /** Whether any of the Android app's own controls (Change address, this phone's push switch) is drawn: none outside the app. */
  appControls: Schema.Boolean,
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
  | { readonly kind: "save"; readonly scope: string }
  | { readonly kind: "issue"; readonly name: string; readonly scope: string }
  | { readonly kind: "done" }
  | { readonly kind: "revoke"; readonly token: string }
  | { readonly kind: "backup" }
  | {
      readonly kind: "category";
      readonly device: string;
      readonly category: string;
      readonly on: boolean;
    };

type Edit = readonly [field: string, values: ReadonlyArray<string>];

const settingEdits: ReadonlyArray<Edit> = [
  ["summary-on", ["true", "false"]],
  ["summary-at", ["07:30", "21:30"]],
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
  ["space-general", ["", "general-space"]],
  ["batch-entries", ["abc"]],
  ["summary-at", [""]],
];

const modelEdits: ReadonlyArray<Edit> = [
  ["role-coordinator", [profile, "github-copilot/model-two#high"]],
  ["role-quick", [profile, "github-copilot/model-three"]],
  ["role-builder", ["not a model"]],
];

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

const settingsFields = (
  settings: typeof Settings.Type,
  coordinators: ReadonlyArray<typeof Coordinator.Type>,
) => ({
  "summary-on": String(settings.dailySummary.enabled),
  "summary-at": settings.dailySummary.at,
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
  fresh: String(settings.freshSessionDays),
  kept: String(settings.backupsKept),
  repos: lines(settings.repos),
  "push-first": lines(settings.pushFirst),
  interests: lines(settings.interests),
  ...Object.fromEntries(
    coordinators.flatMap((found) =>
      found.state === "active"
        ? [[`space-${found.id}`, settings.herdrSpaces[found.id] ?? ""]]
        : [],
    ),
  ),
});

const modelFields = (
  profiles: typeof Profiles.Type,
  coordinators: ReadonlyArray<typeof Coordinator.Type>,
) => ({
  ...Object.fromEntries(
    roles.map((role) => [`role-${role}`, profiles.roles[role] ?? ""]),
  ),
  ...Object.fromEntries(
    coordinators.flatMap((found) =>
      found.state === "active"
        ? [[`override-${found.id}`, profiles.coordinators[found.id] ?? ""]]
        : [],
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

export default sheetTest<DriveAct, Act, typeof ViewSchema.Type>({
  id: "settings",
  maxSteps: 14,
  sheet: "settings",
  seed,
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

      const formOf = (name: string) => {
        const section = root?.querySelector(`[data-section="${name}"]`);

        return section == null
          ? null
          : {
              fields: fieldsOf(section),
              saveDisabled:
                section
                  .querySelector(`[data-save="${name}"]`)
                  ?.hasAttribute("disabled") ?? true,
              note: noteOf(section),
            };
      };

      return {
        present: root != null,
        settings: formOf("settings"),
        models: formOf("models"),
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
              block
                .querySelector('[data-save="coordinator"]')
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
            note: noteOf(block),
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
        })),
        appControls:
          root?.querySelector("[data-change-address], [data-phone-push]") !=
          null,
      };
    }),
  drive: async (page, action) => {
    const scopeOf = (scope: Scope) =>
      scope === "settings" || scope === "models"
        ? {
            section: `[data-section="${scope}"]`,
            save: `[data-save="${scope}"]`,
          }
        : {
            section: `[data-coordinator="${scope}"]`,
            save: '[data-save="coordinator"]',
          };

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

        return press(save, section);
      }

      case "remit":
        return set(scopeOf(action.scope).section, "remit-repos", action.value);

      case "save": {
        const { section, save } = scopeOf(action.scope);

        return press(save, section);
      }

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
    }
  },
  choices: (_w, _snap, view) => {
    const out: Array<ReturnType<typeof step<DriveAct, Act>>> = [
      step({ page: { kind: "resize", to: "wide" } }),
      step({ page: { kind: "resize", to: "narrow" } }),
      step({ page: { kind: "resize", to: "phone" } }),
      step({ page: { kind: "open", sheet: "settings" } }),
      step({ page: { kind: "close" } }),
    ];

    if (!view.present) return out;

    const clashing = view.coordinators.find(
      (block) => block.warnings.length > 0,
    );

    if (clashing !== undefined)
      return [
        ...out,
        step(drive<DriveAct, Act>({ kind: "save", scope: clashing.id })),
        step(drive<DriveAct, Act>({ kind: "save", scope: clashing.id })),
        ...remitEdits.flatMap(([scope, values]) =>
          values.map((value) =>
            step(drive<DriveAct, Act>({ kind: "remit", scope, value })),
          ),
        ),
      ];

    const pending = view.coordinators.filter((block) => !block.saveDisabled);

    if (pending.length > 0)
      return [
        ...out,
        ...pending.flatMap((block) =>
          [1, 2, 3].map(() =>
            step(drive<DriveAct, Act>({ kind: "save", scope: block.id })),
          ),
        ),
        ...remitEdits.flatMap(([scope, values]) =>
          values.map((value) =>
            step(drive<DriveAct, Act>({ kind: "remit", scope, value })),
          ),
        ),
      ];

    for (const [field, values] of settingEdits)
      for (const value of values)
        out.push(
          step(
            drive<DriveAct, Act>({
              kind: "change",
              scope: "settings",
              field,
              value,
            }),
          ),
        );

    for (const [field, values] of modelEdits)
      for (const value of values)
        out.push(
          step(
            drive<DriveAct, Act>({
              kind: "change",
              scope: "models",
              field,
              value,
            }),
          ),
        );

    for (const [scope, values] of remitEdits)
      for (const value of values)
        out.push(
          ...Array.from({ length: 6 }, () =>
            step(drive<DriveAct, Act>({ kind: "remit", scope, value })),
          ),
        );

    for (const block of view.coordinators)
      if (!block.saveDisabled)
        out.push(step(drive<DriveAct, Act>({ kind: "save", scope: block.id })));

    for (const scope of tokenScopes)
      out.push(
        step(
          drive<DriveAct, Act>({
            kind: "issue",
            name: `${suiteToken} ${scope}`,
            scope,
          }),
        ),
      );

    if (view.secret !== null)
      out.push(step(drive<DriveAct, Act>({ kind: "done" })));

    for (const token of view.tokens)
      if (token.name.startsWith(suiteToken))
        out.push(
          step(drive<DriveAct, Act>({ kind: "revoke", token: token.id })),
        );

    out.push(step(drive<DriveAct, Act>({ kind: "backup" })));

    for (const device of view.devices)
      for (const category of Category.literals)
        for (const on of [true, false])
          out.push(
            step(
              drive<DriveAct, Act>({
                kind: "category",
                device: device.id,
                category,
                on,
              }),
            ),
          );

    return out;
  },
  check: (w, _snap, view) => {
    const server = serverView(w, ServerView);

    if (!view.present) return;

    expect(
      view.appControls,
      "the-apps-own-controls-are-not-in-a-browser",
    ).toEqual(false);

    if (view.settings?.saveDisabled === true)
      expect(
        view.settings.fields,
        "saved-settings-show-what-the-server-holds",
      ).toEqual(settingsFields(server.settings, server.coordinators));

    if (view.models?.saveDisabled === true)
      expect(
        view.models.fields,
        "saved-models-show-what-the-server-holds",
      ).toEqual(modelFields(server.profiles, server.coordinators));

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

    expect(view.backups, "backups-shown-are-the-servers").toEqual(
      server.backups.length,
    );

    expect(
      view.devices.map((device) => device.id).toSorted(),
      "devices-shown-are-the-servers",
    ).toEqual(server.subscriptions.map((each) => each.id).toSorted());

    for (const device of view.devices) {
      const held = server.subscriptions.find((each) => each.id === device.id);

      expect(
        Object.entries(device.categories)
          .filter(([, on]) => on)
          .map(([category]) => category)
          .toSorted(),
        "a-devices-switches-show-the-groups-the-server-sends-it",
      ).toEqual((held?.categories ?? []).toSorted());
    }
  },
});
