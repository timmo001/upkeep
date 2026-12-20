/**
 * The Decisions sheet's browser suite, over a store seeded with an item of
 * every kind, a superseded one and a withdrawn one, items with no choices (a
 * skill change, a branch drift) and an unowned session. Its actions answer
 * from the page, switch the personal, work and All split, open an "Allow
 * for" scope, dismiss, press Send to Inbox in the overflow menu, and (on the
 * server) answer from the session side, hold, withdraw and mark an item sent.
 * It checks the list, grouped by kind, against the server's own held order,
 * that a permission offers its three allows with Deny set apart and its
 * three scopes, that a chip says what an item is, that only an item that
 * asks gets a text box and one with no choices can always be answered, that
 * no answered list is added to the sheet (a toast says it over the page), that
 * j, sent wherever the focus is, lands on a card, that
 * the Needs-you column holds exactly the open permissions with the same
 * answers on them (pressed from there too) and an All button, that assigning
 * an unowned session moves it, and that a change to the stream moves one row
 * and refetches nothing.
 *
 * Under tear-browser 0.4.0 an open stream stops reaching the page after a
 * real press, and only the harness's own `open` and `close` make one, so the
 * order, count and refetch checks hold while `inputs` is 0; the answer
 * checks hold in every regime, as they compare what the page shows with
 * what the server holds for the item it answered.
 */
import { expect } from "@anomaly/tear/mbt";
import * as Held from "@upkeep/api/held/Service";
import * as Infra from "@upkeep/api/infra/Service";
import { Held as HeldSchema, type NewHeld } from "@upkeep/api/held/Schema";
import {
  CoordinatorId,
  InboxMessageId,
  InboxThreadId,
  MachineId,
  SessionId,
} from "@upkeep/api/ids";
import * as Sessions from "@upkeep/api/sessions/Service";
import { Effect, Match, Schema } from "effect";
import { entriesOf, groupsOf, visible } from "./decisions/view.ts";
import { drive, sheetTest, step } from "./search/suite.ts";
import { serverView } from "./system-harness.ts";

const general = CoordinatorId.make("general");

const choices = (...ids: ReadonlyArray<string>) =>
  ids.map((id) => ({ id, label: id.toUpperCase() }));

const item = (
  key: string,
  kind: NewHeld["kind"],
  title: string,
  extra: Partial<
    Pick<
      NewHeld,
      "choices" | "recommendation" | "urgent" | "area" | "supersedes" | "about"
    >
  > = {},
): NewHeld =>
  Object.assign(
    {},
    {
      key,
      kind,
      coordinator: general,
      title,
      summary: `${title}, held for the suite`,
      choices: [],
      about: {},
      area: "personal",
    } satisfies NewHeld,
    extra,
  );

const seed = Effect.gen(function* () {
  const held = yield* Held.Service;
  const sessions = yield* Sessions.Service;
  const infra = yield* Infra.Service;

  yield* infra.setSettings(
    Object.assign({}, yield* infra.settings(), { quietFollowsWorkTime: false }),
  );

  yield* held.hold(
    item("decision", "decision", "Pick a mirror", {
      choices: choices("yes", "no"),
      recommendation: "yes",
    }),
  );
  yield* held.hold(
    item("permission", "permission", "Run the migration", { area: "work" }),
  );
  yield* held.hold(
    item("review", "review", "Review the plan", {
      area: "work",
      choices: choices(
        "approve",
        "changes",
        "send-it-back-to-the-reviewer-with-the-comments-from-the-last-three-rounds",
      ),
      recommendation: "approve",
    }),
  );
  yield* held.hold(
    item("failure", "failure", "Nightly job failing", {
      area: "work",
      urgent: true,
      choices: choices("retry", "ignore"),
      recommendation: "retry",
    }),
  );
  yield* held.hold(
    item("output", "output", "Report ready", { recommendation: "read it" }),
  );
  yield* held.hold(
    item("wiki", "wiki-change", "Wiki change to Bun", {
      choices: choices("accept", "decline"),
    }),
  );
  yield* held.hold(
    item("asks", "asks-you", "Which zone?", { recommendation: "UTC" }),
  );
  yield* held.hold(
    item("landing", "landing", "Land the release", {
      area: "work",
      choices: choices("land", "hold"),
    }),
  );

  // Imported and step-held items that carry no choices: Open and Dismiss, not a text box
  yield* held.hold(
    item("skill", "failure", "Skill change needs you", {
      about: { subject: "skills:plannotator" },
    }),
  );
  yield* held.hold(item("drift", "failure", "Branch drift needs you"));

  const old = yield* held.hold(
    item("old", "decision", "Old question", { choices: choices("a", "b") }),
  );

  yield* held.hold(
    item("new", "decision", "New question", {
      choices: choices("a", "b"),
      supersedes: [old.id],
    }),
  );

  const gone = yield* held.hold(
    item("gone", "decision", "Withdrawn question", {
      choices: choices("a", "b"),
    }),
  );

  yield* held.withdraw({ held: gone.id });

  yield* sessions.link({
    session: SessionId.make("ses_stray"),
    machine: MachineId.make("worker-a"),
    runner: "headless",
    directory: "/tmp/stray",
    title: "Stray session",
  });
});

