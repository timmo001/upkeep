/**
 * The upkeep plugin's TUI part, built to `dist/tui.js`: a sidebar block
 * showing the session's coordinator, work and owner chain. It reads them from
 * the `upkeep` binary (`upkeep sessions get --json`) and calls nothing that
 * changes state. A session Upkeep doesn't know shows nothing.
 */
/* oxlint-disable anti-slop/no-conditional-empty-object-spread, anti-slop/no-runtime-typeof -- the panel reads the binary's JSON output at its edge */
import { Plugin } from "@opencode/plugin/tui";
import { createEffect, createSignal, For, Show } from "solid-js";

interface Owner {
  readonly coordinator: string;
  readonly work?: string;
  readonly parent?: string;
}

interface Known {
  readonly role: string;
  readonly owner: Owner;
  /** The sessions above this one, nearest first. */
  readonly chain: ReadonlyArray<string>;
}

const maxDepth = 6;

const run = async (args: ReadonlyArray<string>) => {
  const child = Bun.spawn([process.env.UPKEEP_BIN ?? "upkeep", ...args], {
    stdout: "pipe",
    stderr: "ignore",
    stdin: "ignore",
    env: {
      ...process.env,
      ...(process.env.UPKEEP_PLUGIN_TOKEN === undefined
        ? {}
        : { UPKEEP_TOKEN: process.env.UPKEEP_PLUGIN_TOKEN }),
    },
  });

  const text = await new Response(child.stdout).text();

  if ((await child.exited) !== 0) return undefined;

  return JSON.parse(text);
};

const ownerOf = async (session: string): Promise<Owner | undefined> => {
  const found = await run([
    "sessions",
    "ownerOf",
    "--json",
    JSON.stringify({ session }),
  ]);

  return typeof found?.coordinator === "string" ? found : undefined;
};

const load = async (session: string): Promise<Known | undefined> => {
  const found = await run([
    "sessions",
    "get",
    "--json",
    JSON.stringify({ session }),
  ]);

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

export default Plugin.define({
  id: "upkeep",
  setup(context) {
    return context.ui.slot({
      append: "sidebar.content",
      render: (input) => {
        const [known, setKnown] = createSignal<Known | undefined>(undefined);

        createEffect(
          () => input.sessionID,
          (session) => {
            void load(session).then(setKnown);
          },
        );

        return (
          <Show when={known()}>
            {(each) => (
              <box flexDirection="column">
                <text>Upkeep: {each().role}</text>
                <text>Coordinator: {each().owner.coordinator}</text>
                <Show when={each().owner.work}>
                  {(work) => <text>Work: {work()}</text>}
                </Show>
                <Show when={each().chain.length > 0}>
                  <text>Owned through:</text>
                  <For each={each().chain}>
                    {(parent) => <text> {parent}</text>}
                  </For>
                </Show>
              </box>
            )}
          </Show>
        );
      },
    });
  },
});
