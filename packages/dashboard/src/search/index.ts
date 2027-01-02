/**
 * The command menu, `<upkeep-search>`: the page's way around, in place of a
 * row of buttons. A jump button (`gw-command-button`) in the header shows
 * where you are, with a chip when anything is held for you, and opens
 * `gw-command-menu` on a press or Cmd/Ctrl+K. The menu offers the sheets,
 * the coordinators and the agents running under them, open work, held
 * decisions, wiki pages, automations and a few safe actions (a theme, a run
 * by hand), each kind a group with a chip to narrow it, and the places a
 * pasted GitHub link has. `options.ts` builds the list.
 *
 * The lists load when the page is given its server and again each time the
 * menu opens, so what it offers is as fresh as the press; nothing is asked
 * per keystroke except the Log, which is too long to hold, and that's asked
 * after a short pause for the rows the text matches. A pick does what its
 * option says: opens the sheet or page, shows the chat, or queues the run
 * through `runs.queue`, which goes through the gate like every other run, and
 * says what the gate answered in a toast.
 */
import * as Automations from "@upkeep/api/automations/Service";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import * as Held from "@upkeep/api/held/Service";
import {
  AutomationId,
  CoordinatorId,
  HeldId,
  LogEntryId,
  SessionId,
  WikiPath,
  WorkId,
} from "@upkeep/api/ids";
import * as Log from "@upkeep/api/log/Service";
import { Fired } from "@upkeep/api/runs/Schema";
import * as Runs from "@upkeep/api/runs/Service";
import * as Sessions from "@upkeep/api/sessions/Service";
import * as Wiki from "@upkeep/api/wiki/Service";
import * as WorkService from "@upkeep/api/work/Service";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-command-button.ts";
import "@timmo001/groundwork-ui/define/gw-command-menu.ts";
import "@timmo001/groundwork-ui/define/gw-control-group.ts";
import { toast } from "@timmo001/groundwork-ui/gw-toast.ts";
import { sheetQuery } from "@timmo001/groundwork-ui/adaptive.ts";
import type { OptionItem } from "@timmo001/groundwork-ui/gw-option-list.ts";
import { Effect, Fiber, Option, Predicate, Schema } from "effect";
import { css, html, unsafeCSS } from "lit";
import { decisionWords } from "../automations/trial.ts";
import type { Remote } from "../shell/remote.ts";
import { inOrder, type Home } from "../shell/order.ts";
import { homeContext } from "../shell/home.ts";
import { markFor, marksContext } from "../shell/marks.ts";
import { memoised } from "../live/support.ts";
import { ContextConsumer } from "@lit/context";
import { isSheet, launchers, sheet as sheetOf } from "../shell/registry.ts";
import { isMode, page, themeList } from "../shell/theme.ts";
import {
  type Command,
  hereIcon,
  linkOptions,
  parseCommand,
  searchChips,
  type SearchData,
  searchOptions,
} from "./options.ts";
import { type Services, Sheet } from "./sheet.ts";
import { openOutside } from "../android-app.ts";
import { githubTargetOf, repoLinkOf } from "../shell/github-link.ts";

/** Where Groundwork's popups become sheets: a phone, upright or on its side. */
const phone = unsafeCSS(sheetQuery());

/** The menu's Sheets: Just ask first, then the launchers. */
const sheets = [{ id: "just-ask", title: "Just ask" }, ...launchers];

/** The part of the index the server's lists fill. */
type Loaded = Pick<
  SearchData,
  "coordinators" | "sessions" | "held" | "work" | "wiki" | "automations"
>;

const decodeSearch = Schema.decodeUnknownOption(
  Schema.Struct({ query: Schema.String }),
);

const decodePick = Schema.decodeUnknownOption(
  Schema.Struct({ value: Schema.String }),
);

/** An id a pick names, read through its schema so a stale or odd one opens nothing. */
const idOf = <A>(schema: Schema.Codec<A, string>, id: string) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(schema)(id));

/** Reads a list, leaving it empty when the server doesn't answer, so one slow service never blanks the menu. */
const quietly = <A>(effect: Effect.Effect<ReadonlyArray<A>, never, Services>) =>
  effect.pipe(Effect.catchCause(() => Effect.succeed<ReadonlyArray<A>>([])));

export class SearchMenu extends Sheet {
  static override readonly properties = {
    held: { type: Number },
    loaded: { state: true },
    log: { state: true },
    ended: { state: true },
    link: { state: true },
  };

