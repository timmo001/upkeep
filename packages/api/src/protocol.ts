/**
 * The protocol workers, the CLI, the plugin and the dashboard speak with the
 * server. Raise it with any change to an RPC group's shape; the server
 * refuses a worker on another protocol, and a release ships in the same
 * rollout so mise-installed workers can catch up.
 */
export const protocol = 15;
