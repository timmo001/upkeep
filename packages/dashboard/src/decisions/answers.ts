/**
 * Answering a held item, once, for everything that draws one: the Needs-you
 * column, the Decisions sheet and the permission prompts pinned over the
 * chat. It makes the `held.answer` call as the dashboard, says what came of it
 * in a toast once the item leaves (never a row in the list, so nothing
 * shifts) or keeps why it failed on the item, and has the item leave its list
 * with motion. The first answer stands wherever it came from:
 * answering one that was already answered says so and takes it away too.
 *
 * It also holds the Send to Inbox panel of each item, the text a free-text
 * answer is being typed, and which items are mid-call (their buttons show
 * `loading`), as state of the element that made it.
 */
import {
  type Answer,
  type Held,
  type InboxPayload,
  type PermissionScope,
  isLasting,
  recordedLine,
} from "@upkeep/api/held/Schema";
import * as HeldService from "@upkeep/api/held/Service";
import type { HeldId } from "@upkeep/api/ids";
import * as Inbox from "@upkeep/api/inbox/Service";
import { unauthorized } from "@upkeep/api/remote";
import { toast } from "@timmo001/groundwork-ui/gw-toast.ts";
import { Effect, Match, Option, Predicate } from "effect";
import type { ReactiveControllerHost } from "lit";
import type { Services } from "../search/sheet.ts";
import { plainLabel } from "./view.ts";

/** The Send to Inbox panel of one item. */
export type Sending =
  | { readonly step: "loading" }
  | { readonly step: "ready"; readonly payload: InboxPayload }
  | { readonly step: "sending"; readonly payload: InboxPayload }
  | { readonly step: "failed"; readonly message: string };

export interface Given {
  readonly choice?: string;
  readonly text?: string;
  readonly scope?: PermissionScope;
  /** Takes the item back (`held.withdraw`) instead of answering it. */
  readonly dismiss?: true;
}

const sources: Readonly<Record<Answer["from"], string>> = {
  dashboard: "the dashboard",
  inbox: "the Inbox",
  session: "a session",
  cli: "the CLI",
  opencode: "OpenCode",
};

/** What a host gives the controller: a way to run a call, and to take a row out of its list. */
export interface AnswerHost extends ReactiveControllerHost {
  run(effect: Effect.Effect<unknown, unknown, Services>): void;
  /** Fades the item's row out and closes the gap it leaves, running `remove` as it goes. */
  depart(id: HeldId, remove: () => void | Promise<void>): Promise<void>;
  /** Whether the item's answers are on screen; taken to be when a host doesn't say. */
  showing?(item: Held): boolean;
}

/** Says what came of answering, in the one toast answers share. */
const said = (message: string, tone: "success" | "warning" | "danger") =>
  toast(message, { tone, key: "decision" });

const labelOf = (item: Held, choice: string | undefined) =>
  item.choices.find((found) => found.id === choice)?.label ?? choice;

export class HeldAnswers {
  busy: ReadonlySet<HeldId> = new Set();
  /** The items answered here, whatever the feed has said yet. */
  gone: ReadonlySet<HeldId> = new Set();
  sending: ReadonlyMap<HeldId, Sending> = new Map();
  drafts: ReadonlyMap<HeldId, string> = new Map();
  sent: ReadonlyMap<HeldId, NonNullable<Held["sent"]>> = new Map();
  /** Why an item still in its list couldn't be answered, to show on it. */
  failures: ReadonlyMap<HeldId, string> = new Map();

  constructor(private readonly host: AnswerHost) {}

  /** Whether a typed answer or note hasn't gone: not one for an item since answered. */
  get holdsText() {
    return [...this.drafts].some(
      ([id, text]) =>
        text.trim() !== "" && !this.gone.has(id) && !this.sent.has(id),
    );
  }

  private change(next: Partial<HeldAnswers>) {
    Object.assign(this, next);
    this.host.requestUpdate();
  }

  /** Keeps why on the item, and says it too when the item's controls aren't on screen. */
  private refuse(item: Held, why: string) {
    this.change({ failures: new Map(this.failures).set(item.id, why) });

    if (this.host.showing?.(item) === false)
      said(`${item.title}: ${why}`, "danger");
  }

  private last: ReadonlyArray<Held> = [];

  /**
   * The feed's items without what was answered here, and with what is being
   * answered here kept until its row has left: the server's change often
   * reaches the page before its answer does, and the row would vanish with
   * no motion.
   */
  shown(items: ReadonlyArray<Held>): ReadonlyArray<Held> {
    const live = items.filter((item) => !this.gone.has(item.id));

    const kept = this.last.flatMap((item, at) =>
      this.busy.has(item.id) &&
      !this.gone.has(item.id) &&
      !live.some((found) => found.id === item.id)
        ? [{ item, at }]
        : [],
    );

    const out = [...live];

    for (const { item, at } of kept)
      out.splice(Math.min(at, out.length), 0, item);

    this.last = out;

    return out;
  }

  private flag(id: HeldId, on: boolean) {
    const next = new Set(this.busy);

    // A new press takes the last one's failure away
    if (on) {
      next.add(id);
      this.failures = new Map(
        [...this.failures].filter(([failed]) => failed !== id),
      );
    } else next.delete(id);

    this.change({ busy: next });
  }

  /** Takes the item out of the list it was answered in. */
  private close(id: HeldId) {
    return this.host.depart(id, () =>
      this.change({ gone: new Set(this.gone).add(id) }),
    );
  }

