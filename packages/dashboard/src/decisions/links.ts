/**
 * Where an item's Open button goes: the Log at its run, Work at its piece of
 * work, a wiki page, the chat of one of its sessions, the review sheet at it,
 * a GitHub address the app has a page for, or any other outside it, such as
 * the repository's. One place for it, so the rail and the
 * Decisions sheet send an item's links the same way.
 */
import type { CoordinatorId } from "@upkeep/api/ids";
import { openOutside } from "../android-app.ts";
import type { Open, Selected } from "../shell/contexts.ts";
import { githubTargetOf } from "../shell/github-link.ts";
import type { Link } from "./view.ts";

export const followLink = (
  link: Link,
  coordinator: CoordinatorId | undefined,
  open: Open | undefined,
  selected: Selected | undefined,
) => {
  const { place } = link;

  switch (place.kind) {
    case "run":
      return open?.open({ area: "log", params: { run: place.run } });
    case "work":
      return open?.open({ area: "work", params: { work: place.work } });
    case "wiki":
      return open?.open({ area: "wiki", params: { path: place.path } });
    case "session":
      return open?.leaveThen(() => {
        if (coordinator !== undefined) selected?.select(coordinator);

        selected?.selectSession(place.session);
        open.open("chat");
      });
    case "github": {
      const target = githubTargetOf(place.href);

      return target === undefined
        ? openOutside(place.href)
        : open?.open(target);
    }

    case "review":
      return open?.open({ area: "review", params: { held: place.held } });
    case "commit":
      return open?.open({
        area: "commits",
        params: { commit: { repo: place.repo, sha: place.sha } },
      });
  }
};
