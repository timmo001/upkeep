/**
 * The events Worker: GitHub's webhooks, verified and slimmed, onto the
 * `upkeep-events` Queue the server pulls from. C5 re-points it at the new
 * GitHub contracts in wave 4. Until then it refuses every delivery, so
 * don't deploy it from this branch: the live Worker stays on main's build.
 */
export default {
  fetch: () =>
    new Response("The events Worker is being rebuilt", { status: 503 }),
};
