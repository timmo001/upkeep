/** Whether a click on a link is a plain one, for the app to take; a modifier or another button leaves the link to the browser. */
export const isPlainClick = (event: MouseEvent) =>
  event.button === 0 &&
  !event.metaKey &&
  !event.ctrlKey &&
  !event.shiftKey &&
  !event.altKey;
