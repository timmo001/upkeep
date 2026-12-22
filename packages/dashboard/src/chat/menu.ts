/**
 * The chat header's ⋮: the open session's menu, the same items as its row in
 * the left column except Open, since it's open. Stop acts on any session in a
 * turn; Archive on an agent goes at once and moves the chat to its
 * coordinator, and on a coordinator's own session asks first; Select all like
 * this goes to the left column, which enters selection with the sessions of
 * that title ticked. In the app a coordinator's chat also offers Add to home
 * screen, with or without a live session.
 */
import "@timmo001/groundwork-ui/define/gw-menu-button.ts";
import type { MenuItem } from "@timmo001/groundwork-ui/gw-menu-button.ts";
import { ContextConsumer } from "@lit/context";
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import type { Session } from "@upkeep/api/sessions/Schema";
import { html, LitElement, nothing } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { phDotsThreeVertical } from "../icons.ts";
import { androidApp } from "../android-app.ts";
import * as Actions from "../sessions/actions.ts";
import "../sessions/confirm.ts";
import type { ArchiveDialog } from "../sessions/confirm.ts";
import "../sessions/focus.ts";
import type { FocusDialog } from "../sessions/focus.ts";
import "../sessions/move.ts";
import type { MoveDialog } from "../sessions/move.ts";
import {
  menuItems,
  pinItem,
  resumeCommand,
  rowActionOf,
} from "../sessions/menu.ts";
import { elsewhereOf, holding } from "../sessions/moves.ts";
import "../sessions/rename.ts";
import type { RenameDialog } from "../sessions/rename.ts";
import { capitalised } from "../sessions/title.ts";
import { memoised } from "../live/support.ts";
import {
  remoteContext,
  selectedContext,
  SelectLike,
} from "../shell/contexts.ts";
import { type Moving, movingContext } from "../shell/moves.ts";

/** What an item of the chat's own actions says on picking: its value (without the prefix that keeps it apart from the session's), and the menu button the popover it opens should hang from. */
export interface MoreSelected {
  readonly value: string;
  readonly anchor: Element | undefined;
}

const moreValue = "more:";

/** What a coordinator with no live session has of its own, in the app. */
const unstarted = [pinItem];

export class SessionMenu extends LitElement {
  static override readonly properties = {
    session: { attribute: false },
    coordinator: { attribute: false },
    more: { attribute: false },
  };

  /** The session the chat shows. */
  declare session: Session | undefined;

  /** The coordinator whose chat is open, which an archived agent's chat goes back to. */
  declare coordinator: Coordinator | undefined;

  /** The chat's own actions, listed first when its header has no room for their buttons; picking one fires `more` and the chat does it. */
  declare more: ReadonlyArray<MenuItem>;

  private readonly remote = new ContextConsumer(this, {
    context: remoteContext,
    subscribe: true,
  });

  private readonly selected = new ContextConsumer(this, {
    context: selectedContext,
    subscribe: true,
  });

  private readonly moving = new ContextConsumer(this, {
    context: movingContext,
    subscribe: true,
  });

  private readonly confirm = createRef<ArchiveDialog>();
  private readonly mover = createRef<MoveDialog>();
  private readonly renamer = createRef<RenameDialog>();
  private readonly focuser = createRef<FocusDialog>();

  private readonly items = memoised(
    (
      session: Session["id"],
      title: string,
      state: string,
      own: boolean,
      pin: boolean,
      machine: string,
      moving: Moving | undefined,
    ) =>
      menuItems(session, {
        title,
        state,
        coordinator: own,
        pin,
        machine,
        ...(moving !== undefined && {
          move: holding(moving.moves, session),
          where: elsewhereOf(moving.machines, moving.targets),
        }),
      }).filter((item) => item.value !== "open"),
  );

  /** The chat's own actions, under the session's name, then the session's under a separator. */
  private readonly listed = memoised(
    (
      more: ReadonlyArray<MenuItem>,
      items: ReadonlyArray<MenuItem>,
      name: string,
    ): ReadonlyArray<MenuItem> =>
      more.length === 0
        ? items
        : [
            ...more.map((item) => ({
              ...item,
              value: `${moreValue}${item.value}`,
              group: name,
            })),
            ...items.map((item, index) =>
              index === 0 ? { ...item, separator: true } : item,
            ),
          ],
  );

  constructor() {
    super();
    this.session = undefined;
    this.coordinator = undefined;
    this.more = [];
  }