type Act =
  | { readonly answer: string }
  | { readonly hold: number }
  | { readonly withdraw: string }
  | { readonly sent: string };

const byTitle = (title: string) =>
  Effect.flatMap(Held.Service, (held) => held.list({})).pipe(
    Effect.map((all) => all.find((found) => found.title === title)),
  );

const titleOf = Match.type<Act>().pipe(
  Match.when({ answer: Match.string }, (action) => action.answer),
  Match.when({ withdraw: Match.string }, (action) => action.withdraw),
  Match.when({ sent: Match.string }, (action) => action.sent),
  Match.orElse(() => ""),
);

const act = (action: Act) =>
  Effect.gen(function* () {
    const held = yield* Held.Service;

    if ("hold" in action)
      return yield* held.hold(
        item(`more-${action.hold}`, "decision", `More ${action.hold}`, {
          choices: choices("a", "b"),
        }),
      );

    const found = yield* byTitle(titleOf(action));

    if (found === undefined) return;

    if ("withdraw" in action) return yield* held.withdraw({ held: found.id });

    if ("sent" in action)
      return yield* held.markSent({
        held: found.id,
        thread: InboxThreadId.make("t_suite"),
        message: InboxMessageId.make("m_suite"),
      });

    const first = found.choices[0];

    return yield* held.answer({
      held: found.id,
      from: "session",
      ...(first === undefined
        ? { text: "from the session" }
        : { choice: first.id }),
    });
  }).pipe(Effect.ignore);

const ServerView = Schema.Struct({
  held: Schema.Array(HeldSchema),
  sessions: Schema.Array(
    Schema.Struct({ id: Schema.String, coordinator: Schema.String }),
  ),
});

const observe = Effect.gen(function* () {
  const held = yield* (yield* Held.Service).list({});
  const sessions = yield* (yield* Sessions.Service).list({});

  return {
    held: Schema.encodeSync(Schema.Array(HeldSchema))(held),
    sessions: sessions.map((session) => ({
      id: session.id,
      coordinator: session.owner.coordinator,
    })),
  };
});

const Split = Schema.Literals(["personal", "work", "all"]);

