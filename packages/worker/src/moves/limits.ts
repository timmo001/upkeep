/**
 * Pure: what a move won't carry, and the words it says so in. A move takes a
 * checkout's unpushed commits and uncommitted changes, up to `mostCarried`;
 * files that look like secrets travel only when git tracks them; and a
 * submodule with changes of its own is refused, since only the checkout's own
 * commit and changes are packed.
 */

/**
 * The most a move carries from its checkouts, measured before anything is
 * stopped: 64 MiB of changed and new files and unpushed commits. A binary
 * patch is base85 inside base64, 1.67 times its size at worst, so the pack
 * stays under about 107 MiB, which with the sessions' transcripts fits the
 * 128 MiB a request body can be (Bun's default). A 1 GB checkout's typical
 * changes are a few megabytes; more is a pile of build output or data that
 * belongs committed and pushed, or left out.
 */
export const mostCarried = 64 * 1024 * 1024;

const mebibytes = (bytes: number) => Math.ceil(bytes / (1024 * 1024));

/** Why the checkouts carry too much, or nothing when `bytes` fits. */
export const sizeRefusal = (bytes: number): string | undefined =>
  bytes <= mostCarried
    ? undefined
    : `Its checkouts have ${mebibytes(bytes)} MiB of changes to carry, more than the ${mebibytes(mostCarried)} MiB a move takes: commit and push what you can, or move what's big out of them`;

/** Why a move can't take these submodules, or nothing when there are none. */
export const submoduleRefusal = (
  names: ReadonlyArray<string>,
): string | undefined =>
  names.length === 0
    ? undefined
    : `${names.join(", ")} ${names.length === 1 ? "has" : "have"} changes a move can't carry: commit and push them first`;

const placeholder = /\.(example|sample|template|dist|defaults?)$/;

/**
 * Whether a file looks like a secret by its name: `.env` and `.env.*` (but not
 * the examples people commit), `*.pem`, `*.key`, `*.p12`, `*.pfx`, and SSH
 * private keys, `id_rsa`, `id_dsa`, `id_ecdsa` and `id_ed25519`.
 */
export const looksSecret = (file: string): boolean => {
  const name = file.slice(file.lastIndexOf("/") + 1).toLowerCase();

  if (name === ".env") return true;

  if (name.startsWith(".env.")) return !placeholder.test(name);

  return (
    /\.(pem|key|p12|pfx)$/.test(name) ||
    /^id_(rsa|dsa|ecdsa|ed25519)$/.test(name)
  );
};
