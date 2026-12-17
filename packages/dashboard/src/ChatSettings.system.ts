/**
 * A Tear browser system test of the chat display settings in the built
 * dashboard: Settings opens from the chat header's ⋮, and Esc or a press on
 * its backdrop closes it even once a setting has saved, as nothing in it is
 * an edit to keep; the Settings dialog changes a setting at once, the change is
 * saved to the server (a stand-in `api` service) and survives a reload, a
 * change made on another device arrives through the server's `settings`
 * change without a reload, and changing the hold slider controls when a
 * finished auto-opened tool closes while keeping the transcript pinned to the
 * bottom with no "Jump to latest" pill. Its Notifications part shows this
 * device's kinds of notification, running tasks, prompts and Inbox questions
 * on and the status updates off until changed, and each switch and close time
 * saves for this device's push client id and survives a reload.
 */
import {
  assert,
  choice,
  expect,
  reply,
  test,
  type Choice,
  type OpenCall,
  type ReplyPart,
} from "@anomaly/tear/mbt";
import { browser } from "@anomaly/tear-browser";
import { distDir } from "./dist-dir";
import { Api, Domain } from "@upkeep/api";
import { Schema } from "effect";

type UiAction =
  | { kind: "openSettings" }
  | { kind: "closeSettings" }
  | { kind: "pressBackdrop" }
  | { kind: "toggleTools" }
  | { kind: "setHoldSeconds"; value: 0 | 2 | 30 }
  | { kind: "setCloseMs"; value: 0 | 500 }
  | { kind: "toggleKind"; category: Domain.NotificationCategory }
  | {
      kind: "setKindClose";
      category: Domain.NotificationCategory;
      minutes: number;
    }
  | { kind: "pairPhone" }
  | { kind: "revokeToken"; name: string }
  | { kind: "toggleToolGroup" }
  | { kind: "reload" }
  | { kind: "settle" }
  | { kind: "waitHold" };

type Action =
  | { readonly ui: UiAction }
  | { readonly api: { readonly call: string; readonly part: ReplyPart } };

const apiAction = (call: string, part: ReplyPart): Action => ({
  api: { call, part },
});

/** An event on the chat events stream for the default chat, the only one followed here. */
const defaultChatEvent = (event: Api.ChatEvent) =>
  reply.sseJson({ session: "", machine: "", event });

const SnapSchema = Schema.Struct({
  settingsOpen: Schema.Boolean,
  toolsChecked: Schema.NullOr(Schema.Boolean),
  thinkingChecked: Schema.NullOr(Schema.Boolean),
  holdSeconds: Schema.NullOr(Schema.Number),
  closeMs: Schema.NullOr(Schema.Number),
  deviceSwitchPresent: Schema.Boolean,
  oldPushSwitchPresent: Schema.Boolean,
  kinds: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        kind: Schema.String,
        on: Schema.NullOr(Schema.Boolean),
        close: Schema.String,
      }),
    ),
  ),
  pairingCode: Schema.NullOr(Schema.String),
  tokenNames: Schema.Array(Schema.String),
  toolGroupPresent: Schema.Boolean,
  toolGroupOpen: Schema.Boolean,
  logScrollTop: Schema.Number,
  logScrollHeight: Schema.Number,
  logClientHeight: Schema.Number,
  jumpToLatestVisible: Schema.Boolean,
});

const decodeSnap = Schema.decodeUnknownSync(SnapSchema);

type Snap = typeof SnapSchema.Type;

