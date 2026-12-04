/**
 * `upkeep-app`: the dashboard's frame, groundwork's app bar with the brand,
 * the nav, the theme picker and sign out, and the page the route picks. In
 * the Home Assistant sidebar it takes the whole screen, with Home Assistant's
 * sidebar a click away from the bar's menu.
 */
import "@timmo001/groundwork-ui/define/gw-app-bar.ts";
import { GwAppBar } from "@timmo001/groundwork-ui/gw-app-bar.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-theme-picker.ts";
import { GwThemePicker } from "@timmo001/groundwork-ui/gw-theme-picker.ts";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import logo from "../favicon.svg";
import { AtomController, registry } from "./AtomController.ts";
import { phSidebar, phSignOut } from "./icons.ts";
import { bindTheme, offerDesktopTheme } from "./theme.ts";
import { impactTone, shared } from "./ui.ts";
import {
  activityHref,
  attentionHref,
  desktopTheme,
  homeAssistantKiosk,
  homeHref,
  jobsHref,
  live,
  releasesHref,
  releasesPage,
  reposHref,
  Route,
  route,
  runsHref,
  serverVersion,
  shepherdHref,
  shepherdPage,
  skillsHref,
  skillsPage,
  toggleHomeAssistantSidebar,
  token,
} from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/layout.ts";
import "./upkeep-activity.ts";
import "./upkeep-attention.ts";
import "./upkeep-catch-up.ts";
import "./upkeep-job.ts";
import "./upkeep-overview.ts";
import "./upkeep-pwa.ts";
import "./upkeep-releases.ts";
import "./upkeep-repo.ts";
import "./upkeep-repos.ts";
import "./upkeep-run.ts";
import "./upkeep-runs-page.ts";
import "./upkeep-shepherd.ts";
import "./upkeep-skills.ts";

/** A count beside a menu link, in its own colour, and what it counts. */
interface Badge {
  readonly count: number;
  readonly tone: string;
  readonly label: string;
}

/** One plain count, for a link with nothing to tell apart. */
const counted = (count: number): ReadonlyArray<Badge> => [
  { count, tone: "accent", label: "" },
];

/** The width in pixels below which the nav moves into the app bar's menu. */
const menuBelow = 900;

export class UpkeepApp extends LitElement {
  static override styles = [
    shared,
    css`
      .brand {
        display: inline-flex;
        align-items: center;
        gap: var(--gw-space-2);
        color: var(--gw-color-text-strong);
        font-weight: var(--gw-font-weight-strong);
        text-decoration: none;
        white-space: nowrap;
      }

      .brand img {
        width: 1.5rem;
        height: 1.5rem;
      }

      .brand .muted {
        font-weight: normal;
        font-size: var(--gw-font-size-s);
      }

      /* A phone's app bar has no room for the version */
      @media (max-width: 30rem) {
        .brand .muted {
          display: none;
        }
      }

      gw-app-bar gw-button a {
        display: inline-flex;
        align-items: center;
        gap: var(--gw-space-2);
        color: inherit;
        text-decoration: none;
      }

      /* The picker takes the room it would need for every control, so keep
         what it shows at its end, beside Sign out */
      gw-app-bar gw-theme-picker {
        justify-content: flex-end;
      }

      /* In Home Assistant's kiosk mode the menu button stays on wide
         screens, where it shows Home Assistant's sidebar */
      gw-app-bar.kiosk::part(menu) {
        display: inline-grid;
      }

      /* The bottom gap matches gw-page's gap at the sides */
      main {
        padding: var(--gw-space-6) 0 var(--gw-space-3);
      }
    `,
  ];

  readonly #token = new AtomController(this, () => token);

  readonly #route = new AtomController(this, () => route);

  readonly #version = new AtomController(this, () => serverVersion);

  readonly #skills = new AtomController(this, () => skillsPage);

  readonly #releases = new AtomController(this, () => releasesPage);

  readonly #shepherd = new AtomController(this, () => shepherdPage);

  readonly #desktopTheme = new AtomController(this, () => desktopTheme);

  // Keeps the server's changes coming for as long as the dashboard is open
  readonly #live = new AtomController(this, () => live);

  readonly #kiosk = new AtomController(this, () => homeAssistantKiosk);

  readonly #narrow = window.matchMedia(`(max-width: ${menuBelow - 0.02}px)`);

  readonly #onNarrow = () => this.requestUpdate();

  override connectedCallback() {
    super.connectedCallback();
    this.#narrow.addEventListener("change", this.#onNarrow);
  }

