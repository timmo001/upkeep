/**
 * The popup: what to ask about the page's issue or pull request, or the link
 * the right-click menu was used on, with screenshots and tests for a pull
 * request, then the queued run with a link to it on the dashboard.
 */
import { Domain } from "@upkeep/api";
import { Option, Schema } from "effect";
import {
  assistTarget,
  pendingTarget,
  type QueuedRun,
  sendToUpkeep,
  shortName,
} from "./upkeep";

const element = <T extends HTMLElement>(id: string, type: new () => T): T => {
  const found = document.getElementById(id);

  if (!(found instanceof type)) throw new Error(`Missing #${id}`);

  return found;
};

const form = element("assist", HTMLFormElement);
const status = element("status", HTMLParagraphElement);
const target = element("target", HTMLSpanElement);

/** A form field's value, or whether a checkbox is ticked, by its name. */
const field = (name: string) => {
  const found = form.elements.namedItem(name);

  return found instanceof HTMLInputElement ||
    found instanceof HTMLTextAreaElement
    ? found
    : undefined;
};

/** Whether "Hold for my approval" is ticked. */
const held = () => {
  const box = field("hold");

  return box instanceof HTMLInputElement && box.checked;
};

const showStatus = (text: string, state: "info" | "error" = "info") => {
  status.replaceChildren(text);
  status.dataset.state = state;
};

/**
 * The run, with a link to it: a new one, or the one already going for the
 * URL, which the server returns instead of a second.
 */
const showRun = (run: QueuedRun) => {
  const link = document.createElement("a");

  link.href = run.href;
  link.textContent = "Open it in the dashboard";
  link.addEventListener("click", (event) => {
    event.preventDefault();
    void chrome.tabs.create({ url: run.href });
  });

  status.dataset.state = "info";
  status.replaceChildren(
    `Run ${run.id} is ${run.state}. The draft comes to your Inbox. `,
    link,
  );
};

/** The link the right-click menu left, once, or else the active tab's page. */
const findTarget = async () => {
  const stored = await chrome.storage.session.get(pendingTarget);

  await chrome.storage.session.remove(pendingTarget);

  const left = Schema.decodeUnknownOption(Domain.AssistUrl)(
    stored[pendingTarget],
  );

  if (Option.isSome(left)) return left.value;

  const [tab] = await chrome.tabs.query({
    active: true,
    lastFocusedWindow: true,
  });

  return assistTarget(tab?.url);
};

const submit = async (url: string) => {
  const text = (name: string) => field(name)?.value.trim() ?? "";

  // Only the boxes shown for this kind of page count
  const chosen = Domain.evidenceFor(url).filter((name) => {
    const box = field(name);

    return box instanceof HTMLInputElement && box.checked;
  });

  const ask = text("ask") || Domain.evidenceAsk(chosen);
  const agent = text("agent");

  if (ask === "") {
    showStatus("Say what to ask, or tick one of the boxes.", "error");

    return;
  }

  const button = form.querySelector("button");

  if (button !== null) button.disabled = true;

  showStatus("Queueing…");

  try {
    const { run } = await sendToUpkeep({
      type: "assist",
      url,
      ask,
      ...(chosen.length > 0 && { evidence: chosen }),
      ...(held() && { hold: true }),
      ...(agent !== "" && { agent }),
    });

    if (run === undefined) throw new Error("Upkeep queued nothing");

    showRun(run);
  } catch (error: unknown) {
    showStatus(
      error instanceof Error ? error.message : "Upkeep couldn't queue it",
      "error",
    );

    if (button !== null) button.disabled = false;
  }
};

const start = async () => {
  const url = await findTarget();

  if (url === undefined) {
    showStatus("Open a GitHub issue or pull request to assist with it.");

    return;
  }

  target.textContent = shortName(url);

  // The boxes that fit this page: an issue's or a pull request's
  const fits = Domain.evidenceFor(url);

  for (const kind of Domain.AssistEvidence.literals) {
    const box = field(kind)?.closest("label");

    if (box) box.hidden = !fits.includes(kind);
  }

  form.hidden = false;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submit(url);
  });

  // Say up front when Upkeep can't be reached, rather than after the ask
  try {
    await sendToUpkeep({ type: "status" });
  } catch (error: unknown) {
    showStatus(
      error instanceof Error ? error.message : "Upkeep can't be reached",
      "error",
    );
  }
};

void start();
