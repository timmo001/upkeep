/**
 * What a permission prompt asks, `<upkeep-permission-details>`: the code it
 * would run, who asks and for which piece of work, the agent's last message
 * and its last steps. Facts only, as the worker read them, drawn the same on
 * the open card and on a closed one. The sentence is the caller's heading, and
 * no id in the context is ever shown.
 */
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import "@timmo001/groundwork-ui/define/gw-facts.ts";
import { cardReasonOf } from "@upkeep/api/held/asked-by";
import { codeSpans } from "@upkeep/api/held/code-spans";
import { chatQuery, remoteChat, remoteThread } from "@upkeep/api/held/links";
import type {
  AskedPart,
  AskedReason,
  PermissionContext,
} from "@upkeep/api/held/Schema";
import type { SessionId, WorkId } from "@upkeep/api/ids";
import { css, html, LitElement, nothing } from "lit";
import { isPlainClick } from "../shell/plain-click.ts";
import { followAddress } from "../shell/route.ts";

/** A link that leaves this page: the Inbox, or Upkeep at its own address. */
const outside = (href: string, text: string) =>
  html`<a href=${href} data-outside target="_blank" rel="noopener">${text}</a>`;

/** Text with its backticked parts as code, and nothing else read as markup. */
export const spans = (text: string) => {
  const made = [];
  let read = 0;

  for (const match of text.matchAll(codeSpans)) {
    const ticks = match[1]?.length ?? 0;

    made.push(
      text.slice(read, match.index),
      html`<code>${match[0].slice(ticks, -ticks).trim()}</code>`,
    );
    read = match.index + match[0].length;
  }

  made.push(text.slice(read));

  return made;
};

/** How many lines and characters a block may have before it is folded, as on the Inbox card. */
const limits = {
  command: [12, 600],
  script: [12, 1200],
  diff: [24, 1800],
} as const;

const wholeNames = new Map([
  ["bash", "Full command"],
  ["diff", "Full diff"],
  ["js", "Full call"],
]);

const labels = new Map([
  ["bash", "Command"],
  ["diff", "Diff"],
  ["js", "Call"],
]);

const counted = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

interface Block {
  readonly label: string;
  readonly folded: string;
  readonly description: string;
  readonly code: string;
  readonly language: string;
  readonly limit: keyof typeof limits;
  /** The line above the block while it's open. */
  readonly above?: string | undefined;
  /** Shown whole however long it is. */
  readonly open?: boolean;
}

export class PermissionDetails extends LitElement {
  static override readonly properties = {
    context: { attribute: false },
    work: { attribute: false },
    scriptOpen: { type: Boolean, attribute: "script-open" },
  };

  static override readonly styles = css`
    :host {
      display: block;
      min-width: 0;
      color: var(--gw-color-text-primary);
      font-size: var(--gw-font-size-s, 0.875rem);
      overflow-wrap: anywhere;
    }

    :host > * {
      margin-block: var(--gw-space-2, 0.5rem) 0;
    }

    p {
      margin: 0;
    }

    code {
      font-family: var(--gw-font-mono, monospace);
      font-size: 0.9em;
    }

    .detail,
    .label {
      color: var(--gw-color-text-secondary);
    }

    .label {
      font-size: var(--gw-font-size-xs, 0.75rem);
    }

    .asked-by {
      line-height: 1.55;
    }

    .asked-label,
    .asked-reason {
      color: var(--gw-color-text-secondary);
    }

    .asked-part {
      padding: 0.0625rem var(--gw-space-1, 0.25rem);
      border-radius: var(--gw-radius-control, 0.375rem);
      background: var(
        --gw-color-surface-lower,
        var(--gw-color-surface-default)
      );
      color: var(--gw-color-text-primary);
      box-decoration-break: clone;
      -webkit-box-decoration-break: clone;
      overflow-wrap: anywhere;
    }

    .asked-list {
      margin: var(--gw-space-1, 0.25rem) 0 0;
      padding-inline-start: var(--gw-space-4, 1rem);
    }

    .asked-text {
      white-space: pre-line;
    }

    gw-alert,
    gw-code,
    gw-expansion,
    gw-facts {
      display: block;
    }

    gw-code {
      display: flex;
    }

    /* A code view's own layers never cover the row stuck over it */
    gw-code,
    gw-expansion {
      isolation: isolate;
    }

    gw-expansion::part(summary) {
      padding-inline: var(--gw-space-3, 0.75rem);
    }

    gw-expansion::part(content) {
      padding: var(--gw-space-2, 0.5rem);
    }

    gw-facts {
      --gw-facts-label-width: 5rem;
    }

    gw-facts gw-button {
      margin-inline-start: var(--gw-space-1, 0.25rem);
    }

    ol {
      margin: 0;
      padding-inline-start: var(--gw-space-5, 1.5rem);
    }

    li + li {
      margin-block-start: var(--gw-space-1, 0.25rem);
    }

    /* As Groundwork's markdown colours a link, with room above and below for a finger */
    a {
      color: var(--gw-color-link);
      overflow-wrap: anywhere;
      padding-block: var(--gw-space-1, 0.25rem);
    }

    [data-near] {
      margin-block: var(--gw-space-1, 0.25rem) 0;
    }
  `;