  static override readonly styles = css`
    :host {
      display: inline-flex;
      min-width: 0;
    }

    /* A phone's app bar has no room for the words or the shortcut: the jump
       button is a square icon button of its own, named for assistive tech, and
       the count moves to the Needs-you button, which opens what it counts */
    .narrow {
      display: none;
    }

    @media ${phone} {
      .jump {
        display: none;
      }

      .narrow {
        display: inline-flex;
      }
    }

    /* The jump button and its count are one control: the count opens
       Decisions, the rest opens the menu */
    [data-held-count][hidden] {
      display: none;
    }
  `;

  /** How many need him: open held items and unread handovers, as the header counts them (`needCount`). */
  declare held: number;
  declare private loaded: Loaded;
  declare private log: SearchData["log"];
  /** The ended agents the typed query found: too many to list before anything is typed. */
  declare private ended: SearchData["sessions"];
  /** A pasted GitHub link the menu shows the places of, or empty. */
  declare private link: string;

  private logging: Fiber.Fiber<unknown> | undefined;
  private watching: MutationObserver | undefined;

  private readonly marks = new ContextConsumer(this, {
    context: marksContext,
    subscribe: true,
  });
  private readonly homeCoordinator = new ContextConsumer(this, {
    context: homeContext,
    subscribe: true,
  });

  /** The coordinators in the page's order, sorted again only when either changes. */
  private readonly ordered = memoised(
    (coordinators: Loaded["coordinators"], home: Home) =>
      inOrder(coordinators, home),
  );

  /** The live agents and the ended ones found; one that has ended since the list loaded is only the latter. */
  private readonly agents = memoised(
    (live: SearchData["sessions"], ended: SearchData["sessions"]) => {
      const found = new Set(ended.map((each) => each.id));

      return [...live.filter((each) => !found.has(each.id)), ...ended];
    },
  );

  private sought: string | undefined;

  constructor() {
    super();
    this.held = 0;
    this.loaded = {
      coordinators: [],
      sessions: [],
      held: [],
      work: [],
      wiki: [],
      automations: [],
    };
    this.log = [];
    this.ended = [];
    this.link = "";
  }

  /** The lists load as the page is given its server, and again each time the menu opens, so the menu is full when it does. */
  protected override opened(remote: Remote) {
    this.refresh(remote);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.watching?.disconnect();
    this.watching = undefined;
    this.logging = undefined;
  }

  private refresh(remote: Remote | undefined = this.remote.value) {
    if (remote === undefined) return;

    this.calls.run(
      remote,
      Effect.all(
        {
          coordinators: quietly(
            Effect.flatMap(Coordinators.Service, (service) => service.list()),
          ),
          sessions: quietly(
            Effect.flatMap(Sessions.Service, (service) =>
              service.list({
                states: [
                  "starting",
                  "running",
                  "waiting",
                  "idle",
                  "compacting",
                ],
              }),
            ),
          ),
          held: quietly(
            Effect.flatMap(Held.Service, (service) =>
              service.list({ states: ["open"] }),
            ),
          ),
          work: quietly(
            Effect.flatMap(WorkService.Service, (service) =>
              service.list({
                states: ["backlog", "todo", "in-progress", "review"],
              }),
            ),
          ),
          wiki: quietly(
            Effect.flatMap(Wiki.Service, (service) => service.index()),
          ),
          automations: quietly(
            Effect.flatMap(Automations.Service, (service) => service.list({})),
          ),
        },
        { concurrency: "unbounded" },
      ).pipe(
        Effect.tap((found) =>
          Effect.sync(() => {
            this.loaded = found;
          }),
        ),
      ),
    );
  }

  /** Asks for the Log rows and the ended agents the text matches, after a short pause so typing doesn't ask for every letter. */
  private askTyped(text: string) {
    const remote = this.remote.value;

    this.logging?.interruptUnsafe();
    this.logging = undefined;

    if (remote === undefined || text.trim().length < 2) {
      if (this.log.length > 0) this.log = [];

      if (this.ended.length > 0) this.ended = [];

      return;
    }

    this.logging = this.calls.run(
      remote,
      Effect.sleep("250 millis").pipe(
        Effect.andThen(
          Effect.all(
            {
              log: quietly(
                Effect.flatMap(Log.Service, (service) =>
                  service.search({ text: text.trim(), limit: 8 }),
                ),
              ),
              sessions: quietly(
                Effect.flatMap(Sessions.Service, (service) =>
                  service.search({ text: text.trim(), limit: 50 }),
                ),
              ),
            },
            { concurrency: "unbounded" },
          ),
        ),
        Effect.tap(({ log, sessions }) =>
          Effect.sync(() => {
            this.log = log;
            // A coordinator's earlier sessions are its chat, and a start that never ran is no agent
            this.ended = sessions.filter(
              (each) =>
                each.state === "ended" &&
                each.role !== "coordinator" &&
                each.queued !== true,
            );
          }),
        ),
      ),
    );
  }

