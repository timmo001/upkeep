/**
 * A Tear browser system test of the chat display settings in the built
 * dashboard: the Settings dialog changes a setting at once, the change is
 * saved to the server (a stand-in `api` service) and survives a reload, a
 * change made on another device arrives through the server's `settings`
 * change without a reload, and changing the hold slider controls when a
 * finished auto-opened tool closes while keeping the transcript pinned to the
 * bottom with no "Jump to latest" pill.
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
import { Api, Domain } from "@upkeep/api";
import { Schema } from "effect";

type UiAction =
  | { kind: "openSettings" }
  | { kind: "closeSettings" }
  | { kind: "toggleTools" }
  | { kind: "setHoldSeconds"; value: 0 | 2 | 30 }
  | { kind: "setCloseMs"; value: 0 | 500 }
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
}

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
  pathname === "/api/chat/events" ||
  pathname === "/api/inbox/events" ||
  pathname === "/api/status/changes";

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

const answerOneShot = (call: OpenCall, server: Domain.ChatSettings) => {
  const pathname = pathOf(call);

  if (pathname === "/api/settings") {
    return reply.json(
      200,
      call.method === "PUT"
        ? Domain.decodeChatSettings(JSON.stringify(call.body))
        : server,
    );
  }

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
  dir: new URL("../dist/", import.meta.url),
  spa: true,
  failOnPageError: false,
  viewport: { width: 1280, height: 800 },
  initScript: (ctx) =>
    `if (location.protocol === "http:" || location.protocol === "https:") {
       localStorage.setItem("upkeep-admin-token", JSON.stringify("tear-token"));
       sessionStorage.setItem("upkeep-api-base", ${JSON.stringify(ctx.urls["api"] ?? "")});
     }`,
  act: async (page, action) => {
    switch (action.kind) {
      case "openSettings":
        await page
          .locator("aside.rail-column gw-button")
          .filter({ hasText: "Settings" })
          .first()
          .dispatchEvent("click");

        return;

      case "closeSettings":
        await page.keyboard.press("Escape");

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

      case "toggleToolGroup":
        await page.locator(".work-toggle").first().dispatchEvent("click");

        return;

      case "reload":
        await page.reload();

        return;

      case "settle":
        await page.evaluate(
          () => new Promise((resolve) => setTimeout(resolve, 700)),
        );

        return;

      case "waitHold":
        await page.evaluate(
          () => new Promise((resolve) => setTimeout(resolve, 2600)),
        );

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

      const checked = (label: string) => {
        const input = deepQueryAll(
          document,
          `gw-switch[label="${label}"] input`,
        )[0];

        return input instanceof HTMLInputElement ? input.checked : null;
      };

      const rangeValue = (label: string) => {
        const input = deepQueryAll(
          document,
          `gw-range[label="${label}"] input`,
        )[0];

        return input instanceof HTMLInputElement ? input.valueAsNumber : null;
      };

      const dialog = deepQueryAll(
        document,
        "upkeep-chat-settings gw-dialog",
      )[0];

      const toolGroup = deepQueryAll(document, ".work-toggle")[0] ?? null;
      const log = deepQueryAll(document, ".log")[0] ?? null;
      const jumpPill = deepQueryAll(document, ".jump-pill")[0] ?? null;

      return {
        settingsOpen: dialog?.hasAttribute("open") ?? false,
        toolsChecked: checked("Open tools while they run"),
        thinkingChecked: checked("Open thinking while it streams"),
        holdSeconds: rangeValue("Keep finished items open for"),
        closeMs: rangeValue("Close slowly over"),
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
  }),
  choices(w): Choice<Action>[] {
    const snap = decodeSnap(w.snapshots.ui);

    const pending = w.calls.filter((call) => !isSsePath(pathOf(call)));

    if (pending.length > 0)
      return pending.map((call) =>
        choice<Action>(
          apiAction(call.id, answerOneShot(call, w.state.server)),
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

    const saved = settingsEqual(w.state.server, w.state.local);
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
      );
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
      if (action.ui.kind === "toggleTools") {
        const openTools = !w.state.local.openTools;

        w.state = {
          ...w.state,
          local: { ...w.state.local, openTools },
          autoOpened: openTools
            ? w.state.autoOpened || w.state.streamStep === 2
            : false,
        };
      } else if (action.ui.kind === "setHoldSeconds") {
        const holdSeconds = action.ui.value;

        w.state = {
          ...w.state,
          local: { ...w.state.local, holdSeconds },
          holdExpired:
            w.state.holdExpired ||
            (w.state.streamStep >= 3 && holdSeconds === 0),
        };
      } else if (action.ui.kind === "setCloseMs") {
        w.state = {
          ...w.state,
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
      } else if (action.ui.kind === "waitHold") {
        w.state = {
          ...w.state,
          holdExpired:
            w.state.holdExpired ||
            (w.state.streamStep >= 3 && w.state.local.holdSeconds <= 2),
        };
      } else if (action.ui.kind === "reload") {
        w.state = {
          ...w.state,
          startedSse: [],
          streamStep: 0,
          autoOpened: false,
          holdExpired: false,
          groupPin: null,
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
        server: Domain.decodeChatSettings(JSON.stringify(call.body)),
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
