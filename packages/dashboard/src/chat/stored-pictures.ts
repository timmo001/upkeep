/**
 * The stored pictures a page has fetched, by file id, each at an object URL,
 * and those that didn't come. A refusal is final; a server error or a lost
 * connection is asked for again, after a wait that doubles. The page draws from
 * `address`, and is told to draw again when an answer changes.
 */
import { Refused } from "../shell/plain-http.ts";

const firstWait = 2_000;
const longestWait = 60_000;

export class StoredPictures {
  private readonly urls = new Map<string, string>();
  /** Not to be asked for yet: on its way, waiting out a failure, or refused. */
  private readonly held = new Set<string>();
  /** How often each that didn't come has been tried. */
  private readonly missed = new Map<string, number>();
  private readonly waits = new Map<string, ReturnType<typeof setTimeout>>();
  /** Counts the times all were thrown away, so one still on its way is too. */
  private cleared = 0;
  private readonly changed: () => void;

  constructor(changed: () => void) {
    this.changed = changed;
  }

  /** A picture's address, "" while it's on its way, or none when it didn't come. */
  address(id: string, fetch: (() => Promise<Blob>) | undefined) {
    const url = this.urls.get(id);

    if (url !== undefined) return url;

    if (fetch !== undefined && !this.held.has(id)) void this.ask(id, fetch);

    return this.missed.has(id) ? undefined : "";
  }

  /** Asks again for one that didn't come, at once, and settles when answered. */
  retry(id: string, fetch: () => Promise<Blob>) {
    clearTimeout(this.waits.get(id));
    this.waits.delete(id);

    return this.ask(id, fetch);
  }

  /** Holds a picture's object URL; a second one for the same file is let go. */
  keep(id: string, url: string) {
    if (this.urls.has(id)) {
      URL.revokeObjectURL(url);

      return;
    }

    this.forget(id);
    this.urls.set(id, url);
    this.changed();
  }

  /** Lets go of every picture but these. */
  retain(ids: ReadonlySet<string>) {
    for (const [id, url] of this.urls) {
      if (ids.has(id)) continue;

      URL.revokeObjectURL(url);
      this.urls.delete(id);
      this.forget(id);
    }

    for (const id of this.missed.keys()) if (!ids.has(id)) this.forget(id);
  }

  clear() {
    for (const url of this.urls.values()) URL.revokeObjectURL(url);

    for (const wait of this.waits.values()) clearTimeout(wait);

    this.urls.clear();
    this.held.clear();
    this.missed.clear();
    this.waits.clear();
    this.cleared += 1;
  }

  private forget(id: string) {
    clearTimeout(this.waits.get(id));
    this.waits.delete(id);
    this.missed.delete(id);
    this.held.delete(id);
  }

  private ask(id: string, fetch: () => Promise<Blob>) {
    const cleared = this.cleared;

    this.held.add(id);

    return fetch().then(
      (contents) => {
        if (cleared === this.cleared)
          this.keep(id, URL.createObjectURL(contents));
      },
      (error) => {
        if (cleared !== this.cleared || this.urls.has(id)) return;

        const tries = this.missed.get(id) ?? 0;

        this.missed.set(id, tries + 1);

        if (!(
          error instanceof Refused &&
          error.status >= 400 &&
          error.status < 500
        ))
          this.waits.set(
            id,
            setTimeout(
              () => {
                this.held.delete(id);
                this.changed();
              },
              Math.min(firstWait * 2 ** tries, longestWait),
            ),
          );

        // Only the first failure changes what's drawn
        if (tries === 0) this.changed();
      },
    );
  }
}