interface Ref {
  readonly startedSse: ReadonlyArray<string>;
  /** What the stand-in server holds. */
  readonly server: Domain.ChatSettings;
  /** What the page should show: the last choice made, or the server's. */
  readonly local: Domain.ChatSettings;
  /** Progress through `holdStreamEvents` (0 = none, 2 = running, 3 = completed). */
  readonly streamStep: number;
  /** Whether the tool was auto-opened while running (openTools was true when it ran). */
  readonly autoOpened: boolean;
  /** Whether the hold window has elapsed (either holdSeconds became 0 or waitHold ran after holdSeconds <= 1). */
  readonly holdExpired: boolean;
  /** Manual toggle applied to the tool group, or null when unpinned. */
  readonly groupPin: boolean | null;
  /** Whether a local chat-settings edit hasn't finished its debounced PUT yet. */
  readonly unsaved: boolean;
  /** Admin tokens currently on the stand-in server. */
  readonly tokens: ReadonlyArray<Api.Token>;
  /** Whether the pairing code card has been opened in Settings. */
  readonly pairingOpen: boolean;
  /**
   * Whether Settings should be open: picked from ⋮ and not closed since,
   * by Esc, a press on the backdrop or a reload.
   */
  readonly settingsShown: boolean;
  /** Whether a setting changed since Settings opened, which is no edit to keep. */
  readonly changedSinceOpen: boolean;
  /** This device's notification settings as the stand-in server holds them. */
  readonly notifyServer: Domain.NotificationSettings;
  /** This device's notification settings as the page should show them. */
  readonly notifyLocal: Domain.NotificationSettings;
}

/** The push client id the page keeps, set before it loads. */
const deviceId = "tear-device";

const notificationsPath = `/api/settings/notifications/${deviceId}`;

const kindsShown = (settings: Domain.NotificationSettings) =>
  Domain.NotificationCategory.literals.map((kind) => ({
    kind,
    on: settings[kind].on,
    close: String(settings[kind].closeMinutes),
  }));

const closeMinutes = [5, 15, 60, 240];

const emptyContext: Api.SessionContext = {
  usedTokens: null,
  inputTokens: null,
  windowTokens: null,
  inputLimitTokens: null,
  percent: null,
  inputPercent: null,
  pressurePercent: null,
  limitingBudget: null,
  pressure: "unknown",
  reason: null,
};

const sessionFixture: Api.ChatSessionSummary = {
  id: "ses_hold",
  machine: "station",
  parentID: null,
  workerOf: null,
  taskId: null,
  taskTitle: null,
  title: "Coordinator: hold",
  agent: "coordinator",
  directory: "/repo",
  branch: "main",
  projectID: "proj_1",
  project: "upkeep",
  repo: null,
  state: "idle",
  stateSince: 1000,
  working: false,
  archived: false,
  isCoordinator: true,
  modelName: null,
  createdAt: 1000,
  updatedAt: 3000,
  costUsd: null,
  messageCount: 10,
  context: emptyContext,
};

const initialMessages: ReadonlyArray<Api.ChatMessage> = Array.from(
  { length: 10 },
  (_, index): Api.ChatMessage => ({
    id: `m_h_${index}`,
    role: index % 2 === 0 ? "user" : "assistant",
    time: 1000 + index * 50,
    parts: [
      {
        kind: "text",
        id: `m_h_${index}:0`,
        text: `History line ${index + 1}: checking repository state and keeping the transcript overflowing.`,
      },
    ],
  }),
);

const holdStreamEvents: ReadonlyArray<Api.ChatEvent> = [
  Api.ChatWorking.make({ working: true }),
  Api.ChatToolUpdate.make({
    message: "m_hold",
    id: "tool_hold",
    name: "shell",
    status: "running",
    summary: "git status --short",
    input: "git status --short",
    output: "M packages/dashboard/src/upkeep-chat.ts\n".repeat(10),
    at: 4000,
  }),
  Api.ChatToolUpdate.make({
    message: "m_hold",
    id: "tool_hold",
    status: "completed",
    output: "clean",
    at: 5000,
  }),
  Api.ChatWorking.make({ working: false }),
];

const isSsePath = (pathname: string) =>
  pathname === "/api/chat/events" || pathname === "/api/status/changes";

const pathOf = (call: OpenCall) =>
  new URL(call.path, "http://api.tear.localhost").pathname;

const nextHoldValue = (current: number): 0 | 2 | 30 => {
  if (current === 30) return 2;

  if (current === 2) return 0;

  return 30;
};