  declare context: PermissionContext | undefined;
  /** The piece of work to open, when the server named one. */
  declare work: WorkId | undefined;

  /** The script is read before an answer for the rest of it, so it isn't folded. */
  declare scriptOpen: boolean | undefined;

  override willUpdate() {
    if (this.context !== undefined)
      void import("@timmo001/groundwork-ui/define/gw-code.ts");
  }

  private openWork(work: WorkId) {
    this.dispatchEvent(
      new CustomEvent("open-link", {
        detail: { label: "Open work", place: { kind: "work", work } },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private code(block: Block) {
    const lines = block.code.replace(/\n$/, "").split("\n").length;
    const [most, longest] = limits[block.limit];
    const long = lines > most || block.code.length > longest;
    const folded = long && block.open !== true;
    const diff = block.language === "diff";

    const view = html`<gw-code
      wrap
      ?diff=${diff}
      ?line-numbers=${!diff && lines > 1}
      label=${block.label}
      toolbar-label=${block.label}
      tools=${long ? "wrap find copy" : "wrap copy"}
      size="xs"
      data-code=${block.language}
      .content=${block.code.replace(/\n$/, "")}
    ></gw-code>`;

    // A folded block is named by its heading, so only an open one needs the line above
    if (folded)
      return html`<gw-expansion
        heading=${block.folded}
        description=${block.description}
        data-folded
        >${view}</gw-expansion
      >`;

    return block.above === undefined
      ? view
      : html`<p class="label">${block.above}</p>
          ${view}`;
  }

  private blocks(context: PermissionContext) {
    const lines = context.code.replace(/\n$/, "").split("\n").length;

    const whole = labels.get(context.language) ?? "All of it";

    const scripts = (context.scripts ?? []).map((script) =>
      this.code({
        above: script.label,
        label: script.label,
        folded: script.label,
        description: "",
        code: script.code,
        language: script.language,
        limit: "script",
        // A tool call's script is read before it's answered for
        open: this.scriptOpen === true,
      }),
    );

    const own = this.code({
      above: scripts.length === 0 ? undefined : whole,
      label: whole,
      folded: wholeNames.get(context.language) ?? "All of it",
      description: counted(lines, "line"),
      code: context.code,
      language: context.language,
      limit: context.language === "diff" ? "diff" : "command",
    });

    // A command's scripts are read before it; a script's call is what's asking
    return context.language === "bash"
      ? html`${scripts}${own}`
      : html`${own}${scripts}`;
  }

  private readonly follow = (event: MouseEvent) => {
    const link = event.currentTarget;

    if (!(link instanceof HTMLAnchorElement) || !isPlainClick(event)) return;

    event.preventDefault();
    followAddress(new URL(link.href));
  };

  /** A name linked to its chat here, then to the same chat from another device. */
  private chat(context: PermissionContext, name: string, session?: SessionId) {
    const { asker, upkeepUrl } = context;

    if (asker === undefined) return name;

    return html`<a
        href=${`./${chatQuery(asker.coordinator, session)}`}
        data-chat=${session === undefined ? "coordinator" : "agent"}
        @click=${this.follow}
        >${name}</a
      >${
        upkeepUrl === undefined
          ? nothing
          : html` ·
            ${outside(
              remoteChat(upkeepUrl, asker.coordinator, session),
              "remote",
            )}`
      }`;
  }

  /** A thread by name, linked when the Inbox has a full address. */
  private thread(context: PermissionContext, name: string, thread: string) {
    return context.inboxUrl === undefined
      ? name
      : outside(remoteThread(context.inboxUrl, thread), name);
  }

  private facts(context: PermissionContext) {
    const { work } = this;
    const { asker, coordinator, machine, workThread, nearThread } = context;

    return html`<gw-facts>
      <dt>Asked by</dt>
      <dd data-asked-by>
        ${this.chat(context, context.sessionTitle, asker?.session)}
        <div>
          ${
            coordinator === undefined
              ? machine
              : html`${this.chat(context, coordinator)}, ${machine}`
          }
        </div>
      </dd>
      ${
        context.workTitle === undefined && context.unsure === undefined
          ? nothing
          : html`<dt>Work</dt>
              <dd data-work>
                ${
                  context.workTitle !== undefined && workThread !== undefined
                    ? this.thread(context, context.workTitle, workThread)
                    : (context.workTitle ?? context.unsure)
                }
                ${
                  context.workTitle === undefined || work === undefined
                    ? nothing
                    : html`<gw-button
                        size="xs"
                        appearance="filled"
                        variant="neutral"
                        data-open="work"
                        @click=${() => this.openWork(work)}
                        >Open work</gw-button
                      >`
                }
                ${
                  nearThread === undefined
                    ? nothing
                    : html`<p data-near>
                        This work has no Inbox thread yet. The nearest is
                        ${this.thread(
                          context,
                          nearThread.title,
                          nearThread.thread,
                        )}.
                      </p>`
                }
              </dd>`
      }
      ${
        context.repo === undefined
          ? nothing
          : html`<dt>Repository</dt>
              <dd>${context.repo}</dd>`
      }
      ${
        context.workdir === undefined
          ? nothing
          : html`<dt>Folder</dt>
              <dd><code>${context.workdir}</code></dd>`
      }
      ${
        context.why === undefined
          ? nothing
          : html`<dt>Why</dt>
              <dd>${spans(context.why)}</dd>`
      }
    </gw-facts>`;
  }

  private askedPart(part: AskedPart) {
    const why = cardReasonOf(part);

    return html`<code class="asked-part">${part.part}</code>${
        why === undefined
          ? nothing
          : html`<span class="asked-reason">: ${spans(why)}</span>`
      }`;
  }

  private askedReason(askedBy: AskedReason | undefined) {
    if (askedBy === undefined) return nothing;

    const [only] = askedBy.parts;

    if (
      askedBy.parts.length === 1 &&
      only !== undefined &&
      askedBy.text === undefined
    )
      return html`<p class="asked-by" data-asked-reason>
        <span class="asked-label">Asked because of</span>
        ${this.askedPart(only)}
      </p>`;

    if (askedBy.parts.length === 0 && askedBy.text !== undefined)
      return html`<p class="asked-by" data-asked-reason>
        <span class="asked-label">Asked because of:</span>
        <span class="asked-text">${spans(askedBy.text)}</span>
      </p>`;

    return html`<div class="asked-by" data-asked-reason>
      <p class="label">Asked because of</p>
      <ul class="asked-list">
        ${askedBy.parts.map((part) => html`<li>${this.askedPart(part)}</li>`)}
        ${
          askedBy.text === undefined
            ? nothing
            : html`<li class="asked-text">${spans(askedBy.text)}</li>`
        }
      </ul>
    </div>`;
  }

  override render() {
    const { context } = this;

    if (context === undefined) return nothing;

    const recent = context.recent ?? [];

    return html`${
        context.detail === undefined
          ? nothing
          : html`<p class="detail" data-detail-line>
              ${spans(context.detail)}
            </p>`
      }
      ${
        context.hidden === true
          ? html`<gw-alert tone="info" data-hidden
              >A secret in this command is hidden.</gw-alert
            >`
          : nothing
      }
      ${
        context.truncated === undefined
          ? nothing
          : html`<gw-alert tone="warning" data-truncated
              >${context.truncated}</gw-alert
            >`
      }
      ${this.askedReason(context.askedBy)} ${this.blocks(context)}
      <!-- What the card puts right after the code, such as its answers -->
      <slot></slot>
      ${this.facts(context)}
      ${
        context.said === undefined
          ? nothing
          : html`<div data-said>
              <p class="label">Last said</p>
              <p>${spans(context.said)}</p>
            </div>`
      }
      ${
        recent.length === 0
          ? nothing
          : html`<gw-expansion
              heading="What just happened"
              description=${counted(recent.length, "step")}
              data-recent
              ><ol>
                ${recent.map((step) => html`<li>${spans(step)}</li>`)}
              </ol></gw-expansion
            >`
      }`;
  }
}

customElements.define("upkeep-permission-details", PermissionDetails);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-permission-details": PermissionDetails;
  }
}
