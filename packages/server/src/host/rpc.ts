/**
 * The part of `ServerRpcs` the server answers so far, and its handlers: one
 * definition for both ways in, the RPC route for the dashboard, CLI and
 * plugin, and each worker's channel. Each part's group joins as it merges,
 * until this is the whole of `ServerRpcs`. The handlers carry the
 * `Authenticated` middleware that reads a request's bearer token; a channel
 * replaces it with the login verified on its upgrade.
 */
import { Authenticated } from "@upkeep/api/auth";
import { Rpcs as AutomationsRpcs } from "@upkeep/api/automations/Rpc";
import { Rpcs as ChecksRpcs } from "@upkeep/api/checks/Rpc";
import { Rpcs as CoordinatorsRpcs } from "@upkeep/api/coordinators/Rpc";
import { Rpcs as GitHubRpcs } from "@upkeep/api/github/Rpc";
import { Rpcs as HeldRpcs } from "@upkeep/api/held/Rpc";
import { Rpcs as InboxRpcs } from "@upkeep/api/inbox/Rpc";
import { Rpcs as InfraRpcs } from "@upkeep/api/infra/Rpc";
import { Rpcs as LiveRpcs } from "@upkeep/api/live/Rpc";
import { Rpcs as LogRpcs } from "@upkeep/api/log/Rpc";
import { Rpcs as MachinesRpcs } from "@upkeep/api/machines/Rpc";
import { Rpcs as NotifierRpcs } from "@upkeep/api/notifier/Rpc";
import { Rpcs as RunsRpcs } from "@upkeep/api/runs/Rpc";
import { Rpcs as SessionsRpcs } from "@upkeep/api/sessions/Rpc";
import { Rpcs as WorkRpcs } from "@upkeep/api/work/Rpc";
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
import * as NotifierHandlers from "../notifier/Handlers.ts";
import * as PairingHandlers from "../pairing/Handlers.ts";
import * as RunsHandlers from "../runs/Handlers.ts";
import * as SessionsHandlers from "../sessions/Handlers.ts";
import * as SettingsHandlers from "../settings/Handlers.ts";
import * as Authenticate from "../tokens/Authenticated.ts";
import * as TokensHandlers from "../tokens/Handlers.ts";
import * as WorkHandlers from "../work/Handlers.ts";

export const group = InfraRpcs.merge(
  LogRpcs,
  CoordinatorsRpcs,
  WorkRpcs,
  HeldRpcs,
  ChecksRpcs,
  AutomationsRpcs,
  MachinesRpcs,
  RunsRpcs,
  GitHubRpcs,
  NotifierRpcs,
  SessionsRpcs,
  LiveRpcs,
  InboxRpcs,
).middleware(Authenticated);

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
  RunsHandlers.layer,
  GitHubHandlers.layer,
  NotifierHandlers.layer,
  SessionsHandlers.layer,
  LiveHandlers.layer,
  InboxHandlers.layer,
  Authenticate.layer,
);