const ViewSchema = Schema.Struct({
  present: Schema.Boolean,
  /** Whether the phone bar's Needs-you button is there, as it is where the column is a drawer. */
  phoneBar: Schema.Boolean,
  /** Whether the Needs-you drawer stayed open after the last press of a row in it; null before one, skipped when it wasn't a drawer. */
  railPress: Schema.NullOr(Schema.Literals(["yes", "no", "skipped"])),
  split: Schema.NullOr(Schema.String),
  kind: Schema.NullOr(Schema.String),
  count: Schema.NullOr(Schema.Number),
  /** Answer buttons drawn past the edge of their row. */
  overflowing: Schema.Number,
  items: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      chip: Schema.String,
      kind: Schema.String,
      answers: Schema.Array(Schema.String),
      scopes: Schema.Array(Schema.String),
      denyApart: Schema.Boolean,
      textField: Schema.Boolean,
      dismiss: Schema.Boolean,
      sendIdle: Schema.Boolean,
      sendPanel: Schema.Boolean,
      sendFailed: Schema.NullOr(Schema.String),
      thread: Schema.NullOr(Schema.String),
    }),
  ),
  /** The Answered list answers used to add to a card: gone, a toast says it instead. */
  outcomeRows: Schema.Number,
  /** What the last j sent to the open sheet found: how many cards it had, and whether one had the focus after; null before one. */
  jPress: Schema.NullOr(
    Schema.Struct({ rows: Schema.Number, focused: Schema.Boolean }),
  ),
  /** How many cards the sheet draws, and whether one of them has the focus. */
  cards: Schema.Number,
  cardFocused: Schema.Boolean,
  /** The page's toasters; the toast is the page's one, kept on the body. */
  toasters: Schema.Number,
  /** The Needs-you column: its count and the permission prompts it holds at the top, each with its answers on it. */
  needs: Schema.Struct({
    present: Schema.Boolean,
    count: Schema.NullOr(Schema.Number),
    countIsBadge: Schema.Boolean,
    all: Schema.Boolean,
    permissions: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        answers: Schema.Array(Schema.String),
        scopeMenu: Schema.Boolean,
        command: Schema.String,
      }),
    ),
  }),
  /** Whether the Needs-you column is out of sight (collapsed, or a sheet). */
  away: Schema.Boolean,
  /** The permission prompts pinned over the chat, the same component as the column's. */
  pinned: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      answers: Schema.Array(Schema.String),
      scopeMenu: Schema.Boolean,
      command: Schema.String,
    }),
  ),
});

type DriveAct =
  | { readonly kind: "rail-row" }
  | { readonly kind: "key-j" }
  | { readonly kind: "pinned"; readonly held: string; readonly answer: string }
  | { readonly kind: "needs"; readonly held: string; readonly answer: string }
  | {
      readonly kind: "needs-scope";
      readonly held: string;
      readonly scope: string;
    }
  | { readonly kind: "split"; readonly to: typeof Split.Type }
  | { readonly kind: "answer"; readonly held: string; readonly answer: string }
  | { readonly kind: "scope"; readonly held: string; readonly scope: string }
  | { readonly kind: "text"; readonly held: string }
  | { readonly kind: "dismiss"; readonly held: string }
  | {
      readonly kind: "send";
      readonly held: string;
      readonly step: "preview" | "confirm" | "cancel";
    };

type Step = ReturnType<typeof drive<DriveAct, Act>>;

const permissionAnswers = ["allow-always", "allow-for", "allow-once", "deny"];
const scopes = ["all-repos", "globally", "these-repos"];
const splits: ReadonlyArray<typeof Split.Type> = ["personal", "work", "all"];

const sendButtons = {
  confirm: "[data-send-confirm]",
  cancel: "[data-send-cancel]",
};

/** What each server kind is called on its chip. */
const chips = new Map([
  ["decision", "Decision"],
  ["permission", "Permission"],
  ["review", "Review"],
  ["failure", "Failure"],
  ["output", "Output"],
  ["wiki-change", "Wiki change"],
  ["asks-you", "Asks you"],
  ["landing", "Landing"],
]);

