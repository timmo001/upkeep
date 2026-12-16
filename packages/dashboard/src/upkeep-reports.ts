/**
 * `upkeep-reports`: Upkeep's own Reports dashboard (`/reports` and
 * `/reports/:id`). Lists configured structured scanners and agent reports,
 * lets you add, edit, delete and run reports of either kind directly from the
 * dashboard, and renders completed entries natively with Groundwork tables,
 * progress meters, stat tiles, check cards and Markdown.
 */
import { type Api, Reports } from "@upkeep/api";
import { GwDialog } from "@timmo001/groundwork-ui/gw-dialog.ts";
import { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import { GwSegmented } from "@timmo001/groundwork-ui/gw-segmented.ts";
import { GwSelect } from "@timmo001/groundwork-ui/gw-select.ts";
import type { TableColumn } from "@timmo001/groundwork-ui/gw-table.ts";
import cronstrue from "cronstrue";
import { Option, Schema } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { css, html, LitElement, nothing, type TemplateResult } from "lit";
import { ref } from "lit/directives/ref.js";
import { AtomController, registry } from "./AtomController.ts";
import { reportHref, reportsHref, runHref } from "./hrefs.ts";
import {
  phArrowLeft,
  phFileText,
  phPencilSimple,
  phPlay,
  phPlus,
  phTrash,
} from "./icons.ts";
import { empty, externalLink, shared, skeletonRows, time, view } from "./ui.ts";
import { cell, type CellContent, type CellSize } from "./upkeep-cell.ts";
import {
  createReport,
  deleteReport,
  navigate,
  reportDetail,
  reportsPage,
  runReport,
  updateReport,
} from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-badge.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-card.ts";
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-dialog.ts";
import "@timmo001/groundwork-ui/define/gw-empty-state.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-meter.ts";
import "@timmo001/groundwork-ui/define/gw-page-header.ts";
import "@timmo001/groundwork-ui/define/gw-section.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import "@timmo001/groundwork-ui/define/gw-select.ts";
import "@timmo001/groundwork-ui/define/gw-table.ts";
import "@timmo001/groundwork-ui/define/layout.ts";
import "./upkeep-markdown.ts";
import { forgetReportExports } from "./upkeep-report-export.ts";
import "./upkeep-report-export.ts";

const decodeStructured = Schema.decodeUnknownOption(
  Schema.fromJsonString(Reports.StructuredReportData),
);

const decodeSectionsJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Reports.ReportSection)),
);

const draw =
  <Row>(render: (row: Row) => CellContent, size?: CellSize) =>
  (row: Row) =>
    cell(render(row), size);

const reportToneToGw: Readonly<Record<Reports.ReportTone, string>> = {
  good: "success",
  warn: "warning",
  bad: "danger",
  neutral: "neutral",
};

const idleDetailAtom = Atom.make(
  AsyncResult.initial<
    Reports.ReportDetail,
    Api.ReportNotFound | Api.Unauthorized
  >(),
);

const depLabels: Readonly<Record<Reports.DependencyCategory, string>> = {
  ready: "Ready now",
  unused: "Never read",
  helper: "Narrow helpers first",
  child: "Blocked by a child",
  other: "Broader work",
  pr: "In an open PR",
  container: "Keeps property",
};

const depTones: Readonly<Record<Reports.DependencyCategory, string>> = {
  ready: "success",
  unused: "success",
  helper: "accent",
  child: "warning",
  other: "neutral",
  pr: "info",
  container: "neutral",
};

const checkTone = (
  state: "active" | "resolved" | "missing",
  tone?: Reports.ReportTone,
) => {
  if (state === "missing") return "danger";

  if (state === "resolved") return "success";

  return tone === undefined ? "warning" : reportToneToGw[tone];
};

const slugify = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);

const describeSchedule = (schedule: string | null) => {
  if (schedule === null || schedule.trim() === "") return "Manual only";

  try {
    return cronstrue.toString(schedule.trim(), { use24HourTimeFormat: true });
  } catch {
    return schedule.trim();
  }
};

const signed = (delta: number) => (delta > 0 ? `+${delta}` : `${delta}`);

/** Rewrite legacy snake_case section property keys before JSON Schema decoding. */
const normalizeLegacySectionJson = (raw: string) =>
  raw
    .replace(/"files_for"\s*:/g, '"filesFor":')
    .replace(/"broad_type"\s*:/g, '"broadType":')
    .replace(/"ignore_helpers"\s*:/g, '"ignoreHelpers":')
    .replace(/"exclude_prefixes"\s*:/g, '"excludePrefixes":')
    .replace(/"max_reads"\s*:/g, '"maxReads":')
    .replace(/"exclude_notes"\s*:/g, '"excludeNotes":');

interface DraftState {
  editingId: string | null;
  id: string;
  idTouched: boolean;
  title: string;
  description: string;
  kind: Reports.ReportKind;
  schedule: string;
  enabled: boolean;
  inboxEnabled: boolean;
  inboxThread: string;
  inboxProject: string;
  reposText: string;
  prompt: string;
  model: string;
  summary: boolean;
  sectionsJson: string;
}

