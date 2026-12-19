/**
 * Triage's issues for the Caddy `connection refused` flood of 19 December
 * 2026, as `list_issues` gave them: fourteen issues, one per request, of one
 * cause (the upkeep server restarting behind the proxy), each with a
 * fingerprint of its own because the request's headers and `err_id` differ.
 * Their ids, states, counts and scores are the live ones; the request
 * headers are cut to the two shapes seen. Beside them, two unrelated issues
 * from the same list.
 */
import type { Issue } from "./select.ts";

const navigation =
  '"uri":"/","headers":{"Accept-Encoding":["gzip, deflate, br, zstd"],"Accept":["text/html,application/xhtml+xml"],"Dnt":["<n>"],"User-Agent":["Mozilla/<n> (X11; Linux x86_64) AppleWebKit/<n> (KHTML, like Gecko) Chrome/<ip> Safari/<n>"],"Cookie":["REDACTED"]}';

const fetched =
  '"uri":"<path>","headers":{"Accept":["*<path>"],"X-Upkeep-Version":["<n>.<n>.r1456.g5c2831c"],"B3":["<id>-<hex><n>"],"Traceparent":["<n>-<id>-<hex><n>"],"Authorization":["REDACTED"],"Cookie":["REDACTED"]}';

const caddy = (request: string, errId: string) =>
  `log|caddy|{"level":"error","ts":<n>,"logger":"http.log.error","msg":"dial tcp <ip>:<n>: connect: connection refused","request":{"remote_ip":"<ip>","remote_port":"<n>","client_ip":"<ip>","proto":"HTTP/<n>","method":"GET","host":"dash.upkeep.timmo.dev",${request},"tls":{"resumed":true,"version":<n>,"cipher_suite":<n>,"proto":"h2","server_name":"dash.upkeep.timmo.dev","ech":false}},"duration":<n>,"status":<n>,"err_id":"${errId}","err_trace":"reverseproxy.statusError (reverseproxy.go:<n>)"}`;

export interface Listed extends Issue {
  readonly hosts: ReadonlyArray<string>;
}

const refused = (
  id: string,
  request: string,
  errId: string,
  lastSeen: number,
  count: number,
  worth: number | undefined,
): Listed => ({
  id,
  fingerprint: caddy(request, errId),
  state: "new",
  lastSeen,
  count,
  ...(worth !== undefined && { worth }),
  hosts: ["station"],
});

/** The refused connections, newest first, as listed; the first has no score yet. */
export const connectionRefused: ReadonlyArray<Listed> = [
  refused(
    "1bcc34998eeb743a",
    fetched,
    "qqbidybf3",
    1797716853450,
    1,
    undefined,
  ),
  refused(
    "c858b104dc2cf710",
    navigation,
    "9ruaiwvbk",
    1797706583762,
    2,
    0.8657,
  ),
  refused(
    "42b539773fb95234",
    navigation,
    "nbnjirgmt",
    1797706515933,
    2,
    0.8418,
  ),
  refused(
    "b5ab56dcff8a7c38",
    navigation,
    "y7jvziquh",
    1797706340737,
    2,
    0.8886,
  ),
  refused("e6f797075b53af0a", fetched, "tf3prz4xg", 1797706335931, 264, 0.8726),
  refused("440b4cbc469b79e8", fetched, "grcaqytiv", 1797706311123, 132, 0.8822),
  refused("c48bf11ef702cb6f", fetched, "g5mezkaab", 1797706300314, 127, 0.8505),
  refused("9db6f0b2757ee7b0", fetched, "ec24nysjz", 1797706291462, 131, 0.8658),
  refused("4b3893af54716bc1", fetched, "y6ytmkqnf", 1797706280656, 132, 0.8619),
  refused("e178dc47f7941923", fetched, "rukw84ida", 1797706269693, 131, 0.8866),
  refused("4771b5941b3ac037", fetched, "atd5bgfiu", 1797706259680, 390, 0.8683),
  refused("4f7fe4a54d592d66", fetched, "8gxwwnv4m", 1797706229923, 518, 0.8996),
  refused("dcab50ea0f17c980", fetched, "77rrdbh6x", 1797706191464, 263, 0.8639),
  refused("1a191de962de7b08", fetched, "22d6eht2y", 1797706169824, 374, 0.8772),
];

/** Two ongoing issues of the display tool, whose messages differ, and so are not one cause. */
export const ddcutil: ReadonlyArray<Listed> = [
  {
    id: "ed9b2463e9eafcd1",
    fingerprint:
      "log|ddcutil|[<n>][ <n>] (i2c_ioctl_reader1 ) Error in ioctl() read, rc=<n>, errno=EREMOTEIO(<n>):",
    state: "ongoing",
    lastSeen: 1797717987034,
    count: 141553,
    worth: 0.9138,
    hosts: ["station"],
  },
  {
    id: "1fa60b4967c9fa03",
    fingerprint:
      "log|ddcutil|[ <n>][ <n>] (i2c_ioctl_reader1 ) Error in ioctl() read, rc=<n>, errno=EREMOTEIO(<n>)",
    state: "ongoing",
    lastSeen: 1797708448517,
    count: 3642,
    worth: 0.9207,
    hosts: ["station"],
  },
];
