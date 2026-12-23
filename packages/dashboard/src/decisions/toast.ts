/**
 * What an answer says back: one Groundwork toast at a time, announced and
 * gone by itself, in the one `gw-toaster` kept on the page. A toast sits over
 * the page in the top layer, so saying "Answered" moves nothing: no row is
 * added to a list to say it. A second answer while one shows takes its place
 * rather than stacking under it, so ten answers in a row read as one line
 * that changes.
 */
import "@timmo001/groundwork-ui/define/gw-toast.ts";
import { GwToaster } from "@timmo001/groundwork-ui/gw-toast.ts";

/** How long a toast shows. */
const duration = 3500;

const mark = "data-held-toaster";

/** The page's one toaster, made the first time something is said and made again when one is still showing, so the new toast replaces it. */
const toaster = (): GwToaster => {
  const found = document.querySelector(`gw-toaster[${mark}]`);
  const now = Date.now();

  if (found instanceof GwToaster && Number(found.dataset["until"]) < now)
    return found;

  found?.remove();

  const made = document.createElement("gw-toaster");

  made.setAttribute(mark, "");
  made.duration = duration;
  // A warning or danger toast outlasts `duration`
  made.max = 1;
  document.body.append(made);

  return made;
};

export const announce = (
  message: string,
  tone: "neutral" | "success" | "warning" | "danger" = "neutral",
) => {
  const target = toaster();

  target.dataset["until"] = String(Date.now() + duration);
  target.show(message, tone);
};