  /** Who is online isn't streamed: the machines are read again as the menu opens. */
  private readonly onOpen = () => this.moving.value?.refresh();

  private readonly onSelect = (event: CustomEvent<{ value: string }>) => {
    if (event.detail.value.startsWith(moreValue)) {
      this.dispatchEvent(
        new CustomEvent<MoreSelected>("more", {
          detail: {
            value: event.detail.value.slice(moreValue.length),
            anchor:
              event.currentTarget instanceof Element
                ? event.currentTarget
                : undefined,
          },
        }),
      );

      return;
    }

    const action = rowActionOf(event.detail.value);
    const { session, coordinator } = this;
    const remote = this.remote.value;
    const selected = this.selected.value;
    const moving = this.moving.value;

    if (action === "pin") {
      if (coordinator !== undefined) void Actions.pin(coordinator);

      return;
    }

    if (action === undefined || session === undefined || remote === undefined)
      return;

    const own = session.role === "coordinator";

    const name = own
      ? (coordinator?.name ?? session.title)
      : capitalised(session.title);

    switch (action) {
      case "open":
        return;
      case "rename":
        void Actions.rename(this.renamer.value, remote, {
          id: session.id,
          title: session.title,
        });

        return;
      case "focus":
        if (moving !== undefined)
          void Actions.focus(this.focuser.value, remote, moving, session, name);

        return;
      case "move":
        if (moving !== undefined)
          void Actions.chooseMove(
            this.mover.value,
            remote,
            moving,
            { id: session.id, machine: session.machine },
            name,
            own,
          );

        return;
      case "cancel-move": {
        const open = holding(moving?.moves ?? [], session.id);

        if (open !== undefined) void Actions.cancelMove(remote, open.id, name);

        return;
      }

      case "stop":
        void Actions.stop(remote, session.id, name);

        return;
      case "copy-id":
        void Actions.copy(session.id, "the session ID");

        return;
      case "copy-resume":
        void Actions.copy(resumeCommand(session.id), "the resume command");

        return;
      case "select-like":
        this.dispatchEvent(new SelectLike(session.id));

        return;
      case "archive":
        if (own) {
          void this.confirm.value
            ?.ask({
              heading: `Archive ${name}'s session?`,
              note: "Its next message starts a new session. Its agents stay.",
              titles: [name],
              label: "Archive",
            })
            .then((yes) =>
              yes
                ? Actions.archiveSessions(remote, [
                    { id: session.id, title: name },
                  ])
                : undefined,
            );

          return;
        }

        // The agent's chat is over: back to its coordinator at once
        if (selected?.session === session.id)
          selected.select(selected.coordinator);

        void Actions.archiveSessions(remote, [{ id: session.id, title: name }]);
    }
  };

  override render() {
    const { session, more, coordinator } = this;
    const live = session !== undefined && session.state !== "ended";

    // The open chat is the coordinator's own, which the app can put on the home screen
    const pin =
      androidApp !== undefined &&
      coordinator !== undefined &&
      this.selected.value?.session === undefined;

    if (!live && !pin && more.length === 0) return nothing;

    const own = live
      ? this.items(
          session.id,
          session.title,
          session.state,
          session.role === "coordinator",
          pin,
          session.machine,
          this.moving.value,
        )
      : pin
        ? unstarted
        : [];

    // The sheet it opens as on a phone names the session, which the bar has no room to
    const heading = live
      ? session.role === "coordinator"
        ? (coordinator?.name ?? session.title)
        : capitalised(session.title)
      : pin
        ? coordinator.name
        : "More";

    return html`<gw-menu-button
        size="small"
        appearance="plain"
        labels="hide"
        icon=${phDotsThreeVertical}
        heading=${heading}
        label=${live ? "Session actions" : "More"}
        .items=${this.listed(more, own, heading)}
        @click=${this.onOpen}
        @select=${this.onSelect}
      ></gw-menu-button>
      <upkeep-archive-dialog ${ref(this.confirm)}></upkeep-archive-dialog>
      <upkeep-move-dialog ${ref(this.mover)}></upkeep-move-dialog>
      <upkeep-rename-dialog ${ref(this.renamer)}></upkeep-rename-dialog>
      <upkeep-focus-dialog ${ref(this.focuser)}></upkeep-focus-dialog>`;
  }
}

customElements.define("upkeep-session-menu", SessionMenu);