  private readonly onSearch = (event: Event) => {
    const text = Option.match(
      decodeSearch(event instanceof CustomEvent ? event.detail : null),
      { onNone: () => "", onSome: ({ query }) => query },
    );

    const link = repoLinkOf(text.trim()) === undefined ? "" : text.trim();

    // Plain typing leaves the pinned places be; only a link coming or going changes them
    if (link !== this.link) this.link = link;

    this.askTyped(text);
  };

  private readonly onPick = (event: Event) => {
    const value = Option.match(
      decodePick(event instanceof CustomEvent ? event.detail : null),
      { onNone: () => "", onSome: (picked) => picked.value },
    );

    const command = parseCommand(value);

    this.link = "";
    this.log = [];

    if (command !== undefined) this.run(command);

    // After the run, which looks the picked agent up
    this.ended = [];
  };

  private say(message: string, tone: "success" | "warning" | "danger") {
    toast(message, { tone, key: "command-menu" });
  }

  private queue(automation: AutomationId) {
    const remote = this.remote.value;

    if (remote === undefined) return;

    this.calls.run(
      remote,
      Effect.flatMap(Runs.Service, (runs) =>
        runs.queue({
          automation,
          fired: Fired.cases.ByHand.make({ by: "dashboard" }),
        }),
      ).pipe(
        Effect.match({
          onSuccess: ({ decision }) =>
            this.say(
              `${automation}: ${decisionWords(decision)}`,
              Predicate.isTagged(decision, "Queued") ? "success" : "warning",
            ),
          onFailure: () => this.say("That automation isn't there.", "danger"),
        }),
        Effect.catchCause(() =>
          Effect.sync(() => this.say("The server didn't answer.", "danger")),
        ),
      ),
    );
  }

  private run(command: Command) {
    const open = this.open.value;
    const selected = this.selected.value;

    switch (command.kind) {
      case "sheet":
        // Picking a sheet opens it; Escape, the scrim or its chevron close it
        if (!isSheet(command.id) || command.id === "wiki") return;

        open?.open(command.id);

        return;

      case "machines":
        open?.open({ area: "settings", params: { section: "machines" } });

        return;

      case "home":
      case "coordinator": {
        const id = idOf(CoordinatorId, command.id);

        if (id === undefined) return;

        open?.leaveThen(() => {
          selected?.select(id);
          open.close();
        });

        return;
      }

      case "session": {
        const session = this.agents(this.loaded.sessions, this.ended).find(
          (found) => found.id === command.id,
        );

        if (session === undefined) return;

        const owner = idOf(CoordinatorId, session.owner.coordinator);
        const id = idOf(SessionId, session.id);

        if (owner === undefined || id === undefined) return;

        open?.leaveThen(() => {
          selected?.select(owner);
          selected?.selectSession(id);
          open.close();
        });

        return;
      }

      case "held": {
        const held = idOf(HeldId, command.id);

        if (held !== undefined)
          open?.open({ area: "decisions", params: { held } });

        return;
      }

      case "work": {
        const work = idOf(WorkId, command.id);

        if (work !== undefined) open?.open({ area: "work", params: { work } });

        return;
      }

      // Both show the automation; one that needs a target is run from its row
      case "automation":
      case "ask": {
        const automation = idOf(AutomationId, command.id);

        if (automation !== undefined)
          open?.open({ area: "automations", params: { automation } });

        return;
      }

      case "wiki": {
        const path = idOf(WikiPath, command.id);

        if (path !== undefined) open?.open({ area: "wiki", params: { path } });

        return;
      }

      case "log": {
        const entry = idOf(LogEntryId, command.id);

        if (entry !== undefined) open?.open({ area: "log", params: { entry } });

        return;
      }

      case "run": {
        const automation = idOf(AutomationId, command.id);

        if (automation !== undefined) this.queue(automation);

        return;
      }

      case "theme":
        page.setTheme(command.id);

        return;

      case "mode":
        if (isMode(command.id)) page.setMode(command.id);

        return;

      case "item": {
        const target = githubTargetOf(command.id);

        if (target !== undefined) open?.open(target);

        return;
      }

      case "link":
        if (repoLinkOf(command.id) !== undefined) openOutside(command.id);

        return;
    }
  }

