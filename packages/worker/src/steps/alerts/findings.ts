/** A repository's alerts as the one finding its agent reads. */
import type { RepoSlug } from "@upkeep/api/ids";
import type { Finding } from "@upkeep/api/steps";
import { Option, Schema } from "effect";
import { Vulnerability } from "../deps/dependabot.ts";
import { compareVersions, parseVersion } from "../deps/engine/Planner.ts";
import { replacementFor } from "./replacements.ts";

export const Alert = Schema.Struct({
  number: Schema.Int,
  html_url: Schema.String,
  dependency: Schema.Struct({
    manifest_path: Schema.optionalKey(Schema.NullOr(Schema.String)),
    relationship: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  security_vulnerability: Schema.Struct({
    ...Vulnerability.fields,
    severity: Schema.String,
    vulnerable_version_range: Schema.String,
  }),
});

export type Alert = typeof Alert.Type;

export const fixable = (alert: Alert) => {
  const { package: pkg, first_patched_version: fixed } =
    alert.security_vulnerability;

  return (
    fixed !== null || replacementFor(pkg.ecosystem, pkg.name) !== undefined
  );
};

const severities = ["low", "medium", "high", "critical"];

const higher = (ecosystem: string, a: string | undefined, b: string) => {
  if (a === undefined) return b;

  const versioning = ecosystem === "pip" ? "pep440" : undefined;
  const left = parseVersion(a, versioning);
  const right = parseVersion(b, versioning);

  return left !== undefined &&
    right !== undefined &&
    compareVersions(right, left) > 0
    ? b
    : a;
};

// Type aliases, not interfaces, so a finding's `data` takes them as JSON
type Package = {
  ecosystem: string;
  name: string;
  manifest?: string;
  relationship?: string;
  fixedVersion?: string;
  severity: string;
  replacement?: { name: string; guidance: string };
  alerts: Array<{
    number: number;
    url: string;
    range: string;
    fixedVersion?: string;
  }>;
};

/** Each package once per ecosystem, name and manifest, from the alerts that can be fixed. */
const packagesOf = (alerts: ReadonlyArray<Alert>) => {
  const packages = new Map<string, Package>();

  for (const alert of alerts.filter(fixable)) {
    const vulnerability = alert.security_vulnerability;
    const { ecosystem, name } = vulnerability.package;
    const manifest = alert.dependency.manifest_path ?? undefined;
    const relationship = alert.dependency.relationship ?? undefined;
    const fixed = vulnerability.first_patched_version?.identifier;
    const replacement = replacementFor(ecosystem, name);
    const key = JSON.stringify([ecosystem, name.toLowerCase(), manifest]);

    const found: Package = packages.get(key) ?? {
      ecosystem,
      name,
      ...(manifest !== undefined && { manifest }),
      ...(relationship !== undefined && { relationship }),
      severity: vulnerability.severity,
      ...(replacement !== undefined && { replacement }),
      alerts: [],
    };

    if (fixed !== undefined)
      found.fixedVersion = higher(ecosystem, found.fixedVersion, fixed);

    if (
      severities.indexOf(vulnerability.severity) >
      severities.indexOf(found.severity)
    )
      found.severity = vulnerability.severity;

    found.alerts.push({
      number: alert.number,
      url: alert.html_url,
      range: vulnerability.vulnerable_version_range,
      ...(fixed !== undefined && { fixedVersion: fixed }),
    });

    packages.set(key, found);
  }

  return [...packages.values()];
};

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export const findingOf = (
  repo: RepoSlug,
  alerts: ReadonlyArray<Alert>,
  checks: ReadonlyArray<string>,
): Finding => {
  const packages = packagesOf(alerts);
  const toFix = alerts.filter(fixable).length;
  const unfixable = alerts.length - toFix;
  const names = [...new Set(packages.map((each) => each.name))].join(", ");

  return {
    key: `alerts:${repo}`,
    kind: "alerts",
    repo,
    summary: `${repo}: ${count(toFix, "security alert")} to fix in ${names}${
      unfixable === 0 ? "" : `, ${unfixable} more with no fix yet`
    }`,
    data: {
      packages,
      unfixable,
      thread: `${repo}: security alerts`,
      ...(checks.length > 0 && { checks }),
    },
  };
};

const Passed = Schema.Struct({
  packages: Schema.Array(
    Schema.Struct({
      replacement: Schema.optionalKey(Schema.Struct({ name: Schema.String })),
      alerts: Schema.Array(
        Schema.Struct({
          number: Schema.Int,
          fixedVersion: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
});

const decodePassed = Schema.decodeUnknownOption(Passed);

/** What tells one try from another: each alert's number with what would fix it. */
export const triedKeys = (finding: Finding): ReadonlyArray<string> =>
  Option.match(decodePassed(finding.data), {
    onNone: () => [],
    onSome: ({ packages }) =>
      packages
        .flatMap((each) =>
          each.alerts.map(
            (alert) =>
              `${alert.number}:${alert.fixedVersion ?? each.replacement?.name ?? ""}`,
          ),
        )
        .sort(),
  });
