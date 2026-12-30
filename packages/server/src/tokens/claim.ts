/** Saying which sign-ins are the user's, told in the Log and the Inbox. */
import { CoordinatorId } from "@upkeep/api/ids";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import type { ClaimTokens } from "@upkeep/api/infra/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import { Effect } from "effect";

export const claim = Effect.fn("Tokens.claim")(function* (input: ClaimTokens) {
  const infra = yield* Infra.Service;
  const log = yield* Log;
  const inbox = yield* Inbox;

  const picked = yield* infra.claimTokens(input);
  const { name } = yield* infra.whoami();
  const text = `These sign-ins were said to be yours, from “${name}”, and can now approve what's opened in your name: ${picked.map((each) => `“${each.name}”`).join(", ")}. It isn't asked again while one of them can.`;

  yield* log.append({ kind: "system", notable: true, level: "warn", text });

  yield* inbox
    .send({
      subject: "Sign-ins that can approve",
      coordinator: CoordinatorId.make("general"),
      body: text,
    })
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Couldn't tell the Inbox", cause),
      ),
    );

  return picked;
});
