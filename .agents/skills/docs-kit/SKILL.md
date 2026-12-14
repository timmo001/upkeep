---
name: docs-kit
description: Use @timmo001/docs-kit to set up or change a timmo001 documentation site. Apply when creating a Blume docs site, editing its blume.config.ts, components.ts or theme.css, deploying it with Alchemy, changing the home banner, header GitHub link or changelog, or generating share cards, social previews, logo PNGs or Apple touch icons from a site's SVG logo.
compatibility: Requires Bun or Node with @timmo001/docs-kit. The blume entry point requires the Blume version in the package's peerDependencies; brand images use sharp.
---

# Docs Kit

Use `@timmo001/docs-kit` for the parts every docs site shares. Keep content,
sidebars, logos, illustrations and reference generators in the site.

## Read the current contract

Check the site's manifest and lockfile for the installed docs-kit and Blume
versions, then read the installed package README and exports. If they differ
from the [README](https://github.com/timmo001/groundwork/blob/main/packages/docs-kit/README.md)
on `main`, follow the installed release.

## Set up or change a site

1. Install with `bun add -E @timmo001/docs-kit`, matching the package's Blume
   peer version.
2. Build `blume.config.ts` with `docsConfig` from `@timmo001/docs-kit/blume`,
   passing `title`, `description`, `site`, `github` and the sidebar. Only set
   other options where the site differs from the defaults the README lists.
   The site publishes the repository's `skills/` at
   `/.well-known/agent-skills/` by default; set `agents.skills` only when the
   skills live somewhere else. It also reads the repository's GitHub releases
   into a `/changelog` timeline with a Changelog link in the sidebar; pass
   `releases` options to tune it, or `releases: false` for a repository that
   doesn't cut releases, which writes `type: changelog` pages in
   `src/content/docs/changelog/` instead. Either way the notes follow the
   [release notes format](https://groundwork.timmo.dev/workflow/conventions/release-notes).
3. Import the components directly in `components.ts`. Blume reads that file
   without running it, so re-exports or helper functions there won't work.
4. Start `theme.css` with `@import "@timmo001/docs-kit/blume/theme.css";`, then
   the app's Groundwork theme, such as
   `@import "@timmo001/docs-kit/blume/themes/bridge.css";` (Base until the app
   has its own), and the theme's font files. An app whose own theme isn't in
   Groundwork's set renders its stylesheet with `blumeThemeCss` from
   `@timmo001/groundwork-tokens/runtime` in a site script, which writes it into
   `theme.css` between marker comments, as the docs-kit README shows, with
   the `css` `runtimeTheme` returns beside it, since the theme picker's
   controls read the Groundwork tokens under the site theme's id, and
   `blumeThemesCss` too to offer it in the theme picker. Blume
   copies `theme.css` into its build folder, so a relative `@import` of a
   generated file breaks the build. Leave `theme.accent` out of the
   config. Put site overrides, such as the `--home-banner-*` properties, after
   them. `HeaderSearch` brings a Light, Dark and Darker picker; to offer more
   themes, import `themes/all.css` too and pass `themes` to `HeaderSearch` from
   a wrapper, as the README shows, from `themeChoices(<site theme>)`: the
   site's own theme first with no heading, then Groundwork's core themes,
   then the optional ones under their `family`. For a site in another language, pass
   `label`, `modeLabel`, `modeLabels`, `unavailableHint` and `githubLabel` to
   `HeaderSearch`.
5. Generate brand images with `writeBrandImages` from a site script rather than
   a copied generator. Commit the PNGs it writes. Remind the user that GitHub's
   social preview needs a manual upload.
6. Deploy the built site from an Alchemy stack in `alchemy.run.ts`, spreading
   `blumeWorker` from `@timmo001/docs-kit/blume/worker` into a
   `Cloudflare.Worker` with the site's name and domain, as the README shows.
   Ask before each deploy. Adopt an existing Worker by piping its resource
   through `Alchemy.AdoptPolicy.adopt(true)`, as `docs/alchemy.run.ts` does.
   The deploy workflow also runs on `release: published`, so each release
   reaches the changelog.

## Change the package

Make shared changes in the [Groundwork repository](https://github.com/timmo001/groundwork)
rather than copying files into one site, following `groundwork-changes`: move
the session into a local Groundwork checkout first and back to the site after
the release, and add each change as an option with today's behavior as its
default so every site can still set its own. Check a component, theme or config
change by building a site against a packed tarball: linked installs break
Astro's style compilation.

## Verify

Run the site's own checks and a strict build. When the banner, header or theme
changed, check the built home page has the banner and header link, and that
the theme rules are in the CSS. When the changelog changed, check the build
wrote `/changelog` and a page per release under `dist/client/changelog/`.
