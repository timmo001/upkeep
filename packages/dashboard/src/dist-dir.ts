/**
 * The built dashboard the browser suites serve: the run's own build folder
 * when `test:tear:dashboard` set DASHBOARD_OUT, so two runs never share one.
 */
import { pathToFileURL } from "node:url";

export const distDir = process.env.DASHBOARD_OUT
  ? pathToFileURL(`${process.env.DASHBOARD_OUT}/`)
  : new URL("../dist/", import.meta.url);
