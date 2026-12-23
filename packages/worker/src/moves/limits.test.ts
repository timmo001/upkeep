/** Which files a move or a copy leaves behind for looking like secrets. */
import { expect, test } from "bun:test";
import { looksSecret } from "./limits.ts";

test("secrets are told by name, and the source and examples beside them travel", () => {
  const secret = [
    ".env",
    ".env.local",
    ".envrc",
    ".npmrc",
    ".netrc",
    ".pgpass",
    "certs/server.pem",
    "release.jks",
    "app/debug.keystore",
    "kubeconfig",
    "gcp/credentials.json",
    "secrets.json",
    "service-account.json",
    ".ssh/id_ed25519",
    "id_ed25519_work",
    "id_rsa.old",
    "id_ecdsa-deploy",
  ];

  const travels = [
    ".env.example",
    ".envrc.example",
    ".npmrc.template",
    "id_ed25519.pub",
    "id_ed25519_work.pub",
    "id_rsa.example",
    "id_rsaparser.ts",
    "secrets-page.json",
    "old-credentials.json",
    "kubeconfig.ts",
    "package.json",
  ];

  expect([...secret, ...travels].filter(looksSecret)).toEqual(secret);
});
