/**
 * `upkeep-capture`: fast capture form rendered inside a `gw-sheet` over the
 * one-page dashboard. Accepts a note, idea, URL or attachment (from typing,
 * URL query params, or the PWA Web Share Target), an optional tracked
 * repository (defaulting to Automatic), persists drafts in localStorage, and
 * creates a coordinator task handed straight to the general agent.
 */
import { ContextConsumer } from "@lit/context";
import type { OptionItem } from "@timmo001/groundwork-ui/gw-option-list.ts";
import { GwSelect } from "@timmo001/groundwork-ui/gw-select.ts";
import type { Api, Domain } from "@upkeep/api";
import { Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import { AtomController, registry } from "./AtomController.ts";
import {
  appendCaptureText,
  maxCaptureLength,
  restoreCaptureRepo,
  type CapturePrefill,
} from "./capture.ts";
import { reposContext } from "./contexts.ts";
import {
  phFolder,
  phNotePencil,
  phPaperclip,
  phRocketLaunch,
  phX,
} from "./icons.ts";
import { icon, readFileAsDataUrl, shared } from "./ui.ts";
import { captureTask } from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-select.ts";

const draftStorageKey = "upkeep.capture.draft";
const repoStorageKey = "upkeep.capture.repo";

interface DraftAttachment {
  readonly id: number;
  readonly name: string;
  readonly uri: string;
}

const repoOptionsCache = new WeakMap<
  ReadonlyArray<Domain.TrackedRepo>,
  ReadonlyArray<OptionItem>
>();

const memoRepoOptions = (
  tracked: ReadonlyArray<Domain.TrackedRepo>,
): ReadonlyArray<OptionItem> => {
  const cached = repoOptionsCache.get(tracked);

  if (cached !== undefined) return cached;

  const built: ReadonlyArray<OptionItem> = [
    {
      value: "",
      label: "Automatic",
      description: "Infer from context",
      icon: phNotePencil,
    },
    ...tracked.map((entry): OptionItem => {
      const label = entry.name ?? entry.title ?? entry.repo;

      return {
        value: entry.repo,
        label,
        ...(label !== entry.repo && { description: entry.repo }),
        keywords: [entry.repo],
        icon: phFolder,
      };
    }),
  ];

  repoOptionsCache.set(tracked, built);

  return built;
};

const readStorage = (key: string): string => {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
};

const writeStorage = (key: string, value: string): void => {
  try {
    if (value === "") localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or private-mode errors
  }
};

export class UpkeepCapture extends LitElement {
  static override styles = [
    shared,
    css`
      :host {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-3);
        min-block-size: 0;
      }

      .field {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-1);
      }

      .field-head {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: var(--gw-space-2);
      }

      label {
        font-size: var(--gw-font-size-xs);
        font-weight: var(--gw-font-weight-strong);
        color: var(--gw-color-text-secondary);
      }

      .counter {
        font-size: var(--gw-font-size-xs);
        font-family: var(--gw-font-mono);
        color: var(--gw-color-text-secondary);
      }

      .counter.near {
        color: var(--gw-color-warning-text);
      }

      textarea {
        inline-size: 100%;
        min-block-size: 11rem;
        max-block-size: 46dvh;
        resize: vertical;
        padding: var(--gw-space-3);
        border: var(--gw-border-width) solid var(--gw-color-border-normal);
        border-radius: var(--gw-radius-panel);
        background: var(--gw-color-surface-default);
        color: var(--gw-color-text-primary);
        font: inherit;
        font-size: var(--gw-font-size-s);
        line-height: 1.5;
        box-sizing: border-box;
      }

      textarea:focus-visible {
        outline: 2px solid var(--gw-color-focus);
        outline-offset: 1px;
        border-color: var(--gw-color-border-strong);
      }

      textarea.dragging {
        border-color: var(--gw-color-focus);
        background: var(--gw-color-surface-raised);
      }

      .attachments {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-1);
      }

      .file-pill {
        display: inline-flex;
        align-items: center;
        gap: var(--gw-space-1);
        max-inline-size: 100%;
        padding: var(--gw-space-1) var(--gw-space-2);
        border: var(--gw-border-width) solid var(--gw-color-border-quiet);
        border-radius: var(--gw-radius-pill);
        background: var(--gw-color-surface-raised);
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-primary);
      }

      .file-name {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        max-inline-size: 16rem;
      }

      .file-remove {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        inline-size: 1.25rem;
        block-size: 1.25rem;
        padding: 0;
        border: none;
        border-radius: 50%;
        background: transparent;
        color: var(--gw-color-text-secondary);
        cursor: pointer;
      }

      .file-remove:hover {
        background: var(--gw-color-surface-hover);
        color: var(--gw-color-text-strong);
      }

      .actions {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--gw-space-2);
        flex-wrap: wrap;
      }

      .actions-start,
      .actions-end {
        display: inline-flex;
        align-items: center;
        gap: var(--gw-space-2);
      }

      .hint {
        margin: 0;
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
      }

      input[type="file"] {
        display: none;
      }
    `,
  ];

  readonly #reposCtx = new ContextConsumer(this, {
    context: reposContext,
    subscribe: true,
  });

  readonly #capturing = new AtomController(this, () => captureTask, undefined, {
    digest: false,
  });

  #text = readStorage(draftStorageKey);

  #titleHint = "";

  #repo = readStorage(repoStorageKey);

  #repoRestored = false;

  #files: ReadonlyArray<DraftAttachment> = [];

  #nextFileId = 1;

  #dragging = false;

  #awaitingCapture = false;

  #localError: string | null = null;

  #textarea: HTMLTextAreaElement | undefined;

  #fileInput: HTMLInputElement | undefined;

  /**
   * Prepare the capture form when the sheet opens: merge any incoming prefill
   * without overwriting an existing draft, apply an explicit repo prefill if
   * given, and focus the note field.
   */
  prepare(prefill?: CapturePrefill): void {
    this.#localError = null;

    if (prefill !== undefined) {
      if (prefill.text !== "") {
        this.#setText(appendCaptureText(this.#text, prefill.text));
      }

      if (prefill.title !== "") {
        this.#titleHint = prefill.title;
      }

      if (prefill.repo !== "") {
        this.#repo = prefill.repo;
        this.#repoRestored = true;
      }
    }

    this.requestUpdate();
    void this.updateComplete.then(() => {
      const area = this.#textarea;

      if (area !== undefined) {
        area.focus();
        const end = area.value.length;

        area.setSelectionRange(end, end);
      }
    });
  }

  #setText(value: string): void {
    this.#text = value.slice(0, maxCaptureLength);
    writeStorage(draftStorageKey, this.#text);
  }

  #setRepo(value: string): void {
    this.#repo = value;
    this.#repoRestored = true;
    writeStorage(repoStorageKey, value);
  }

  #clear(): void {
    this.#setText("");
    this.#titleHint = "";
    this.#files = [];
    this.#localError = null;
    this.requestUpdate();
    this.#textarea?.focus();
  }

  async #addFiles(list: FileList | ReadonlyArray<File>): Promise<void> {
    const incoming = Array.from(list);

    if (incoming.length === 0) return;

    this.#localError = null;

    const added: Array<DraftAttachment> = [];

    for (const file of incoming) {
      try {
        const uri = await readFileAsDataUrl(file);

        added.push({
          id: this.#nextFileId++,
          name: file.name !== "" ? file.name : "attachment",
          uri,
        });
      } catch (error) {
        this.#localError =
          error instanceof Error ? error.message : "Couldn't read attachment";
      }
    }

    if (added.length > 0) {
      this.#files = [...this.#files, ...added];
    }

    this.requestUpdate();
  }

  #removeFile(id: number): void {
    this.#files = this.#files.filter((item) => item.id !== id);
    this.requestUpdate();
  }

  #submit(): void {
    const sending =
      this.#awaitingCapture && AsyncResult.isWaiting(this.#capturing.value);

    if (sending) return;

    const text = this.#text.trim();

    if (text === "" && this.#files.length === 0) return;

    this.#localError = null;
    this.#awaitingCapture = true;

    const repo = this.#repo.trim();
    const title = this.#titleHint.trim();

    const files: ReadonlyArray<Api.ChatAttachmentInput> = this.#files.map(
      (item) => ({ uri: item.uri, name: item.name }),
    );

    registry.set(captureTask, {
      text: this.#text,
      ...(repo !== "" && { repo }),
      ...(title !== "" && { title }),
      ...(files.length > 0 && { files }),
    });
    this.requestUpdate();
  }

  override willUpdate(): void {
    const tracked = this.#reposCtx.value ?? [];

    if (!this.#repoRestored && tracked.length > 0) {
      this.#repoRestored = true;

      const valid = restoreCaptureRepo(
        this.#repo,
        tracked.map((entry) => entry.repo),
      );

      if (valid !== this.#repo) {
        this.#repo = valid;
        writeStorage(repoStorageKey, valid);
      }
    }

    if (
      this.#awaitingCapture &&
      !AsyncResult.isWaiting(this.#capturing.value)
    ) {
      if (AsyncResult.isSuccess(this.#capturing.value)) {
        const captured = this.#capturing.value.value;

        this.#awaitingCapture = false;
        this.#setText("");
        this.#titleHint = "";
        this.#files = [];
        this.#localError = null;

        this.dispatchEvent(
          new CustomEvent("task-captured", {
            detail: {
              taskId: captured.task.id,
              sessionId: captured.sessionId,
            },
            bubbles: true,
            composed: true,
          }),
        );
      } else if (AsyncResult.isFailure(this.#capturing.value)) {
        this.#awaitingCapture = false;
      }
    }
  }

  override render() {
    const tracked = this.#reposCtx.value ?? [];
    const repoOptions = memoRepoOptions(tracked);

    const sending =
      this.#awaitingCapture && AsyncResult.isWaiting(this.#capturing.value);

    const canSubmit =
      !sending && (this.#text.trim() !== "" || this.#files.length > 0);

    const hasDraft = this.#text !== "" || this.#files.length > 0;

    const apiError = AsyncResult.isFailure(this.#capturing.value)
      ? `${Option.match(AsyncResult.error(this.#capturing.value), {
          onNone: () => "Couldn't save capture.",
          onSome: (err) => err.message,
        })} Your text is still here.`
      : null;

    const errorMessage = this.#localError ?? apiError;

    const remaining = maxCaptureLength - this.#text.length;

    return html`
      ${
        errorMessage === null
          ? nothing
          : html`<gw-alert tone="danger">${errorMessage}</gw-alert>`
      }

      <div class="field">
        <div class="field-head">
          <label for="capture-note">Note</label>
          ${
            this.#text.length >= 10_000
              ? html`<span class="counter ${remaining <= 500 ? "near" : ""}"
                  >${this.#text.length.toLocaleString()} /
                  ${maxCaptureLength.toLocaleString()}</span
                >`
              : nothing
          }
        </div>
        <textarea
          id="capture-note"
          aria-label="Note"
          class=${this.#dragging ? "dragging" : ""}
          placeholder="What should be investigated, remembered or done?"
          maxlength=${maxCaptureLength}
          .value=${this.#text}
          ?disabled=${sending}
          ${ref((element) => {
            this.#textarea =
              element instanceof HTMLTextAreaElement ? element : undefined;
          })}
          @input=${(event: Event) => {
            if (event.target instanceof HTMLTextAreaElement) {
              this.#setText(event.target.value);
              this.requestUpdate();
            }
          }}
          @keydown=${(event: KeyboardEvent) => {
            if (
              event.key === "Enter" &&
              (event.ctrlKey || event.metaKey) &&
              !event.isComposing
            ) {
              event.preventDefault();
              this.#submit();
            }
          }}
          @paste=${(event: ClipboardEvent) => {
            const files = event.clipboardData?.files;

            if (files !== undefined && files.length > 0) {
              void this.#addFiles(files);
            }
          }}
          @dragover=${(event: DragEvent) => {
            event.preventDefault();

            if (!this.#dragging) {
              this.#dragging = true;
              this.requestUpdate();
            }
          }}
          @dragleave=${() => {
            if (this.#dragging) {
              this.#dragging = false;
              this.requestUpdate();
            }
          }}
          @drop=${(event: DragEvent) => {
            event.preventDefault();
            this.#dragging = false;
            const files = event.dataTransfer?.files;

            if (files !== undefined && files.length > 0) {
              void this.#addFiles(files);
            } else {
              this.requestUpdate();
            }
          }}
        ></textarea>
      </div>

      ${
        this.#files.length === 0
          ? nothing
          : html`<div class="attachments" aria-label="Attachments">
              ${this.#files.map(
                (item) =>
                  html`<span class="file-pill">
                    <span class="file-name" title=${item.name}
                      >${item.name}</span
                    >
                    <button
                      type="button"
                      class="file-remove"
                      aria-label="Remove ${item.name}"
                      @click=${() => this.#removeFile(item.id)}
                    >
                      ${icon(phX)}
                    </button>
                  </span>`,
              )}
            </div>`
      }

      <div class="field">
        <gw-select
          id="capture-repo"
          label="Repository"
          searchable
          .options=${repoOptions}
          .value=${this.#repo}
          ?disabled=${sending}
          @change=${(event: Event) => {
            if (event.target instanceof GwSelect) {
              this.#setRepo(event.target.value);
              this.requestUpdate();
            }
          }}
        ></gw-select>
      </div>

      <input
        type="file"
        multiple
        ${ref((element) => {
          this.#fileInput =
            element instanceof HTMLInputElement ? element : undefined;
        })}
        @change=${(event: Event) => {
          if (
            event.target instanceof HTMLInputElement &&
            event.target.files !== null
          ) {
            void this.#addFiles(event.target.files);
            event.target.value = "";
          }
        }}
      />

      <div class="actions">
        <div class="actions-start">
          <gw-button
            size="small"
            appearance="plain"
            variant="neutral"
            icon=${phPaperclip}
            ?disabled=${sending}
            @click=${() => this.#fileInput?.click()}
            >Attach</gw-button
          >
          ${
            hasDraft
              ? html`<gw-button
                  size="small"
                  appearance="plain"
                  variant="neutral"
                  ?disabled=${sending}
                  @click=${() => this.#clear()}
                  >Clear</gw-button
                >`
              : nothing
          }
        </div>
        <div class="actions-end">
          <gw-button
            variant="primary"
            icon=${phRocketLaunch}
            ?loading=${sending}
            ?disabled=${!canSubmit}
            @click=${() => this.#submit()}
            >Capture</gw-button
          >
        </div>
      </div>

      <p class="hint">
        Creates a coordinator task and hands it to the general agent to triage
        and research. Press Ctrl+Enter to submit.
      </p>
    `;
  }
}

customElements.define("upkeep-capture", UpkeepCapture);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-capture": UpkeepCapture;
  }
}
