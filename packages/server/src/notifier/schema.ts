/**
 * The Notifier service's tables, written by S12: push subscriptions, the keys
 * of recent notifications, which pop-ups each computer shows, and the
 * server's VAPID key pair. The store's
 * baseline runs these in its fixed order; no other service reads or writes
 * them.
 */
import type { Column } from "../store/baseline.ts";

export const statements: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS push_subscriptions (
    id TEXT PRIMARY KEY,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    label TEXT NOT NULL,
    at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS notify_keys (
    key TEXT PRIMARY KEY,
    at TEXT NOT NULL
  ) STRICT`,
  // A computer with no row is on, with every group
  `CREATE TABLE IF NOT EXISTS notify_computers (
    machine TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL,
    categories TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS vapid (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    public_key TEXT NOT NULL,
    private_key TEXT NOT NULL
  ) STRICT`,
];

/**
 * release-17: 3k. A device's groups as JSON, none stored meaning every one;
 * and the devices a notification was sent to, as a JSON array of
 * subscription ids, so taking it back reaches only them, even after a restart.
 */
export const columns: ReadonlyArray<Column> = [
  { table: "push_subscriptions", name: "categories", type: "TEXT" },
  { table: "notify_keys", name: "phones", type: "TEXT" },
  // The token that subscribed, so a light one's phone gets only its own replies
  { table: "push_subscriptions", name: "token", type: "TEXT" },
  // When it was last turned on, which is what makes its address new
  { table: "push_subscriptions", name: "renewed_at", type: "TEXT" },
];