export default sheetTest<DriveAct, Act, typeof ViewSchema.Type>({
  id: "decisions",
  maxSteps: 12,
  sheet: "decisions",
  seed,
  act,
  observe,
  view: ViewSchema,
  look: (page) =>
    page.evaluate(() => {
      const app = document.querySelector("upkeep-app");

      const root =
        app?.shadowRoot?.querySelector("upkeep-decisions")?.shadowRoot;

      const needs = app?.shadowRoot?.querySelector("upkeep-needs")?.shadowRoot;

      const text = (element: Element | null | undefined) =>
        element?.textContent?.trim() ?? null;

      const valueOf = (bar: Element | null | undefined) =>
        [...(bar?.shadowRoot?.querySelectorAll("input") ?? [])].find(
          (input) => input.checked,
        )?.value ?? null;

      const menuValues = (menu: Element | null | undefined) =>
        menu !== null && menu !== undefined && "items" in menu
          ? Array.isArray(menu.items)
            ? menu.items.map((each: { value?: unknown }) => String(each.value))
            : []
          : [];

      const sentLabel = (menu: Element | null | undefined) =>
        menu !== null &&
        menu !== undefined &&
        "items" in menu &&
        Array.isArray(menu.items)
          ? (menu.items.find(
              (each: { value?: unknown }) => each.value === "sent",
            )?.label ?? null)
          : null;

      const isBusy = (li: Element) => {
        const card = li.querySelector("upkeep-held-card");

        return card !== null && "busy" in card && card.busy === true;
      };

      const rows = (list: Element | null | undefined) => {
        const open = [
          ...(list?.shadowRoot?.querySelectorAll(
            "[data-permissions] > li[data-held]",
          ) ?? []),
        ].filter((li) => !isBusy(li));

        return open.map((li) => {
          const card = li.querySelector("upkeep-held-card")?.shadowRoot;

          return {
            id: li.getAttribute("data-held") ?? "",
            answers: [...(card?.querySelectorAll("[data-answer]") ?? [])]
              .map((each) => each.getAttribute("data-answer") ?? "")
              .toSorted(),
            scopeMenu:
              card?.querySelector("gw-menu-button[data-answer=allow-for]") !=
              null,
            command: text(card?.querySelector("[data-command]")) ?? "",
          };
        });
      };

      const away = (
        app instanceof HTMLElement
          ? [app.dataset["drawers"], app.dataset["collapsed"]]
          : []
      )
        .join(" ")
        .split(" ")
        .includes("right");

      const count = text(root?.querySelector("[data-count]"));
      const needsCount = text(needs?.querySelector("[data-count]"));

      const sheetRows = [
        ...(root?.querySelectorAll("li.item[data-held]") ?? []),
      ];

      const leaving = sheetRows.filter(isBusy).length;
      const idleRows = sheetRows.filter((li) => !isBusy(li));

      const kept = document.body.dataset["railKept"];

      return {
        present: root != null,
        phoneBar:
          app?.shadowRoot
            ?.querySelector("upkeep-chat")
            ?.shadowRoot?.querySelector("upkeep-phone-bar")
            ?.shadowRoot?.querySelector("gw-button[data-phone=needs]") != null,
        railPress:
          kept === undefined
            ? null
            : kept === "yes" || kept === "no"
              ? kept
              : "skipped",
        split: valueOf(root?.querySelector("[data-split-bar]")),
        kind: valueOf(root?.querySelector("[data-kind-bar]")),
        count: count === null ? null : Number(count) - leaving,
        overflowing: idleRows.flatMap((li) => {
          const edge = li.getBoundingClientRect().right;

          return [
            ...(li
              .querySelector("upkeep-held-card")
              ?.shadowRoot?.querySelectorAll("[data-answer]") ?? []),
          ].filter(
            (each) =>
              (
                each.shadowRoot?.querySelector("[part=button]") ?? each
              ).getBoundingClientRect().right >
              edge + 1,
          );
        }).length,
        items: idleRows.map((li) => {
          const card = li.querySelector("upkeep-held-card")?.shadowRoot;
          const more = card?.querySelector("[data-more]");

          return {
            id: li.getAttribute("data-held") ?? "",
            title: text(card?.querySelector("[data-title]")) ?? "",
            chip: text(card?.querySelector(".kind")) ?? "",
            kind: li.getAttribute("data-kind") ?? "",
            answers: [...(card?.querySelectorAll("[data-answer]") ?? [])]
              .map((each) => each.getAttribute("data-answer") ?? "")
              .toSorted(),
            scopes: menuValues(
              card?.querySelector("gw-menu-button[data-answer=allow-for]"),
            ).toSorted(),
            denyApart:
              card
                ?.querySelector('[data-answer="deny"]')
                ?.classList.contains("apart") ?? false,
            textField: card?.querySelector("[data-text-for]") != null,
            dismiss: card?.querySelector("[data-dismiss]") != null,
            sendIdle: menuValues(more).includes("send"),
            sendPanel: card?.querySelector("[data-send-panel]") != null,
            sendFailed: text(card?.querySelector("[data-send-failed]")),
            thread: sentLabel(more)?.replace("In the Inbox: ", "") ?? null,
          };
        }),
        outcomeRows:
          root?.querySelectorAll("[data-outcome], [data-answered]").length ?? 0,
        jPress: JSON.parse(document.body.dataset["jPress"] ?? "null"),
        cards: sheetRows.length,
        cardFocused:
          root?.activeElement?.matches("li.item[data-held]") === true,
        toasters: document.querySelectorAll("gw-toaster").length,
        needs: {
          present: needs != null,
          count: needsCount === null ? null : Number(needsCount),
          countIsBadge:
            needs?.querySelector("[data-count]")?.localName === "gw-badge",
          all: needs?.querySelector("[data-open-decisions]") != null,
          permissions: rows(needs?.querySelector("upkeep-permissions")),
        },
        away,
        pinned: rows(
          app?.shadowRoot
            ?.querySelector("upkeep-chat")
            ?.shadowRoot?.querySelector("upkeep-permissions[pinned]"),
        ),
      };
    }),
  drive: async (page, action) => {
    const press = (selector: string, held: string) =>
      page.evaluate(
        ({ selector, held }) => {
          const card = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-decisions")
            ?.shadowRoot?.querySelector(
              `li[data-held="${held}"] upkeep-held-card`,
            )?.shadowRoot;

          const target = card?.querySelector(selector);

          if (target instanceof HTMLElement && !target.hasAttribute("disabled"))
            target.click();
        },
        { selector, held },
      );

    // Menus take a picked item as a `select` event, as Groundwork's menu button sends it
    const choose = (selector: string, held: string, value: string) =>
      page.evaluate(
        ({ selector, held, value }) => {
          const card = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-decisions")
            ?.shadowRoot?.querySelector(
              `li[data-held="${held}"] upkeep-held-card`,
            )?.shadowRoot;

          card
            ?.querySelector(selector)
            ?.dispatchEvent(new CustomEvent("select", { detail: { value } }));
        },
        { selector, held, value },
      );

    switch (action.kind) {
      case "key-j":
        return page.evaluate(async () => {
          const root = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-decisions")?.shadowRoot;

          const rows = root?.querySelectorAll("li.item[data-held]").length ?? 0;

          // The key goes where the focus is, as a person's would
          let target: Element | null = document.activeElement;

          while (target?.shadowRoot?.activeElement)
            target = target.shadowRoot.activeElement;

          (target ?? document.body).dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "j",
              bubbles: true,
              composed: true,
              cancelable: true,
            }),
          );

          await new Promise((done) => setTimeout(done, 50));

          document.body.dataset["jPress"] = JSON.stringify({
            rows,
            focused:
              root?.activeElement?.matches("li.item[data-held]") === true,
          });
        });
      case "split":
        return page.evaluate((to) => {
          const bar = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-decisions")
            ?.shadowRoot?.querySelector("[data-split-bar]");

          [...(bar?.shadowRoot?.querySelectorAll("input") ?? [])]
            .find((input) => input.value === to)
            ?.click();
        }, action.to);
      case "rail-row":
        return page.evaluate(() => {
          document.body.dataset["railKept"] = "skipped";

          const app = document.querySelector("upkeep-app");

          if (!(app instanceof HTMLElement)) return;

          const button = app.shadowRoot
            ?.querySelector("upkeep-chat")
            ?.shadowRoot?.querySelector("upkeep-phone-bar")
            ?.shadowRoot?.querySelector("gw-button[data-phone=needs]");

          const summary = app.shadowRoot
            ?.querySelector("upkeep-needs")
            ?.shadowRoot?.querySelector("li[data-held] gw-expansion")
            ?.shadowRoot?.querySelector("summary");

          if (
            !(button instanceof HTMLElement) ||
            !(summary instanceof HTMLElement)
          )
            return;

          const sheet = app.shadowRoot?.querySelector(
            "gw-sheet[data-drawer=right]",
          );

          if (sheet === null || sheet === undefined) return;

          // A row's toggle that gets as far as the drawer's sheet closes it, as the sheet takes any toggle for its own
          sheet.addEventListener("toggle", (event) => {
            const from = event.composedPath()[0];

            if (
              from instanceof HTMLElement &&
              from.localName === "gw-expansion"
            )
              document.body.dataset["railKept"] = "no";
          });

          document.body.dataset["railKept"] = "yes";

          if (app.dataset["drawer"] !== "right") button.click();

          summary.click();
        });
      case "answer":
        return press(`[data-answer="${action.answer}"]`, action.held);
      case "scope":
        return choose('[data-answer="allow-for"]', action.held, action.scope);
      case "text":
        await page.evaluate((held) => {
          const field = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-decisions")
            ?.shadowRoot?.querySelector(
              `li[data-held="${held}"] upkeep-held-card`,
            )
            ?.shadowRoot?.querySelector(`[data-text-for="${held}"]`);

          if (field instanceof HTMLElement) {
            Object.assign(field, { value: "from the dashboard" });
            field.dispatchEvent(new Event("input", { bubbles: true }));
          }
        }, action.held);

        return press("[data-answer-text]", action.held);
      case "dismiss":
        return press("[data-dismiss]", action.held);
      case "send":
        return action.step === "preview"
          ? choose("[data-more]", action.held, "send")
          : press(sendButtons[action.step], action.held);
      case "pinned":
        return page.evaluate(
          ({ held, answer }) => {
            const card = document
              .querySelector("upkeep-app")
              ?.shadowRoot?.querySelector("upkeep-chat")
              ?.shadowRoot?.querySelector("upkeep-permissions[pinned]")
              ?.shadowRoot?.querySelector(
                `[data-permissions] > li[data-held="${held}"] upkeep-held-card`,
              )?.shadowRoot;

            const target = card?.querySelector(`[data-answer="${answer}"]`);

            if (
              target instanceof HTMLElement &&
              !target.hasAttribute("disabled")
            )
              target.click();
          },
          { held: action.held, answer: action.answer },
        );
      case "needs":
        return page.evaluate(
          ({ held, answer }) => {
            const card = document
              .querySelector("upkeep-app")
              ?.shadowRoot?.querySelector("upkeep-needs")
              ?.shadowRoot?.querySelector("upkeep-permissions")
              ?.shadowRoot?.querySelector(
                `[data-permissions] > li[data-held="${held}"] upkeep-held-card`,
              )?.shadowRoot;

            const target = card?.querySelector(`[data-answer="${answer}"]`);

            if (
              target instanceof HTMLElement &&
              !target.hasAttribute("disabled")
            )
              target.click();
          },
          { held: action.held, answer: action.answer },
        );
      case "needs-scope":
        return page.evaluate(
          ({ held, scope }) => {
            const menu = document
              .querySelector("upkeep-app")
              ?.shadowRoot?.querySelector("upkeep-needs")
              ?.shadowRoot?.querySelector("upkeep-permissions")
              ?.shadowRoot?.querySelector(
                `[data-permissions] > li[data-held="${held}"] upkeep-held-card`,
              )
              ?.shadowRoot?.querySelector(
                "gw-menu-button[data-answer=allow-for]",
              );

            menu?.dispatchEvent(
              new CustomEvent("select", { detail: { value: scope } }),
            );
          },
          { held: action.held, scope: action.scope },
        );
    }
  },
  choices: (w, _snap, view) => {
    const server = serverView(w, ServerView);

    // Once there's something in the rail, a run's next step presses a row in its drawer, which only a phone has
    if (view.railPress === null && (view.needs.count ?? 0) > 0)
      return [
        view.phoneBar
          ? step(drive<DriveAct, Act>({ kind: "rail-row" }))
          : step({ page: { kind: "resize", to: "phone" } }),
      ];

    const out: Array<ReturnType<typeof step<DriveAct, Act>>> = [
      step({ page: { kind: "resize", to: "wide" } }),
      step({ page: { kind: "resize", to: "narrow" } }),
      step({ page: { kind: "resize", to: "phone" } }),
      step({ page: { kind: "open", sheet: "decisions" } }),
      step({ page: { kind: "close" } }),
      step({ server: { hold: 1 } }),
      step({ server: { hold: 2 } }),
      ...server.held
        .filter((held) => held.state === "open")
        .flatMap((held) => [
          step<DriveAct, Act>({ server: { answer: held.title } }),
          step<DriveAct, Act>({ server: { withdraw: held.title } }),
          step<DriveAct, Act>({ server: { sent: held.title } }),
        ]),
    ];

    if (!view.present) return out;

    if (view.items.length > 0)
      out.push(step(drive<DriveAct, Act>({ kind: "key-j" })));

    for (const card of view.needs.permissions)
      out.push(
        ...card.answers
          .filter((answer) => answer !== "allow-for")
          .map((answer) =>
            step(
              drive<DriveAct, Act>({ kind: "needs", held: card.id, answer }),
            ),
          ),
        ...scopes.map((scope) =>
          step(
            drive<DriveAct, Act>({
              kind: "needs-scope",
              held: card.id,
              scope,
            }),
          ),
        ),
      );

    for (const card of view.pinned)
      out.push(
        ...card.answers
          .filter((answer) => answer !== "allow-for")
          .map((answer) =>
            step(
              drive<DriveAct, Act>({ kind: "pinned", held: card.id, answer }),
            ),
          ),
      );

    out.push(
      ...splits.map((to) => step(drive<DriveAct, Act>({ kind: "split", to }))),
    );

    for (const row of view.items) {
      out.push(
        ...row.answers
          .filter((answer) => answer !== "allow-for")
          .map((answer) =>
            step(
              drive<DriveAct, Act>({ kind: "answer", held: row.id, answer }),
            ),
          ),
      );

      if (row.kind === "permission")
        out.push(
          ...scopes.map((scope) =>
            step(drive<DriveAct, Act>({ kind: "scope", held: row.id, scope })),
          ),
        );

      if (row.textField)
        out.push(step(drive<DriveAct, Act>({ kind: "text", held: row.id })));

      if (row.dismiss)
        out.push(step(drive<DriveAct, Act>({ kind: "dismiss", held: row.id })));

      if (row.sendIdle)
        out.push(
          step(
            drive<DriveAct, Act>({
              kind: "send",
              held: row.id,
              step: "preview",
            }),
          ),
        );

      if (row.sendPanel || row.sendFailed !== null)
        out.push(
          step(
            drive<DriveAct, Act>({
              kind: "send",
              held: row.id,
              step: "confirm",
            }),
          ),
          step(
            drive<DriveAct, Act>({
              kind: "send",
              held: row.id,
              step: "cancel",
            }),
          ),
        );
    }

    return out;
  },
  check: (w, snap, view) => {
    const server = serverView(w, ServerView);

    const stateOf = new Map<string, (typeof server.held)[number]>(
      server.held.map((held) => [held.id, held]),
    );

    // Pressing a row in the Needs-you drawer opens it, and never closes the drawer
    expect(
      view.railPress !== "no",
      "pressing-a-rail-row-keeps-the-drawer",
    ).toEqual(true);

    if (!view.present) return;

    // The Needs-you column holds every open permission, with its answers on it
    for (const card of [...view.needs.permissions, ...view.pinned]) {
      expect(
        card.answers,
        "needs-permission-offers-three-allows-and-deny",
      ).toEqual(permissionAnswers);
      expect(card.scopeMenu, "needs-allow-for-is-a-menu-of-scopes").toEqual(
        true,
      );
      expect(
        stateOf.get(card.id)?.state,
        "needs-never-shows-a-closed-permission",
      ).toEqual("open");
    }

    for (const row of view.items) {
      expect(
        row.chip,
        "a-chip-says-what-the-item-is-not-the-server's-kind-it-was-held-as",
      ).toEqual(
        row.kind === "failure" && row.title.startsWith("Skill change")
          ? "Skill change"
          : (chips.get(row.kind) ?? row.chip),
      );

      if (row.kind === "permission") {
        expect(row.answers, "permission-offers-three-allows-and-deny").toEqual(
          permissionAnswers,
        );
        expect(row.denyApart, "deny-set-apart").toEqual(true);
      }

      if (row.scopes.length > 0)
        expect(row.scopes, "allow-for-offers-three-scopes").toEqual(scopes);

      // A text box only for an item that asks; one with no choices and no question gets Dismiss
      if (row.textField)
        expect(row.answers, "a-text-box-is-never-beside-choices").toEqual([]);

      if (row.answers.length === 0)
        expect(
          row.textField || row.dismiss,
          "an-item-with-no-choices-has-a-way-to-answer-it",
        ).toEqual(true);

      if (row.sendFailed !== null)
        expect(
          row.sendFailed.includes("reachable"),
          "send-failure-says-why",
        ).toEqual(true);
    }

    expect(view.overflowing, "a-long-choice-wraps-inside-its-card").toEqual(0);

    // j sent right after the sheet opens, or at any time, moves to a card: the focus is never left on the sheet's close button
    if (view.jPress !== null && view.jPress.rows > 0)
      expect(view.jPress.focused, "j-puts-the-focus-on-a-card").toEqual(true);

    // Until a real press, the sheet is as it opened with the page: the focus on its first card, not left on the close button
    if (snap.inputs === 0 && view.cards > 0)
      expect(view.cardFocused, "the-sheet-opens-with-a-card-focused").toEqual(
        true,
      );

    // Feedback is a toast over the page, never a row added to the list
    expect(view.outcomeRows, "no-answered-list-moves-the-sheet").toEqual(0);
    expect(view.toasters < 2, "at-most-one-toaster-on-the-page").toEqual(true);

    for (const held of server.held) {
      const session = held.about.session;

      if (
        held.kind !== "unowned-session" ||
        held.answer?.choice === undefined ||
        session === undefined
      )
        continue;

      expect(
        server.sessions.find((each) => each.id === session)?.coordinator,
        "assigning-an-unowned-session-moves-it",
      ).toEqual(held.answer.choice);
    }

    if (snap.inputs > 0) return;

    const open = server.held.filter((held) => held.state === "open");

    // Grouped by kind, each group in the server's order
    expect(
      view.items.map((row) => row.id),
      "decisions-grouped-by-kind-in-held-order",
    ).toEqual(
      groupsOf(
        entriesOf(
          visible(
            server.held,
            {
              split: splits.find((each) => each === view.split),
              coordinator: undefined,
            },
            { follows: false, working: false },
          ),
          [],
        ),
      ).flatMap((group) => group.entries.map((entry) => entry.id)),
    );
    expect(view.count, "count-is-the-rows-shown").toEqual(view.items.length);
    expect(snap.heldCount, "header-counts-every-open-item").toEqual(
      open.length,
    );

    expect(
      view.needs.permissions.map((card) => card.id).toSorted(),
      "needs-shows-exactly-the-open-permissions",
    ).toEqual(
      open
        .filter((held) => held.kind === "permission")
        .map((held) => held.id)
        .toSorted(),
    );
    expect(view.needs.count, "needs-counts-every-open-item").toEqual(
      open.length,
    );
    // Out of sight, the Needs-you column's permissions are pinned over the
    // chat, the same ones; in sight, nothing is repeated there
    expect(
      view.pinned.map((card) => card.id).toSorted(),
      "pinned-permissions-are-the-open-ones-when-the-column-is-away",
    ).toEqual(
      view.away
        ? open
            .filter((held) => held.kind === "permission")
            .map((held) => held.id)
            .toSorted()
        : [],
    );
    expect(
      view.needs.countIsBadge,
      "the-needs-count-is-a-groundwork-badge",
    ).toEqual(true);
    expect(view.needs.all, "the-needs-heading-has-an-all-button").toEqual(true);
    // The page's held feed (the Needs-you column, the Decisions sheet and the
    // permission prompts all draw from it) and the command menu each read the
    // list once; a change refetches nothing
    expect(
      snap.rpcCalls["held.list"],
      "stream-changes-refetch-nothing",
    ).toEqual(2);

    for (const row of view.items) {
      expect(stateOf.get(row.id)?.state, "closed-items-never-show").toEqual(
        "open",
      );
      expect(row.thread, "sent-items-show-their-thread").toEqual(
        stateOf.get(row.id)?.sent?.thread ?? null,
      );
    }
  },
});

export type { Step };
