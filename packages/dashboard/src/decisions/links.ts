/**
 * Where an item's Open button goes: the Log at its run, Work at its piece of
 * work, a wiki page, the chat of one of its sessions, the review sheet at it,
 * the pull request or issue on the Pull requests sheet, or the repository on
 * GitHub in a new tab. One place for it, so the rail and the
 * Decisions sheet send an item's links the same way.
 */
import type { CoordinatorId } from "@upkeep/api/ids";
import type { Open, Selected } from "../shell/contexts.ts";
import { itemUrlOf } from "../shell/item-link.ts";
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
      if (coordinator !== undefined) selected?.select(coordinator);

      selected?.selectSession(place.session);

      return open?.open("chat");
    case "github": {
      const item = itemUrlOf(place.href);

      return item === undefined
        ? void window.open(place.href, "_blank", "noopener")
        : open?.open({ area: "pull-requests", params: { item } });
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
