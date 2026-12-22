/**
 * The dashboard's theme and mode: Groundwork's page theme, starting on
 * Glazing, with the header's theme picker in step with it. It offers Glazing,
 * then the other core themes, then the optional families, and nothing to
 * import or reset. The boot script shares `themeOptions`, so the stored pick
 * applies before the first paint.
 */
import {
  coreThemeChoices,
  optionalThemeChoices,
  pageTheme,
  type ThemeChoice,
  type ThemeMode,
  themeOptions as pickerOptions,
} from "@timmo001/groundwork-tokens/page";
import { on } from "@timmo001/groundwork-ui/on.ts";
import type { GwThemePicker } from "@timmo001/groundwork-ui/gw-theme-picker.ts";
import { themeOptions } from "../theme-options.ts";

/** Glazing first, then the other core themes, then the optional ones by family. */
const themes: ReadonlyArray<ThemeChoice> = [
  ...coreThemeChoices.filter(({ id }) => id === themeOptions.defaultTheme),
  ...coreThemeChoices.filter(({ id }) => id !== themeOptions.defaultTheme),
  ...optionalThemeChoices,
];

const modes: ReadonlyArray<ThemeMode> = ["auto", "light", "dark", "darker"];

/** The page's theme, set up once for the whole dashboard. */
export const page = pageTheme({ ...themeOptions, themes });

/** The themes on offer by id and name, for the command menu's theme actions. */
export const themeList = () =>
  themes.map(({ id, name }) => ({ id, label: name }));

/** Whether `mode` is one the picker offers. */
export const isMode = (mode: string): mode is ThemeMode =>
  modes.some((entry) => entry === mode);

/** Keep a theme picker in step with the page's theme and mode, both ways. */
export const bindTheme = (picker: GwThemePicker) => {
  const render = () => {
    const { mode, theme, only } = page.state();

    picker.mode = mode;
    picker.theme = theme;
    picker.scheme = only ?? "";
    picker.themes = pickerOptions(themes);
  };

  page.subscribe(render);
  render();

  on(picker, "mode", (event) => {
    if (isMode(event.detail.mode)) page.setMode(event.detail.mode);
  });

  on(picker, "theme", (event) => page.setTheme(event.detail.id));
};