  draft(id: HeldId, text: string) {
    this.change({ drafts: new Map(this.drafts).set(id, text) });
  }

  answer(item: Held, given: Given) {
    if (this.busy.has(item.id)) return;

    if (given.dismiss === true) return this.dismiss(item);

    this.flag(item.id, true);

    const settled = (text: string) => said(`${item.title}: ${text}`, "warning");

    this.host.run(
      Effect.flatMap(HeldService.Service, (held) =>
        held.answer({ held: item.id, from: "dashboard", ...given }),
      ).pipe(
        Effect.matchEffect({
          onSuccess: () => {
            const label = labelOf(item, given.choice);

            said(
              isLasting(given.choice) && label !== undefined
                ? `Saved: ${plainLabel(label)}. ${item.title}`
                : `${plainLabel(label ?? given.text ?? "Answered")}: ${item.title}`,
              "success",
            );

            return Effect.promise(() => this.close(item.id));
          },
          onFailure: (error) =>
            Match.value(error).pipe(
              Match.tagsExhaustive({
                AlreadyAnswered: (standing) => {
                  const chosen =
                    labelOf(
                      item,
                      standing.answer.picked ?? standing.answer.choice,
                    ) ??
                    standing.answer.text ??
                    "an answer";

                  const recorded = recordedLine(standing.answer);

                  settled(
                    `already ${recorded === undefined ? `answered from ${sources[standing.answer.from]}` : `${recorded.charAt(0).toLowerCase()}${recorded.slice(1)}`}: ${chosen}`,
                  );

                  return Effect.promise(() => this.close(item.id));
                },
                HeldClosed: (closed) => {
                  settled(`no longer open (${closed.state})`);

                  return Effect.promise(() => this.close(item.id));
                },
                HeldNotFound: () => {
                  settled("the server no longer has this item");

                  return Effect.promise(() => this.close(item.id));
                },
                InvalidAnswer: (invalid) =>
                  Effect.sync(() => this.refuse(item, invalid.message)),
              }),
            ),
        }),
        Effect.catchCause((cause) =>
          Effect.sync(() =>
            this.refuse(
              item,
              // A sign-in that may not answer this one: say why, not that the
              // server is away
              Option.match(unauthorized(cause), {
                onNone: () => "The server didn't answer. Try again.",
                onSome: (refused) => refused.message,
              }),
            ),
          ),
        ),
        Effect.ensuring(Effect.sync(() => this.flag(item.id, false))),
      ),
    );
  }

  /** Takes an item with nothing to choose back, so the Log says he dismissed it; it is no answer. */
  private dismiss(item: Held) {
    this.flag(item.id, true);

    this.host.run(
      Effect.flatMap(HeldService.Service, (held) =>
        held.withdraw({ held: item.id, by: "him" }),
      ).pipe(
        Effect.matchEffect({
          onSuccess: () => {
            said(`Dismissed: ${item.title}`, "success");

            return Effect.promise(() => this.close(item.id));
          },
          onFailure: (error) =>
            Predicate.isTagged(error, "HeldNotFound")
              ? Effect.promise(() => this.close(item.id))
              : Effect.sync(() => this.refuse(item, "Couldn't be dismissed")),
        }),
        Effect.catchCause(() =>
          Effect.sync(() =>
            this.refuse(item, "The server didn't answer. Try again."),
          ),
        ),
        Effect.ensuring(Effect.sync(() => this.flag(item.id, false))),
      ),
    );
  }

  private setSending(id: HeldId, state: Sending | undefined) {
    const next = new Map(this.sending);

    if (state === undefined) next.delete(id);
    else next.set(id, state);

    this.change({ sending: next });
  }

  cancelSending(id: HeldId) {
    this.setSending(id, undefined);
  }

  /** Shows the message Send to Inbox would send, made by the server without an agent. */
  preview(item: Held) {
    this.setSending(item.id, { step: "loading" });
    this.host.run(
      Effect.flatMap(HeldService.Service, (held) =>
        held.inboxPayload({ held: item.id }),
      ).pipe(
        Effect.match({
          onSuccess: (payload) =>
            this.setSending(item.id, { step: "ready", payload }),
          onFailure: () =>
            this.setSending(item.id, {
              step: "failed",
              message: "This item is gone.",
            }),
        }),
        Effect.catchCause(() =>
          Effect.sync(() =>
            this.setSending(item.id, {
              step: "failed",
              message: "The server didn't answer.",
            }),
          ),
        ),
      ),
    );
  }

  /** Sends the previewed message, only now that he pressed Send. */
  send(item: Held, payload: InboxPayload) {
    this.setSending(item.id, { step: "sending", payload });
    this.host.run(
      Effect.flatMap(Inbox.Service, (inbox) =>
        inbox.sendHeld({ held: item.id }),
      ).pipe(
        Effect.match({
          onSuccess: (sent) => {
            this.setSending(item.id, undefined);
            this.change({ sent: new Map(this.sent).set(item.id, sent) });
          },
          onFailure: (error) =>
            this.setSending(item.id, {
              step: "failed",
              message: Predicate.isTagged(error, "InboxUnreachable")
                ? `The Inbox isn't reachable: ${error.message}`
                : "This item is gone.",
            }),
        }),
        Effect.catchCause(() =>
          Effect.sync(() =>
            this.setSending(item.id, {
              step: "failed",
              message: "The server didn't answer.",
            }),
          ),
        ),
      ),
    );
  }
}
