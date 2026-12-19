/**
 * The upkeep plugin's TUI part, built to `dist/tui.js`: a sidebar block
 * showing the session's coordinator, work and owner chain. It reads them from
 * the `upkeep` binary (`upkeep sessions get --json`) and calls nothing that
 * changes state. A session Upkeep doesn't know shows nothing, and the block
 * never shows the previous session's data while the next one loads.
 */
import { Plugin } from "@opencode/plugin/tui";
import { createEffect, createSignal, For, Show } from "solid-js";
import { type Known, load } from "./known";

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
            let cancelled = false;

            setKnown(undefined);

            void load(session)
              .catch(() => undefined)
              .then((found) => {
                if (!cancelled) setKnown(found);
              });

            return () => {
              cancelled = true;
            };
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
