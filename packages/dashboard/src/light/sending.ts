/**
 * Just ask's messages on their way, through the chat's outbox under a key of
 * their own, one at a time in the order written. Kept apart from the element:
 * the dashboard's sheet makes a new element each time it opens, and what an
 * earlier one was sending has to show in it as on its way, not as failed.
 */
import type { Message } from "@upkeep/api/requests/Schema";
import type { Attached } from "../chat/attachments.ts";
import {
  enqueue,
  type Entry,
  mark,
  messageId,
  next,
  remove,
  retried,
  shareOutbox,
} from "../chat/outbox.ts";
import { uuid } from "../shell/uuid.ts";

const storageKey = "upkeep.light.outbox";

const scope = "light";

export const offline = "Couldn't send that. Check you're on the home network.";

/** How a send ended. `lost` when no answer came, so the server may have it. */
export type Outcome =
  | { readonly message: Message }
  | { readonly error: string; readonly lost: boolean };

export type Deliver = (
  text: string,
  files: ReadonlyArray<Attached>,
  hooks: {
    readonly progress: (sent: number) => void;
    readonly kept: (id: string, file: Attached) => void;
  },
) => Promise<Outcome>;

/**
 * Why an entry that's still held isn't drawn: the thread has a message with its
 * files, or what's likely its words, or it was on its way at a start from
 * scratch.
 */
type Hidden = "files" | "likely" | "cleared";

const revoke = (files: ReadonlyArray<Attached>) => {
  for (const file of files)
    if (file.preview !== undefined) URL.revokeObjectURL(file.preview);
};

export class Sending {
  private readonly kept = shareOutbox(storageKey, {
    left: (entries) => this.set([...entries, ...this.entries]),
    lost: (keys) => {
      for (const key of keys) this.release(key);

      this.set(this.entries.filter((each) => !keys.has(each.key)));
    },
  });
  private entries: ReadonlyArray<Entry> = this.kept.entries;
  /** Each entry's files, kept in memory only. */
  private readonly attached = new Map<string, ReadonlyArray<Attached>>();
  private readonly sent = new Map<string, number>();
  /**
   * The ids of the messages heard. Kept here, not read off an element's thread:
   * one just opened, or reconnected, lists a message still on its way.
   */
  private readonly known = new Set<string>();
  private readonly hidden = new Map<string, Hidden>();
  /** Files uploaded whose message isn't on the thread yet, by file id. */
  private readonly uploaded = new Map<
    string,
    { readonly key: string; readonly file: Attached }
  >();
  /** The pages showing this, told of each change, with the message of a send that arrived. */
  private readonly pages = new Set<(arrived?: Message) => void>();
  private draining: Promise<void> | undefined;

  get shown(): ReadonlyArray<Entry> {
    return this.entries.filter((each) => !this.hidden.has(each.key));
  }

  files(key: string) {
    return this.attached.get(key) ?? [];
  }

  progress(key: string) {
    return this.sent.get(key);
  }

  watch(page: (arrived?: Message) => void) {
    this.pages.add(page);

    return () => {
      this.pages.delete(page);
    };
  }

  add(text: string, files: ReadonlyArray<Attached>, deliver: Deliver) {
    const at = Date.now();
    const key = messageId(at, uuid());

    this.attached.set(key, files);
    this.set(enqueue(this.entries, { key, scope, text, at, users: [] }));

    return this.drain(deliver);
  }

  retry(key: string, deliver: Deliver) {
    this.set(retried(this.entries, key));

    return this.drain(deliver);
  }

  /** Takes a message out to be written again: its files' previews go with it. */
  take(key: string) {
    const entry = this.entries.find((each) => each.key === key);

    if (entry === undefined) return undefined;

    const files = this.files(key);

    this.attached.delete(key);
    this.set(remove(this.entries, key));

    return { text: entry.text, files };
  }

  cancel(key: string) {
    this.release(key);
    this.set(remove(this.entries, key));
  }

