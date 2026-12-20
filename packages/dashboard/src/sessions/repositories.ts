/**
 * The repositories the server lists, for the left column to name rows after:
 * one `GET` of `repositoriesPath` with the page's token. A server that can't
 * say, or an answer that isn't a list, is no repositories.
 */
import {
  type RepositoryList,
  RepositoryList as RepositoryListSchema,
  repositoriesPath,
} from "@upkeep/api/repositories";
import { bearer } from "@upkeep/api/protocol";
import { Option, Schema } from "effect";

const decode = Schema.decodeUnknownOption(RepositoryListSchema);

/** How often the column asks again, so a rename in dotfiles shows within the hour. */
export const refreshEvery = 15 * 60_000;

/** Whether two answers list the same repositories, so an unchanged one redraws nothing. */
export const sameList = (a: RepositoryList, b: RepositoryList) =>
  JSON.stringify(a) === JSON.stringify(b);

/** The repositories, or `undefined` when the server couldn't be asked, so the last answer stays. */
export const fetchRepositories = async (
  server: string,
  token: string,
): Promise<RepositoryList | undefined> => {
  try {
    const reply = await fetch(new URL(repositoriesPath, server), {
      headers: { authorization: bearer(token) },
      cache: "no-store",
    });

    if (!reply.ok) return undefined;

    return Option.getOrUndefined(decode(await reply.json()));
  } catch {
    return undefined;
  }
};
