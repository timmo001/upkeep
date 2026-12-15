/**
 * How Upkeep finds another machine in Herdr's saved machines, by label
 * ignoring case or else by SSH host, and refuses a missing, doubled or
 * turned-off one in words a person can act on; that a session on the
 * worker's own machine never goes looking; and that the command a pane
 * types to open a session elsewhere survives both shells it passes through.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { elsewhere } from "../jobs/launch";
import { type HerdrMachine, herdrMachineFor, sshOpenCommand } from "./Herdr";
import { WorkerFailed } from "./Panes";

/** Made-up machines: a label, and the host its SSH target names. */
const names = ["box", "lab", "den", "attic"] as const;

const savedGen = gen
  .record({
    label: gen.constantFrom("Box", "LAB", "den", "Lab Two", "[X] Box"),
    host: gen.constantFrom("box", "lab", "den", "shed"),
    user: gen.option(gen.constantFrom("me", "root")),
    domain: gen.option(gen.constantFrom(".lan", ".example.internal")),
    port: gen.option(gen.constantFrom(22, 2222)),
    scheme: gen.bool(),
    enabled: gen.bool(),
  })
  .map((one) => ({
    host: one.host,
    entry: {
      label: one.label,
      target: `${one.scheme ? "ssh://" : ""}${one.user === null ? "" : `${one.user}@`}${one.host}${one.domain ?? ""}${one.port === null ? "" : `:${one.port}`}`,
      enabled: one.enabled,
    },
  }));

const casings = {
  lower: (name: string) => name,
  upper: (name: string) => name.toUpperCase(),
  title: (name: string) => `${name.slice(0, 1).toUpperCase()}${name.slice(1)}`,
};

type Casing = keyof typeof casings;

const casingGen = gen.constantFrom<Casing>("lower", "upper", "title");

/** Why a lookup failed, or null when it found a machine. */
const failureOf = (found: HerdrMachine | WorkerFailed) =>
  found instanceof WorkerFailed ? found.message : null;

propTest(
  "a machine is found by its label ignoring case, else by its SSH host, and only when it's on",
  property(
    gen.array(savedGen, { minLength: 0, maxLength: 5 }),
    gen.constantFrom(...names),
    casingGen,
    (drawn, name, how) => {
      const saved: Array<HerdrMachine> = drawn.map((one, index) => ({
        id: `id${index}`,
        ...one.entry,
      }));

      const asked = casings[how](name);

      // What should match, worked out from how each entry was made
      const byLabel = saved.filter((each) => each.label.toLowerCase() === name);
      const byHost = saved.filter((_, index) => drawn[index]?.host === name);
      const [one, ...others] = byLabel.length > 0 ? byLabel : byHost;

      const found = herdrMachineFor(asked, saved);
      const failure = failureOf(found);

      if (one === undefined) {
        expect(failure).toContain(asked);
        expect(failure).toContain("herdr machine add");

        return;
      }

      if (others.length > 0) {
        expect(failure).toContain("more than one");

        return;
      }

      if (!one.enabled) {
        expect(failure).toContain(asked);
        expect(failure).toContain(`herdr machine enable ${one.id}`);

        return;
      }

      // Herdr gets the saved machine's own id, never Upkeep's name for it
      expect(failure).toBeNull();
      expect(found).toEqual(one);
    },
  ),
);

propTest(
  "a session on the worker's own machine opens here, whatever the case of its name",
  property(
    gen.constantFrom(...names),
    casingGen,
    gen.option(gen.constantFrom(...names, "")),
    casingGen,
    (worker, workerCase, machine, machineCase) => {
      const given = machine === null ? null : casings[machineCase](machine);
      const other = elsewhere(casings[workerCase](worker), given);

      // Only another machine is looked up in Herdr; this one never is
      expect(other).toBe(
        machine === null || machine === "" || machine === worker ? null : given,
      );
    },
  ),
);

test("Herdr's own label wins over another machine's host", () => {
  const hosted = {
    id: "a",
    label: "Other",
    target: "me@box.lan",
    enabled: true,
  };

  const labelled = {
    id: "b",
    label: "Box",
    target: "me@elsewhere.lan",
    enabled: true,
  };

  expect(herdrMachineFor("box", [hosted, labelled])).toEqual(labelled);
});

/** Run `script` in sh with `SHELL` set to a stand-in that prints the command it's given. */
const sh = (script: string, shell: string) =>
  spawnSync("sh", ["-c", script], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", SHELL: shell },
  });

const pathGen = gen.stringOf(
  gen.constantFrom("a", "Z", "/", " ", "'", '"', "$", "`", "\\", ";", "é"),
  { minLength: 1, maxLength: 12 },
);

propTest(
  "the command for a session elsewhere reaches the other machine's OpenCode unchanged",
  property(
    gen.constantFrom("me@box.lan", "ssh://root@box:2222"),
    gen.constantFrom("ses_1a2B", "ses_x'y"),
    pathGen,
    (target, session, directory) => {
      const command = sshOpenCommand(target, session, directory);
      const prefix = "env HERDR_AGENT=opencode ssh -t ";

      expect(command.startsWith(prefix)).toBe(true);

      const folder = mkdtempSync(join(tmpdir(), "upkeep-herdr-"));

      try {
        // This machine's shell: the words SSH gets
        const words = sh(
          `set -- ${command.slice(prefix.length)}; printf '%s\\0' "$@"`,
          "/bin/sh",
        ).stdout.split("\0");

        expect(words[0]).toBe(target);
        expect(words).toHaveLength(3);

        // The other machine's shell: where it goes and what its own shell runs
        const shell = join(folder, "shell");

        writeFileSync(shell, `#!/bin/sh\nprintf 'ran:%s' "$2"\n`);
        chmodSync(shell, 0o755);

        const there = sh(
          `cd() { printf 'cd:%s\\n' "$1"; }; ${words[1]}`,
          shell,
        ).stdout;

        expect(there).toContain(`cd:${directory}\n`);

        // And that shell runs OpenCode on exactly this session
        const ran = there.slice(there.indexOf("ran:") + 4);

        const opened = sh(
          `opencode() { printf '%s|%s' "$1" "$2"; }; ${ran}`,
          "/bin/sh",
        ).stdout;

        expect(opened).toBe(`--session|${session}`);
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },
  ),
);