const settingsEqual = (a: Domain.ChatSettings, b: Domain.ChatSettings) =>
  a.openThinking === b.openThinking &&
  a.openTools === b.openTools &&
  a.holdSeconds === b.holdSeconds &&
  a.closeMs === b.closeMs;

const answerOneShot = (
  call: OpenCall,
  server: Domain.ChatSettings,
  tokens: ReadonlyArray<Api.Token>,
  notifications: Domain.NotificationSettings,
) => {
  const pathname = pathOf(call);

  if (pathname === "/api/settings") {
    return reply.json(
      200,
      call.method === "PUT"
        ? Domain.decodeChatSettings(JSON.stringify(call.body))
        : server,
    );
  }

  if (pathname === notificationsPath)
    return reply.json(
      200,
      call.method === "PUT"
        ? Domain.decodeNotificationSettings(JSON.stringify(call.body))
        : notifications,
    );

  if (pathname === "/api/tokens/admin" && call.method === "GET")
    return reply.json(200, tokens);

  if (pathname.startsWith("/api/tokens/admin/") && call.method === "DELETE")
    return {
      kind: "respond" as const,
      text: "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    };

  if (pathname === "/api/pairing/code" && call.method === "POST")
    return reply.json(200, {
      code: "ABCD-EFGH",
      link: "https://upkeep.example.com/pair#code=ABCD-EFGH",
      expires: new Date(Date.now() + 300_000).toISOString(),
    });

  if (pathname === "/api/theme") return reply.json(200, { theme: null });

  if (pathname === "/api/status")
    return reply.json(200, { health: "ok", needs: [], parked: [], workers: 1 });

  if (pathname === "/api/inbox/pairings") return reply.json(200, []);

  if (pathname === "/api/chat" && call.method === "GET")
    return reply.json(200, {
      session: sessionFixture,
      working: false,
      messages: initialMessages,
      sessions: [sessionFixture],
      projects: [{ id: "proj_1", name: "upkeep", directory: "/repo" }],
    });

  if (pathname === "/api/chat/sessions")
    return reply.json(200, { sessions: [sessionFixture], machines: [] });

  if (pathname === "/api/chat/models") return reply.json(200, []);

  if (pathname === "/api/tasks") return reply.json(200, []);

  if (pathname === "/api/tasks/sessions") return reply.json(200, []);

  return reply.json(200, {});
};

const ui = browser<void, UiAction, Snap>({
  dir: distDir,
  spa: true,
  failOnPageError: false,
  viewport: { width: 1280, height: 800 },
  initScript: (ctx) =>
    `if (location.protocol === "http:" || location.protocol === "https:") {
       localStorage.setItem("upkeep-admin-token", JSON.stringify("tear-token"));
       localStorage.setItem("upkeep-push-client-id", ${JSON.stringify(deviceId)});
       sessionStorage.setItem("upkeep-api-base", ${JSON.stringify(ctx.urls["api"] ?? "")});
     }`,
  act: async (page, action) => {
    switch (action.kind) {
      case "openSettings": {
        // As a person does: ⋮ in the chat header, then Settings in its menu
        const missing = await page
          .locator("gw-menu-button.chat-more")
          .evaluate((menu) => {
            const root = menu.shadowRoot;
            const trigger = root?.querySelector("button.trigger");

            if (!(trigger instanceof HTMLElement)) return true;

            trigger.click();

            const item = root?.querySelector(
              '[role="menu"] button[part="item"][value="settings"]',
            );

            if (!(item instanceof HTMLElement)) return true;

            item.click();

            return false;
          });

        if (missing) throw new Error("No Settings in the chat header's ⋮");

        return;
      }

      case "closeSettings":
        await page.keyboard.press("Escape");

        return;

      case "pressBackdrop":
        // The top-left corner, well clear of the centred dialog
        await page.mouse.click(4, 4);

        return;

      case "toggleTools":
        await page
          .locator('gw-switch[label="Open tools while they run"] input')
          .dispatchEvent("click");

        return;

      case "setHoldSeconds":
        await page
          .locator('gw-range[label="Keep finished items open for"] input')
          .evaluate((element, value) => {
            if (element instanceof HTMLInputElement) {
              element.value = String(value);
              element.dispatchEvent(
                new Event("input", { bubbles: true, composed: true }),
              );
            }
          }, action.value);

        return;

      case "setCloseMs":
        await page
          .locator('gw-range[label="Close slowly over"] input')
          .evaluate((element, value) => {
            if (element instanceof HTMLInputElement) {
              element.value = String(value);
              element.dispatchEvent(
                new Event("input", { bubbles: true, composed: true }),
              );
            }
          }, action.value);

        return;

      case "toggleKind":
        await page
          .locator(
            `upkeep-notification-settings li[data-kind="${action.category}"] gw-switch input`,
          )
          .dispatchEvent("click");

        return;

      case "setKindClose":
        await page
          .locator(
            `upkeep-notification-settings li[data-kind="${action.category}"] gw-select`,
          )
          .evaluate((element, minutes) => {
            if ("value" in element) {
              element.value = String(minutes);
              element.dispatchEvent(new Event("change", { bubbles: true }));
            }
          }, action.minutes);

        return;

      case "pairPhone":
        await page
          .locator("upkeep-chat-settings gw-button")
          .filter({ hasText: "Pair phone" })
          .first()
          .dispatchEvent("click");

        return;

      case "revokeToken":
        await page
          .locator("upkeep-chat-settings li.token-row")
          .filter({ hasText: action.name })
          .first()
          .locator("gw-button")
          .filter({ hasText: "Revoke" })
          .first()
          .dispatchEvent("click");

        return;

      case "toggleToolGroup":
        await page.locator(".work-toggle").first().dispatchEvent("click");

        return;

      case "reload":
        await page.reload();

        return;

      case "settle":
      case "waitHold":
        return;
    }
  },
  observe: (page) =>
    page.evaluate(() => {
      const deepQueryAll = (
        root: Document | ShadowRoot | Element,
        selector: string,
      ): Array<Element> => {
        const out: Array<Element> = [];

        if (root instanceof Element && root.shadowRoot !== null)
          out.push(...deepQueryAll(root.shadowRoot, selector));

        out.push(...root.querySelectorAll(selector));

        for (const element of root.querySelectorAll("*")) {
          if (element.shadowRoot !== null)
            out.push(...deepQueryAll(element.shadowRoot, selector));
        }

        return out;
      };

      const settingsHost = deepQueryAll(document, "upkeep-chat-settings")[0];
      const settingsRoot = settingsHost?.shadowRoot ?? null;
      const dialog = settingsRoot?.querySelector("gw-dialog") ?? null;

      const checked = (label: string) => {
        const sw = settingsRoot?.querySelector(`gw-switch[label="${label}"]`);

        const input =
          sw?.querySelector("input") ?? sw?.shadowRoot?.querySelector("input");

        return input instanceof HTMLInputElement ? input.checked : null;
      };

      const rangeValue = (label: string) => {
        const range = settingsRoot?.querySelector(`gw-range[label="${label}"]`);

        const input =
          range?.querySelector("input") ??
          range?.shadowRoot?.querySelector("input");

        return input instanceof HTMLInputElement ? input.valueAsNumber : null;
      };

      const deviceSwitch =
        deepQueryAll(
          document,
          'gw-switch[label="Notifications on this device"]',
        )[0] ?? null;

      const oldPushSwitch =
        settingsRoot?.querySelector('gw-switch[label="Push notifications"]') ??
        null;

      const panel = deepQueryAll(document, "upkeep-notification-settings")[0];
      const rows = [...(panel?.shadowRoot?.querySelectorAll("li.kind") ?? [])];

      const kinds =
        rows.length === 0
          ? null
          : rows.map((row) => {
              const input = row.querySelector("gw-switch input");
              const select = row.querySelector("gw-select");

              return {
                kind: row.getAttribute("data-kind") ?? "",
                on: input instanceof HTMLInputElement ? input.checked : null,
                close:
                  select !== null && "value" in select
                    ? String(select.value)
                    : "",
              };
            });

      const pairing = settingsRoot?.querySelector("gw-pairing") ?? null;

      const pairingCopy =
        pairing === null ? null : (deepQueryAll(pairing, "gw-copy")[0] ?? null);

      const pairingCode =
        pairingCopy === null
          ? null
          : ((
              pairingCopy.shadowRoot?.textContent ??
              pairingCopy.textContent ??
              ""
            ).match(/[0-9A-Z]{4}-[0-9A-Z]{4}/)?.[0] ?? null);

      const tokenNames =
        settingsRoot === null
          ? []
          : [...settingsRoot.querySelectorAll(".token-list .token-name")].map(
              (element) => element.textContent?.trim() ?? "",
            );

      const toolGroup = deepQueryAll(document, ".work-toggle")[0] ?? null;
      const log = deepQueryAll(document, ".log")[0] ?? null;
      const jumpPill = deepQueryAll(document, ".jump-pill")[0] ?? null;

      return {
        settingsOpen: dialog?.hasAttribute("open") ?? false,
        toolsChecked: checked("Open tools while they run"),
        thinkingChecked: checked("Open thinking while it streams"),
        holdSeconds: rangeValue("Keep finished items open for"),
        closeMs: rangeValue("Close slowly over"),
        deviceSwitchPresent: deviceSwitch !== null,
        oldPushSwitchPresent: oldPushSwitch !== null,
        kinds,
        pairingCode,
        tokenNames,
        toolGroupPresent: toolGroup !== null,
        toolGroupOpen: toolGroup?.getAttribute("aria-expanded") === "true",
        logScrollTop: log?.scrollTop ?? 0,
        logScrollHeight: log?.scrollHeight ?? 0,
        logClientHeight: log?.clientHeight ?? 0,
        jumpToLatestVisible: jumpPill !== null,
      };
    }),
});

export default test<Action, Ref, { ui: typeof ui }>({
  id: "chat-settings",
  maxSteps: 45,
  horizonMs: 60,
  services: ["api"],
  links: { ui: ["api"] },
  hosts: { ui },
  state: (): Ref => ({
    startedSse: [],
    server: Domain.defaultChatSettings,
    local: Domain.defaultChatSettings,
    streamStep: 0,
    autoOpened: false,
    holdExpired: false,
    groupPin: null,
    unsaved: false,
    tokens: [
      { name: "pixel-9", createdAt: 1000 },
      { name: "desktop", createdAt: 2000 },
    ],
    pairingOpen: false,
    settingsShown: false,
    changedSinceOpen: false,
    notifyServer: Domain.defaultNotificationSettings,
    notifyLocal: Domain.defaultNotificationSettings,
  }),
  choices(w): Choice<Action>[] {
    const snap = decodeSnap(w.snapshots.ui);

    const pending = w.calls.filter((call) => !isSsePath(pathOf(call)));

    if (pending.length > 0)
      return pending.map((call) =>
        choice<Action>(
          apiAction(
            call.id,
            answerOneShot(
              call,
              w.state.server,
              w.state.tokens,
              w.state.notifyServer,
            ),
          ),
          4,
        ),
      );

    const unstarted = w.calls.filter(
      (call) =>
        isSsePath(pathOf(call)) && !w.state.startedSse.includes(call.id),
    );

    if (unstarted.length > 0)
      return unstarted.map((call) =>
        choice<Action>(apiAction(call.id, reply.sseHead()), 4),
      );

    const saved =
      !w.state.unsaved &&
      settingsEqual(w.state.server, w.state.local) &&
      JSON.stringify(w.state.notifyServer) ===
        JSON.stringify(w.state.notifyLocal);

    const out: Array<Choice<Action>> = [];

    const chatSse = w.calls.find(
      (call) =>
        pathOf(call) === "/api/chat/events" &&
        w.state.startedSse.includes(call.id),
    );

    if (chatSse !== undefined && w.state.streamStep < holdStreamEvents.length) {
      const event = holdStreamEvents[w.state.streamStep];

      if (event !== undefined)
        out.push(
          choice<Action>(apiAction(chatSse.id, defaultChatEvent(event)), 3),
        );
    }

    const changes = w.calls.find(
      (call) =>
        pathOf(call) === "/api/status/changes" &&
        w.state.startedSse.includes(call.id),
    );

    if (!snap.settingsOpen) {
      out.push(choice<Action>({ ui: { kind: "openSettings" } }, 3));

      if (snap.toolGroupPresent) {
        out.push(choice<Action>({ ui: { kind: "toggleToolGroup" } }, 2));
      }
    } else {
      out.push(
        choice<Action>({ ui: { kind: "toggleTools" } }, 2),
        choice<Action>(
          {
            ui: {
              kind: "setHoldSeconds",
              value: nextHoldValue(w.state.local.holdSeconds),
            },
          },
          3,
        ),
        choice<Action>(
          {
            ui: {
              kind: "setCloseMs",
              value: w.state.local.closeMs === 500 ? 0 : 500,
            },
          },
          2,
        ),
        choice<Action>({ ui: { kind: "closeSettings" } }, 2),
        // Most often once a switch or slider has saved, which is no edit
        choice<Action>(
          { ui: { kind: "pressBackdrop" } },
          w.state.changedSinceOpen ? 4 : 1,
        ),
      );

      if (snap.kinds !== null) {
        const kinds = Domain.NotificationCategory.literals;
        const at = w.state.streamStep + w.step;
        const category = kinds[at % kinds.length] ?? "prompts";
        const rule = w.state.notifyLocal[category];

        out.push(
          choice<Action>({ ui: { kind: "toggleKind", category } }, 3),
          ...(rule.on
            ? [
                choice<Action>(
                  {
                    ui: {
                      kind: "setKindClose",
                      category,
                      minutes:
                        closeMinutes.find(
                          (minutes) => minutes !== rule.closeMinutes,
                        ) ?? 15,
                    },
                  },
                  3,
                ),
              ]
            : []),
        );
      }

      if (!w.state.pairingOpen) {
        out.push(choice<Action>({ ui: { kind: "pairPhone" } }, 6));
      }

      if (snap.tokenNames.includes("pixel-9")) {
        out.push(
          choice<Action>({ ui: { kind: "revokeToken", name: "pixel-9" } }, 6),
        );
      }
    }

    if (
      w.state.streamStep >= 3 &&
      w.state.local.holdSeconds === 2 &&
      !w.state.holdExpired
    ) {
      return [choice<Action>({ ui: { kind: "waitHold" } }, 4)];
    }

    if (!saved) {
      out.push(choice<Action>({ ui: { kind: "settle" } }, 4));
    } else {
      out.push(choice<Action>({ ui: { kind: "reload" } }));

      if (changes !== undefined)
        out.push(
          choice<Action>(
            apiAction(changes.id, reply.sseJson({ topic: "settings" })),
            2,
          ),
        );
    }

    return out;
  },
  act(w, action) {
    if ("ui" in action) {
      const kind = action.ui.kind;

      if (kind === "openSettings")
        w.state = { ...w.state, settingsShown: true, changedSinceOpen: false };
      else if (
        kind === "closeSettings" ||
        kind === "pressBackdrop" ||
        kind === "reload"
      )
        w.state = { ...w.state, settingsShown: false };
      else if (
        kind === "toggleTools" ||
        kind === "setHoldSeconds" ||
        kind === "setCloseMs" ||
        kind === "toggleKind" ||
        kind === "setKindClose"
      )
        w.state = { ...w.state, changedSinceOpen: true };

      if (action.ui.kind === "toggleKind") {
        const { category } = action.ui;
        const rule = w.state.notifyLocal[category];

        w.state = {
          ...w.state,
          notifyLocal: {
            ...w.state.notifyLocal,
            [category]: { ...rule, on: !rule.on },
          },
        };
      } else if (action.ui.kind === "setKindClose") {
        const { category, minutes } = action.ui;

        w.state = {
          ...w.state,
          notifyLocal: {
            ...w.state.notifyLocal,
            [category]: {
              ...w.state.notifyLocal[category],
              closeMinutes: minutes,
            },
          },
        };
      } else if (action.ui.kind === "toggleTools") {
        const openTools = !w.state.local.openTools;

        w.state = {
          ...w.state,
          unsaved: true,
          local: { ...w.state.local, openTools },
          autoOpened: openTools
            ? w.state.autoOpened || w.state.streamStep === 2
            : false,
        };
      } else if (action.ui.kind === "setHoldSeconds") {
        const holdSeconds = action.ui.value;

        w.state = {
          ...w.state,
          unsaved: true,
          local: { ...w.state.local, holdSeconds },
          holdExpired:
            w.state.holdExpired ||
            (w.state.streamStep >= 3 && holdSeconds === 0),
        };
      } else if (action.ui.kind === "setCloseMs") {
        w.state = {
          ...w.state,
          unsaved: true,
          local: { ...w.state.local, closeMs: action.ui.value },
        };
      } else if (action.ui.kind === "toggleToolGroup") {
        const expectedOpen =
          w.state.groupPin ??
          (w.state.local.openTools &&
            (w.state.streamStep === 2 ||
              (w.state.streamStep >= 3 &&
                w.state.autoOpened &&
                !w.state.holdExpired &&
                w.state.local.holdSeconds > 0)));

        w.state = { ...w.state, groupPin: !expectedOpen };
      } else if (action.ui.kind === "settle") {
        w.env.advance(700);

        return;
      } else if (action.ui.kind === "waitHold") {
        w.state = {
          ...w.state,
          holdExpired:
            w.state.holdExpired ||
            (w.state.streamStep >= 3 && w.state.local.holdSeconds <= 2),
        };
        w.env.advance(2600);

        return;
      } else if (action.ui.kind === "pairPhone") {
        w.state = { ...w.state, pairingOpen: true };
      } else if (action.ui.kind === "reload") {
        w.state = {
          ...w.state,
          startedSse: [],
          streamStep: 0,
          autoOpened: false,
          holdExpired: false,
          groupPin: null,
          unsaved: false,
          pairingOpen: false,
          notifyLocal: w.state.notifyServer,
        };
      }

      w.hosts["ui"]?.send(action.ui);

      return;
    }

    const entry = action.api;
    const call = w.calls.find((item) => item.id === entry.call);

    const starting =
      call !== undefined &&
      pathOf(call) === "/api/chat/events" &&
      !w.state.startedSse.includes(call.id);

    if (call !== undefined && isSsePath(pathOf(call))) {
      if (!w.state.startedSse.includes(call.id)) {
        w.state = { ...w.state, startedSse: [...w.state.startedSse, call.id] };
      } else if (pathOf(call) === "/api/chat/events") {
        const nextStep = w.state.streamStep + 1;

        const autoOpened =
          w.state.autoOpened || (nextStep === 2 && w.state.local.openTools);

        const holdExpired =
          w.state.holdExpired ||
          (nextStep >= 3 && w.state.local.holdSeconds === 0);

        w.state = {
          ...w.state,
          streamStep: nextStep,
          autoOpened,
          holdExpired,
        };
      } else if (pathOf(call) === "/api/status/changes") {
        // Another device changed the setting: the server holds it, and the
        // page follows once the change reaches it
        const server = {
          ...w.state.server,
          openTools: !w.state.server.openTools,
        };

        w.state = {
          ...w.state,
          server,
          local: server,
          autoOpened: server.openTools
            ? w.state.autoOpened || w.state.streamStep === 2
            : false,
        };
      }
    } else if (call?.method === "PUT" && pathOf(call) === "/api/settings") {
      w.state = {
        ...w.state,
        unsaved: false,
        server: Domain.decodeChatSettings(JSON.stringify(call.body)),
      };
    } else if (call?.method === "PUT" && pathOf(call) === notificationsPath) {
      w.state = {
        ...w.state,
        notifyServer: Domain.decodeNotificationSettings(
          JSON.stringify(call.body),
        ),
      };
    } else if (
      call?.method === "DELETE" &&
      pathOf(call).startsWith("/api/tokens/admin/")
    ) {
      const removed = decodeURIComponent(
        pathOf(call).slice("/api/tokens/admin/".length),
      );

      w.state = {
        ...w.state,
        tokens: w.state.tokens.filter((each) => each.name !== removed),
      };
    }

    w.services["api"]?.reply(entry.call, entry.part);

    // The stream carries the default chat from the start, as the server says
    // with its first `Changed`
    if (starting)
      w.services["api"]?.reply(
        entry.call,
        defaultChatEvent(Api.ChatChanged.make({})),
      );
  },
  check(w) {
    const snap = decodeSnap(w.snapshots.ui);
    const settled = w.calls.every((call) => isSsePath(pathOf(call)));

    // Settings opens from the chat header's ⋮, and Esc or a press on the
    // backdrop closes it at once, even after a switch or slider saved
    expect(
      snap.settingsOpen,
      "settings-opens-from-more-and-backdrop-closes-it",
    ).toEqual(w.state.settingsShown);

    if (snap.settingsOpen && settled) {
      expect(snap.toolsChecked, "switch-follows-the-latest-setting").toEqual(
        w.state.local.openTools,
      );
      expect(
        snap.thinkingChecked,
        "untouched-setting-keeps-its-default",
      ).toEqual(w.state.local.openThinking);
      expect(snap.holdSeconds, "hold-slider-follows-setting").toEqual(
        w.state.local.holdSeconds,
      );
      expect(snap.deviceSwitchPresent, "device-switch-rendered").toEqual(true);
      expect(
        snap.oldPushSwitchPresent,
        "one-notifications-panel-no-old-switch",
      ).toEqual(false);
      expect(snap.kinds, "kinds-follow-this-devices-settings").toEqual(
        kindsShown(w.state.notifyLocal),
      );
      expect(snap.tokenNames, "admin-tokens-match-server").toEqual(
        w.state.tokens.map((each) => each.name),
      );

      if (w.state.pairingOpen) {
        expect(snap.pairingCode, "pairing-code-shown").toEqual("ABCD-EFGH");
      }

      expect(snap.closeMs, "close-slider-follows-setting").toEqual(
        w.state.local.closeMs,
      );
    }

    // Finished auto-opened tool stays open for holdSeconds, closes when hold
    // expires or holdSeconds is lowered to 0, and manual toggles always win.
    if (snap.toolGroupPresent && settled) {
      const expectedOpen =
        w.state.groupPin ??
        (w.state.local.openTools &&
          (w.state.streamStep === 2 ||
            (w.state.streamStep >= 3 &&
              w.state.autoOpened &&
              !w.state.holdExpired &&
              w.state.local.holdSeconds > 0)));

      expect(snap.toolGroupOpen, "finished-tool-respects-hold-setting").toEqual(
        expectedOpen,
      );
    }

    // Transcript stays pinned to the bottom with no "Jump to latest" pill throughout
    if (snap.logClientHeight > 0) {
      const distance = Math.max(
        0,
        snap.logScrollHeight - snap.logScrollTop - snap.logClientHeight,
      );

      assert(
        distance <= 32,
        "hold-collapse-keeps-transcript-pinned",
        `expected pinned at bottom, distance=${distance}`,
      );
      expect(snap.jumpToLatestVisible, "hold-collapse-hides-jump-pill").toEqual(
        false,
      );
    }
  },
});
