/**
 * A placeholder for an area not built yet: its title in a labelled section,
 * so the shell's layout and the browser suites have something to find.
 */
import { html, LitElement } from "lit";

export const placeholder = (tag: string, title: string) => {
  if (customElements.get(tag) !== undefined) return;

  customElements.define(
    tag,
    class extends LitElement {
      override render() {
        return html`<section aria-label=${title}><h2>${title}</h2></section>`;
      }
    },
  );
};
