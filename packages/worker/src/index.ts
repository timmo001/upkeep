/** The worker that runs Upkeep's jobs, and what each job does. */
import { layer as cliLayer } from "@timmo001/effect-gh/cli";
import { Layer } from "effect";
import { machineLayer } from "./GitHubApp";
import { layer as herdrLayer } from "./workers/Herdr";
import { Workers as WorkersService } from "./workers/Workers";

export * as RunLog from "./RunLog";

export * as Relay from "./Relay";

export { Reporter } from "./Reporter";

/**
 * `gh`, for cloning, and GitHub's API, which jobs read through, both on the
 * machine's own login.
 */
export const ghLayer = () => machineLayer.pipe(Layer.provideMerge(cliLayer()));

export { handlers } from "./handlers";

/** Dependency lookups kept for every run on the worker, built once for it. */
export { Lookups } from "./deps/Datasources";

export { selfUpdate } from "./jobs/machine";

export * as Outages from "./Outages";

/** Reading Shepherd's pull requests, for the CLI's watch and reviews. */
export * as ShepherdPullRequests from "./shepherd/PullRequests";

export * as Worker from "./Worker";

/** The workers the coordinator agent starts, headless or in Herdr panes. */
export * as Workers from "./workers/Workers";

/** Headless workers on other machines, and the order that picks where each starts. */
export * as Remote from "./workers/Remote";

/** How this machine's watcher reads its own headless workers, for one elsewhere. */
export { observeHere } from "./workers/Watch";

/** `Workers` with Herdr as its pane connector. */
export const workersLayer = WorkersService.layer.pipe(
  Layer.provide(herdrLayer),
);