  /**
   * Start from scratch: what's waiting or failed among `keys` is dropped. One
   * on its way only leaves the screen, and comes back if it fails.
   */
  clear(keys: ReadonlyArray<string>) {
    let kept = this.entries;

    for (const each of this.entries) {
      if (!keys.includes(each.key)) continue;

      if (each.status === "sending") this.hidden.set(each.key, "cleared");
      else {
        this.release(each.key);
        kept = remove(kept, each.key);
      }
    }

    this.set(kept);
  }

  keys() {
    return this.entries.map((each) => each.key);
  }

  /** Lets go of everything, for a device signing out. */
  forget() {
    for (const each of this.entries) this.release(each.key);

    this.set([]);
  }

  /**
   * A message the thread has: an entry it's the copy of isn't drawn beside it.
   * Files say which entry that is for certain. Words alone can't, so one new on
   * the thread while words are on their way only hides them until the answer.
   * Returns the files of it this page holds.
   */
  heard(message: Message) {
    const added = !this.known.has(message.id);

    this.known.add(message.id);

    const own: Array<readonly [string, Attached]> = [];

    for (const { id } of message.files ?? []) {
      const uploaded = this.uploaded.get(id);

      if (uploaded === undefined) continue;

      this.uploaded.delete(id);
      own.push([id, uploaded.file]);

      const entry = this.entries.find((each) => each.key === uploaded.key);

      if (entry === undefined || this.hidden.get(entry.key) === "cleared")
        continue;

      // Its answer was lost, and here it is
      if (entry.status === "failed") this.cancel(entry.key);
      else {
        this.hidden.set(entry.key, "files");
        this.changed();
      }
    }

    if (added && message.from === "person" && message.files === undefined) {
      const entry = this.entries.find(
        (each) =>
          each.status === "sending" &&
          this.files(each.key).length === 0 &&
          !this.hidden.has(each.key),
      );

      if (entry !== undefined) {
        this.hidden.set(entry.key, "likely");
        this.changed();
      }
    }

    return own;
  }

  /** Sends what's queued until nothing is, whoever asked first. */
  private drain(deliver: Deliver): Promise<void> {
    this.draining ??= this.deliverQueued(deliver).finally(() => {
      this.draining = undefined;
    });

    return this.draining;
  }

  private async deliverQueued(deliver: Deliver) {
    for (
      let entry = next(this.entries, scope);
      entry !== undefined;
      entry = next(this.entries, scope)
    ) {
      const { key, text } = entry;
      const ids: Array<string> = [];

      this.set(mark(this.entries, key, "sending"));

      const outcome = await deliver(text, this.files(key), {
        progress: (sent) => {
          this.sent.set(key, sent);
          this.changed();
        },
        kept: (id, file) => {
          ids.push(id);
          this.uploaded.set(id, { key, file });
        },
      }).catch((): Outcome => ({ error: offline, lost: true }));

      const hidden = this.hidden.get(key);

      this.sent.delete(key);
      this.hidden.delete(key);

      // Signed out while it was on its way
      if (!this.entries.some((each) => each.key === key)) continue;

      if ("message" in outcome) {
        this.release(key);
        this.set(
          remove(this.entries, key),
          hidden === "cleared" ? undefined : outcome.message,
        );
      } else if (outcome.lost && hidden === "files") this.cancel(key);
      else {
        // Refused: the server forgot it, so no message will have these files
        if (!outcome.lost) for (const id of ids) this.uploaded.delete(id);

        this.set(mark(this.entries, key, "failed", outcome.error));
      }
    }
  }

  private release(key: string) {
    revoke(this.files(key));
    this.attached.delete(key);
  }

  private set(entries: ReadonlyArray<Entry>, arrived?: Message) {
    this.entries = entries;
    this.kept.write(entries);
    this.changed(arrived);
  }

  private changed(arrived?: Message) {
    for (const page of this.pages) page(arrived);
  }
}
