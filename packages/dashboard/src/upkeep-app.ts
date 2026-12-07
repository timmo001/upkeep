/**
 * `upkeep-app`: the dashboard's frame, groundwork's app bar with the brand,
 * the nav, the theme picker and sign out, and the page the route picks. In
 * the Home Assistant sidebar it takes the whole screen, with Home Assistant's
 * sidebar a click away from the bar's menu.
 */
import "@timmo001/groundwork-ui/define/gw-app-bar.ts";
import { GwAppBar } from "@timmo001/groundwork-ui/gw-app-bar.ts";
import "@timmo001/groundwork-ui/define/gw-menu-button.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-theme-picker.ts";
import { GwThemePicker } from "@timmo001/groundwork-ui/gw-theme-picker.ts";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import logo from "../favicon.svg";
import { AtomController, registry } from "./AtomController.ts";
import { phDotsThree, phSidebar, phSignOut } from "./icons.ts";
import { bindTheme, offerDesktopTheme } from "./theme.ts";
import {
  attentionCounts,
  type Badge,
  failuresWaiting,
  jobsHeld,
  releasesDue,
  shepherdWaiting,
  skillsWaiting,
} from "./summary.ts";
import { chosen, shared } from "./ui.ts";
import {
  activityHref,
  attention,
  attentionHref,
  desktopTheme,
  homeAssistantKiosk,
  homeHref,
  jobs,
  jobsHref,
  live,
  releasesHref,
  releasesPage,
  Route,
  route,
  runsHref,
  serverVersion,
  shepherdHref,
  shepherdPage,
  skillsHref,
  skillsPage,
  status,
  toggleHomeAssistantSidebar,
  token,
} from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/layout.ts";
import "./upkeep-activity.ts";
import "./upkeep-attention.ts";
import "./upkeep-attention-item.ts";
import "./upkeep-home.ts";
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

/** One plain count, for a link with nothing to tell apart. */
const counted = (count: number, label: string): ReadonlyArray<Badge> => [
  { count, tone: "accent", label },
];

/** The width in pixels below which the nav moves into the app bar's menu. */
const menuBelow = 900;

/**
 * The width in pixels below which only the first links fit beside the brand
 * and actions, and the rest go in a … menu at the end of the nav.
 */
const moreBelow = 1360;

/** How many links stay in the bar while the rest are in the … menu. */
const keptLinks = 4;

