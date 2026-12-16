/**
 * A Tear browser system test of the chat's New session popover in the built
 * dashboard, with a stand-in `api` service: where the session runs (the
 * server's own machine unless another is picked, an offline one shown but
 * never picked) and a coordinator's worker order (added to, taken from and
 * put in order), all carried in the `POST /api/chat/sessions` it starts.
 * A long run of tool calls with big inputs and outputs streams into the chat
 * behind it, and the popover's Close and controls keep working through it.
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
import { distDir } from "./dist-dir";
import { Api, type Domain } from "@upkeep/api";
import { Schema } from "effect";

/** The server's own machine, another that's online, and one that's offline. */
const machines = ["alpha", "beta", "gamma"] as const;

type Machine = (typeof machines)[number];

const offline: Machine = "gamma";

type Mode = "project" | "coordinator";

type UiAction =
  | { kind: "openNew" }
  | { kind: "pickMode"; mode: Mode }
  | { kind: "pickMachine"; machine: Machine }
  | { kind: "addToOrder"; machine: Machine }
  | { kind: "removeFromOrder"; machine: Machine }
  | { kind: "moveUp"; machine: Machine }
  | { kind: "close" }
  | { kind: "keepEditing" }
  | { kind: "discard" }
  | { kind: "start" };

type Action =
  | { readonly ui: UiAction }
  | { readonly api: { readonly call: string; readonly part: ReplyPart } };

/** The chats a chat events call follows. */
const decodeTargets = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Api.ChatTarget)),
);

const apiAction = (call: string, part: ReplyPart): Action => ({
  api: { call, part },
});

const label = (machine: string) =>
  `${machine.charAt(0).toUpperCase()}${machine.slice(1)}`;

const SnapSchema = Schema.Struct({
  open: Schema.Boolean,
  runsOn: Schema.NullOr(Schema.String),
  options: Schema.Array(
    Schema.Struct({ value: Schema.String, disabled: Schema.Boolean }),
  ),
  order: Schema.NullOr(Schema.Array(Schema.Struct({ value: Schema.String }))),
  optionsKept: Schema.Boolean,
  asking: Schema.Boolean,
  tools: Schema.Number,
});

const decodeSnap = Schema.decodeUnknownSync(SnapSchema);

type Snap = typeof SnapSchema.Type;

/** What the page reports, before `SnapSchema` reads the worker order in it. */
type PageSnap = Omit<Snap, "order"> & { readonly order: unknown };

/** What a `POST /api/chat/sessions` carries, read with the API's own schema. */
const decodeCreate = Schema.decodeUnknownSync(Api.ChatSessionCreate);

/** How many tool calls a run streams behind the popover. */
const maxStreamed = 12;

/** A large tool input or output, as a long run's are. */
const bigText = (index: number) =>
  Array.from(
    { length: 200 },
    (_, line) => `step ${index} line ${line}: upkeep-server active (running)`,
  ).join("\n");

interface Ref {
  readonly startedSse: ReadonlyArray<string>;
  readonly open: boolean;
  readonly mode: Mode;
  /** Where the popover should say the session runs. */
  readonly machine: Machine;
  /** The worker order the person made, or null while it's the machine alone. */
  readonly order: ReadonlyArray<Machine> | null;
  /** What the person asked for when they pressed Start session. */
  readonly expected: Api.ChatSessionCreate | null;
  /** What the last `POST /api/chat/sessions` carried. */
  readonly posted: Api.ChatSessionCreate | null;
  /** Tool calls streamed into the open chat, a long run behind the popover. */
  readonly streamed: number;
  /** Whether a choice changed since it opened, so Close asks first. */
  readonly dirty: boolean;
  /** Whether it's asking "Discard your changes?" in place of the form. */
  readonly asking: boolean;
}

const orderOf = (state: Ref) => state.order ?? [state.machine];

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

