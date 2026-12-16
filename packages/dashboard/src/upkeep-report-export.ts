/**
 * `upkeep-report-export`: the Export HTML and Export Markdown buttons of a
 * report entry. It takes only the report's and the entry's IDs, so it
 * re-renders when the viewed entry changes and for nothing else, and it
 * doesn't subscribe to the report's atoms. An entry never changes once saved,
 * so each export is fetched once per session and saved from memory after.
 */
import { css, html, LitElement, nothing } from "lit";
import { registry } from "./AtomController.ts";
import { phDownloadSimple } from "./icons.ts";
import { apiUrl, token } from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";

type ExportFormat = "html" | "markdown";

interface ExportFile {
  readonly name: string;
  readonly blob: Blob;
}

const exports = new Map<string, Promise<ExportFile>>();

/** Forget what was fetched, as when a report's title changes the page. */
export const forgetReportExports = () => exports.clear();

const fetchExport = async (
  id: string,
  entry: string,
  format: ExportFormat,
): Promise<ExportFile> => {
  const response = await fetch(
    apiUrl(
      `api/reports/${encodeURIComponent(id)}/export/${format}?entry=${encodeURIComponent(entry)}`,
    ),
    { headers: { authorization: `Bearer ${registry.get(token)}` } },
  );

  if (!response.ok) throw new Error(`The export failed (${response.status})`);

  return {
    name:
      /filename="([^"]+)"/.exec(
        response.headers.get("content-disposition") ?? "",
      )?.[1] ?? `${id}.${format === "html" ? "html" : "md"}`,
    blob: await response.blob(),
  };
};

/** The export of an entry, fetched the first time it's asked for. */
const exportOf = (id: string, entry: string, format: ExportFormat) => {
  const key = `${id}\0${entry}\0${format}`;
  const kept = exports.get(key);

  if (kept !== undefined) return kept;

  const pending = fetchExport(id, entry, format);

  exports.set(key, pending);

  // A failure isn't kept, so asking again tries again
  pending.catch(() => exports.delete(key));

  return pending;
};

const save = (file: ExportFile) => {
  const link = document.createElement("a");
  const url = URL.createObjectURL(file.blob);

  link.href = url;
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

export class UpkeepReportExport extends LitElement {
  static override properties = {
    reportId: { type: String, attribute: "report-id" },
    entryId: { type: String, attribute: "entry-id" },
  };

  static override styles = css`
    :host {
      display: inline-flex;
      gap: var(--gw-space-s, 0.5rem);
      align-items: center;
    }

    .failed {
      color: var(--gw-color-danger, currentColor);
    }
  `;

  declare reportId: string;

  declare entryId: string;

  #saving: ExportFormat | null = null;

  #failure = "";

  constructor() {
    super();
    this.reportId = "";
    this.entryId = "";
  }

  async #export(format: ExportFormat) {
    if (this.#saving !== null) return;

    this.#saving = format;
    this.#failure = "";
    this.requestUpdate();

    try {
      save(await exportOf(this.reportId, this.entryId, format));
    } catch (error) {
      this.#failure = error instanceof Error ? error.message : String(error);
    }

    this.#saving = null;
    this.requestUpdate();
  }

  override render() {
    if (this.entryId === "") return nothing;

    return html`${(["html", "markdown"] as const).map(
      (format) =>
        html`<gw-button
          variant="secondary"
          .icon=${phDownloadSimple}
          data-export=${format}
          ?disabled=${this.#saving !== null}
          @click=${() => void this.#export(format)}
        >
          Export ${format === "html" ? "HTML" : "Markdown"}
        </gw-button>`,
    )}
    ${
      this.#failure === ""
        ? nothing
        : html`<span class="failed" role="alert">${this.#failure}</span>`
    }`;
  }
}

customElements.define("upkeep-report-export", UpkeepReportExport);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-report-export": UpkeepReportExport;
  }
}
