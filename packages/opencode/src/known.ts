/**
 * What the TUI panel shows of a session, read from the `upkeep` binary: the
 * session's role, owner and the sessions above it. Every failure (no binary,
 * a non-zero exit, output that isn't JSON) is an unknown session, so the panel
 * shows nothing rather than an unhandled rejection.
 */
/* oxlint-disable timmo-effect/prefer-platform-services, anti-slop/no-conditional-empty-object-spread, anti-slop/no-runtime-typeof -- the plugin imports nothing from Upkeep, so it spawns the binary with plain Bun and reads its JSON at the edge */
import { pluginToken } from "./token";

export interface Owner {
  readonly coordinator: string;
  readonly work?: string;
  readonly parent?: string;
}

export interface Known {
  readonly role: string;
  readonly owner: Owner;
  /** The sessions above this one, nearest first. */
  readonly chain: ReadonlyArray<string>;
}

const maxDepth = 6;

/** The binary's JSON output for `args`, with `stdin` on its standard input when given, or undefined when it can't be had. */
export const run = async (args: ReadonlyArray<string>, stdin?: string) => {
  try {
    const token = await pluginToken();

    const child = Bun.spawn([process.env.UPKEEP_BIN ?? "upkeep", ...args], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
      env: {
        ...process.env,
        ...(token === undefined ? {} : { UPKEEP_TOKEN: token }),
      },
    });

    const text = await new Response(child.stdout).text();

    if ((await child.exited) !== 0) return undefined;

    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const ownerOf = async (session: string): Promise<Owner | undefined> => {
  const found = await run(
    ["sessions", "ownerOf", "--json", "-"],
    JSON.stringify({ session }),
  );

  return typeof found?.coordinator === "string" ? found : undefined;
};

export const load = async (session: string): Promise<Known | undefined> => {
  const found = await run(
    ["sessions", "get", "--json", "-"],
    JSON.stringify({ session }),
  );

  if (typeof found?.owner !== "object" || found.owner === null)
    return undefined;

  const { role, owner }: { role: string; owner: Owner } = found;
  const chain: Array<string> = [];

  let parent = owner.parent;

  while (parent !== undefined && chain.length < maxDepth) {
    chain.push(parent);
    parent = (await ownerOf(parent))?.parent;
  }

  return { role, owner, chain };
};
