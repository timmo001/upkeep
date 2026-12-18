/**
 * The dashboard built into the binary. The macro builds it while the binary
 * is bundled, or when the server loads from source, so only the production
 * entry imports this module; tests use `DashboardFiles.fromDirectory`.
 */
import { bundleDashboard } from "@upkeep/dashboard/bundle" with { type: "macro" };
import { DashboardFiles } from "./DashboardFiles.ts";

export const layer = DashboardFiles.fromBundle(bundleDashboard());
