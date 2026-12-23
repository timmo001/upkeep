/**
 * Hides the secrets a command, script or message carries, before any of it is
 * stored or shown. Names, headers and addresses stay, so what's being passed
 * is still plain.
 */

export const redacted = "[redacted]";

/** A value that only names where a secret comes from, or is already hidden. */
const reference = /^(?:["']?)(?:\$|`|<|\[redacted\]|\*\*\*|~\/|\.\.?\/)/;

/** What a secret typed out looks like, so `token = sys.argv[1]` stays as it is. */
const literal = (value: string) =>
  /^(["']).{6,}\1$/s.test(value) ||
  (/^[A-Za-z0-9_\-+/=.~%!@^*]{8,}$/.test(value) &&
    /\d/.test(value) &&
    !value.startsWith("/"));

const quoted = `"(?:\\\\.|[^"\\\\])*"|'[^']*'`;

/** A variable in capitals, as the environment names them: any value typed out is hidden. */
const variable = new RegExp(
  `\\b((?:[A-Z][A-Z0-9_]*_)?(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY)(?:_[A-Z0-9]+)??|[A-Z][A-Z0-9_]*_KEY)(["']?\\s*(?:=|:)\\s*)(${quoted}|[^\\s;&|()"',}]+)`,
  "g",
);

/** A key, flag or query parameter named for a secret, in any case. */
const named = new RegExp(
  `((?:token|secret|password|passwd|api[_-]?key|access[_-]?key|client[_-]?secret)["']?(?:\\s*[=:]\\s*)|--(?:token|secret|password|api-key)\\s+)(${quoted}|[^\\s;&|()"',}]+)`,
  "gi",
);

const header =
  /((?:authorization|x-api-key|x-auth-token|cookie)["']?\s*[:=]\s*["']?(?:(?:bearer|basic|token)\s+)?)([^\s"',$`<[]{4,})/gi;

const bearer = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{16,})/g;

const userinfo = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@'"]*:)([^\s/@'"$]+)@/gi;

const curlUser = /((?:\s-u|\s--user)\s+["']?[^\s:'"$]+:)([^\s'"$]+)/g;

const prefixed =
  /(?<![A-Za-z0-9_-])(?:(?:upk|ghp|gho|ghs|ghu|ghr|github_pat)_[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{8,}|AIza[A-Za-z0-9_-]{30,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g;

const privateKey =
  /(-----BEGIN [A-Z ]*PRIVATE KEY-----)[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g;

const keep = (all: string, name: string, value: string) =>
  reference.test(value) ? all : `${name}${redacted}`;

export const redactSecrets = (text: string): string =>
  text
    .replace(privateKey, `$1\n${redacted}\n$2`)
    .replace(prefixed, redacted)
    .replace(header, (all, name: string, value: string) =>
      /^(?:bearer|basic|token)$/i.test(value) ? all : keep(all, name, value),
    )
    .replace(bearer, `$1${redacted}`)
    .replace(userinfo, `$1${redacted}@`)
    .replace(curlUser, (all, name: string, value: string) =>
      /^\d+$/.test(value) ? all : keep(all, name, value),
    )
    .replace(variable, (all, name: string, join: string, value: string) =>
      reference.test(value) || value === '""' || value === "''"
        ? all
        : `${name}${join}${redacted}`,
    )
    .replace(named, (all, name: string, value: string) =>
      reference.test(value) || !literal(value) ? all : `${name}${redacted}`,
    );