const summaryFor = (
  id: string,
  machine: string,
  agent: string,
): Api.ChatSessionSummary => ({
  id,
  machine,
  parentID: null,
  workerOf: null,
  taskId: null,
  taskTitle: null,
  title: agent === "coordinator" ? "Coordinator" : "Session",
  agent,
  directory: "/repo",
  branch: "main",
  projectID: "proj_1",
  project: "upkeep",
  repo: null,
  state: "idle",
  stateSince: 1000,
  working: false,
  archived: false,
  isCoordinator: agent === "coordinator",
  modelName: null,
  createdAt: 1000,
  updatedAt: 1000,
  costUsd: null,
  messageCount: 0,
  context: emptyContext,
});

const workersFixture: ReadonlyArray<Domain.WorkerAgents> = machines.map(
  (worker) => ({
    worker,
    decisions: null,
    agents: [],
    launch: true,
    resume: true,
    review: false,
    catchUp: null,
    inbox: null,
    at: 0,
  }),
);

const stateOf = (machine: string): Api.ChatMachineState =>
  machine === offline
    ? { machine, online: false, error: `${machine} is offline`, capped: false }
    : { machine, online: true, error: null, capped: false };

const isSsePath = (pathname: string) =>
  pathname === "/api/chat/events" || pathname === "/api/status/changes";

const urlOf = (call: OpenCall) =>
  new URL(call.path, "http://api.tear.localhost");

const isCreate = (call: OpenCall) =>
  call.method === "POST" && urlOf(call).pathname === "/api/chat/sessions";

const answerOneShot = (call: OpenCall): ReplyPart => {
  const { pathname, searchParams } = urlOf(call);

  if (isCreate(call)) {
    const body = decodeCreate(call.body);

    return reply.json(
      200,
      summaryFor(
        `ses_new_${call.id.replaceAll(/\W/g, "_")}`,
        body.machine ?? "alpha",
        body.agent ?? "build",
      ),
    );
  }

  if (pathname === "/api/settings")
    return reply.json(200, { openTools: false, openThinking: false });

  if (pathname === "/api/theme") return reply.json(200, { theme: null });

  if (pathname === "/api/status")
    return reply.json(200, { health: "ok", needs: [], parked: [], workers: 2 });

  if (pathname === "/api/jobs/agents") return reply.json(200, workersFixture);

  if (pathname === "/api/jobs/here") return reply.json(200, { worker: null });

  if (pathname === "/api/inbox/pairings") return reply.json(200, []);

  if (pathname === "/api/chat" && call.method === "GET") {
    const session = searchParams.get("session");
    const machine = searchParams.get("machine");

    return reply.json(200, {
      session:
        session === null
          ? summaryFor("ses_coord", machine ?? "alpha", "coordinator")
          : summaryFor(session, machine ?? "alpha", "build"),
      working: false,
      messages: [],
      sessions: [],
      projects: [],
    });
  }

  if (pathname === "/api/chat/sessions") {
    const machine = searchParams.get("machine");

    return reply.json(200, {
      sessions: [],
      machines: (machine === null ? machines : [machine]).map(stateOf),
    });
  }

  if (
    pathname === "/api/chat/models" ||
    pathname === "/api/tasks" ||
    pathname === "/api/tasks/sessions" ||
    pathname === "/api/repos" ||
    pathname === "/api/jobs" ||
    pathname === "/api/runs" ||
    pathname === "/api/proposals"
  )
    return reply.json(200, []);

  return reply.json(200, {});
};

