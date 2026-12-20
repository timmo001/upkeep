/**
 * The chat header's ⋮: the open session's menu, the same items as its row in
 * the left column except Open, since it's open. Stop acts on any session in a
 * turn; Archive on an agent goes at once and moves the chat to its
 * coordinator, and on a coordinator's own session asks first; Select all like
 * this goes to the left column, which enters selection with the sessions of
 * that title ticked.
 */
import "@timmo001/groundwork-ui/define/gw-menu-button.ts";
import { ContextConsumer } from "@lit/context";
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import type { Session } from "@upkeep/api/sessions/Schema";
import { html, LitElement, nothing } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { phDotsThreeVertical } from "../icons.ts";
import * as Actions from "../sessions/actions.ts";
import "../sessions/confirm.ts";
import type { ArchiveDialog } from "../sessions/confirm.ts";
import { menuItems, resumeCommand, rowActionOf } from "../sessions/menu.ts";
import { capitalised } from "../sessions/title.ts";
import { memoised } from "../live/support.ts";
import {
  remoteContext,
  selectedContext,
  SelectLike,
} from "../shell/contexts.ts";

export class SessionMenu extends LitElement {
  static override readonly properties = {
    session: { attribute: false },
    coordinator: { attribute: false },
  };

  /** The session the chat shows. */
  declare session: Session | undefined;

  /** The coordinator whose chat is open, which an archived agent's chat goes back to. */
  declare coordinator: Coordinator | undefined;

  private readonly remote = new ContextConsumer(this, {
    context: remoteContext,
    subscribe: true,
  });

  private readonly selected = new ContextConsumer(this, {
    context: selectedContext,
    subscribe: true,
  });

  private readonly confirm = createRef<ArchiveDialog>();

  private readonly items = memoised(
    (session: Session["id"], title: string, state: string, own: boolean) =>
      menuItems(session, { title, state, coordinator: own }).filter(
        (item) => item.value !== "open",
      ),
  );

  constructor() {
    super();
    this.session = undefined;
    this.coordinator = undefined;
  }

  private readonly onSelect = (event: CustomEvent<{ value: string }>) => {
    const action = rowActionOf(event.detail.value);
    const { session, coordinator } = this;
    const remote = this.remote.value;
    const selected = this.selected.value;

    if (action === undefined || session === undefined || remote === undefined)
      return;

    const own = session.role === "coordinator";

    const name = own
      ? (coordinator?.name ?? session.title)
      : capitalised(session.title);

    switch (action) {
      case "open":
        return;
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
    const session = this.session;

    if (session === undefined || session.state === "ended") return nothing;

    return html`<gw-menu-button
        size="small"
        appearance="plain"
        labels="hide"
        icon=${phDotsThreeVertical}
        heading="Session actions"
        label="Session actions"
        .items=${this.items(
          session.id,
          session.title,
          session.state,
          session.role === "coordinator",
        )}
        @select=${this.onSelect}
      ></gw-menu-button>
      <upkeep-archive-dialog ${ref(this.confirm)}></upkeep-archive-dialog>`;
  }
}

customElements.define("upkeep-session-menu", SessionMenu);
