/**
 * Pure: whether a worker call failed because the worker doesn't have the
 * method, as a worker built before a method existed does. Its RPC server
 * answers an unknown tag with a defect whose text names it, so the call
 * dies rather than failing with a typed error; this reads that defect, so
 * the Sessions service can refuse with `WorkerOutdated` instead of a defect.
 */
import { Cause } from "effect";

export const lacksMethod = (cause: Cause.Cause<unknown>) =>
  cause.reasons
    .filter(Cause.isDieReason)
    .some((reason) => String(reason.defect).includes("Unknown request tag"));
