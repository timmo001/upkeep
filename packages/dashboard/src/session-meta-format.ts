/**
 * Pure, DOM-free formatting helpers for OpenCode session metadata (context
 * pressure, token counts, model labels, cost, durations and state tones),
 * shared across the chat header, session tree, details sheet and worker rows.
 */
import type { Api } from "@upkeep/api";

export type MetaTone = "neutral" | "info" | "success" | "warning" | "danger";

/** Format a token count compactly (e.g. `840`, `84k`, `1.05M`). */
export const formatTokens = (tokens: number): string => {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;

    return `${millions >= 10 ? millions.toFixed(1) : millions.toFixed(2).replace(/\.?0+$/, "")}M`;
  }

  if (tokens >= 1_000) {
    const thousands = tokens / 1_000;

    return `${thousands >= 100 ? Math.round(thousands) : thousands.toFixed(1).replace(/\.0$/, "")}k`;
  }

  return String(Math.round(tokens));
};

/** Compact context percentage string (e.g. `42%`, `74%`), or null when unknown. */
export const formatContextPercent = (
  context: Api.SessionContext,
): string | null =>
  context.pressurePercent === null
    ? null
    : `${Math.round(context.pressurePercent)}%`;

/** Tone for a session's context pressure (`warning` at 70%+, `danger` at 100%+). */
export const contextTone = (
  context: Api.SessionContext,
): "neutral" | "warning" | "danger" => {
  switch (context.pressure) {
    case "at-limit":
      return "danger";
    case "review":
      return "warning";
    case "below-threshold":
    case "unknown":
      return "neutral";
  }
};

/** Human-readable model + variant label (e.g. `Claude Sonnet 5.5 (high)`). */
export const formatModelLabel = (
  modelName: string | null,
  model: Api.ChatModelRef | undefined,
): string | null => {
  const base = modelName ?? model?.id ?? null;

  if (base === null || base === "") return null;

  const variant = model?.variant?.trim() ?? "";

  return variant === "" ? base : `${base} (${variant})`;
};

/**
 * A model's name with its variant after a dot, such as `Opus 5.5 · xhigh`,
 * as the composer's model button and the side panel's session block write it.
 */
export const formatModelVariant = (name: string, variant: string) =>
  variant === "" ? name : `${name} · ${variant}`;

/** Format USD cost when reported and non-zero. */
export const formatCostUsd = (costUsd: number | null): string | null => {
  if (costUsd === null || !Number.isFinite(costUsd) || costUsd <= 0)
    return null;

  if (costUsd < 0.01) return "<$0.01";

  return `$${costUsd.toFixed(2)}`;
};

/** Compact elapsed duration since `sinceMs` (e.g. `42s`, `12m`, `2h 15m`, `3d`). */
export const formatDurationSince = (
  sinceMs: number,
  nowMs: number = Date.now(),
): string => {
  if (sinceMs <= 0) return "";

  const seconds = Math.max(0, Math.floor((nowMs - sinceMs) / 1000));

  if (seconds < 60) return `${seconds}s`;

  const minutes = Math.floor(seconds / 60);

  if (minutes < 60) return `${minutes}m`;

  const hours = Math.floor(minutes / 60);

  if (hours < 24) {
    const remMinutes = minutes % 60;

    return remMinutes === 0 ? `${hours}h` : `${hours}h ${remMinutes}m`;
  }

  const days = Math.floor(hours / 24);
  const remHours = hours % 24;

  return remHours === 0 ? `${days}d` : `${days}d ${remHours}h`;
};

/** Human-readable label for a chat or task session state. */
export const sessionStateLabel = (
  state: Api.ChatSessionState | Api.TaskSessionState,
): string => {
  switch (state) {
    case "working":
    case "running":
      return "Working";
    case "blocked":
      return "Blocked";
    case "idle":
      return "Idle";
    case "finished":
      return "Finished";
    case "succeeded":
      return "Done";
    case "failed":
      return "Failed";
    case "interrupted":
      return "Stopped";
    case "archived":
      return "Archived";
  }
};

/** Groundwork tone for a chat or task session state. */
export const sessionStateTone = (
  state: Api.ChatSessionState | Api.TaskSessionState,
): MetaTone => {
  switch (state) {
    case "working":
    case "running":
      return "info";
    case "blocked":
    case "failed":
      return "danger";
    case "succeeded":
      return "success";
    case "interrupted":
      return "warning";
    case "idle":
    case "finished":
    case "archived":
      return "neutral";
  }
};