  override disconnectedCallback() {
    this.#narrow.removeEventListener("change", this.#onNarrow);
    super.disconnectedCallback();
  }

  override willUpdate() {
    const result = this.#desktopTheme.value;

    if (AsyncResult.isSuccess(result)) offerDesktopTheme(result.value.theme);
  }

  /** How many held skill changes wait for approval, for the menu. */
  #waiting() {
    const result = this.#skills.value;

    return AsyncResult.isSuccess(result)
      ? result.value.changes.filter((change) => change.state === "waiting")
          .length
      : 0;
  }

  /**
   * What of Shepherd's waits on you, for the menu: fixes held for your
   * answer, someone else's pull requests waiting for a setting, and stopped
   * ones.
   */
  #shepherdWaiting() {
    const result = this.#shepherd.value;

    return AsyncResult.isSuccess(result)
      ? result.value.held.filter((fix) => fix.answer === null).length +
          result.value.prs.filter((pr) => pr.confirm || pr.state === "stopped")
            .length
      : 0;
  }

  /**
   * How many repositories have changes worth a release, by the release they
   * suggest, biggest first, for the menu.
   */
  #unreleased(): ReadonlyArray<Badge> {
    const result = this.#releases.value;

    if (!AsyncResult.isSuccess(result)) return [];

    const due = result.value.repos.filter((entry) => entry.needsRelease);

    return (["major", "minor", "patch"] as const).map((impact) => ({
      count: due.filter((entry) => entry.snapshot?.suggestion === impact)
        .length,
      tone: impactTone[impact],
      label: impact,
    }));
  }

  #link(
    href: string,
    label: string,
    current: boolean,
    badges: ReadonlyArray<Badge> = [],
  ) {
    return html`<gw-button appearance="plain" variant="neutral"
      ><a href=${href} aria-current=${current ? "page" : "false"}
        >${label}${badges.flatMap((badge) =>
          badge.count === 0
            ? []
            : [
                html`<gw-chip
                  size="xs"
                  tone=${badge.tone}
                  title=${badge.label === "" ? nothing : `${badge.count} ${badge.label}`}
                  >${badge.count}</gw-chip
                >`,
              ],
        )}</a
      ></gw-button
    >`;
  }

  override render() {
    const current = this.#route.value;
    const onActivity = Route.$is("Activity")(current);
    const onRepos = Route.$is("Repos")(current) || Route.$is("Repo")(current);
    const onAttention = Route.$is("Attention")(current);
    const onCatchUp = Route.$is("CatchUp")(current);
    const onSkills = Route.$is("Skills")(current);

    const onReleases =
      Route.$is("Releases")(current) || Route.$is("Release")(current);

    const onShepherd =
      Route.$is("Shepherd")(current) || Route.$is("ShepherdPr")(current);

    const onJobs = Route.$is("Jobs")(current) || Route.$is("Job")(current);
    const onRuns = Route.$is("Runs")(current) || Route.$is("Run")(current);

    const kiosk = this.#kiosk.value;
    const narrow = this.#narrow.matches;

    return html`
      <upkeep-notices></upkeep-notices>
      <gw-app-bar
        size="wide"
        class=${kiosk ? "kiosk" : ""}
        menu-label=${kiosk && !narrow ? "Home Assistant sidebar" : "Pages"}
        menu-below=${menuBelow}
        @toggle=${this.#onMenu}
        ${ref((element) => {
          this.#bar = element instanceof GwAppBar ? element : undefined;
        })}
      >
        <a slot="brand" class="brand" href=${homeHref}
          ><img src=${logo} alt="" width="24" height="24" />Upkeep${
            AsyncResult.isSuccess(this.#version.value)
              ? html`<span class="muted"
                  >${this.#version.value.value.version}</span
                >`
              : nothing
          }${
            AsyncResult.isSuccess(this.#live.value) && !this.#live.value.value
              ? html`<span
                  class="muted"
                  title="Lost the server's live updates, trying again"
                  >reconnecting</span
                >`
              : nothing
          }</a
        >
        ${this.#link(homeHref, "Catch up", onCatchUp)}
        ${this.#link(activityHref, "Activity", onActivity)}
        ${this.#link(attentionHref, "Attention", onAttention)}
        ${this.#link(
          shepherdHref,
          "Shepherd",
          onShepherd,
          counted(this.#shepherdWaiting()),
        )}
        ${this.#link(skillsHref, "Skills", onSkills, counted(this.#waiting()))}
        ${this.#link(releasesHref, "Releases", onReleases, this.#unreleased())}
        ${this.#link(reposHref, "Repositories", onRepos)}
        ${this.#link(runsHref, "Runs", onRuns)}
        ${this.#link(jobsHref, "Jobs", onJobs)}
        ${
          kiosk && narrow
            ? html`<gw-button
                appearance="plain"
                variant="neutral"
                icon=${phSidebar}
                @click=${this.#showSidebar}
                >Home Assistant sidebar</gw-button
              >`
            : nothing
        }
        <upkeep-install slot="actions"></upkeep-install>
        <gw-theme-picker
          slot="actions"
          no-import
          no-reset
          ${ref(this.#bindTheme)}
        ></gw-theme-picker>
        ${
          this.#token.value === ""
            ? nothing
            : html`<gw-button
                slot="actions"
                appearance="plain"
                variant="neutral"
                labels="hide"
                label="Sign out"
                icon=${phSignOut}
                @click=${(event: Event) =>
                  this.#signOutPopover?.show(
                    event.currentTarget instanceof Element
                      ? event.currentTarget
                      : undefined,
                  )}
                >Sign out</gw-button
              >`
        }
      </gw-app-bar>
      <gw-popover
        heading="Sign out?"
        confirm
        ${ref((element) => {
          this.#signOutPopover =
            element instanceof GwPopover ? element : undefined;
        })}
        @close=${this.#signOut}
      >
        <p>You'll need the admin token to sign back in.</p>
        <gw-button
          slot="actions"
          size="small"
          appearance="plain"
          variant="neutral"
          value="cancel"
          >Cancel</gw-button
        >
        <gw-button
          slot="actions"
          size="small"
          variant="danger"
          value="sign-out"
          icon=${phSignOut}
          >Sign out</gw-button
        >
      </gw-popover>
      <main>
        <gw-page size="wide">
          ${Route.$match(current, {
            Activity: () => html`<upkeep-activity></upkeep-activity>`,
            CatchUp: () => html`<upkeep-catch-up></upkeep-catch-up>`,
            Attention: () => html`<upkeep-attention></upkeep-attention>`,
            Shepherd: () => html`<upkeep-shepherd></upkeep-shepherd>`,
            ShepherdPr: ({ id }) =>
              html`<upkeep-shepherd-pr .prId=${id}></upkeep-shepherd-pr>`,
            Skills: () => html`<upkeep-skills></upkeep-skills>`,
            Releases: () => html`<upkeep-releases></upkeep-releases>`,
            Release: ({ repo }) =>
              html`<upkeep-releases .repo=${repo}></upkeep-releases>`,
            Repos: () => html`<upkeep-repos></upkeep-repos>`,
            Repo: ({ repo }) => html`<upkeep-repo .repo=${repo}></upkeep-repo>`,
            Jobs: () => html`<upkeep-overview></upkeep-overview>`,
            Job: ({ id }) => html`<upkeep-job .jobId=${id}></upkeep-job>`,
            Runs: () => html`<upkeep-runs-page></upkeep-runs-page>`,
            Run: ({ id }) => html`<upkeep-run .runId=${id}></upkeep-run>`,
          })}
        </gw-page>
      </main>
    `;
  }

  #bound = false;

  /** Ties the theme picker to the page's theme once, when it's first rendered. */
  readonly #bindTheme = (element: Element | undefined) => {
    if (this.#bound || !(element instanceof GwThemePicker)) return;

    this.#bound = true;
    bindTheme(element);
  };

  #signOutPopover: GwPopover | undefined;

  #bar: GwAppBar | undefined;

  /**
   * On a wide screen the menu button has no nav to open, so in kiosk mode it
   * shows Home Assistant's sidebar instead.
   */
  readonly #onMenu = () => {
    if (this.#bar === undefined || this.#bar.collapsed || !this.#bar.menuOpen)
      return;

    this.#bar.toggleMenu(false);
    toggleHomeAssistantSidebar();
  };

  /** Closes the menu it's picked from, then shows Home Assistant's sidebar. */
  readonly #showSidebar = () => {
    this.#bar?.toggleMenu(false);
    toggleHomeAssistantSidebar();
  };

  /** Signs out once the confirmation's Sign out closed it. */
  readonly #signOut = () => {
    if (this.#signOutPopover?.returnValue === "sign-out")
      registry.set(token, "");
  };
}

customElements.define("upkeep-app", UpkeepApp);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-app": UpkeepApp;
  }
}
