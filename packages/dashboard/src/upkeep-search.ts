/**
 * `upkeep-search`: the quick search in the app bar, and the way around the
 * dashboard. A jump button shows the page you're on, with a chip when
 * anything needs you, and opens groundwork's command menu on it or on Cmd+K
 * or Ctrl+K. The menu finds every page and the things in them, as `search.ts`
 * lists and weights them, wiki pages among them, with a chip for each kind to
 * narrow it to one, and
 * offers the places a pasted GitHub link has. It keeps no history of what's
 * picked, so pages stay in their own order rather than moving about.
 */
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-command-button.ts";
import "@timmo001/groundwork-ui/define/gw-command-menu.ts";
import { Domain } from "@upkeep/api";
import { Option, Predicate, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing } from "lit";
import { AtomController, registry } from "./AtomController.ts";
import { emptyCapturePrefill } from "./capture.ts";
import { openLink } from "./link-tabs.ts";
import {
  attentionHref,
  chatHref,
  jobsHref,
  proposalsHref,
  releasesHref,
  reportsHref,
  runsHref,
  shepherdHref,
  skillsHref,
} from "./hrefs.ts";
import {
  currentPage,
  linkOptions,
  searchChips,
  type SearchData,
  searchOptions,
} from "./search.ts";
import {
  attentionCounts,
  failuresWaiting,
  jobsHeld,
  releasesDue,
  shepherdWaiting,
  skillsWaiting,
} from "./summary.ts";
import { page, themeList } from "./theme.ts";
import { chosen } from "./ui.ts";
import {
  attention,
  captureSheetRequest,
  issuesSheetRequest,
  jobs,
  notes,
  pauseJob,
  proposalsPage,
  releasesPage,
  reportsPage,
  repos,
  resumeJob,
  retryRun,
  route,
  runJob,
  runs,
  shepherdPage,
  skillsPage,
  status,
  wikiPages,
} from "./upkeep.ts";

/** A value from an atom that's loaded, or `none` until it has. */
const loaded = <A, B>(
  result: AsyncResult.AsyncResult<A, unknown>,
  read: (value: A) => B,
  none: B,
) => (AsyncResult.isSuccess(result) ? read(result.value) : none);

/** Counts in words, leaving out the ones at nothing. */
const counted = (parts: ReadonlyArray<readonly [number, string]>) =>
  parts
    .flatMap(([count, label]) => (count > 0 ? [`${count} ${label}`] : []))
    .join(", ");

const decodeSearch = Schema.decodeUnknownOption(
  Schema.Struct({ query: Schema.String }),
);

/** The text a menu's `search` event carries. */
const searched = (event: Event) => {
  const detail: unknown = event instanceof CustomEvent ? event.detail : null;

  return Option.match(decodeSearch(detail), {
    onNone: () => "",
    onSome: ({ query }) => query,
  });
};

const modes = ["auto", "light", "dark", "darker"] as const;

/** Show a page of the dashboard, as a link within it does. */
const go = (href: string) => {
  history.pushState(null, "", new URL(href, document.baseURI).href);
  window.scrollTo(0, 0);
  window.dispatchEvent(new PopStateEvent("popstate"));
};

export class UpkeepSearch extends LitElement {
  static override styles = css`
    :host {
      display: inline-flex;
      min-width: 0;
    }

    /* A phone's app bar keeps its room for the page name over the hint */
    @media (max-width: 36rem) {
      gw-command-button::part(key) {
        display: none;
      }
    }
  `;

  readonly #route = new AtomController(this, () => route);

  readonly #jobs = new AtomController(this, () => jobs);

  readonly #repos = new AtomController(this, () => repos);

  readonly #attention = new AtomController(this, () => attention);

  readonly #shepherd = new AtomController(this, () => shepherdPage);

  readonly #releases = new AtomController(this, () => releasesPage);

  readonly #skills = new AtomController(this, () => skillsPage);

  readonly #notes = new AtomController(this, () => notes);

  readonly #proposals = new AtomController(this, () => proposalsPage);

  readonly #reports = new AtomController(this, () => reportsPage);

  readonly #wiki = new AtomController(this, () => wikiPages);

  readonly #runs = new AtomController(this, () => runs(""));

  readonly #status = new AtomController(this, () => status);

  /** A pasted GitHub link the menu shows the places of, or empty. */
  #link = "";

