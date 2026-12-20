/**
 * The Decisions sheet's browser suite, over a store seeded with an item of
 * every kind, a superseded one and a withdrawn one, items with no choices (a
 * skill change, a branch drift) and an unowned session. Its actions open and
 * close a card, answer from the page (Do it on a closed card, a picked choice
 * and Answer on an open one, a permission's buttons), switch the personal,
 * work and All area, open an "Allow for" scope, dismiss, press Send to Inbox
 * in the overflow menu, and (on the server) answer from the session side,
 * hold, withdraw and mark an item sent. It checks the list, grouped by kind,
 * against the server's own held order, that a permission offers its three
 * allows with Deny set apart and its three scopes, that a chip says what an
 * item is, that a closed card with a recommendation offers Do it and an open
 * one lists exactly the server's choices as radios with the recommended one
 * marked, that one card is open at a time, that only a decision that asks gets
 * a text box (a GitHub ask, a failure or an output with no choices gets Open
 * and Dismiss, recommended or not), that an item with no choices and no
 * question can always be dismissed, that a skill change keeps its chip
 * whichever step held it, that no answered list is added to the sheet (a toast
 * says it over the page), that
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
  RepoSlug,
  SessionId,
} from "@upkeep/api/ids";
import { isSkillsSubject, pushNowSubject } from "@upkeep/api/runs/heal";
import * as Sessions from "@upkeep/api/sessions/Service";
import { Effect, Match, Schema } from "effect";
import {
  choicesOf,
  entriesOf,
  groupsOf,
  reviewOf,
  visible,
} from "./decisions/view.ts";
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
      choices: choices("approve", "reject"),
      recommendation: "approve",
    }),
  );
  yield* held.hold(
    item("asks", "asks-you", "Which zone?", { recommendation: "UTC" }),
  );
  yield* held.hold(
    item("review-request", "asks-you", "Review requested on a pull request", {
      about: { repo: RepoSlug.make("timmo001/upkeep"), number: 12 },
    }),
  );
  yield* held.hold(
    item("trial", "output", "Skill copies for 2 repos", {
      choices: choices("approve", "drop"),
      recommendation: "approve",
      about: { subject: pushNowSubject("skills-sync") },
    }),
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
  /** Answer controls (buttons and choice rows) drawn past the edge of their row. */
  overflowing: Schema.Number,
  items: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      chip: Schema.String,
      kind: Schema.String,
      /** Whether the card is open (a permission is always shown open and never counts). */
      open: Schema.Boolean,
      /** A permission's answer buttons; every other answer goes through the radios or Do it. */
      answers: Schema.Array(Schema.String),
      /** Closed: the recommendation line and its Do it button. */
      doIt: Schema.Boolean,
      /** Open: the choice ids as radios, the one selected, the one marked Recommended, and the Answer button. */
      radios: Schema.Array(Schema.String),
      selected: Schema.NullOr(Schema.String),
      marked: Schema.NullOr(Schema.String),
      submit: Schema.Boolean,
      /** The Review button, which an item with something to look at has first. */
      review: Schema.Boolean,
      scopes: Schema.Array(Schema.String),
      denyApart: Schema.Boolean,
      textField: Schema.Boolean,
      dismiss: Schema.Boolean,
      /** Open on GitHub, offered by an item that points at an issue or pull request. */
      openGitHub: Schema.Boolean,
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
  /** Whether the filter bar shows its More button, which has nothing to hold. */
  moreShown: Schema.Boolean,
  /** What the last Esc sent into the sheet found: with an area menu open or not, how many cards were open before, and whether the sheet and the menu were still open after; null before one. */
  escapePress: Schema.NullOr(
    Schema.Struct({
      menu: Schema.Boolean,
      openBefore: Schema.Number,
      sheetOpen: Schema.Boolean,
      menuOpen: Schema.Boolean,
    }),
  ),
  /** The page's toasters; the toast is the page's one, kept on the body. */
  toasters: Schema.Number,
  /** What the last Review press from a card found: the sheet each step of Review, Back, Forward and Escape left in the address, and the history entries the Review added; null before one. */
  reviewTrip: Schema.NullOr(
    Schema.Struct({
      added: Schema.Number,
      opened: Schema.NullOr(Schema.String),
      back: Schema.NullOr(Schema.String),
      forward: Schema.NullOr(Schema.String),
      escape: Schema.NullOr(Schema.String),
    }),
  ),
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
  | { readonly kind: "key-escape"; readonly menu: boolean }
  | { readonly kind: "review-trip" }
  | { readonly kind: "pinned"; readonly held: string; readonly answer: string }
  | { readonly kind: "needs"; readonly held: string; readonly answer: string }
  | {
      readonly kind: "needs-scope";
      readonly held: string;
      readonly scope: string;
    }
  | { readonly kind: "split"; readonly to: typeof Split.Type }
  | { readonly kind: "toggle"; readonly held: string }
  | { readonly kind: "do-it"; readonly held: string }
  | { readonly kind: "pick"; readonly held: string; readonly choice: string }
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
        split:
          root?.querySelector("[data-area-menu]")?.getAttribute("data-split") ??
          null,
        kind: valueOf(root?.querySelector("[data-kind-bar]")),
        count: count === null ? null : Number(count) - leaving,
        overflowing: idleRows.flatMap((li) => {
          const edge = li.getBoundingClientRect().right;

          return [
            ...(li
              .querySelector("upkeep-held-card")
              ?.shadowRoot?.querySelectorAll(
                "[data-answer], [data-do-it], [data-answer-submit], .choice",
              ) ?? []),
          ].filter(
            (each) =>
              (
                each.shadowRoot?.querySelector("[part=button]") ?? each
              ).getBoundingClientRect().right >
              edge + 1,
          );
        }).length,
        items: idleRows.map((li) => {
          const host = li.querySelector("upkeep-held-card");
          const card = host?.shadowRoot;
          const more = card?.querySelector("[data-more]");

          const radios = [
            ...(card?.querySelectorAll("input[data-choice]") ?? []),
          ];

          return {
            id: li.getAttribute("data-held") ?? "",
            title: text(card?.querySelector("[data-title]")) ?? "",
            chip: text(card?.querySelector(".kind")) ?? "",
            kind: li.getAttribute("data-kind") ?? "",
            open:
              host?.hasAttribute("expanded") === true &&
              !host.hasAttribute("data-permission"),
            answers: [...(card?.querySelectorAll("[data-answer]") ?? [])]
              .map((each) => each.getAttribute("data-answer") ?? "")
              .toSorted(),
            doIt: card?.querySelector("[data-do-it]") != null,
            radios: radios.map(
              (each) => each.getAttribute("data-choice") ?? "",
            ),
            selected:
              radios
                .find(
                  (each) => each instanceof HTMLInputElement && each.checked,
                )
                ?.getAttribute("data-choice") ?? null,
            marked:
              card
                ?.querySelector("[data-recommended]")
                ?.closest(".choice")
                ?.querySelector("input")
                ?.getAttribute("data-choice") ?? null,
            submit: card?.querySelector("[data-answer-submit]") != null,
            review: card?.querySelector('[data-open="review"]') != null,
            scopes: menuValues(
              card?.querySelector("gw-menu-button[data-answer=allow-for]"),
            ).toSorted(),
            denyApart:
              card
                ?.querySelector('[data-answer="deny"]')
                ?.classList.contains("apart") ?? false,
            textField: card?.querySelector("[data-text-for]") != null,
            dismiss: card?.querySelector("[data-dismiss]") != null,
            openGitHub: card?.querySelector('[data-open="github"]') != null,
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
        moreShown: (() => {
          const more = root
            ?.querySelector("gw-control-bar")
            ?.shadowRoot?.querySelector(".more");

          return more != null && getComputedStyle(more).display !== "none";
        })(),
        escapePress: JSON.parse(document.body.dataset["escapePress"] ?? "null"),
        reviewTrip: JSON.parse(document.body.dataset["reviewTrip"] ?? "null"),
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
      case "review-trip":
        return (async () => {
          const read = () =>
            page.evaluate(async () => {
              await new Promise((done) => setTimeout(done, 100));

              return {
                sheet: new URL(location.href).searchParams.get("sheet"),
                length: history.length,
              };
            });

          const before = await read();

          // A card's Review button, pressed with the Decisions sheet open
          const pressed = await page.evaluate(() => {
            delete document.body.dataset["reviewTrip"];

            const app = document.querySelector("upkeep-app")?.shadowRoot;
            const decisions = app?.querySelector("upkeep-decisions");

            if (
              new URL(location.href).searchParams.get("sheet") !==
                "decisions" ||
              decisions?.closest("gw-sheet")?.open !== true
            )
              return false;

            const button = decisions.shadowRoot
              ?.querySelector("li[data-held] upkeep-held-card")
              ?.shadowRoot?.querySelector('[data-open="review"]');

            if (!(button instanceof HTMLElement)) return false;

            button.click();

            return true;
          });

          if (!pressed) return;

          const opened = await read();

          await page.evaluate(() => history.back());

          const back = await read();

          await page.evaluate(() => history.forward());

          const forward = await read();

          await page.keyboard.press("Escape");

          const escape = await read();

          await page.evaluate(
            (trip) => {
              document.body.dataset["reviewTrip"] = JSON.stringify(trip);
            },
            {
              added: opened.length - before.length,
              opened: opened.sheet,
              back: back.sheet,
              forward: forward.sheet,
              escape: escape.sheet,
            },
          );
        })();
      case "key-escape":
        return page.evaluate((menu) => {
          const sheet = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-decisions");

          const root = sheet?.shadowRoot;

          const trigger = root
            ?.querySelector("[data-area-menu]")
            ?.shadowRoot?.querySelector("button");

          if (menu) trigger?.click();

          // The key goes where the focus is, as a person's would
          let target: Element | null = document.activeElement;

          while (target?.shadowRoot?.activeElement)
            target = target.shadowRoot.activeElement;

          if (!menu && sheet?.matches(":focus-within") !== true) return;

          const openBefore = [
            ...(root?.querySelectorAll("li.item[data-open]") ?? []),
          ].length;

          (menu ? trigger : target)?.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "Escape",
              bubbles: true,
              composed: true,
              cancelable: true,
            }),
          );

          document.body.dataset["escapePress"] = JSON.stringify({
            menu,
            openBefore,
            sheetOpen: sheet?.closest("gw-sheet")?.open === true,
            menuOpen:
              root
                ?.querySelector("[data-area-menu]")
                ?.shadowRoot?.querySelector(":popover-open") != null,
          });
        }, action.menu);
      case "split":
        return page.evaluate((to) => {
          document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-decisions")
            ?.shadowRoot?.querySelector("[data-area-menu]")
            ?.dispatchEvent(
              new CustomEvent("select", { detail: { value: `area:${to}` } }),
            );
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

          const sheet = app.shadowRoot?.querySelector(
            "gw-sheet[data-drawer=right]",
          );

          if (!(button instanceof HTMLElement) || !sheet) return;

          if (app.dataset["drawer"] !== "right") button.click();

          const head = app.shadowRoot
            ?.querySelector("upkeep-needs")
            ?.shadowRoot?.querySelector(
              "li[data-held] upkeep-held-card:not([data-permission])",
            )
            ?.shadowRoot?.querySelector("[data-head]");

          if (!(head instanceof HTMLElement)) return;

          // A row's toggle that gets as far as the drawer's sheet closes it, as the sheet takes any toggle for its own
          sheet.addEventListener("toggle", (event) => {
            const from = event.composedPath()[0];

            if (
              from instanceof HTMLElement &&
              from.localName === "upkeep-held-card"
            )
              document.body.dataset["railKept"] = "no";
          });

          document.body.dataset["railKept"] = "yes";
          head.click();
        });
      case "toggle":
        return page.evaluate((held) => {
          document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-decisions")
            ?.shadowRoot?.querySelector(
              `li[data-held="${held}"] upkeep-held-card`,
            )
            ?.shadowRoot?.querySelector("[data-head]")
            ?.dispatchEvent(
              new MouseEvent("click", { bubbles: true, composed: true }),
            );
        }, action.held);
      case "do-it":
        return press("[data-do-it]", action.held);
      case "pick":
        await page.evaluate(
          ({ held, choice }) => {
            const radio = document
              .querySelector("upkeep-app")
              ?.shadowRoot?.querySelector("upkeep-decisions")
              ?.shadowRoot?.querySelector(
                `li[data-held="${held}"] upkeep-held-card`,
              )
              ?.shadowRoot?.querySelector(`input[data-choice="${choice}"]`);

            if (radio instanceof HTMLElement) radio.click();
          },
          { held: action.held, choice: action.choice },
        );

        return press("[data-answer-submit]", action.held);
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

        return press("[data-answer-submit]", action.held);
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

    if (view.items.some((row) => row.review))
      out.push(step(drive<DriveAct, Act>({ kind: "review-trip" })));

    out.push(
      step(drive<DriveAct, Act>({ kind: "key-escape", menu: true })),
      step(drive<DriveAct, Act>({ kind: "key-escape", menu: false })),
    );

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
      if (row.kind !== "permission")
        out.push(step(drive<DriveAct, Act>({ kind: "toggle", held: row.id })));

      // A permission's buttons are always there; the rest answer from a closed card (Do it) or an open one (a picked choice)
      out.push(
        ...row.answers
          .filter((answer) => answer !== "allow-for")
          .map((answer) =>
            step(
              drive<DriveAct, Act>({ kind: "answer", held: row.id, answer }),
            ),
          ),
      );

      if (row.doIt)
        out.push(step(drive<DriveAct, Act>({ kind: "do-it", held: row.id })));

      if (row.open)
        out.push(
          ...row.radios.map((choice) =>
            step(drive<DriveAct, Act>({ kind: "pick", held: row.id, choice })),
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

    // Whatever was pressed on a card, the dashboard never approved a wiki change: its Approve is in the Review sheet
    for (const held of server.held)
      expect(
        held.kind === "wiki-change" &&
          held.answer?.from === "dashboard" &&
          held.answer.choice === "approve",
        "a-wiki-change-is-never-approved-from-a-card",
      ).toEqual(false);

    if (!view.present) return;

    // Dismiss takes an item back, so no item was ever "answered" with the word Dismissed (release-17: 3g)
    for (const held of server.held)
      expect(
        held.state === "answered" && held.answer?.text === "Dismissed",
        "dismiss-withdraws-it-is-no-answer",
      ).toEqual(false);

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
        row.title.startsWith("Skill change") ||
          isSkillsSubject(stateOf.get(row.id)?.about.subject)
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

      const server = stateOf.get(row.id);

      if (server !== undefined && row.kind !== "permission") {
        expect(
          row.review,
          "review-is-offered-where-there-is-something-to-look-at",
        ).toEqual(reviewOf(server) !== undefined);

        const ids = choicesOf(server).map((choice) => choice.id);
        const offered = server.choices.map((choice) => choice.id);

        const recommendedIn = (list: ReadonlyArray<string>) =>
          server.recommendation !== undefined &&
          list.includes(server.recommendation)
            ? server.recommendation
            : null;

        // A wiki change is never approved from a card: no Approve is drawn
        if (row.kind === "wiki-change")
          expect(
            row.radios.includes("approve"),
            "a-wiki-change-card-draws-no-approve",
          ).toEqual(false);

        // A closed card offers Do it for a recommended choice, and no other answer; a wiki change has Review alone, as it's approved only there
        if (!row.open && offered.length > 0)
          expect(
            row.doIt,
            "a-closed-card-offers-do-it-for-its-recommendation",
          ).toEqual(
            recommendedIn(offered) !== null && row.kind !== "wiki-change",
          );

        if (!row.open)
          expect(row.radios, "a-closed-card-draws-no-radios").toEqual([]);

        // An open card lists the choices it may answer, marks the recommended one, and starts on it
        if (row.open && offered.length > 0) {
          expect(row.radios, "an-open-card-lists-every-choice").toEqual(ids);
          expect(row.marked, "the-recommended-choice-is-marked").toEqual(
            recommendedIn(ids),
          );
          expect(row.submit, "an-open-card-has-one-answer-button").toEqual(
            true,
          );
          expect(row.doIt, "an-open-card-has-no-do-it").toEqual(false);
        }

        // An item with no choices that isn't a decision is dismissed from its card, open or closed, and never offers a text box, a GitHub ask offers Open on GitHub beside it
        if (offered.length === 0 && server.kind !== "decision") {
          expect(
            row.dismiss,
            "an-item-with-nothing-to-ask-can-be-dismissed",
          ).toEqual(true);

          expect(
            row.textField,
            "an-item-that-isnt-a-decision-never-gets-a-text-box",
          ).toEqual(false);

          if (server.kind === "asks-you" && server.about.number !== undefined)
            expect(
              row.openGitHub,
              "a-github-ask-offers-open-on-github",
            ).toEqual(true);
        }

        // A text box only for a decision with no choices, and only once it is open
        if (row.textField)
          expect(
            row.open && offered.length === 0 && server.kind === "decision",
            "a-text-box-only-for-an-open-decision-that-asks",
          ).toEqual(true);
      }

      if (row.radios.length > 0 && row.selected !== null)
        expect(
          row.radios.includes(row.selected),
          "the-selected-choice-is-one-of-the-radios",
        ).toEqual(true);

      if (row.sendFailed !== null)
        expect(
          row.sendFailed.includes("reachable"),
          "send-failure-says-why",
        ).toEqual(true);
    }

    expect(view.overflowing, "a-long-choice-wraps-inside-its-card").toEqual(0);

    expect(
      view.items.filter((row) => row.open).length < 2,
      "one-card-is-open-at-a-time",
    ).toEqual(true);

    // j sent right after the sheet opens, or at any time, moves to a card: the focus is never left on the sheet's close button
    if (view.jPress !== null && view.jPress.rows > 0)
      expect(view.jPress.focused, "j-puts-the-focus-on-a-card").toEqual(true);

    // Esc closes the topmost thing only: an open menu leaves the sheet open, an open card closes before the sheet does, and a card that was answered elsewhere never keeps the key
    if (view.escapePress !== null) {
      if (view.escapePress.menu) {
        expect(
          view.escapePress.sheetOpen,
          "esc-with-a-menu-open-leaves-the-sheet",
        ).toEqual(true);
        expect(view.escapePress.menuOpen, "esc-closes-the-menu").toEqual(false);
      } else
        expect(
          view.escapePress.sheetOpen,
          "esc-closes-an-open-card-first-else-the-sheet",
        ).toEqual(view.escapePress.openBefore > 0);
    }

    expect(view.moreShown, "the-filter-bar-has-no-empty-more").toEqual(false);

    // The Review opened from a card takes a history entry of its own: Back shows the Decisions again, Forward the Review, and closing it goes back to the Decisions
    if (view.reviewTrip !== null) {
      expect(view.reviewTrip.opened, "the-review-opens-from-the-card").toEqual(
        "review",
      );
      expect(
        view.reviewTrip.added,
        "the-review-takes-one-history-entry",
      ).toEqual(1);
      expect(view.reviewTrip.back, "back-returns-to-the-decisions").toEqual(
        "decisions",
      );
      expect(view.reviewTrip.forward, "forward-reopens-the-review").toEqual(
        "review",
      );
      expect(
        view.reviewTrip.escape,
        "closing-the-review-returns-to-the-decisions",
      ).toEqual("decisions");
    }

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

      // The overflow menu that says it, Send to Inbox or the thread it went to, is on an open card
      if (row.open || row.kind === "permission")
        expect(row.thread, "sent-items-show-their-thread").toEqual(
          stateOf.get(row.id)?.sent?.thread ?? null,
        );
    }
  },
});

export type { Step };