const emptyDraft = (): DraftState => ({
  editingId: null,
  id: "",
  idTouched: false,
  title: "",
  description: "",
  kind: "agent",
  schedule: "",
  enabled: true,
  inboxEnabled: true,
  inboxThread: "",
  inboxProject: "",
  reposText: "",
  prompt: "",
  model: "",
  summary: true,
  sectionsJson: "[]",
});

const draftFromDefinition = (
  definition: Reports.ReportDefinition,
): DraftState => ({
  editingId: definition.id,
  id: definition.id,
  idTouched: true,
  title: definition.title,
  description: definition.description ?? "",
  kind: definition.kind,
  schedule: definition.schedule ?? "",
  enabled: definition.enabled,
  inboxEnabled: definition.inbox.enabled,
  inboxThread: definition.inbox.thread ?? "",
  inboxProject: definition.inbox.project ?? "",
  reposText: definition.repos.join(", "),
  prompt: definition.prompt ?? "",
  model: definition.model ?? "",
  summary: definition.summary,
  sectionsJson: JSON.stringify(definition.sections, null, 2),
});

export class UpkeepReports extends LitElement {
  static override properties = {
    reportId: { type: String },
    entryId: { type: String },
  };

  static override styles = [
    shared,
    css`
      .cards {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(22rem, 1fr));
        gap: var(--gw-space-4);
      }

      .card-top {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: var(--gw-space-2);
        margin-bottom: var(--gw-space-2);
      }

      .card-title {
        font-size: var(--gw-font-size-m);
        font-weight: 600;
        text-decoration: none;
        color: var(--gw-color-text-strong);
      }

      .card-title:hover {
        color: var(--gw-color-link);
      }

      .chips {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        align-items: center;
      }

      .headline {
        margin: var(--gw-space-2) 0;
        color: var(--gw-color-text-primary);
        font-size: var(--gw-font-size-s);
      }

      .meta-row {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2) var(--gw-space-4);
        align-items: center;
        font-size: var(--gw-font-size-s);
        color: var(--gw-color-text-secondary);
      }

      .card-actions {
        display: flex;
        flex-wrap: wrap;
        gap: var(--gw-space-2);
        margin-top: var(--gw-space-3);
      }

      .stats {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr));
        gap: var(--gw-space-3);
      }

      .stat {
        padding: var(--gw-space-3) var(--gw-space-4);
        border: 1px solid var(--gw-color-border-subtle);
        border-radius: var(--gw-radius-card);
        background: var(--gw-color-surface-raised);
      }

      .stat-label {
        font-size: var(--gw-font-size-xs);
        color: var(--gw-color-text-secondary);
      }

      .stat-row {
        display: flex;
        align-items: baseline;
        gap: var(--gw-space-2);
        margin-top: var(--gw-space-1);
      }

      .stat-value {
        font-size: var(--gw-font-size-xl);
        font-weight: 600;
        font-variant-numeric: var(--gw-font-figures);
        color: var(--gw-color-text-strong);
      }

      .meters {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr));
        gap: var(--gw-space-3);
      }

      .checks {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(20rem, 1fr));
        gap: var(--gw-space-3);
      }

      .prereqs {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr));
        gap: var(--gw-space-3);
      }

      .form-fields {
        display: flex;
        flex-direction: column;
        gap: var(--gw-space-3);
      }

      .form-row {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));
        gap: var(--gw-space-3);
      }

      .form-error {
        margin-bottom: var(--gw-space-2);
      }

      gw-table {
        --gw-table-max-height: 28rem;
      }

      .editor-dialog {
        --gw-dialog-width: 44rem;
      }
    `,
  ];

  declare reportId: string;

  declare entryId: string;

  readonly #reports = new AtomController(this, () => reportsPage);