const ui = browser<void, UiAction, PageSnap>({
  dir: distDir,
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
      case "openNew":
        await page
          .locator('gw-button[label="New session"]')
          .first()
          .dispatchEvent("click");

        return;

      case "pickMode":
        // A real click on the option's label, as a person's would be
        await page
          .locator('gw-segmented[label="Session kind"] label')
          .filter({
            hasText:
              action.mode === "coordinator" ? "Coordinator" : "Project session",
          })
          .first()
          .click({ force: true });

        return;

      case "pickMachine":
        // A real click, so a disabled option ignores it as it would a person's
        await page
          .locator('gw-segmented[label="Runs on"] label')
          .filter({ hasText: label(action.machine) })
          .first()
          .click({ force: true });

        return;

      case "addToOrder":
        await page
          .locator(`gw-button[label="Add ${label(action.machine)}"]`)
          .first()
          .dispatchEvent("click");

        return;

      case "removeFromOrder":
        await page
          .locator(`gw-button[label="Remove ${label(action.machine)}"]`)
          .first()
          .dispatchEvent("click");

        return;

      case "moveUp":
        await page
          .locator('gw-sortable[label="Workers start on"] gw-button.handle')
          .filter({ hasText: `Move ${label(action.machine)}` })
          .first()
          .dispatchEvent("keydown", { key: "ArrowUp" });

        return;

      case "close":
        // A click on the popover's own Close, as a person's would be
        await page
          .locator('gw-popover[heading="New session"] gw-button.close')
          .first()
          .click({ force: true });

        return;

      case "keepEditing":
        await page
          .locator(
            'gw-popover[heading="New session"] gw-button[part="discard-keep"]',
          )
          .first()
          .click({ force: true });

        return;

      case "discard":
        await page
          .locator(
            'gw-popover[heading="New session"] gw-button[part="discard-confirm"]',
          )
          .first()
          .click({ force: true });

        return;

      case "start":
        await page
          .locator('gw-popover[heading="New session"] gw-button')
          .filter({ hasText: "Start session" })
          .first()
          .dispatchEvent("click");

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

      const popover = deepQueryAll(
        document,
        'gw-popover[heading="New session"]',
      )[0];

      const runsOn = deepQueryAll(document, 'gw-segmented[label="Runs on"]')[0];

      const sortable = deepQueryAll(
        document,
        'gw-sortable[label="Workers start on"]',
      )[0];

      const options =
        runsOn?.shadowRoot === null || runsOn === undefined
          ? []
          : [...runsOn.shadowRoot.querySelectorAll("input")].map((input) => ({
              value: input.value,
              disabled: input.disabled,
            }));

      // The popover's controls keep the options array they were handed while
      // the chat behind draws again for what streams in: a new one each draw
      // re-measures them, which froze the page and its Close
      const kept = (window.__keptOptions ??= new Map());
      let optionsKept = true;

      for (const control of [
        deepQueryAll(document, 'gw-segmented[label="Session kind"]')[0],
        runsOn,
        sortable,
      ]) {
        if (control === undefined) continue;

        const ref =
          "items" in control
            ? control.items
            : "options" in control
              ? control.options
              : undefined;

        const json = JSON.stringify(ref);
        const before = kept.get(control);

        if (before !== undefined && before.json === json && before.ref !== ref)
          optionsKept = false;

        kept.set(control, { json, ref });
      }

      return {
        open:
          popover !== undefined && "open" in popover && popover.open === true,
        runsOn:
          runsOn !== undefined && "value" in runsOn
            ? String(runsOn.value)
            : null,
        options,
        order:
          sortable !== undefined && "items" in sortable ? sortable.items : null,
        optionsKept,
        asking:
          popover?.shadowRoot
            ?.querySelector('[part="surface"]')
            ?.getAttribute("data-view") === "discard",
        tools: deepQueryAll(document, ".tool-item, .work-toggle").length,
      };
    }),
});

