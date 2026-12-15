/**
 * A Tear browser system test of the chat display settings in the built
 * dashboard: the Settings dialog changes a setting at once, the change is
 * saved to the server (a stand-in `api` service) and survives a reload, and a
 * change made on another device arrives through the server's `settings`
 * change without a reload.
 */
import {
  choice,
  expect,
  reply,
  test,
  type Choice,
  type OpenCall,
  type ReplyPart,
} from "@anomaly/tear/mbt";
import { browser } from "@anomaly/tear-browser";
import { Domain } from "@upkeep/api";
import { Schema } from "effect";

type UiAction =
  | { kind: "openSettings" }
  | { kind: "toggleTools" }
  | { kind: "reload" }
  | { kind: "settle" };

type Action =
  | { readonly ui: UiAction }
  | { readonly api: { readonly call: string; readonly part: ReplyPart } };

const apiAction = (call: string, part: ReplyPart): Action => ({
  api: { call, part },
});

const SnapSchema = Schema.Struct({
  settingsOpen: Schema.Boolean,
  toolsChecked: Schema.NullOr(Schema.Boolean),
  thinkingChecked: Schema.NullOr(Schema.Boolean),
});

const decodeSnap = Schema.decodeUnknownSync(SnapSchema);

type Snap = typeof SnapSchema.Type;

interface Ref {
  readonly startedSse: ReadonlyArray<string>;
  /** What the stand-in server holds. */
  readonly server: Domain.ChatSettings;
  /** What the page should show: the last choice made, or the server's. */
  readonly local: Domain.ChatSettings;
}

const isSsePath = (pathname: string) =>
  pathname === "/api/chat/events" ||
  pathname === "/api/inbox/events" ||
  pathname === "/api/status/changes";

const pathOf = (call: OpenCall) =>
  new URL(call.path, "http://api.tear.localhost").pathname;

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
      session: null,
      working: false,
      messages: [],
      sessions: [],
      projects: [],
    });

  if (pathname === "/api/chat/sessions")
    return reply.json(200, { sessions: [], machines: [] });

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

      case "toggleTools":
        await page
          .locator('gw-switch[label="Open tools while they run"] input')
          .dispatchEvent("click");

        return;

      case "reload":
        await page.reload();

        return;

      case "settle":
        await page.evaluate(
          () => new Promise((resolve) => setTimeout(resolve, 700)),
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

      const dialog = deepQueryAll(
        document,
        "upkeep-chat-settings gw-dialog",
      )[0];

      return {
        settingsOpen: dialog?.hasAttribute("open") ?? false,
        toolsChecked: checked("Open tools while they run"),
        thinkingChecked: checked("Open thinking while it streams"),
      };
    }),
});

export default test<Action, Ref, { ui: typeof ui }>({
  id: "chat-settings",
  maxSteps: 40,
  horizonMs: 60,
  services: ["api"],
  links: { ui: ["api"] },
  hosts: { ui },
  state: (): Ref => ({
    startedSse: [],
    server: Domain.defaultChatSettings,
    local: Domain.defaultChatSettings,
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

    const saved = w.state.server.openTools === w.state.local.openTools;
    const out: Array<Choice<Action>> = [];

    const changes = w.calls.find(
      (call) =>
        pathOf(call) === "/api/status/changes" &&
        w.state.startedSse.includes(call.id),
    );

    if (!snap.settingsOpen)
      out.push(choice<Action>({ ui: { kind: "openSettings" } }, 3));
    else out.push(choice<Action>({ ui: { kind: "toggleTools" } }, 3));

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
      if (action.ui.kind === "toggleTools")
        w.state = {
          ...w.state,
          local: { ...w.state.local, openTools: !w.state.local.openTools },
        };

      if (action.ui.kind === "reload") w.state = { ...w.state, startedSse: [] };

      w.hosts["ui"]?.send(action.ui);

      return;
    }

    const entry = action.api;
    const call = w.calls.find((item) => item.id === entry.call);

    if (call !== undefined && isSsePath(pathOf(call))) {
      if (!w.state.startedSse.includes(call.id)) {
        w.state = { ...w.state, startedSse: [...w.state.startedSse, call.id] };
      } else if (pathOf(call) === "/api/status/changes") {
        // Another device changed the setting: the server holds it, and the
        // page follows once the change reaches it
        const server = {
          ...w.state.server,
          openTools: !w.state.server.openTools,
        };

        w.state = { ...w.state, server, local: server };
      }
    } else if (call?.method === "PUT" && pathOf(call) === "/api/settings") {
      w.state = {
        ...w.state,
        server: Domain.decodeChatSettings(JSON.stringify(call.body)),
      };
    }

    w.services["api"]?.reply(entry.call, entry.part);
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
    }
  },
});