/** A nav link: where it goes, what it's called, whether it's open, and its counts. */
interface NavLink {
  readonly href: string;
  readonly label: string;
  readonly current: boolean;
  readonly badges?: ReadonlyArray<Badge>;
}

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

  readonly #attention = new AtomController(this, () => attention);

  readonly #status = new AtomController(this, () => status);

  readonly #jobs = new AtomController(this, () => jobs);

  readonly #desktopTheme = new AtomController(this, () => desktopTheme);

  // Keeps the server's changes coming for as long as the dashboard is open
  readonly #live = new AtomController(this, () => live);

  readonly #kiosk = new AtomController(this, () => homeAssistantKiosk);

  readonly #narrow = window.matchMedia(`(max-width: ${menuBelow - 0.02}px)`);

  readonly #crowded = window.matchMedia(`(max-width: ${moreBelow - 0.02}px)`);

  readonly #onNarrow = () => this.requestUpdate();

  override connectedCallback() {
    super.connectedCallback();
    this.#narrow.addEventListener("change", this.#onNarrow);
    this.#crowded.addEventListener("change", this.#onNarrow);
  }

  override disconnectedCallback() {
    this.#narrow.removeEventListener("change", this.#onNarrow);
    this.#crowded.removeEventListener("change", this.#onNarrow);
    super.disconnectedCallback();
  }

  override willUpdate() {
    const result = this.#desktopTheme.value;

    if (AsyncResult.isSuccess(result)) offerDesktopTheme(result.value.theme);
  }

  /**
   * Each link's counts, from `summary.ts`, as the Home page's tiles show
   * them. A page that hasn't loaded counts nothing yet.
   */
  #badges() {
    const of = <A, B>(
      result: AsyncResult.AsyncResult<A, unknown>,
      read: (value: A) => B,
      none: B,
    ) => (AsyncResult.isSuccess(result) ? read(result.value) : none);

    const attention = of(this.#attention.value, attentionCounts, undefined);

    return {
      attention: [
        {
          count: attention?.needsYou ?? 0,
          tone: "danger",
          label: "need you",
        },
        {
          count:
            (attention?.approve ?? 0) +
            (attention?.decide ?? 0) +
            (attention?.review ?? 0),
          tone: "accent",
          label: "in the review queue",
        },
      ],
      shepherd: counted(
        of(this.#shepherd.value, shepherdWaiting, 0),
        "waiting on you",
      ),
      skills: counted(of(this.#skills.value, skillsWaiting, 0), "waiting"),
      releases: of(this.#releases.value, releasesDue, []),
      runs: [
        {
          count: of(this.#status.value, failuresWaiting, 0),
          tone: "danger",
          label: "failures waiting on you",
        },
      ],
      jobs: [
        {
          count: of(this.#jobs.value, (jobs) => jobsHeld(jobs).parked, 0),
          tone: "warning",
          label: "parked",
        },
      ],
    };
  }

  /**
   * The links past the first few, in a … menu at the end of the nav, each
   * with its counts in words. It shows as set while one of them is open.
   */
  #more(links: ReadonlyArray<NavLink>) {
    return html`<gw-menu-button
      appearance="plain"
      labels="hide"
      icon=${phDotsThree}
      label="More pages"
      ?active=${links.some((link) => link.current)}
      .items=${links.map((link) => {
        const counts = (link.badges ?? [])
          .filter((badge) => badge.count > 0)
          .map((badge) =>
            badge.label === ""
              ? `${badge.count}`
              : `${badge.count} ${badge.label}`,
          );

        return {
          value: link.href,
          label: link.label,
          checked: link.current,
          ...(counts.length > 0 && { description: counts.join(", ") }),
        };
      })}
      @select=${(event: Event) => {
        const href = chosen(event);

        if (href !== undefined) window.location.assign(href);
      }}
    ></gw-menu-button>`;
  }

  #link({ href, label, current, badges = [] }: NavLink) {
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
    const badges = this.#badges();

    const onAttention =
      Route.$is("Attention")(current) || Route.$is("AttentionItem")(current);

    const onHome = Route.$is("Home")(current);
    const onSkills = Route.$is("Skills")(current);

    const onReleases =
      Route.$is("Releases")(current) || Route.$is("Release")(current);

    const onShepherd =
      Route.$is("Shepherd")(current) || Route.$is("ShepherdPr")(current);

    const onJobs = Route.$is("Jobs")(current) || Route.$is("Job")(current);
    const onRuns = Route.$is("Runs")(current) || Route.$is("Run")(current);

    const kiosk = this.#kiosk.value;
    const narrow = this.#narrow.matches;

    const links: ReadonlyArray<NavLink> = [
      { href: homeHref, label: "Home", current: onHome },
      { href: activityHref, label: "Activity", current: onActivity },
      {
        href: attentionHref,
        label: "Attention",
        current: onAttention,
        badges: badges.attention,
      },
      {
        href: shepherdHref,
        label: "Shepherd",
        current: onShepherd,
        badges: badges.shepherd,
      },
      {
        href: skillsHref,
        label: "Skills",
        current: onSkills,
        badges: badges.skills,
      },
      {
        href: releasesHref,
        label: "Releases",
        current: onReleases,
        badges: badges.releases,
      },
      { href: runsHref, label: "Runs", current: onRuns, badges: badges.runs },
      { href: jobsHref, label: "Jobs", current: onJobs, badges: badges.jobs },
    ];

    // In the app bar's own menu every link has room; between that and a wide
    // screen, the rest go in the … menu
    const crowded = this.#crowded.matches && !narrow;
    const shown = crowded ? links.slice(0, keptLinks) : links;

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
        ${shown.map((link) => this.#link(link))}
        ${crowded ? this.#more(links.slice(keptLinks)) : nothing}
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
            Home: () => html`<upkeep-home></upkeep-home>`,
            Attention: () => html`<upkeep-attention></upkeep-attention>`,
            AttentionItem: ({ url }) =>
              html`<upkeep-attention-item .url=${url}></upkeep-attention-item>`,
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
