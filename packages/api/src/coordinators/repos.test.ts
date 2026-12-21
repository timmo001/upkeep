/**
 * What a coordinator's commits are read from: the repositories its remit names
 * and those its open work is in, whole; a repository the remit only names a
 * folder of stays those folders, work in it or not; and each source once.
 */
import { expect, test } from "bun:test";
import { RepoSlug } from "../ids.ts";
import { sourceKey, watchedSources } from "./repos.ts";

const slug = (value: string) => RepoSlug.make(value);

const remit = {
  remit: {
    repos: [slug("timmo001/system-bridge")],
    ownerGlobs: [],
    paths: [
      {
        repo: slug("home-assistant/core"),
        path: "homeassistant/components/system_bridge",
      },
      {
        repo: slug("timmo001/system-bridge"),
        path: "docs",
      },
    ],
    machines: [],
    topics: [],
  },
};

test("a repository the remit only names a folder of is read through the folder, even with work in it", () => {
  const sources = watchedSources(remit, [
    { repos: [slug("home-assistant/core"), slug("timmo001/other")] },
    { repos: [slug("timmo001/other")] },
  ]);

  expect(sources.map(sourceKey)).toEqual([
    "timmo001/other",
    "timmo001/system-bridge",
    "home-assistant/core:homeassistant/components/system_bridge",
  ]);
});
