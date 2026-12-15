/**
 * `upkeep-job`: one job, what starts it, whether it's parked, the heals of
 * its consumers waiting on the heal limit, how its latest batch is getting
 * on for a job that fans out, and its runs.
 */
import { Catalogue, Domain } from "@upkeep/api";
import { GwCheckbox } from "@timmo001/groundwork-ui/gw-checkbox.ts";
import { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing } from "lit";
import { always, AtomController, registry } from "./AtomController.ts";
import { phArrowLeft, phPlay } from "./icons.ts";
import { empty, jobName, shared, time, view } from "./ui.ts";
import { assistCommand, jobs, jobsHref, runHref } from "./upkeep.ts";
import { batchSummary, jobActions } from "./upkeep-overview.ts";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-checkbox.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-page-header.ts";
import "@timmo001/groundwork-ui/define/gw-section.ts";
import "./upkeep-runs.ts";

export class UpkeepJob extends LitElement {
  static override properties = { jobId: { attribute: false } };

  static override styles = [
    shared,
    css`
      gw-section {
        margin-top: var(--gw-space-4);
      }

      form {
        display: grid;
        gap: var(--gw-space-3);
      }

      form .row {
        display: flex;
        gap: var(--gw-space-2);
      }

      .error {
        color: var(--gw-color-danger);
      }
    `,
  ];

  declare jobId: string;

  constructor() {
    super();
    this.jobId = "";
  }

  readonly #jobs = new AtomController(this, () => jobs, always);

  #assistError = "";

  #assist(event: SubmitEvent) {
    event.preventDefault();

    const form = event.currentTarget;

    if (!(form instanceof HTMLFormElement)) return;

    const field = (name: string) => {
      const input = form.querySelector(`gw-input[name="${name}"]`);

      return input instanceof GwInput ? input.value.trim() : "";
    };

    const ticked = (name: Domain.AssistEvidence) => {
      const box = form.querySelector(`gw-checkbox[name="${name}"]`);

      return box instanceof GwCheckbox && box.checked;
    };

    const url = Domain.assistUrlOf(field("url"));
    const evidence = Domain.AssistEvidence.literals.filter(ticked);
    const ask = field("ask") || Domain.evidenceAsk(evidence);
    const agent = field("agent");
    const mismatch = Domain.evidenceMismatch(url, evidence);

    const wrong = !Schema.is(Domain.AssistUrl)(url)
      ? "Give an issue or pull request's GitHub URL."
      : ask === ""
        ? "Say what to ask, or tick one of the boxes."
        : mismatch !== undefined
          ? `${mismatch.replace(/^./, (first) => first.toUpperCase())}.`
          : "";

    if (wrong !== "") {
      this.#assistError = wrong;
      this.requestUpdate();

      return;
    }

    const holdBox = form.querySelector(`gw-checkbox[name="hold"]`);

    const command: Extract<Domain.Command, { readonly kind: "assist" }> = {
      kind: "assist",
      url,
      ask,
      ...(evidence.length > 0 && { evidence }),
      ...(holdBox instanceof GwCheckbox && holdBox.checked && { hold: true }),
      ...(agent !== "" && { agent }),
    };

    registry.set(assistCommand, command);

