/**
 * A Tear model of a heal or change agent's run settling by its session, as
 * heal run 01M9XT9B0NWJ1BBTG9ZABM0DMP didn't: its session went idle with
 * "Outcome: nothing to fix", but an OpenCode reload had cut its `opencode
 * run` off from the service, so the run never exited and the heal stayed
 * running for 25 minutes, holding a queued run back. The agent's turn works,
 * waits on prompts, says its outcome and goes idle, OpenCode reloads, and the
 * watcher looks every `lookEvery`. It checks that the run is over within two
 * looks of its session going idle once it worked or said its outcome, after a
 * reload too, and never while its agent works or waits on a prompt.
 */
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { settled, type SessionLook } from "./agent";

type Op =
  | { op: "work" }
  | { op: "wait" }
  | { op: "finish"; outcome: boolean }
  | { op: "reload" }
  | { op: "look" };

interface App {
  session: SessionLook;
  said: boolean;
  /** Whether `opencode run` exits when the turn ends; a reload cuts it off. */
  attached: boolean;
  runExited: boolean;
  looks: Array<SessionLook>;
  over: boolean;
  /** Looks since the session went idle after working or saying its outcome. */
  idleLooks: number;
  worked: boolean;
}

interface Snap {
  readonly session: SessionLook;
  readonly over: boolean;
  readonly idleLooks: number;
  readonly said: boolean;
  readonly worked: boolean;
}

const agent = host<App, Op, null, Snap>({
  open: () => ({
    session: "working",
    said: false,
    attached: true,
    runExited: false,
    looks: [],
    over: false,
    idleLooks: 0,
    worked: false,
  }),
  act: (app, action) => {
    if (app.over) return null;

    switch (action.op) {
      case "work":
        app.session = "working";
        app.said = false;
        app.idleLooks = 0;
        break;
      case "wait":
        app.session = "waiting";
        app.idleLooks = 0;
        break;
      case "finish":
        app.session = "idle";
        app.said = action.outcome;

        if (app.attached) app.runExited = true;

        app.over = app.runExited;
        break;
      case "reload":
        app.attached = false;
        break;
      case "look":
        app.looks.push(app.session);

        if (app.session === "working") app.worked = true;

        if (app.session === "idle" && (app.worked || app.said))
          app.idleLooks += 1;

        app.over = app.runExited || settled(app.looks, app.said);
        break;
    }

    return null;
  },
  observe: (app) => ({
    session: app.session,
    over: app.over,
    idleLooks: app.idleLooks,
    said: app.said,
    worked: app.worked,
  }),
});

export default test<Op, Record<string, never>, { agent: typeof agent }>({
  id: "agent-run-settles",
  maxSteps: 24,
  hosts: { agent },
  state: () => ({}),
  choices(): Choice<Op>[] {
    return [
      choice<Op>({ op: "work" }),
      choice<Op>({ op: "wait" }),
      choice<Op>({ op: "finish", outcome: true }),
      choice<Op>({ op: "finish", outcome: false }),
      choice<Op>({ op: "reload" }),
      choice<Op>({ op: "look" }, 4),
    ];
  },
  act(w, action) {
    w.hosts.agent.send(action);
  },
  check(w) {
    const snap = w.snapshots.agent;

    assert(
      !(snap.idleLooks >= 2 && !snap.over),
      "settles-when-idle",
      `the session was idle for ${snap.idleLooks} looks (outcome said: ${snap.said}) and the run still showed running`,
    );

    assert(
      !(snap.over && snap.session !== "idle"),
      "never-while-working",
      `the run settled while its session was ${snap.session}`,
    );
  },
});