export default test<Action, Ref, { ui: typeof ui }>({
  id: "new-session-machines",
  maxSteps: 60,
  horizonMs: 60,
  services: ["api"],
  links: { ui: ["api"] },
  hosts: { ui },
  state: (): Ref => ({
    startedSse: [],
    open: false,
    mode: "project",
    machine: "alpha",
    order: null,
    expected: null,
    posted: null,
    streamed: 0,
    dirty: false,
    asking: false,
  }),
  choices(w): Choice<Action>[] {
    const pending = w.calls.filter((call) => !isSsePath(urlOf(call).pathname));

    if (pending.length > 0)
      return pending.map((call) =>
        choice<Action>(apiAction(call.id, answerOneShot(call)), 4),
      );

    const unstarted = w.calls.filter(
      (call) =>
        isSsePath(urlOf(call).pathname) &&
        !w.state.startedSse.includes(call.id),
    );

    if (unstarted.length > 0)
      return unstarted.map((call) =>
        choice<Action>(apiAction(call.id, reply.sseHead()), 4),
      );

    // A long run of tool calls streams into the chat behind the popover
    const events = w.calls.findLast(
      (call) =>
        urlOf(call).pathname === "/api/chat/events" &&
        w.state.startedSse.includes(call.id),
    );

    const target =
      events === undefined
        ? undefined
        : decodeTargets(urlOf(events).searchParams.get("targets"))[0];

    // The run starts working, then each call starts with a big input and
    // ends with a big output
    const index = Math.floor((w.state.streamed - 1) / 2);

    const streaming =
      events === undefined ||
      target === undefined ||
      w.state.streamed > maxStreamed * 2
        ? []
        : [
            choice<Action>(
              apiAction(
                events.id,
                reply.sseJson({
                  session: target.session,
                  machine: target.machine,
                  event:
                    w.state.streamed === 0
                      ? Api.ChatWorking.make({ working: true })
                      : w.state.streamed % 2 === 1
                        ? Api.ChatToolUpdate.make({
                            message: "m_run",
                            id: `tool_${index}`,
                            name: "execute",
                            status: "running",
                            summary: `step ${index}`,
                            input: bigText(index),
                            at: 1000 + index,
                          })
                        : Api.ChatToolUpdate.make({
                            message: "m_run",
                            id: `tool_${index}`,
                            status: "completed",
                            output: bigText(index),
                            at: 1500 + index,
                          }),
                }),
              ),
              3,
            ),
          ];

    if (!w.state.open)
      return [choice<Action>({ ui: { kind: "openNew" } }), ...streaming];

    // While it asks, the question stands in for the form
    if (w.state.asking)
      return [
        ...streaming,
        choice<Action>({ ui: { kind: "discard" } }, 2),
        choice<Action>({ ui: { kind: "keepEditing" } }),
      ];

    const order = orderOf(w.state);

    const out: Array<Choice<Action>> = [
      ...streaming,
      choice<Action>({ ui: { kind: "close" } }),
      choice<Action>({ ui: { kind: "start" } }),
      choice<Action>({
        ui: {
          kind: "pickMode",
          mode: w.state.mode === "project" ? "coordinator" : "project",
        },
      }),
      ...machines.flatMap((machine) =>
        machine === w.state.machine
          ? []
          : [choice<Action>({ ui: { kind: "pickMachine", machine } })],
      ),
    ];

    if (w.state.mode === "coordinator") {
      for (const machine of machines) {
        const at = order.indexOf(machine);

        if (at === -1)
          out.push(choice<Action>({ ui: { kind: "addToOrder", machine } }, 2));
        else if (order.length > 1)
          out.push(
            choice<Action>({ ui: { kind: "removeFromOrder", machine } }),
          );

        if (at > 0)
          out.push(choice<Action>({ ui: { kind: "moveUp", machine } }, 2));
      }
    }

    return out;
  },
  act(w, action) {
    if ("ui" in action) {
      const state = w.state;
      const order = orderOf(state);
      const step = action.ui;

      switch (step.kind) {
        case "openNew":
          // Each opening starts again from the server's own machine, with
          // nothing changed
          w.state = {
            ...state,
            open: true,
            machine: "alpha",
            order: null,
            dirty: false,
            asking: false,
          };
          break;

        case "pickMode":
          w.state = { ...state, mode: step.mode, dirty: true };
          break;

        case "pickMachine":
          // An offline machine can't be picked, so nothing changes
          if (step.machine !== offline)
            w.state = { ...state, machine: step.machine, dirty: true };
          break;

        case "addToOrder":
          w.state = { ...state, order: [...order, step.machine] };
          break;

        case "removeFromOrder":
          w.state = {
            ...state,
            order: order.filter((each) => each !== step.machine),
          };
          break;

        case "moveUp": {
          const at = order.indexOf(step.machine);
          const next = [...order];

          next.splice(at, 1);
          next.splice(at - 1, 0, step.machine);
          w.state = { ...state, order: next, dirty: true };
          break;
        }

        case "close":
          // With a change it asks first, keeping the form behind the question
          w.state = state.dirty
            ? { ...state, asking: true }
            : { ...state, open: false };
          break;

        case "keepEditing":
          w.state = { ...state, asking: false };
          break;

        case "discard":
          w.state = { ...state, open: false, asking: false };
          break;

        case "start":
          w.state = {
            ...state,
            posted: null,
            expected: {
              agent: state.mode === "coordinator" ? "coordinator" : "build",
              machine: state.machine,
              ...(state.mode === "coordinator" && { machines: order }),
            },
          };
          break;
      }

      w.hosts["ui"]?.send(step);

      return;
    }

    const entry = action.api;
    const call = w.calls.find((item) => item.id === entry.call);

    const starting =
      call !== undefined &&
      urlOf(call).pathname === "/api/chat/events" &&
      !w.state.startedSse.includes(call.id);

    if (call !== undefined && isSsePath(urlOf(call).pathname)) {
      if (!w.state.startedSse.includes(call.id))
        w.state = { ...w.state, startedSse: [...w.state.startedSse, call.id] };
      else if (urlOf(call).pathname === "/api/chat/events")
        w.state = { ...w.state, streamed: w.state.streamed + 1 };
    } else if (call !== undefined && isCreate(call)) {
      // The session is made, so the popover closes and the chat opens it
      w.state = { ...w.state, open: false, posted: decodeCreate(call.body) };
    }

    w.services["api"]?.reply(entry.call, entry.part);

    // The stream carries each chat it follows from the start, as the server
    // says with each one's first `Changed`
    if (starting)
      for (const target of decodeTargets(
        urlOf(call).searchParams.get("targets"),
      ))
        w.services["api"]?.reply(
          entry.call,
          reply.sseJson({
            session: target.session,
            machine: target.machine,
            event: Api.ChatChanged.make({}),
          }),
        );
  },
  check(w) {
    const snap = decodeSnap(w.snapshots.ui);
    const settled = w.calls.every((call) => isSsePath(urlOf(call).pathname));

    if (w.state.posted !== null)
      expect(w.state.posted, "create-carries-the-machines").toEqual(
        w.state.expected ?? {},
      );

    if (!settled) return;

    // The run streamed behind the popover reaches the chat, until a new
    // session started from it takes the chat's place
    if (w.state.streamed >= 4 && w.state.expected === null)
      expect(snap.tools > 0, "long-run-streams-into-the-chat").toEqual(true);

    expect(snap.optionsKept, "popover-options-kept-while-chat-streams").toEqual(
      true,
    );
    expect(snap.open, "popover-opens-and-closes").toEqual(w.state.open);

    if (!snap.open) return;

    // Close after a change asks "Discard your changes?" in place of the form,
    // and the page stays responsive while it does, with a run streaming behind
    expect(snap.asking, "close-asks-before-discarding-changes").toEqual(
      w.state.asking,
    );

    if (snap.asking) return;

    expect(snap.options, "offline-machine-shown-but-not-pickable").toEqual(
      machines.map((value) => ({ value, disabled: value === offline })),
    );
    expect(snap.runsOn, "runs-on-follows-the-pick").toEqual(w.state.machine);
    expect(
      snap.order?.map((item) => item.value) ?? null,
      "worker-order-follows-the-edits",
    ).toEqual(w.state.mode === "coordinator" ? [...orderOf(w.state)] : null);
  },
});
