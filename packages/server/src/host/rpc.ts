/**
 * The handlers for all of `ServerRpcs`: one definition for both ways in, the
 * RPC route for the dashboard, CLI and plugin, and each worker's channel. The
 * handlers carry the
 * `Authenticated` middleware that reads a request's bearer token; a channel
 * replaces it with the login verified on its upgrade.
 */
import { Layer } from "effect";
import * as AutomationsHandlers from "../automations/Handlers.ts";
import * as BackupsHandlers from "../backups/Handlers.ts";
import * as ChecksHandlers from "../checks/Handlers.ts";
import * as CoordinatorsHandlers from "../coordinators/Handlers.ts";
import * as GitHubHandlers from "../github/Handlers.ts";
import * as HeldHandlers from "../held/Handlers.ts";
import * as InboxHandlers from "../inbox/Handlers.ts";
import * as LiveHandlers from "../live/Handlers.ts";
import * as LogHandlers from "../log/Handlers.ts";
import * as MachinesHandlers from "../machines/Handlers.ts";
import * as MovesHandlers from "../moves/Handlers.ts";
import * as NotifierHandlers from "../notifier/Handlers.ts";
import * as PairingHandlers from "../pairing/Handlers.ts";
import * as RequestsHandlers from "../requests/Handlers.ts";
import * as SummaryHandlers from "../summary/Handlers.ts";
import * as RunsHandlers from "../runs/Handlers.ts";
import * as SessionsHandlers from "../sessions/Handlers.ts";
import * as SettingsHandlers from "../settings/Handlers.ts";
import * as Authenticate from "../tokens/Authenticated.ts";
import * as TokensHandlers from "../tokens/Handlers.ts";
import * as WikiHandlers from "../wiki/Handlers.ts";
import * as WorkHandlers from "../work/Handlers.ts";

export const handlers = Layer.mergeAll(
  SettingsHandlers.layer,
  TokensHandlers.layer,
  PairingHandlers.layer,
  BackupsHandlers.layer,
  LogHandlers.layer,
  CoordinatorsHandlers.layer,
  WorkHandlers.layer,
  HeldHandlers.layer,
  ChecksHandlers.layer,
  AutomationsHandlers.layer,
  MachinesHandlers.layer,
  MovesHandlers.layer,
  RunsHandlers.layer,
  SummaryHandlers.layer,
  GitHubHandlers.layer,
  NotifierHandlers.layer,
  SessionsHandlers.layer,
  LiveHandlers.layer,
  InboxHandlers.layer,
  WikiHandlers.layer,
  RequestsHandlers.layer,
  Authenticate.layer,
);
