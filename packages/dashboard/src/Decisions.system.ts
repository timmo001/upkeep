/**
 * The Decisions sheet's browser suite, over a store seeded with an item of
 * every kind, a superseded one and a withdrawn one, and an unowned session.
 * Its actions answer from the page, switch the personal, work and All split,
 * open an "Allow for" scope, press Send to Inbox, and (on the server) answer
 * from the session side, hold, withdraw and mark an item sent. It checks the
 * list against the server's own held order, that a permission offers its
 * three allows with Deny set apart and its three scopes, that the Needs-you
 * column holds exactly the open permissions with the same answers on them
 * (pressed from there too), that an answer made
 * anywhere shows the answer that stands, that assigning an unowned session
 * moves it, and that a change to the stream moves one row and refetches
 * nothing.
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
import { visible } from "./decisions/view.ts";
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
      "choices" | "recommendation" | "urgent" | "area" | "supersedes"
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
      choices: choices("approve", "changes"),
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
  split: Schema.NullOr(Schema.String),
  count: Schema.NullOr(Schema.Number),
  items: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      kind: Schema.String,
      answers: Schema.Array(Schema.String),
      scopes: Schema.Array(Schema.String),
      denyApart: Schema.Boolean,
      textField: Schema.Boolean,
      sendIdle: Schema.Boolean,
      sendPanel: Schema.Boolean,
      sendFailed: Schema.NullOr(Schema.String),
      thread: Schema.NullOr(Schema.String),
    }),
  ),
  outcomes: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      from: Schema.String,
      choice: Schema.String,
      standing: Schema.Boolean,
    }),
  ),
  /** The Needs-you column: its count and the permission prompts it holds at the top, each with its answers on it. */
  needs: Schema.Struct({
    present: Schema.Boolean,
    count: Schema.NullOr(Schema.Number),
    countIsBadge: Schema.Boolean,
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
  preview: "[data-send-preview]",
  confirm: "[data-send-confirm]",
  cancel: "[data-send-cancel]",
};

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
      const root = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-decisions")?.shadowRoot;

      const needs = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-needs")?.shadowRoot;

      const app = document.querySelector("upkeep-app");

      const rows = (list: Element | null | undefined) =>
        [
          ...(list?.shadowRoot?.querySelectorAll(
            "[data-permissions] > li[data-held]",
          ) ?? []),
        ].map((li) => {
          const card = li.querySelector("upkeep-permission")?.shadowRoot;

          return {
            id: li.getAttribute("data-held") ?? "",
            answers: [...(card?.querySelectorAll("[data-answer]") ?? [])]
              .map((each) => each.getAttribute("data-answer") ?? "")
              .toSorted(),
            scopeMenu:
              card?.querySelector("gw-menu-button[data-answer=allow-for]") !=
              null,
            command:
              card?.querySelector("[data-command]")?.textContent?.trim() ?? "",
          };
        });

      const away = (
        app instanceof HTMLElement
          ? [app.dataset["drawers"], app.dataset["collapsed"]]
          : []
      )
        .join(" ")
        .split(" ")
        .includes("right");

      const text = (element: Element | null | undefined) =>
        element?.textContent?.trim() ?? null;

      const count = text(root?.querySelector("[data-count]"));
      const needsCount = text(needs?.querySelector("[data-count]"));

      return {
        present: root != null,
        split:
          root
            ?.querySelector("[data-split][pressed]")
            ?.getAttribute("data-split") ?? null,
        count: count === null ? null : Number(count),
        items: [...(root?.querySelectorAll("li.item[data-held]") ?? [])].map(
          (li) => ({
            id: li.getAttribute("data-held") ?? "",
            title: text(li.querySelector("h4")) ?? "",
            kind: li.getAttribute("data-kind") ?? "",
            answers: [...li.querySelectorAll("[data-answer]")]
              .map((each) => each.getAttribute("data-answer") ?? "")
              .toSorted(),
            scopes: [...li.querySelectorAll("[data-scope]")]
              .map((each) => each.getAttribute("data-scope") ?? "")
              .toSorted(),
            denyApart:
              li
                .querySelector('[data-answer="deny"]')
                ?.classList.contains("deny") ?? false,
            textField: li.querySelector("[data-text-for]") !== null,
            sendIdle: li.querySelector("[data-send-preview]") !== null,
            sendPanel: li.querySelector("[data-send-panel]") !== null,
            sendFailed: text(li.querySelector("[data-send-failed]")),
            thread:
              li.querySelector("[data-thread]")?.getAttribute("data-thread") ??
              null,
          }),
        ),
        outcomes: [...(root?.querySelectorAll("[data-outcome]") ?? [])].map(
          (each) => ({
            id: each.getAttribute("data-held") ?? "",
            from: each.getAttribute("data-from") ?? "",
            choice: each.getAttribute("data-choice") ?? "",
            standing: each.hasAttribute("data-standing"),
          }),
        ),
        needs: {
          present: needs != null,
          count: needsCount === null ? null : Number(needsCount),
          countIsBadge:
            needs?.querySelector("[data-count]")?.localName === "gw-badge",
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
    const press = (selector: string, held?: string) =>
      page.evaluate(
        ({ selector, held }) => {
          const root = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-decisions")?.shadowRoot;

          const scope =
            held === undefined
              ? root
              : root?.querySelector(`li[data-held="${held}"]`);

          const target = scope?.querySelector(selector);

          if (target instanceof HTMLElement && !target.hasAttribute("disabled"))
            target.click();
        },
        { selector, held },
      );

    switch (action.kind) {
      case "split":
        return press(`[data-split="${action.to}"]`);
      case "answer":
        return press(`[data-answer="${action.answer}"]`, action.held);
      case "scope":
        await press('[data-answer="allow-for"]', action.held);

        return press(`[data-scope="${action.scope}"]`, action.held);
      case "text":
        await page.evaluate((held) => {
          const field = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-decisions")
            ?.shadowRoot?.querySelector(`[data-text-for="${held}"]`);

          if (field instanceof HTMLElement) {
            Object.assign(field, { value: "from the dashboard" });
            field.dispatchEvent(new Event("input", { bubbles: true }));
          }
        }, action.held);

        return press("[data-answer-text]", action.held);
      case "send":
        return press(sendButtons[action.step], action.held);
      case "pinned":
        return page.evaluate(
          ({ held, answer }) => {
            const card = document
              .querySelector("upkeep-app")
              ?.shadowRoot?.querySelector("upkeep-chat")
              ?.shadowRoot?.querySelector("upkeep-permissions[pinned]")
              ?.shadowRoot?.querySelector(
                `[data-permissions] > li[data-held="${held}"] upkeep-permission`,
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
                `[data-permissions] > li[data-held="${held}"] upkeep-permission`,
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
                `[data-permissions] > li[data-held="${held}"] upkeep-permission`,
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
      if (row.kind === "permission") {
        expect(row.answers, "permission-offers-three-allows-and-deny").toEqual(
          permissionAnswers,
        );
        expect(row.denyApart, "deny-set-apart").toEqual(true);
      }

      if (row.scopes.length > 0)
        expect(row.scopes, "allow-for-offers-three-scopes").toEqual(scopes);

      if (row.sendFailed !== null)
        expect(
          row.sendFailed.includes("reachable"),
          "send-failure-says-why",
        ).toEqual(true);
    }

    for (const outcome of view.outcomes) {
      const held = stateOf.get(outcome.id);

      if (held?.answer === undefined) continue;

      expect(
        outcome.from,
        "outcome-shows-the-standing-answer's-source",
      ).toEqual(held.answer.from);
      expect(outcome.choice, "outcome-shows-the-standing-answer").toEqual(
        held.answer.choice ?? "",
      );
    }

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

    expect(
      view.items.map((row) => row.id),
      "decisions-in-held-order",
    ).toEqual(
      visible(
        server.held,
        {
          split: splits.find((each) => each === view.split),
          coordinator: undefined,
        },
        { follows: false, working: false },
      ).map((held) => held.id),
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
    // The page's held feed, the Decisions sheet and the command menu each read
    // the list once, as they're given the server; a change refetches nothing
    expect(
      snap.rpcCalls["held.list"],
      "stream-changes-refetch-nothing",
    ).toEqual(3);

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