  #data(): SearchData {
    const attentionPage = this.#attention.value;
    const jobList = loaded(this.#jobs.value, (value) => value, []);
    const counts = loaded(attentionPage, attentionCounts, undefined);
    const now = Date.now();

    const waiting = loaded(
      this.#proposals.value,
      (value) => value.filter((proposal) => proposal.state === "waiting"),
      [],
    );

    const reportList = loaded(this.#reports.value, (value) => value, []);

    return {
      jobs: jobList,
      repos: loaded(this.#repos.value, (value) => value, []),
      attention: loaded(attentionPage, (value) => value.items, []),
      shepherd: loaded(this.#shepherd.value, (value) => value.prs, []),
      releases: loaded(this.#releases.value, (value) => value.repos, []),
      skills: loaded(this.#skills.value, (value) => value.repos, []),
      notes: loaded(
        this.#notes.value,
        (value) => value.filter((note) => Domain.noteCurrent(note, now)),
        [],
      ),
      proposals: waiting,
      reports: reportList,
      wiki: loaded(this.#wiki.value, (value) => value, []),
      runs: loaded(this.#runs.value, (value) => value, []),
      counts: {
        [proposalsHref]: counted([[waiting.length, "waiting"]]),
        [reportsHref]: counted([[reportList.length, "reports"]]),
        [attentionHref]: counted([
          [counts?.needsYou ?? 0, "need you"],
          [
            (counts?.approve ?? 0) +
              (counts?.decide ?? 0) +
              (counts?.review ?? 0),
            "in the review queue",
          ],
        ]),
        [shepherdHref]: counted([
          [loaded(this.#shepherd.value, shepherdWaiting, 0), "waiting on you"],
        ]),
        [skillsHref]: counted([
          [loaded(this.#skills.value, skillsWaiting, 0), "waiting"],
        ]),
        [releasesHref]: counted(
          loaded(this.#releases.value, releasesDue, []).map(
            (badge) => [badge.count, badge.label] as const,
          ),
        ),
        [runsHref]: counted([
          [
            loaded(this.#status.value, failuresWaiting, 0),
            "failures waiting on you",
          ],
        ]),
        [jobsHref]: counted([[jobsHeld(jobList).parked, "parked"]]),
      },
      themes: themeList(),
    };
  }

  readonly #onSearch = (event: Event) => {
    const query = searched(event);
    const link = linkOptions(query, this.#data()).length > 0 ? query : "";

    // Plain typing leaves the options be; only a link coming or going changes them
    if (link !== this.#link) {
      this.#link = link;
      this.requestUpdate();
    }
  };

  readonly #onPick = (event: Event) => {
    const value = chosen(event);
    const [kind = "", ...rest] = value.split(":");
    const target = rest.join(":");

    this.#link = "";

    if (kind === "go") {
      go(target);

      return;
    }

    if (kind === "ext") {
      openLink(target);

      return;
    }

    const [action = "", ...args] = target.split(":");
    const argument = args.join(":");

    switch (action) {
      case "capture":
        registry.update(captureSheetRequest, (current) => ({
          seq: current.seq + 1,
          prefill: emptyCapturePrefill,
        }));
        break;

      case "issues": {
        registry.set(issuesSheetRequest, true);
        const current = this.#route.value;

        if (
          !Predicate.isTagged(current, "Chat") &&
          !Predicate.isTagged(current, "Capture") &&
          !Predicate.isTagged(current, "Task") &&
          !Predicate.isTagged(current, "Thread")
        )
          go(chatHref);

        break;
      }

      case "run":
        registry.set(runJob, argument);
        break;
      // The palette has nowhere to ask why, so it's a user request
      case "pause":
        registry.set(pauseJob, { job: argument, reason: Domain.userRequest });
        break;
      case "resume":
        registry.set(resumeJob, argument);
        break;
      case "retry":
        registry.set(retryRun("palette"), argument);
        break;
      case "theme":
        page.setTheme(argument);
        break;
      case "mode": {
        const mode = modes.find((entry) => entry === argument);

        if (mode !== undefined) page.setMode(mode);
        break;
      }
    }
  };

  override render() {
    const current = this.#route.value;
    const here = currentPage(current);
    const data = this.#data();

    const needsYou = loaded(
      this.#attention.value,
      (value) => attentionCounts(value).needsYou,
      0,
    );

    return html`<gw-command-button
        menu="search"
        label=${here.label}
        icon=${here.icon}
        >${
          needsYou > 0
            ? html`<gw-chip
                size="xs"
                tone="danger"
                title=${`${needsYou} need you`}
                >${needsYou}</gw-chip
              >`
            : nothing
        }</gw-command-button
      >
      <gw-command-menu
        id="search"
        label="Go to"
        placeholder="Search pages, repositories, jobs, pull requests…"
        value=${`go:${here.href}`}
        .options=${[...linkOptions(this.#link, data), ...searchOptions(data, current)]}
        .chips=${searchChips}
        @search=${this.#onSearch}
        @pick=${this.#onPick}
      ></gw-command-menu>`;
  }
}

customElements.define("upkeep-search", UpkeepSearch);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-search": UpkeepSearch;
  }
}
