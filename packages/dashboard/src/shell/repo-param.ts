/**
 * The repository the Pull requests and Commits sheets are filtered to, kept in
 * the page's `?repo=`: a link can open either sheet on one repository, the
 * address follows the filter as it changes, and the filter follows the address
 * on Back and Forward, as `?item=` does for the picked pull request. The shell
 * drops it whenever the sheet changes, so it never outlives the sheet it
 * filters.
 */
import { RepoSlug } from "@upkeep/api/ids";
import { Option, Schema } from "effect";

const decodeRepo = Schema.decodeUnknownOption(RepoSlug);

/** The repository the address names, when it names a valid one. */
export const repoInAddress = () =>
  Option.getOrUndefined(
    decodeRepo(new URL(location.href).searchParams.get("repo")),
  );

/** Writes the filter over the address's own entry, or takes it out when there is none. */
export const keepRepoInAddress = (repo: string | undefined) => {
  const url = new URL(location.href);

  if (url.searchParams.get("repo") === (repo ?? null)) return;

  if (repo === undefined) url.searchParams.delete("repo");
  else url.searchParams.set("repo", repo);

  history.replaceState(history.state, "", url);
};

/**
 * Hands `apply` the repository the address names whenever Back or Forward
 * lands on an entry of `sheet`, so a mounted sheet's filter follows the
 * address as `?item=` does, and returns what stops listening. An entry of
 * another sheet is the shell's to change, not this sheet's.
 */
export const followRepoInAddress = (
  sheet: string,
  apply: (repo: RepoSlug | undefined) => void,
) => {
  const onPop = () => {
    if (new URL(location.href).searchParams.get("sheet") !== sheet) return;

    const repo = repoInAddress();

    apply(repo);
    keepRepoInAddress(repo);
  };

  window.addEventListener("popstate", onPop);

  return () => window.removeEventListener("popstate", onPop);
};