  /** Reads the coordinators again, once, for a selected one added since they were read, so the button can name it. */
  private seek() {
    const remote = this.remote.value;
    const selected = this.selected.value?.coordinator;
    const { coordinators } = this.loaded;

    if (selected === undefined || selected === this.sought) return;

    if (
      remote === undefined ||
      coordinators.length === 0 ||
      coordinators.some((found) => found.id === selected)
    )
      return;

    this.sought = selected;

    this.calls.run(
      remote,
      quietly(
        Effect.flatMap(Coordinators.Service, (service) => service.list()),
      ).pipe(
        Effect.tap((found) =>
          Effect.sync(() => {
            this.loaded = { ...this.loaded, coordinators: found };
          }),
        ),
      ),
    );
  }

  protected override updated() {
    this.seek();

    if (this.watching !== undefined) return;

    const menu = this.renderRoot.querySelector("gw-command-menu");

    if (menu === null) return;

    // The menu opens itself (a press, Cmd/Ctrl+K), so its `open` attribute is the one signal that it did
    this.watching = new MutationObserver(() => {
      if (menu.hasAttribute("open")) this.refresh();
    });
    this.watching.observe(menu, {
      attributes: true,
      attributeFilter: ["open"],
    });
  }

  /** The menu's options, kept until something they're built from changes, so a held count or a connection change doesn't build them again. */
  private optionsKey: ReadonlyArray<unknown> = [];
  private optionsMade: ReadonlyArray<OptionItem> = [];

  private optionsFor(data: SearchData) {
    const key = [
      data.coordinators,
      data.sessions,
      data.held,
      data.needs,
      data.work,
      data.wiki,
      data.automations,
      data.log,
      data.here.sheet,
      data.here.coordinator,
      this.link,
      data.marks,
    ];

    if (
      key.length !== this.optionsKey.length ||
      key.some((part, index) => part !== this.optionsKey[index])
    ) {
      this.optionsKey = key;
      this.optionsMade = [
        ...linkOptions(this.link, data),
        ...searchOptions(data),
      ];
    }

    return this.optionsMade;
  }

  override render() {
    const open = this.open.value;
    const selected = this.selected.value?.coordinator;
    const here = open?.sheet === undefined ? undefined : sheetOf(open.sheet);

    const data: SearchData = {
      sheets,
      here: { sheet: open?.sheet, coordinator: selected },
      needs: this.held,
      ...this.loaded,
      marks: this.marks.value,
      sessions: this.agents(this.loaded.sessions, this.ended),
      coordinators: this.ordered(
        this.loaded.coordinators,
        this.homeCoordinator.value,
      ),
      log: this.log,
      themes: themeList(),
    };

    const coordinator = this.loaded.coordinators.find(
      (found) => found.id === selected,
    );

    const name = here?.title ?? coordinator?.name ?? "Upkeep";

    const mark =
      here === undefined && coordinator !== undefined
        ? markFor(this.marks.value, coordinator.id, coordinator.name)
        : undefined;

    return html`<gw-control-group class="jump" label="Jump to">
        <gw-command-button
          menu="search"
          appearance="plain"
          label=${name}
          icon=${hereIcon(open?.sheet)}
          .mark=${mark}
        ></gw-command-button>
        <gw-button
          data-held-count
          variant="danger"
          appearance="plain"
          label=${`${this.held} need you, open Decisions`}
          title=${`${this.held} need you`}
          ?hidden=${this.held === 0}
          @click=${() => this.open.value?.open("decisions")}
          >${this.held}</gw-button
        >
      </gw-control-group>
      <gw-button
        class="narrow"
        data-jump
        appearance="plain"
        variant="neutral"
        labels="hide"
        label=${name}
        title=${name}
        icon=${hereIcon(open?.sheet)}
        aria-haspopup="dialog"
        @click=${() => this.renderRoot.querySelector("gw-command-menu")?.show()}
        >${name}</gw-button
      >
      <gw-command-menu
        id="search"
        label="Go to"
        placeholder="Search sheets, agents, work, decisions, the wiki…"
        value=${
          open?.sheet === undefined
            ? `coordinator:${selected ?? ""}`
            : `sheet:${open.sheet}`
        }
        history-key="upkeep"
        .options=${this.optionsFor(data)}
        .chips=${searchChips}
        @search=${this.onSearch}
        @pick=${this.onPick}
      ></gw-command-menu>`;
  }
}

if (customElements.get("upkeep-search") === undefined)
  customElements.define("upkeep-search", SearchMenu);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-search": SearchMenu;
  }
}