  readonly #detail = new AtomController(this, () =>
    this.reportId === ""
      ? idleDetailAtom
      : reportDetail(`${this.reportId}\0${this.entryId}`),
  );

  #dialog: GwDialog | undefined;

  #draft: DraftState = emptyDraft();

  #formError = "";

  #busy = false;

  #confirmDelete = false;

  constructor() {
    super();
    this.reportId = "";
    this.entryId = "";
  }

  #openCreate() {
    this.#draft = emptyDraft();
    this.#formError = "";
    this.requestUpdate();
    this.#dialog?.show();
  }

  #openEdit(definition: Reports.ReportDefinition) {
    this.#draft = draftFromDefinition(definition);
    this.#formError = "";
    this.requestUpdate();
    this.#dialog?.show();
  }

  #runNow(id: string) {
    if (this.#busy) return;

    this.#busy = true;
    this.requestUpdate();
    registry.set(runReport, id);

    setTimeout(() => {
      this.#busy = false;
      this.requestUpdate();
    }, 600);
  }

  #deleteReport(id: string) {
    this.#confirmDelete = false;
    registry.set(deleteReport, id);
    navigate(reportsHref);
  }

  #saveDraft() {
    const draft = this.#draft;
    const title = draft.title.trim();
    const id = (draft.editingId ?? draft.id).trim();

    const schedule =
      draft.schedule.trim() === "" ? null : draft.schedule.trim();

    const description =
      draft.description.trim() === "" ? null : draft.description.trim();

    const model = draft.model.trim() === "" ? null : draft.model.trim();

    const inbox: Reports.ReportInbox = {
      enabled: draft.inboxEnabled,
      ...(draft.inboxThread.trim() !== ""
        ? { thread: draft.inboxThread.trim() }
        : { thread: null }),
      ...(draft.inboxProject.trim() !== ""
        ? { project: draft.inboxProject.trim() }
        : { project: null }),
    };

    const repos = draft.reposText
      .split(/[\s,]+/)
      .map((entry) => entry.trim())
      .filter((entry) => entry !== "");

    if (title === "") {
      this.#formError = "Title is required.";
      this.requestUpdate();

      return;
    }

    if (draft.editingId === null && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) {
      this.#formError =
        "ID must be lowercase letters, numbers and hyphens (e.g. hass-removal).";
      this.requestUpdate();

      return;
    }

    let sections: ReadonlyArray<Reports.ReportSection> = [];

    if (draft.kind === "structured") {
      const normalized = normalizeLegacySectionJson(draft.sectionsJson);
      const decoded = decodeSectionsJson(normalized);

      if (Option.isNone(decoded)) {
        this.#formError =
          "Sections JSON must be a valid JSON array matching the structured report section schema (code, dependencies, github, checks).";
        this.requestUpdate();

        return;
      }

      sections = decoded.value;
    }

    const prompt = draft.kind === "agent" ? draft.prompt.trim() : null;

    const problems = Reports.reportProblems({
      kind: draft.kind,
      schedule,
      prompt,
      sections,
    });

    if (problems.length > 0) {
      this.#formError = problems.join("; ");
      this.requestUpdate();

      return;
    }

    this.#formError = "";

    if (draft.editingId === null) {
      registry.set(createReport, {
        id,
        title,
        description,
        kind: draft.kind,
        schedule,
        enabled: draft.enabled,
        inbox,
        repos,
        prompt,
        model,
        sections,
        summary: draft.summary,
      });
    } else {
      forgetReportExports();
      registry.set(updateReport, {
        id: draft.editingId,
        title,
        description,
        kind: draft.kind,
        schedule,
        enabled: draft.enabled,
        inbox,
        repos,
        prompt,
        model,
        sections,
        summary: draft.summary,
      });
    }

    this.#dialog?.close();
    this.requestUpdate();
  }

  #renderEditorDialog() {
    const draft = this.#draft;
    const isEdit = draft.editingId !== null;

    const scheduleHint =
      draft.schedule.trim() === ""
        ? "5-field cron expression (e.g. 0 9 * * 1-5), or leave blank for manual runs"
        : `Runs: ${describeSchedule(draft.schedule)}`;

    return html`<gw-dialog
      class="editor-dialog"
      heading=${isEdit ? `Edit ${draft.title || draft.editingId}` : "New report"}
      ${ref((element) => {
        this.#dialog = element instanceof GwDialog ? element : undefined;
      })}
    >
      <div class="form-fields">
        ${
          this.#formError === ""
            ? nothing
            : html`<gw-alert class="form-error" tone="danger"
                >${this.#formError}</gw-alert
              >`
        }
        <gw-segmented
          label="Report kind"
          .options=${[
            { value: "agent", label: "Agent (prompt)" },
            { value: "structured", label: "Structured (scanners)" },
          ]}
          .value=${draft.kind}
          @change=${(event: Event) => {
            if (!(event.target instanceof GwSegmented)) return;

            const value = event.target.value;

            if (value === "agent" || value === "structured") {
              this.#draft = { ...this.#draft, kind: value };
              this.requestUpdate();
            }
          }}
        ></gw-segmented>
        <div class="form-row">
          <gw-input
            label="Title"
            required
            .value=${draft.title}
            placeholder="Weekly migration check"
            @input=${(event: Event) => {
              if (!(event.target instanceof GwInput)) return;

              const title = event.target.value;

              const nextId =
                this.#draft.editingId === null && !this.#draft.idTouched
                  ? slugify(title)
                  : this.#draft.id;

              this.#draft = {
                ...this.#draft,
                title,
                id: nextId,
              };
              this.requestUpdate();
            }}
          ></gw-input>
          <gw-input
            label="ID"
            monospace
            required
            ?disabled=${isEdit}
            .value=${draft.id}
            placeholder="weekly-migration-check"
            hint="URL slug at /reports/<id>"
            @input=${(event: Event) => {
              if (!(event.target instanceof GwInput)) return;

              this.#draft = {
                ...this.#draft,
                id: event.target.value,
                idTouched: true,
              };
              this.requestUpdate();
            }}
          ></gw-input>
        </div>
        <gw-input
          label="Description"
          optional
          .value=${draft.description}
          placeholder="Short summary of what this report tracks"
          @input=${(event: Event) => {
            if (!(event.target instanceof GwInput)) return;

            this.#draft = { ...this.#draft, description: event.target.value };
          }}
        ></gw-input>
        <div class="form-row">
          <gw-input
            label="Schedule"
            optional
            monospace
            .value=${draft.schedule}
            placeholder="0 9 * * 1-5"
            .hint=${scheduleHint}
            @input=${(event: Event) => {
              if (!(event.target instanceof GwInput)) return;

              this.#draft = { ...this.#draft, schedule: event.target.value };
              this.requestUpdate();
            }}
          ></gw-input>
          <gw-input
            label=${draft.kind === "agent" ? "Model" : "Summary model"}
            optional
            monospace
            .value=${draft.model}
            placeholder="provider/model#variant"
            hint="Leave blank for worker default"
            @input=${(event: Event) => {
              if (!(event.target instanceof GwInput)) return;

              this.#draft = { ...this.#draft, model: event.target.value };
            }}
          ></gw-input>
        </div>
        <gw-checkbox
          label="Enabled"
          ?checked=${draft.enabled}
          @change=${(event: Event) => {
            if (event.target instanceof HTMLInputElement) {
              this.#draft = { ...this.#draft, enabled: event.target.checked };
            }
          }}
        ></gw-checkbox>
        ${
          draft.kind === "agent"
            ? html`<gw-input
                  label="Repositories"
                  optional
                  monospace
                  .value=${draft.reposText}
                  placeholder="owner/repo, owner/other"
                  hint="Comma-separated repositories to check out before the agent runs"
                  @input=${(event: Event) => {
                    if (!(event.target instanceof GwInput)) return;

                    this.#draft = {
                      ...this.#draft,
                      reposText: event.target.value,
                    };
                  }}
                ></gw-input>
                <gw-input
                  label="Prompt"
                  multiline
                  rows="6"
                  required
                  .value=${draft.prompt}
                  placeholder="Inspect the checked-out repositories and report..."
                  @input=${(event: Event) => {
                    if (!(event.target instanceof GwInput)) return;

                    this.#draft = {
                      ...this.#draft,
                      prompt: event.target.value,
                    };
                  }}
                ></gw-input>`
            : html`<gw-checkbox
                  label="Generate AI 'What changed' summary on each run"
                  ?checked=${draft.summary}
                  @change=${(event: Event) => {
                    if (event.target instanceof HTMLInputElement) {
                      this.#draft = {
                        ...this.#draft,
                        summary: event.target.checked,
                      };
                    }
                  }}
                ></gw-checkbox>
                <gw-input
                  label="Sections (JSON)"
                  multiline
                  monospace
                  rows="10"
                  required
                  .value=${draft.sectionsJson}
                  hint="Array of code, dependencies, github or checks section objects"
                  @input=${(event: Event) => {
                    if (!(event.target instanceof GwInput)) return;

                    this.#draft = {
                      ...this.#draft,
                      sectionsJson: event.target.value,
                    };
                  }}
                ></gw-input>`
        }
        <gw-checkbox
          label="Post summary to Plannotator Inbox"
          hint="Sends a short summary with a link back to /reports/<id> when a run finishes"
          ?checked=${draft.inboxEnabled}
          @change=${(event: Event) => {
            if (event.target instanceof HTMLInputElement) {
              this.#draft = {
                ...this.#draft,
                inboxEnabled: event.target.checked,
              };
              this.requestUpdate();
            }
          }}
        ></gw-checkbox>
        ${
          draft.inboxEnabled
            ? html`<div class="form-row">
                <gw-input
                  label="Inbox thread"
                  optional
                  .value=${draft.inboxThread}
                  placeholder="Upkeep report: <title>"
                  @input=${(event: Event) => {
                    if (!(event.target instanceof GwInput)) return;

                    this.#draft = {
                      ...this.#draft,
                      inboxThread: event.target.value,
                    };
                  }}
                ></gw-input>
                <gw-input
                  label="Inbox project path"
                  optional
                  monospace
                  .value=${draft.inboxProject}
                  placeholder="Default worker project"
                  @input=${(event: Event) => {
                    if (!(event.target instanceof GwInput)) return;

                    this.#draft = {
                      ...this.#draft,
                      inboxProject: event.target.value,
                    };
                  }}
                ></gw-input>
              </div>`
            : nothing
        }
      </div>
      <gw-button
        slot="actions"
        variant="ghost"
        @click=${() => this.#dialog?.close()}
      >
        Cancel
      </gw-button>
      <gw-button
        slot="actions"
        variant="primary"
        @click=${() => this.#saveDraft()}
      >
        ${isEdit ? "Save changes" : "Create report"}
      </gw-button>
    </gw-dialog>`;
  }

  #renderCodeSection(
    result: Schema.Schema.Type<typeof Reports.StructuredCodeResult>,
    changes: Reports.StructuredSectionChanges | undefined,
  ) {
    const groups = result.section.groups ?? [];
    const doneBucket = result.section.buckets.find((b) => b.tone === "good");

    const fileColumns: ReadonlyArray<
      TableColumn<Schema.Schema.Type<typeof Reports.StructuredCodeFile>>
    > = [
      {
        id: "path",
        header: "File",
        wide: true,
        cell: draw((row) => html`<code>${row.path}</code>`, "fill"),
      },
      {
        id: "bucket",
        header: "Bucket",
        cell: draw((row) => {
          const bucket = result.section.buckets.find(
            (b) => b.id === row.bucket,
          );

          const tone =
            bucket?.tone === undefined
              ? "neutral"
              : reportToneToGw[bucket.tone];

          return html`<gw-badge tone=${tone}
            >${bucket?.label ?? row.bucket}</gw-badge
          >`;
        }, "fit"),
      },
      {
        id: "group",
        header: "Group",
        cell: draw((row) => row.group, "fit"),
      },
      {
        id: "pullRequests",
        header: "PRs",
        cell: draw(
          (row) =>
            row.pullRequests.length === 0
              ? html`<span class="muted">-</span>`
              : html`${row.pullRequests.map(
                  (n, index) =>
                    html`${index === 0 ? "" : ", "}${externalLink(
                      `https://github.com/${result.checkout.repository}/pull/${n}`,
                      `#${n}`,
                    )}`,
                )}`,
          "fit",
        ),
      },
    ];

    return html`<gw-section
      heading=${result.section.title}
      count=${result.files.length}
    >
      <gw-stack gap="m">
        <div class="stats">
          ${result.section.buckets.map((bucket) => {
            const count = result.counts[bucket.id] ?? 0;
            const moved = changes?.counts[bucket.id];

            const delta = moved === undefined ? 0 : moved.after - moved.before;

            return html`<div class="stat">
              <div class="stat-label">${bucket.label}</div>
              <div class="stat-row">
                <span class="stat-value">${count}</span>
                ${
                  delta === 0
                    ? nothing
                    : html`<gw-badge tone=${delta > 0 ? "info" : "success"}
                        >${signed(delta)}</gw-badge
                      >`
                }
              </div>
            </div>`;
          })}
        </div>
        ${
          groups.length > 0 && doneBucket !== undefined
            ? html`<div class="meters">
                ${groups.map((group) => {
                  const inGroup = result.files.filter(
                    (f) => f.group === group.label && !f.allowed,
                  );

                  const done = inGroup.filter(
                    (f) => f.bucket === doneBucket.id,
                  ).length;

                  const total = inGroup.length;

                  if (total === 0) return nothing;

                  return html`<gw-meter
                    label=${group.label}
                    .value=${done}
                    .max=${total}
                    display=${`${done} / ${total}`}
                    tone=${done === total ? "success" : "accent"}
                  ></gw-meter>`;
                })}
              </div>`
            : nothing
        }
        <gw-table
          label=${result.section.title}
          contained
          row-key="path"
          sort="bucket"
          search-label="Search files"
          .columns=${fileColumns}
          .rows=${result.files}
        ></gw-table>
      </gw-stack>
    </gw-section>`;
  }

  #renderDependenciesSection(
    result: Schema.Schema.Type<typeof Reports.StructuredDependenciesResult>,
    changes: Reports.StructuredSectionChanges | undefined,
  ) {
    const blockerColumns: ReadonlyArray<
      TableColumn<Schema.Schema.Type<typeof Reports.StructuredBlocker>>
    > = [
      {
        id: "name",
        header: "Blocker",
        wide: true,
        cell: draw((row) => html`<code>${row.name}</code>`, "fill"),
      },
      {
        id: "kind",
        header: "Kind",
        cell: draw(
          (row) => html`<gw-badge tone="neutral">${row.kind}</gw-badge>`,
          "fit",
        ),
      },
      {
        id: "sole",
        header: "Sole blocker of",
        cell: draw((row) => String(row.sole), "fit"),
      },
      {
        id: "files",
        header: "Blocks total",
        cell: draw((row) => String(row.files), "fit"),
      },
      {
        id: "path",
        header: "Defined in",
        cell: draw(
          (row) =>
            row.path === undefined
              ? html`<span class="muted">-</span>`
              : html`<code>${row.path}</code>`,
          "fill",
        ),
      },
    ];

    const fileColumns: ReadonlyArray<
      TableColumn<Schema.Schema.Type<typeof Reports.StructuredDependencyFile>>
    > = [
      {
        id: "path",
        header: "File",
        wide: true,
        cell: draw((row) => html`<code>${row.path}</code>`, "fill"),
      },
      {
        id: "category",
        header: "Status",
        cell: draw(
          (row) =>
            html`<gw-badge tone=${depTones[row.category]}
              >${depLabels[row.category]}</gw-badge
            >`,
          "fit",
        ),
      },
      {
        id: "group",
        header: "Group",
        cell: draw((row) => row.group, "fit"),
      },
      {
        id: "reads",
        header: "Reads",
        cell: draw((row) => String(row.reads), "fit"),
      },
      {
        id: "blockers",
        header: "Blockers / Notes",
        wide: true,
        cell: draw((row) => {
          const items = [
            ...row.children,
            ...row.narrowable,
            ...row.broad,
            ...row.uncovered.map((u) => `.${u}`),
          ];

          return items.length === 0
            ? html`<span class="muted">None</span>`
            : html`<code>${items.slice(0, 6).join(", ")}</code>`;
        }, "fill"),
      },
    ];

    const prereqs = result.section.prerequisites ?? [];

    return html`<gw-section
      heading=${result.section.title}
      count=${result.files.length}
    >
      <gw-stack gap="m">
        <div class="stats">
          ${Reports.dependencyCategories.map((category) => {
            const count = result.counts[category] ?? 0;
            const moved = changes?.counts[category];

            const delta = moved === undefined ? 0 : moved.after - moved.before;

            return html`<div class="stat">
              <div class="stat-label">${depLabels[category]}</div>
              <div class="stat-row">
                <span class="stat-value">${count}</span>
                ${
                  delta === 0
                    ? nothing
                    : html`<gw-badge tone=${delta > 0 ? "info" : "success"}
                        >${signed(delta)}</gw-badge
                      >`
                }
              </div>
            </div>`;
          })}
        </div>
        ${
          prereqs.length > 0
            ? html`<div class="prereqs">
                ${prereqs.map((step) => {
                  const counts = (step.bindings ?? []).map(
                    (tag) => `${tag}: ${result.bindings[tag] ?? 0}`,
                  );

                  return html`<gw-card>
                    <div class="card-top">
                      <strong>${step.title}</strong>
                      ${
                        step.category === undefined
                          ? nothing
                          : html`<gw-chip>${depLabels[step.category]}</gw-chip>`
                      }
                    </div>
                    <p class="muted">${step.text}</p>
                    ${
                      counts.length > 0
                        ? html`<div class="meta-row">
                            ${counts.map((c) => html`<code>${c}</code>`)}
                          </div>`
                        : nothing
                    }
                  </gw-card>`;
                })}
              </div>`
            : nothing
        }
        ${
          result.blockers.length > 0
            ? html`<gw-table
                label="Biggest blockers"
                contained
                row-key="name"
                sort="sole"
                descending
                search-label="Search blockers"
                .columns=${blockerColumns}
                .rows=${result.blockers}
              ></gw-table>`
            : nothing
        }
        <gw-table
          label="Files by readiness"
          contained
          row-key="path"
          sort="category"
          search-label="Search files"
          .columns=${fileColumns}
          .rows=${result.files}
        ></gw-table>
      </gw-stack>
    </gw-section>`;
  }

  #renderGithubSection(
    result: Schema.Schema.Type<typeof Reports.StructuredGithubResult>,
  ) {
    const columns: ReadonlyArray<
      TableColumn<Schema.Schema.Type<typeof Reports.StructuredGithubItem>>
    > = [
      {
        id: "number",
        header: "#",
        cell: draw(
          (row) => externalLink(row.url, `${row.repository}#${row.number}`),
          "fit",
        ),
      },
      {
        id: "title",
        header: "Title",
        wide: true,
        cell: draw((row) => externalLink(row.url, row.title), "fill"),
      },
      {
        id: "author",
        header: "Author",
        cell: draw((row) => row.author, "fit"),
      },
      {
        id: "state",
        header: "State",
        cell: draw(
          (row) =>
            html`<gw-badge
              tone=${
                row.state === "MERGED"
                  ? "success"
                  : row.draft
                    ? "neutral"
                    : "accent"
              }
              >${row.draft ? "DRAFT" : row.state}</gw-badge
            >`,
          "fit",
        ),
      },
      {
        id: "updatedAt",
        header: "Updated",
        cell: draw((row) => time(Date.parse(row.updatedAt)), "fit"),
      },
    ];

    return html`<gw-section
      heading=${result.section.title}
      count=${result.items.length}
    >
      <gw-stack gap="s">
        ${
          result.dropped > 0
            ? html`<p class="muted">
                Filtered out ${result.dropped} unrelated items via relevance
                check.
              </p>`
            : nothing
        }
        ${
          result.items.length === 0
            ? empty(phFileText, "No matching GitHub items in this run.")
            : html`<gw-table
                label=${result.section.title}
                contained
                row-key="url"
                sort="updatedAt"
                descending
                search-label="Search GitHub items"
                .columns=${columns}
                .rows=${result.items}
              ></gw-table>`
        }
      </gw-stack>
    </gw-section>`;
  }

  #renderChecksSection(
    result: Schema.Schema.Type<typeof Reports.StructuredChecksResult>,
  ) {
    return html`<gw-section
      heading=${result.section.title}
      count=${result.checks.length}
    >
      <div class="checks">
        ${result.checks.map(
          (check) =>
            html`<gw-card>
              <div class="card-top">
                <strong>${check.title}</strong>
                <gw-badge tone=${checkTone(check.state, check.tone)}
                  >${check.verdict ?? check.state}</gw-badge
                >
              </div>
              <div class="meta-row"><code>${check.file}</code></div>
              <p class="headline">${check.finding}</p>
            </gw-card>`,
        )}
      </div>
    </gw-section>`;
  }

  #renderStructuredData(data: Reports.StructuredReportData) {
    return html`<gw-stack gap="l">
      ${
        data.checkouts.length > 0
          ? html`<div class="chips">
              ${data.checkouts.map(
                (c) =>
                  html`<gw-chip
                    >${c.repository}@${c.branch} (${c.commit})</gw-chip
                  >`,
              )}
            </div>`
          : nothing
      }
      ${data.results.map((result): TemplateResult => {
        const sectionChanges = data.changes?.[result.section.id];

        switch (result.type) {
          case "code":
            return this.#renderCodeSection(result, sectionChanges);
          case "dependencies":
            return this.#renderDependenciesSection(result, sectionChanges);
          case "github":
            return this.#renderGithubSection(result);
          case "checks":
            return this.#renderChecksSection(result);
        }
      })}
    </gw-stack>`;
  }

  #renderIndex() {
    return html`<gw-stack gap="l">
      <gw-page-header
        heading="Reports"
        description="Structured code/GitHub scanners and agent-written reports configured and scheduled in Upkeep"
        .icon=${phFileText}
      >
        <gw-button
          slot="actions"
          variant="primary"
          .icon=${phPlus}
          @click=${() => this.#openCreate()}
        >
          New report
        </gw-button>
      </gw-page-header>
      ${view(
        this.#reports.value,
        (items) =>
          items.length === 0
            ? html`<gw-empty-state
                heading="No reports configured yet"
                description="Create a structured scanner or agent report here, or ask the coordinator in chat to add one for you."
                .icon=${phFileText}
              >
                <gw-button
                  slot="actions"
                  variant="primary"
                  .icon=${phPlus}
                  @click=${() => this.#openCreate()}
                >
                  New report
                </gw-button>
              </gw-empty-state>`
            : html`<div class="cards">
                ${items.map((item) => {
                  const def = item.definition;

                  return html`<gw-card>
                    <div class="card-top">
                      <a class="card-title" href=${reportHref(def.id)}
                        >${def.title}</a
                      >
                      <div class="chips">
                        <gw-badge
                          tone=${def.kind === "structured" ? "accent" : "info"}
                          >${def.kind}</gw-badge
                        >
                        ${
                          !def.enabled
                            ? html`<gw-badge tone="neutral">paused</gw-badge>`
                            : nothing
                        }
                        ${
                          item.activeRun !== null
                            ? html`<a href=${runHref(item.activeRun)}
                                ><gw-badge tone="warning">running</gw-badge></a
                              >`
                            : nothing
                        }
                      </div>
                    </div>
                    ${
                      def.description === null
                        ? nothing
                        : html`<p class="muted">${def.description}</p>`
                    }
                    <p class="headline">
                      ${
                        item.latest === null
                          ? html`<span class="muted">Never run yet.</span>`
                          : item.latest.headline
                      }
                    </p>
                    <div class="meta-row">
                      <span>${describeSchedule(def.schedule)}</span>
                      <span
                        >${item.runCount}
                        ${item.runCount === 1 ? "run" : "runs"}</span
                      >
                      ${
                        item.latest === null
                          ? nothing
                          : html`<span>Last: ${time(item.latest.at)}</span>`
                      }
                      <span>Inbox: ${def.inbox.enabled ? "on" : "off"}</span>
                    </div>
                    <div class="card-actions">
                      <gw-button
                        size="small"
                        variant="secondary"
                        .icon=${phPlay}
                        ?disabled=${item.activeRun !== null || this.#busy}
                        @click=${() => this.#runNow(def.id)}
                      >
                        Run now
                      </gw-button>
                      <gw-button
                        size="small"
                        variant="ghost"
                        .icon=${phPencilSimple}
                        @click=${() => this.#openEdit(def)}
                      >
                        Edit
                      </gw-button>
                      <gw-button
                        size="small"
                        variant="ghost"
                        @click=${() => navigate(reportHref(def.id))}
                      >
                        Open
                      </gw-button>
                    </div>
                  </gw-card>`;
                })}
              </div>`,
        skeletonRows(4),
      )}
      ${this.#renderEditorDialog()}
    </gw-stack>`;
  }

  #renderDetail() {
    if (this.reportId === "") return this.#renderIndex();

    const detailResult = this.#detail.value;

    return html`<gw-stack gap="l">
      ${view(
        detailResult,
        (detail) => {
          const def = detail.definition;
          const entry = detail.entry;

          const structured =
            entry !== null && entry.data !== null
              ? Option.getOrUndefined(decodeStructured(entry.data))
              : undefined;

          const historyColumns: ReadonlyArray<
            TableColumn<Reports.ReportEntrySummary>
          > = [
            {
              id: "at",
              header: "Run",
              cell: draw(
                (row) =>
                  html`<a href=${reportHref(def.id, row.id)}
                    >${time(row.at)}</a
                  >`,
                "fit",
              ),
            },
            {
              id: "headline",
              header: "Headline",
              wide: true,
              cell: draw((row) => row.headline, "fill"),
            },
            {
              id: "runId",
              header: "Worker run",
              cell: draw(
                (row) =>
                  row.runId === null
                    ? html`<span class="muted">-</span>`
                    : html`<a href=${runHref(row.runId)}
                        ><code>${row.runId.slice(0, 8)}</code></a
                      >`,
                "fit",
              ),
            },
          ];

          return html`<gw-stack gap="l">
            <gw-page-header
              heading=${def.title}
              description=${
                def.description ??
                `${def.kind} report · ${describeSchedule(def.schedule)} · Inbox ${def.inbox.enabled ? "on" : "off"}`
              }
              .icon=${phFileText}
            >
              <gw-button
                slot="start"
                variant="ghost"
                size="small"
                .icon=${phArrowLeft}
                @click=${() => navigate(reportsHref)}
              >
                Reports
              </gw-button>
              <div slot="actions" class="chips">
                ${
                  detail.history.length > 1
                    ? html`<gw-select
                        label="Run"
                        label-hidden
                        .value=${entry?.id ?? ""}
                        .options=${detail.history.map((item) => ({
                          value: item.id,
                          label: new Date(item.at).toLocaleString(),
                          description: item.headline.slice(0, 80),
                        }))}
                        @change=${(event: Event) => {
                          if (!(event.target instanceof GwSelect)) return;

                          navigate(reportHref(def.id, event.target.value));
                        }}
                      ></gw-select>`
                    : nothing
                }
                <gw-button
                  variant="primary"
                  .icon=${phPlay}
                  ?disabled=${detail.activeRun !== null || this.#busy}
                  @click=${() => this.#runNow(def.id)}
                >
                  Run now
                </gw-button>
                ${
                  entry === null
                    ? nothing
                    : html`<upkeep-report-export
                        report-id=${def.id}
                        entry-id=${entry.id}
                      ></upkeep-report-export>`
                }
                <gw-button
                  variant="secondary"
                  .icon=${phPencilSimple}
                  @click=${() => this.#openEdit(def)}
                >
                  Edit
                </gw-button>
                ${
                  this.#confirmDelete
                    ? html`<gw-button
                          variant="danger"
                          @click=${() => this.#deleteReport(def.id)}
                        >
                          Confirm delete
                        </gw-button>
                        <gw-button
                          variant="ghost"
                          @click=${() => {
                            this.#confirmDelete = false;
                            this.requestUpdate();
                          }}
                        >
                          Cancel
                        </gw-button>`
                    : html`<gw-button
                        variant="ghost"
                        .icon=${phTrash}
                        @click=${() => {
                          this.#confirmDelete = true;
                          this.requestUpdate();
                        }}
                      >
                        Delete
                      </gw-button>`
                }
              </div>
            </gw-page-header>
            ${
              detail.activeRun !== null
                ? html`<gw-alert tone="info">
                    A run is in progress for this report.
                    <a href=${runHref(detail.activeRun)}>Watch run log</a>
                  </gw-alert>`
                : nothing
            }
            ${
              entry === null
                ? html`<gw-empty-state
                    heading="No runs saved yet"
                    description="Run this report now to generate its first entry."
                    .icon=${phFileText}
                  >
                    <gw-button
                      slot="actions"
                      variant="primary"
                      .icon=${phPlay}
                      ?disabled=${detail.activeRun !== null || this.#busy}
                      @click=${() => this.#runNow(def.id)}
                    >
                      Run now
                    </gw-button>
                  </gw-empty-state>`
                : html`<gw-stack gap="l">
                    <div class="meta-row">
                      <gw-badge
                        tone=${def.kind === "structured" ? "accent" : "info"}
                        >${def.kind}</gw-badge
                      >
                      <span>Generated ${time(entry.at)}</span>
                      ${
                        entry.runId === null
                          ? nothing
                          : html`<a href=${runHref(entry.runId)}
                              >Worker run
                              <code>${entry.runId.slice(0, 8)}</code></a
                            >`
                      }
                      <span>${describeSchedule(def.schedule)}</span>
                    </div>
                    ${
                      entry.summary !== null
                        ? html`<gw-alert tone="accent" heading="What changed">
                            <p>${entry.summary}</p>
                            ${
                              entry.summaryModel === null
                                ? nothing
                                : html`<p class="muted">
                                    Summarised with ${entry.summaryModel}
                                  </p>`
                            }
                          </gw-alert>`
                        : nothing
                    }
                    ${
                      structured !== undefined
                        ? html`${this.#renderStructuredData(structured)}
                            <gw-expansion
                              heading="Inbox summary & Markdown"
                              description="The concise version posted to Plannotator Inbox"
                            >
                              <upkeep-markdown
                                .content=${entry.markdown}
                              ></upkeep-markdown>
                            </gw-expansion>`
                        : html`<gw-section heading="Report">
                            <upkeep-markdown
                              .content=${entry.markdown}
                            ></upkeep-markdown>
                          </gw-section>`
                    }
                  </gw-stack>`
            }
            ${
              detail.history.length > 0
                ? html`<gw-section
                    heading="Run history"
                    count=${detail.history.length}
                  >
                    <gw-table
                      label="Run history"
                      contained
                      row-key="id"
                      sort="at"
                      descending
                      .columns=${historyColumns}
                      .rows=${detail.history}
                    ></gw-table>
                  </gw-section>`
                : nothing
            }
          </gw-stack>`;
        },
        skeletonRows(6),
      )}
      ${this.#renderEditorDialog()}
    </gw-stack>`;
  }

  override render() {
    return this.reportId === "" ? this.#renderIndex() : this.#renderDetail();
  }
}

customElements.define("upkeep-reports", UpkeepReports);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-reports": UpkeepReports;
  }
}