    this.#assistError = "";
    form.reset();
    this.requestUpdate();
  }

  // Assist runs only on request, for an issue or pull request, so its page
  // asks for one
  #assistForm() {
    return html`<gw-section
      heading="Draft a comment"
      storage-key="upkeep.job.section.assist"
    >
      <form @submit=${(event: SubmitEvent) => this.#assist(event)}>
        <gw-input
          name="url"
          label="Issue or pull request"
          placeholder="https://github.com/owner/repo/issues/1"
          required
        ></gw-input>
        <gw-input
          name="ask"
          label="Ask"
          hint="What the agent should find out or write; optional when you tick a box"
          multiline
          optional
        ></gw-input>
        <gw-checkbox
          name="screenshots"
          label="Screenshots"
          hint="For a pull request: before and after pictures of what it changes"
        ></gw-checkbox>
        <gw-checkbox
          name="tests"
          label="Tests"
          hint="For a pull request: run its checks and report the results"
        ></gw-checkbox>
        <gw-checkbox
          name="details"
          label="Details"
          hint="For an issue: find its duplicates and ask only for what it's missing"
        ></gw-checkbox>
        <gw-checkbox
          name="reproduce"
          label="Reproduce"
          hint="For an issue: try its steps in the VM and report what happened"
        ></gw-checkbox>
        <gw-checkbox
          name="triage"
          label="Triage"
          hint="For an issue: what triage has seen of the same failure on your machines, names hidden"
        ></gw-checkbox>
        <gw-checkbox
          name="hold"
          label="Hold for my approval"
          hint="Even on your own issues and pull requests, where the bot may post straight away"
        ></gw-checkbox>
        <gw-input
          name="agent"
          label="Agent"
          hint="One of the worker's assist agents, by name, what it's for or its model; the first by default"
          optional
        ></gw-input>
        ${
          this.#assistError === ""
            ? nothing
            : html`<p class="error">${this.#assistError}</p>`
        }
        <div class="row">
          <gw-button type="submit" size="small" icon=${phPlay}>Draft</gw-button>
        </div>
      </form>
      <p class="muted">
        The draft waits for you in the Inbox, and nothing is posted until you
        approve it there.
      </p>
    </gw-section>`;
  }

  #back() {
    return html`<gw-button
      slot="start"
      href=${jobsHref}
      appearance="plain"
      variant="neutral"
      icon=${phArrowLeft}
      labels="hide"
      >Back</gw-button
    >`;
  }

  /**
   * The job while the list loads: its name and description from the
   * catalogue, as the header shows them.
   */
  #loading() {
    const known = Catalogue.jobs.find((job) => job.id === this.jobId);

    return html`<gw-page-header
      heading=${known?.name ?? jobName(this.jobId)}
      description=${known?.description ?? ""}
      aria-busy="true"
    >
      ${this.#back()}
    </gw-page-header>`;
  }

  override render() {
    const result = this.#jobs.value;

    // Its runs don't wait for the job, unless it fails or there's no such job
    const runs =
      AsyncResult.isFailure(result) ||
      (AsyncResult.isSuccess(result) &&
        !result.value.some((job) => job.id === this.jobId))
        ? nothing
        : html`<gw-section heading="Runs" storage-key="upkeep.job.section.runs">
            <upkeep-runs .job=${this.jobId}></upkeep-runs>
          </gw-section>`;

    return html`${view(
      result,
      (list) => {
        const job = list.find((candidate) => candidate.id === this.jobId);

        if (job === undefined)
          return empty(phArrowLeft, "There's no such job.");

        return html`
          <gw-page-header heading=${job.name} description=${job.description}>
            ${this.#back()}
            <div slot="actions">${jobActions(job)}</div>
          </gw-page-header>
          ${
            job.parked === null
              ? null
              : html`<gw-alert class="message" tone="warning" heading="Parked">
                  ${job.parked.reason}, ${time(job.parked.at)}.
                  ${
                    job.parked.issue === null
                      ? ""
                      : html`It unparks once its triage issue is resolved.`
                  }
                </gw-alert>`
          }
          ${
            job.paused === null
              ? null
              : html`<gw-alert class="message" tone="neutral" heading="Paused">
                  ${job.paused.by} paused it ${time(job.paused.at)}:
                  ${job.paused.reason}. Nothing queues it until it's resumed,
                  but it can still be run by hand.
                </gw-alert>`
          }
          ${
            (job.waiting ?? []).length === 0
              ? null
              : html`<gw-alert
                  class="message"
                  tone="neutral"
                  heading="Heals waiting"
                >
                  ${(job.waiting ?? []).map(
                    (waiting, index) =>
                      html`${index === 0 ? "" : ", "}<a
                          href=${runHref(waiting.run)}
                          >${waiting.repo}</a
                        >
                        since ${time(waiting.at)}`,
                  )}.
                  Each used its heals for the last 24 hours, so its heal is
                  queued once one frees up.
                </gw-alert>`
          }
          ${
            job.batch === undefined || job.batch === null
              ? null
              : html`<gw-alert
                  class="message"
                  tone=${job.batch.failed > 0 ? "warning" : "neutral"}
                  heading="Latest batch"
                >
                  Queued ${time(job.batch.queuedAt)}, one run for each of
                  ${job.batch.total} repositories:
                  ${batchSummary(job.batch)}${
                    job.batch.finishedAt === null
                      ? html`, ${job.batch.queued} waiting.`
                      : html`, the last ended ${time(job.batch.finishedAt)}.`
                  }
                  Other jobs in its lane go first, and its failures share one
                  heal once every run has ended.
                </gw-alert>`
          }
          ${job.id === "assist" ? this.#assistForm() : null}
        `;
      },
      this.#loading(),
    )}
    ${runs}`;
  }
}

customElements.define("upkeep-job", UpkeepJob);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-job": UpkeepJob;
  }
}
