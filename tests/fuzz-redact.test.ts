/**
 * Seeded structure-aware fuzzing for the credential redactor (`src/redact.ts`).
 *
 * Every remote line (process commands, run logs, error tails) relies on `redact` before
 * display or logging (`src/probes.ts`, `src/log.ts`, `src/server.ts`). Missed shapes leak
 * secrets. Quadratic matching stalls the single-threaded loop for all machines. Remove
 * planted secrets in every known credential shape, preserve ordinary text, leave repeated
 * redaction unchanged and finish hostile long words promptly. Set FUZZ_SEED / FUZZ_ITERS to
 * replay or extend. Failures print the input.
 */
import { expect, test } from "bun:test";
import { fuzzEnv, fuzzIters, pick, rng } from "./fixtures/fuzz-harness.ts";
import { redact, REDACT_MARGIN, redactDeep, redactedHead, redactLines, redactedTail } from "../src/redact.ts";
import { headChars, tailChars } from "../src/text.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzIters(600);

/** A distinctive secret value no template carries by accident. */
const SECRET = "hunter2secret-value";
const FLAG_NAMES = ["--auth-token", "--api-key", "--token", "--password", "--private-key", "--client-secret", "-token", "--aws-secret-access-key"] as const;
const ASSIGN_NAMES = ["TOKEN", "api_key", "MY_PASSWORD", "client_secret", "x-api-key"] as const;
const JSON_KEYS = ["password", "token", "api_key", "Authorization", "client_secret", "aws_secret_access_key"] as const;

/** One planted secret in one documented credential shape. The JSON arm is
 * double-quoted only: serialized JSON (the shape result cards and run logs
 * carry) never uses single quotes. */
function fuzzPlanted(rand: () => number): string {
  const s = SECRET;
  return pick(rand, [
    `${pick(rand, FLAG_NAMES)} ${s} rest`,
    `${pick(rand, FLAG_NAMES)}=${s}`,
    `${pick(rand, FLAG_NAMES)}: ${s}`,
    `${pick(rand, FLAG_NAMES)} : ${s} rest`,
    `${pick(rand, FLAG_NAMES)} "${s}" end`,
    `${pick(rand, FLAG_NAMES)} '${s}' end`,
    `${pick(rand, ASSIGN_NAMES)}=${s} cmd`,
    `${pick(rand, ASSIGN_NAMES)} = ${s} cmd`,
    `${pick(rand, ASSIGN_NAMES)}="${s}" cmd`,
    `Authorization: Bearer ${s}`,
    `Authorization: ${s} rest`,
    `Authorization:${s}`,
    `Bearer ${s}`,
    `password: ${s} rest`,
    `password:${s} rest`,
    `x-api-key: ${s}`,
    `{"${pick(rand, JSON_KEYS)}":"${s}"}`,
    `{"${pick(rand, JSON_KEYS)}": "${s}", "ok": 1}`,
    `{"note":"hello","${pick(rand, JSON_KEYS)}":"${s}"}`,
    `https://user:${s}@host/path`,
    `redis://:${s}@host:6379/0`,
    `https://user:p@${s}@host/path`,
    `${pick(rand, FLAG_NAMES)} "a\\"${s}" end`,
    `password: "a\\"${s}" end`,
    `{\\"password\\":\\"${s}\\",\\"ok\\":1}`,
    `{'password': '${s}', 'ok': 1}`,
    `Authorization: ApiKey ${s}`,
    `x-auth-token: Bearer ${s}`,
    `Bearer token: ${s}`,
    `{"password": ${s}, "ok": 1}`,
    `curl -u admin:${s} https://x/`,
    `curl -uadmin:${s} https://x/`,
    `curl --user admin:${s} https://x/`,
    `curl --user=admin:${s} https://x/`,
    `\${bare}`,
  ] as const).replace(`\${bare}`, pick(rand, [`ghp_${"A".repeat(36)}`, `sk-${"B".repeat(40)}`, `sk-proj-${"C".repeat(40)}`, `AKIA${"F".repeat(16)}`, "-----BEGIN RSA PRIVATE KEY-----"] as const));
}

/** Ordinary remote text with no credential shape: redaction must be the identity. */
const ORDINARY = [
  "the authorize endpoint returned 200",
  "time: 12:30 meeting",
  "wave --port 26053 --pty done",
  "blender -f 10..19 -o /out/frame-######",
  "Fra:12 Mem:1.2G",
  "token bucket rate limiter warmed up",
] as const;

/** Complete escape sequences as programs write them: colors, erase and cursor, `tput sgr0` (in tmux it ends in a shift-in), reset, a title, a link, tmux passthrough. */
const ESCAPES = ["\x1b[0m", "\x1b[36m", "\x1b[34;1m", "\x1b[38;2;1;2;3m", "\x1b[K", "\x1b[2K", "\x1b[1G", "\x1b[?25l", "\x1b(B\x1b[m", "\x1b[m\x0f", "\x1bc", "\x1b]0;a title\x07", "\x1b]8;;https://host/\x1b\\", "\x1bPq#0\x1b\\"] as const;

/** `text` with escape sequences put in at random places, inside words too. */
function fuzzEscaped(rand: () => number, text: string): string {
  let out = "";
  for (const ch of text) out += (rand() < 0.2 ? pick(rand, ESCAPES) : "") + ch;
  return out + (rand() < 0.5 ? pick(rand, ESCAPES) : "");
}

const WORD_PIECES = ["token", "secret", "key", "password", "a", "-", "--", "=", ":", " ", '"', "'", "__proto__", "Authorization", "Bearer", "ghp_", "x".repeat(200)] as const;

/** Byte-soup guided by credential vocabulary: long flag/assignment-like words
 * repeating the credential word are the known stall shape. Soup asserts only
 * promptness and idempotence; leak-freedom is promised for intact credential
 * shapes, which the planted test above pins, because in soup a credential
 * word can itself become another shape's value (`--token` as a flag value). */
function fuzzSoup(rand: () => number): { text: string; shaped: boolean } {
  const pieces: string[] = [];
  for (let i = 0, n = Math.floor(rand() * 12); i < n; i++) pieces.push(pick(rand, WORD_PIECES));
  if (rand() < 0.25) pieces.push("a-token-".repeat(Math.floor(rand() * 40)));
  if (rand() < 0.2) pieces.push(`--token${"-".repeat(Math.floor(rand() * 300))}`);
  const sep = pick(rand, [" ", "", " ", "\n"] as const);
  if (rand() < 0.15) {
    pieces.push(pick(rand, [`--token ${SECRET}`, `TOKEN=${SECRET}`, `password: ${SECRET}`] as const));
  } else if (rand() < 0.1) {
    pieces.push(SECRET);
  }
  return { text: pieces.join(sep), shaped: false };
}

test("fuzz: redact never leaves a planted secret, is idempotent, and leaves ordinary text alone", () => {
  const rand = rng(SEED ^ 0x2eda);
  for (let i = 0; i < ITERS; i++) {
    const planted = fuzzPlanted(rand);
    const secret = planted.includes(SECRET) ? SECRET : planted;
    const out = redact(planted);
    const where = `iter ${i} seed ${SEED} input ${JSON.stringify(planted)}`;
    expect(out.includes(secret), `${where} secret survives`).toBe(false);
    // Pair: the redactor's own output is a fixed point — a second pass must find
    // nothing new to hide (a first-pass miss that a second pass catches is still a miss).
    expect(redact(out), `${where} idempotent`).toBe(out);
    const ordinary = pick(rand, ORDINARY);
    expect(redact(ordinary), `${where} ordinary untouched`).toBe(ordinary);
    // Escape sequences change nothing: neither what is hidden nor the text around it.
    for (const text of [planted, ordinary]) {
      const escaped = fuzzEscaped(rand, text);
      expect(redact(escaped), `${where} escaped ${JSON.stringify(escaped)}`).toBe(redact(text));
    }
  }
});

test("redact covers URL passwords, escaped quotes, nested JSON, key schemes and GitHub's JWT-shaped tokens", () => {
  // Redis and AMQP URLs carry a password with no user, and a raw `@` belongs to the password: the last one ends it.
  expect(redact("redis://:hunter2@cache:6379/0")).toBe("redis://:[redacted]@cache:6379/0");
  expect(redact("https://user:p@hunter2@host/x")).toBe("https://user:[redacted]@host/x");
  expect(redact('{"db":"redis://u:hunter2@h","mail":"a@b"}')).toBe('{"db":"redis://u:[redacted]@h","mail":"a@b"}');
  // An escaped quote does not end the value.
  expect(redact('msg=denied password="a\\"hunter2" user=x')).toBe("msg=denied password=[redacted] user=x");
  expect(redact('--token "a\\"hunter2" --port 1')).toBe("--token [redacted] --port 1");
  expect(redact('password: "a\\"hunter2" # note')).toBe("password: [redacted] # note");
  // JSON inside a JSON string, and a Python dict: the key's closing quote is escaped or single.
  expect(redact('{"body":"{\\"password\\":\\"hunter2\\",\\"ok\\":1}"}')).toBe('{"body":"{\\"password\\":[redacted],\\"ok\\":1}"}');
  expect(redact("{'password': 'hunter2', 'ok': 1}")).toBe("{'password': [redacted], 'ok': 1}");
  // The scheme word was redacted as the value, leaving the credential after it.
  expect(redact("Authorization: ApiKey hunter2 done")).toBe("Authorization: ApiKey [redacted] done");
  // The same loss through a credential-named header or flag in front of `Bearer`.
  expect(redact("x-auth-token: Bearer hunter2 done")).toBe("x-auth-token: [redacted] done");
  expect(redact("--token Bearer hunter2 done")).toBe("--token [redacted] done");
  expect(redact("AUTH_TOKEN=Bearer hunter2 done")).toBe("AUTH_TOKEN=[redacted] done");
  expect(redact("using Bearer token: hunter2")).toBe("using Bearer [redacted] [redacted]");
  // GitHub App installation tokens are `ghs_APPID_JWT`: about 520 characters with two dots.
  const jwt = `ghs_1234567_${"eyJhbGciOiJSUzI1NiJ9"}.${"Ab-_9".repeat(60)}.${"cD_-8".repeat(70)}`;
  expect(redact(`remote: ${jwt} rejected`)).toBe("remote: [redacted] rejected");
  // An unquoted value in the field before does not take the name along and leave the value.
  expect(redact('{"msg":"token: a","password":"hunter2 x"}')).not.toMatch(/hunter2| x"/);
  // A quote before a glued key is text, not separator: it stays.
  expect(redact('x"password":"hunter2"')).toBe('x"password":[redacted]');
});

test("redact replaces a JSON number alone and leaves counts, booleans and null", () => {
  // `\\S+` took the comma or brace after a number with it, and hid every token count in a run log.
  expect(redact('{"tokens_per_s": 12.5}')).toBe('{"tokens_per_s": 12.5}');
  expect(redact('{"total_tokens":4096,"max-tokens": 1e6, "ok":true}')).toBe('{"total_tokens":4096,"max-tokens": 1e6, "ok":true}');
  expect(redact('{"has_token":true,"token":null,"key": false}')).toBe('{"has_token":true,"token":null,"key": false}');
  // A number that may be a credential is hidden, and the JSON around it stays.
  expect(redact('{"password": 123456, "user": "me"}')).toBe('{"password": [redacted], "user": "me"}');
  expect(redact('{"token":-123456}')).toBe('{"token":[redacted]}');
  expect(redact('[{"api_key": 123456}]')).toBe('[{"api_key": [redacted]}]');
  expect(redact('{"secret_tokens":123456}')).toBe('{"secret_tokens":[redacted]}');
  expect(redact('{"tokens_password":123456}')).toBe('{"tokens_password":[redacted]}');
  expect(redact('{\\"password\\":123456}')).toBe('{\\"password\\":[redacted]}');
  expect(redact("{'password': 123456}")).toBe("{'password': [redacted]}");
  // Not a JSON number, so not a count: the whole word goes, as before.
  for (const value of ["123456abc", "123,456", "123}x", "123,x", "0x1234", "12-34", "true1", "nullable", '["hunter2"]']) {
    expect(redact(`{"tokens": ${value}`), value).toBe('{"tokens": [redacted]');
    expect(redact(`{"password": ${value}`), value).toBe('{"password": [redacted]');
  }
  for (const s of ["password: 123456", "tokens: 123456", "TOKEN=123456", "--token 123456"]) expect(redact(s), s).not.toContain("123456");
});

test("redact hides a value that terminal escape sequences separate from its name", () => {
  // The sequence stood between the name and its `=`, so no pattern matched and the value was shown.
  for (const [line, clean] of [
    ["\x1b[36mpassword\x1b[0m=hunter2", "password=[redacted]"],
    ["\x1b[36mtoken\x1b[0m: hunter2", "token: [redacted]"],
    ["\x1b[36m--token\x1b[0m hunter2 rest", "--token [redacted] rest"],
    ['{\x1b[34;1m"password"\x1b[0m\x1b[39m:\x1b[0m \x1b[0;32m"hunter2"\x1b[0m}', '{"password": [redacted]}'],
    // Here the sequence itself was taken as the value, and the value after it stayed.
    ["password:\x1b[0m hunter2", "password: [redacted]"],
    // The `m` that ends a color is a word character: no boundary in front of a bare token.
    [`\x1b[32mghp_${"hunter2".repeat(5)}\x1b[0m`, "[redacted]"],
    ["\x1b[1m-u admin:hunter2", "-u admin:[redacted]"],
    ["token\x1b(B\x1b[m=hunter2", "token=[redacted]"],
    ["\x1b[1mtoken\x1b[m\x0f=hunter2", "token=[redacted]"],
    ["\x1b[1mpassword:\x1b[m\x0f hunter2", "password: [redacted]"],
    ["\x1b]8;;https://me:hunter2@host/\x07log\x1b]8;;\x07 ready", "log ready"],
  ] as const) expect(redact(line), JSON.stringify(line)).toBe(clean);
  expect(redactDeep({ "\x1b[1mnote\x1b[0m": ["\x1b[36mtoken\x1b[0m=hunter2"] })).toEqual({ note: ["token=[redacted]"] });
});

test("redact does not take a flag or half a sign for the value", () => {
  // The value after it stayed.
  for (const [text, clean] of [
    ["train.py --use_auth_token --hub_token hunter2 --lr 1", "train.py --use_auth_token --hub_token [redacted] --lr 1"],
    ["vault read -no-store-token -token=hunter2 x", "vault read -no-store-token -token=[redacted] x"],
    ["run --no-keyring --show-key --password 'hunter2 x'", "run --no-keyring --show-key --password [redacted]"],
    ["TOKEN := hunter2 # make", "TOKEN := [redacted] # make"],
    ["x-api-key := hunter2", "x-api-key := [redacted]"],
    ['password => "hunter2 x"', "password => [redacted]"],
    ['if token == "hunter2 x":', "if token == [redacted]:"],
    ['token === "hunter2" ? 1', "token === [redacted] ? 1"],
    // Any other word after such a flag may be its value, a dash in front or not.
    ["run --password -hunter2 --token --hunter2", "run --password [redacted] --token [redacted]"],
  ] as const) {
    expect(redact(text), text).toBe(clean);
    expect(redact(clean), text).toBe(clean);
  }
});

test("redact leaves sortie's hints about tokens and keys whole", () => {
  for (const text of ["-e K0S_TOKEN: K0S_TOKEN is unset or empty in sortie's environment", 'no GitHub token: set GH_TOKEN or run gh auth login (gh auth token: exec: "gh": executable file not found in $PATH)', "deploy key 7 cannot be deleted without a GitHub token: no GitHub token: set GH_TOKEN or run gh auth login (it was not removed)", "labels[0] must be KEY=VALUE (valid key, 256 byte value)", "--provider-opt must be KEY=VALUE", "regenerate it with ssh-keygen -y -f ~/.ssh/id_ed25519 > ~/.ssh/id_ed25519.pub", "no GitHub token: set GH_TOKEN or run gh auth login (gh auth token: exit status 1)", "no GitHub token: set GH_TOKEN or run gh auth login"]) expect(redact(text)).toBe(text);
  expect(redact("token: set")).toBe("token: [redacted]");
  expect(redact("password: exit")).toBe("password: [redacted]");
  expect(redact("password: exec: hunter2")).toBe("password: [redacted] hunter2");
  expect(redact("token: no-hunter2 token: hunter2 is unset")).toBe("token: [redacted] token: [redacted] is unset");
  expect(redact("KEY=VALUE1 KEY=VALUE,hunter2 --api-keygen hunter2 -keygen hunter2")).toBe("KEY=[redacted] KEY=[redacted] --api-keygen [redacted] -keygen [redacted]");
});

test("redact hides a value assigned to a quoted or bracketed name", () => {
  for (const [text, clean] of [
    ['{"password"=>"hunter2 x", "port"=>22}', '{"password"=>[redacted], "port"=>22}'],
    ["    os.environ['HF_TOKEN'] = 'hunter2 x'", "    os.environ['HF_TOKEN'] = [redacted]"],
    ['headers["x-api-key"]="hunter2"; go()', 'headers["x-api-key"]=[redacted]; go()'],
    ["    [db_password] => hunter2", "    [db_password] => [redacted]"],
    ['declare -A db=([password]="hunter2 x" [user]="me" )', 'declare -A db=([password]=[redacted] [user]="me" )'],
    ['{\\"token\\"=>\\"hunter2\\"}', '{\\"token\\"=>[redacted]}'],
    // An index held in a variable is no name.
    ["seen[key] = first", "seen[key] = first"],
    ["if counts[row.token] == limit:", "if counts[row.token] == limit:"],
    // The name inside another attribute's value is no assignment.
    ['<input name="password" value="on">', '<input name="password" value="on">'],
  ] as const) {
    expect(redact(text), text).toBe(clean);
    expect(redact(clean), text).toBe(clean);
  }
});

test("redact hides an Authorization value in each form programs print it", () => {
  for (const [text, clean] of [
    // The setting `docs/agents.md` gives for this server's own ingest token.
    ["export OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer%20hunter2 X=1", "export OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer%20[redacted] X=1"],
    ["map[Accept:[*/*] Authorization:[Bearer hunter2] Host:[a]]", "map[Accept:[*/*] Authorization:[Bearer [redacted] Host:[a]]"],
    ["{'Accept': '*/*', 'Authorization': 'Basic hunter2', 'Host': 'a'}", "{'Accept': '*/*', 'Authorization': '[redacted]', 'Host': 'a'}"],
    ['{"Authorization":["Basic hunter2"],"Host":["a"]}', '{"Authorization":["[redacted]"],"Host":["a"]}'],
    ['"Authorization": [\n  "Basic hunter2"\n],', '"Authorization": [\n  "[redacted]"\n],'],
    ['"headers={\\"Authorization\\":\\"Basic hunter2\\",\\"Host\\":\\"a\\"}"', '"headers={\\"Authorization\\":\\"[redacted]\\",\\"Host\\":\\"a\\"}"'],
    ['headers["Authorization"] = "Basic hunter2"  # x', 'headers["Authorization"] = "[redacted]"  # x'],
    ["send: b'GET / HTTP/1.1\\r\\nAuthorization: Basic hunter2\\r\\n\\r\\n'", "send: b'GET / HTTP/1.1\\r\\nAuthorization: Basic [redacted]"],
    // No value in quotes, or no value at all.
    ['req.headers["authorization"] === undefined', 'req.headers["authorization"] === undefined'],
    ['{"Authorization":"","Host":"a"}', '{"Authorization":"[redacted]","Host":"a"}'],
    ["Access-Control-Allow-Headers: Authorization, Range", "Access-Control-Allow-Headers: Authorization, Range"],
  ] as const) {
    expect(redact(text), text).toBe(clean);
    expect(redact(clean), text).toBe(clean);
  }
});

test("redact knows a password variable, a passphrase and curl's grouped and proxy flags", () => {
  for (const [line, clean] of [
    ["DB_PASS=hunter2 node app.js", "DB_PASS=[redacted] node app.js"],
    ["SMTP_PASS: hunter2", "SMTP_PASS: [redacted]"],
    ["MYSQL_PWD=hunter2 mysql", "MYSQL_PWD=[redacted] mysql"],
    ["gpg --batch --passphrase hunter2 -d x", "gpg --batch --passphrase [redacted] -d x"],
    ['{"passphrase":"hunter2"}', '{"passphrase":[redacted]}'],
    ["curl -sSu me:hunter2 https://x", "curl -sSu me:[redacted] https://x"],
    ["curl --proxy-user me:hunter2 x", "curl --proxy-user me:[redacted] x"],
    ["['curl', '-sSu', 'me:hun ter2', 'x']", "['curl', '-sSu', 'me:[redacted]', 'x']"],
    // The value of an assignment that is one word of a list runs to the word's quote.
    ['{"env":["TOKEN=ab hunter2","X=1"]}', '{"env":["TOKEN=[redacted]","X=1"]}'],
    ["['-e', 'PASSWORD=ab hunter2', 'img']", "['-e', 'PASSWORD=[redacted]', 'img']"],
  ] as const) {
    expect(redact(line)).toBe(clean);
    expect(redact(clean)).toBe(clean);
  }
  for (const line of [
    "PWD=/home/me OLDPWD=/srv", "n_pass=12 TESTS_PASSED=3", "PASS: TestLogin", "bypass: yes", "ps -eu root", "qemu -cpu host:max",
    "Loading tokenizer: 100%", "KeyError: 'name'", "keyboard: us", "deploy key: ssh-keygen: not found", "boot gate key: permission denied", "list ssh-agent keys: context canceled",
  ]) expect(redact(line)).toBe(line);
});

test("redact hides the whole of a private key, not only its first line", () => {
  const key = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEA\nhunter2=\n-----END OPENSSH PRIVATE KEY-----";
  expect(redact(`cat key\n${key}\ndone here`)).toBe("cat key\n[redacted]\ndone here");
  expect(redact(`KEY=${key}\nX=1`)).toBe("KEY=[redacted]\nX=1");
  expect(redact(`{"a":${JSON.stringify(`${key}\n`)},"b":1}`)).toBe('{"a":"[redacted]\\n","b":1}');
  expect(redact(key.slice(0, -40))).toBe("[redacted]"); // cut before its end
  expect(redact(key.replace("\n", "\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,AB\n\n"))).toBe("[redacted]");
  expect(redact(key.replaceAll("OPENSSH PRIVATE KEY", "PGP PRIVATE KEY BLOCK"))).toBe("[redacted]");
  // Text that names the first line keeps the rest.
  expect(redact("grep '-----BEGIN PRIVATE KEY-----' found\nno match")).toBe("grep '[redacted]' found\nno match");
  // Line by line, as a card shows a log: as many lines, none of the key.
  expect(redactLines(["cat key", ...key.split("\n"), "TOKEN=x done"])).toEqual(["cat key", "[redacted]", "[redacted]", "[redacted]", "[redacted]", "TOKEN=[redacted] done"]);
  expect(redactLines([])).toEqual([]);
  const start = performance.now();
  redact("-----BEGIN PRIVATE KEY-----\nAAAA\n".repeat(30_000));
  redact(`-----BEGIN PRIVATE KEY-----${"\nAAAA".repeat(200_000)} x`);
  redact(`-----BEGIN PRIVATE KEY-----${"\n".repeat(400_000)}x`);
  expect(performance.now() - start).toBeLessThan(5000);
});

test("redact hides a value inside quoted text: an argument list, a JSON string", () => {
  const pat = `ghp_${"a1B2".repeat(6)}`;
  for (const [text, clean] of [
    ["Command '['git', 'push', '--token', 'hunter2 x', '-v']' returned non-zero", "Command '['git', 'push', '--token', '[redacted]', '-v']' returned non-zero"],
    ['"Cmd":["serve","--api-key","hunter2","--port","1"]', '"Cmd":["serve","--api-key","[redacted]","--port","1"]'],
    ['"{\\"Cmd\\":[\\"--api-key\\",\\"hunter2\\"]}"', '"{\\"Cmd\\":[\\"--api-key\\",\\"[redacted]\\"]}"'],
    ['running "deploy" "--token" "hunter2" "x"', 'running "deploy" "--token" "[redacted]" "x"'],
    // After a line break written out in a JSON or bytes string.
    [`{"text":"token below\\n${pat}\\nok"}`, '{"text":"token below\\n[redacted]\\nok"}'],
    ['{"text":"ids:\\tAKIAABCDEFGHIJKLMNOP"}', '{"text":"ids:\\t[redacted]"}'],
    ['{"text":"use\\nBearer hunter2 now"}', '{"text":"use\\nBearer [redacted] now"}'],
    // A quoted value with a space in it: only the first word went.
    ['{"cmd":"deploy --token \\"hunter2 x\\" -v"}', '{"cmd":"deploy --token [redacted] -v"}'],
    ['{"cmd":"TOKEN=\\"hunter2 x\\" deploy"}', '{"cmd":"TOKEN=[redacted] deploy"}'],
    ["Secret ID    = hunter2", "Secret ID    = [redacted]"],
    // Python quotes a word with an apostrophe in it the other way.
    [`Command '['deploy', '--token', "it's hunter2", '-v']' returned`, `Command '['deploy', '--token', "[redacted]", '-v']' returned`],
    // Words of a list that are no flag, a switch in front of another flag, and an empty value.
    ['["read-key", "read-line"]', '["read-key", "read-line"]'],
    ["['--no-token', '--port', '1']", "['--no-token', '--port', '1']"],
    ["['--token', '', 'x']", "['--token', '', 'x']"],
  ] as const) {
    expect(redact(text), text).toBe(clean);
    expect(redact(clean), text).toBe(clean);
  }
});

test("redact hides a curl password in an argument list and in quotes", () => {
  for (const [text, clean] of [
    // Python's `CalledProcessError`, a container's JSON, and Rust or npm.
    ["Command '['curl', '-u', 'me:hunter2 x', 'http://h/']' returned", "Command '['curl', '-u', 'me:[redacted]', 'http://h/']' returned"],
    ['"Cmd":["curl","-u","me:hunter2","http://h/"]', '"Cmd":["curl","-u","me:[redacted]","http://h/"]'],
    ['"{\\"Cmd\\":[\\"--user\\",\\"me:hunter2\\",\\"-v\\"]}"', '"{\\"Cmd\\":[\\"--user\\",\\"me:[redacted]\\",\\"-v\\"]}"'],
    ['running "curl" "--user=me:hunter2 x" "-ume:hunter2" "-v"', 'running "curl" "--user=me:[redacted]" "-ume:[redacted]" "-v"'],
    [`['curl', '-u', "me:it's hunter2", '-v']`, `['curl', '-u', "me:[redacted]", '-v']`],
    // `bash -x` and `shlex.join`: only the first word went.
    ["+ curl -u 'me:hunter2 x' http://h/", "+ curl -u 'me:[redacted]' http://h/"],
    [`+ curl --user 'me:it'\\''s hunter2' http://h/`, "+ curl --user 'me:[redacted]' http://h/"],
    [`curl -u 'me:it'"'"'s hunter2' http://h/`, "curl -u 'me:[redacted]' http://h/"],
    ['curl --user="me:hunter2 \\"x" -v', 'curl --user="me:[redacted]" -v'],
    // A user named like a credential.
    ['curl --user "key:hunter2" http://h/', 'curl --user "key:[redacted]" http://h/'],
    // No password: a user alone, a value of another option, a word that starts like the flag.
    ["['sudo', '-u', 'me', 'sh', '-c', 'a:b']", "['sudo', '-u', 'me', 'sh', '-c', 'a:b']"],
    ['["sort","-u","-t:","-k1"]', '["sort","-u","-t:","-k1"]'],
    ["sudo -u 'me' sh -c 'a: b'", "sudo -u 'me' sh -c 'a: b'"],
    ['"-unused: 3"', '"-unused: 3"'],
  ] as const) {
    expect(redact(text), text).toBe(clean);
    expect(redact(clean), text).toBe(clean);
  }
});

test("redact hides both of two credentials joined by a written-out line break", () => {
  for (const [text, clean] of [
    // `http.client` and Go's `%q` of a request, then a YAML and an AWS credentials file in a JSON string.
    ["send: b'GET / HTTP/1.1\\r\\nAuthorization: Bearer hunter2\\r\\nX-Api-Key: hunter3\\r\\n\\r\\n'", "send: b'GET / HTTP/1.1\\r\\nAuthorization: Bearer [redacted]\\nX-Api-Key: [redacted]"],
    ['"Authorization: hunter2\\r\\nX-Auth-Token: hunter3 x"', '"Authorization: [redacted]\\nX-Auth-Token: [redacted] x"'],
    ['{"text":"api_key: hunter2\\npassword: hunter3 x"}', '{"text":"api_key: [redacted]\\npassword: [redacted] x"}'],
    ['{"text":"aws_access_key_id = hunter2\\naws_secret_access_key = hunter3 x"}', '{"text":"aws_access_key_id = [redacted]\\naws_secret_access_key = [redacted] x"}'],
    ['{"cmd":"curl --token hunter2\\nAPI_KEY=hunter3 x"}', '{"cmd":"curl --token [redacted]\\nAPI_KEY=[redacted] x"}'],
    ['{"text":"use Bearer hunter2\\ntoken: hunter3 x"}', '{"text":"use Bearer [redacted]\\ntoken: [redacted] x"}'],
    // No credential name after the break: it belongs to the value.
    ["password: hunter\\n2 x", "password: [redacted] x"],
    ["password: hunter2\\nbrokey x", "password: [redacted] x"],
  ] as const) {
    expect(redact(text), text).toBe(clean);
    expect(redact(clean), text).toBe(clean);
  }
});

test("redact does not take a credential's name inside a map for the value", () => {
  for (const [text, clean] of [
    ["{'credentials': {'password': 'hunter2'}, 'a': 1}", "{'credentials': {'password': [redacted]}, 'a': 1}"],
    ["KeyError: {'password': 'hunter2 x'}", "KeyError: {'password': [redacted]}"],
    ['{credentials: {password: "hunter2"}, "keys" => {"secret" => "hunter2 x"}}', '{credentials: {password: [redacted]}, "keys" => {"secret" => [redacted]}}'],
    // A value that only starts with a bracket.
    ["password: {hunter2 x", "password: [redacted] x"],
    ["token=[hunter2] x", "token=[redacted] x"],
  ] as const) {
    expect(redact(text), text).toBe(clean);
    expect(redact(clean), text).toBe(clean);
  }
});

test("redact hides a quoted value inside a quoted shell word", () => {
  for (const [text, clean] of [
    // bash, zsh, git and `${x@Q}`, then busybox sh and Python's `shlex.join`.
    ["+ sh -c 'TOKEN='\\''hunter2 x'\\'' run'", "+ sh -c 'TOKEN=[redacted] run'"],
    ["+ sh -c 'run --token '\\''hunter2'\\'''", "+ sh -c 'run --token [redacted]'"],
    [`+ sh -c 'TOKEN='"'"'hunter2 x'"'"' run'`, "+ sh -c 'TOKEN=[redacted] run'"],
    [`sh -c 'run --token '"'"'hunter2 x'"'"''`, "sh -c 'run --token [redacted]'"],
    ["+ ssh h 'echo \"password: '\\''hunter2 x'\\''\" > f.yml'", "+ ssh h 'echo \"password: [redacted]\" > f.yml'"],
    // A value with a quote in it.
    ["+ run --secret 'hunter'\\''2 x' -v", "+ run --secret [redacted] -v"],
    [`+ TOKEN='hunter'"'"'2 x' run`, "+ TOKEN=[redacted] run"],
    // Cut inside the value.
    ["+ sh -c 'TOKEN='\\''hunter2 x", "+ sh -c 'TOKEN=[redacted]"],
  ] as const) {
    expect(redact(text), text).toBe(clean);
    expect(redact(clean), text).toBe(clean);
  }
});

test("redact hides a value assigned to a name in brackets, as programs print it", () => {
  for (const [text, clean] of [
    // `bash -x` and `zsh -x`.
    ["+ cfg[password]=hunter2", "+ cfg[password]=[redacted]"],
    ["+a.sh:1> cfg[api_key]='hunter2 x' ", "+a.sh:1> cfg[api_key]=[redacted] "],
    ["+ cfg=([password]=hunter2 [a]=b)", "+ cfg=([password]=[redacted] [a]=b)"],
    // `nomad job plan`, for a new and for a changed value.
    ['    + Env[TOKEN]:       "hunter2 x"', "    + Env[TOKEN]:       [redacted]"],
    ['+/- Meta[api_key]: "hunter2" => "hunter3 x"', "+/- Meta[api_key]: [redacted]"],
    // Ordinary code, and an index held in a variable.
    ["d[key] = first", "d[key] = first"],
    ["seen[$key]=1", "seen[$key]=1"],
    ["n[e.key]=t", "n[e.key]=t"],
    ["if [[ $a[key]==x ]]", "if [[ $a[key]==x ]]"],
    ["type A = { [key: string]: B[key]; c: d[key] }", "type A = { [key: [redacted] B[key]; c: d[key] }"],
  ] as const) {
    expect(redact(text), text).toBe(clean);
    expect(redact(clean), text).toBe(clean);
  }
});

test("redact hides the registry token npm prints beside its setting", () => {
  for (const [text, clean] of [
    ["npm verbose title npm config set //h:9/:_authToken hunter2", "npm verbose title npm config set //h:9/:_authToken [redacted]"],
    ['npm info config set "//h:9/:_authToken" "hunter2"', 'npm info config set "//h:9/:_authToken" "[redacted]"'],
    ['npm verbose argv "view" "--//h:9/:_authToken" "hunter2" "-v"', 'npm verbose argv "view" "--//h:9/:_authToken" "[redacted]" "-v"'],
  ] as const) {
    expect(redact(text), text).toBe(clean);
    expect(redact(clean), text).toBe(clean);
  }
});

test("redact hides a value on the line after its name", () => {
  for (const [text, clean] of [
    // `Bearer` or the `\` of a wrapped command was taken as the value, and the value after it stayed.
    ["x-auth-token: Bearer\n  hunter2\nnext", "x-auth-token: Bearer\n  [redacted]\nnext"],
    ["TOKEN=Bearer \r\nhunter2", "TOKEN=Bearer \r\n[redacted]"],
    ["--token Bearer\rhunter2", "--token Bearer\r[redacted]"],
    ["run --token \\\n  hunter2 \\\n  --port 1", "run --token \\\n  [redacted] \\\n  --port 1"],
    ["run --api-key \\\r\n\t\"hunter2 x\" -v", "run --api-key \\\r\n\t[redacted] -v"],
    ["curl -u \\\n  me:hunter2 --user \\\n  me:hunter2 x", "curl -u \\\n  me:[redacted] --user \\\n  me:[redacted] x"],
    ["token:\r\n\thunter2", "token:\r\n\t[redacted]"],
    // A flag on the next line is not the value.
    ["run --show-token \\\n  -u me:hunter2", "run --show-token [redacted]\n  -u me:[redacted]"],
  ] as const) {
    expect(redact(text), JSON.stringify(text)).toBe(clean);
    expect(redact(clean), JSON.stringify(text)).toBe(clean);
  }
});

test("redact hides the value of a name nested under a name without one", () => {
	for (const [text, shown] of [
		["credentials:\n  password: hunter2\n", "credentials:\n  password: [redacted]\n"],
		["registry_credentials:\n  - password: hunter2", "registry_credentials:\n  - password: [redacted]"],
		["smtp_password:\napi_token: abc123", "smtp_password:\napi_token: [redacted]"],
		["secret_key =\naccess_token = zzz", "secret_key =\naccess_token = [redacted]"],
		["SECRET_KEY=\nACCESS_TOKEN=zzz\nA=1", "SECRET_KEY=\nACCESS_TOKEN=[redacted]\nA=1"],
		["password:\n  c2VjcmV0a2V5key==", "password:\n  [redacted]"], // a value, though it reads like a name with a sign
		["db:\n  password: |\n    hunter2\n\n    more\n  port: 5432", "db:\n  password: [redacted]\n    [redacted]\n  port: 5432"],
		["- token: >-\n    ab\n    cd\nnext: 1", "- token: [redacted]\n  [redacted]\nnext: 1"],
	] as const) {
		expect(redact(text)).toBe(shown);
		expect(redact(shown)).toBe(shown);
	}
	const start = performance.now();
	for (const text of [`password: |\n${"   \n".repeat(40_000)}`, `password: |\n${"  a\n".repeat(40_000)}`, `${"  token".repeat(5000)}:\n`]) redact(text);
	expect(performance.now() - start).toBeLessThan(2000);
});

test("redact drops an unfinished escape sequence without the lines or the text it does not own", () => {
  // `Bun.stripANSI` reads an unfinished title to the end of the text: one cut-off sequence hid the error after it.
  expect(redact("\x1b]0;build\nssh: refused\nfatal: gave up")).toBe("\nssh: refused\nfatal: gave up");
  expect(redact("ready\x1b[38;5\ntoken=hunter2")).toBe("ready\ntoken=[redacted]");
  for (const cut of ["\x1b", "\x1b[", "\x1b[3", "\x1b[38;5;1", "\x1b[2 ", "\x1b(", "\x1b]", "\x1b]0;ti", "\x1b]0;title\x1b", "\x1bP"]) expect(redact(`refused${cut}`), JSON.stringify(cut)).toBe("refused");
  // U+0090 and U+009B are 8-bit introducers to `Bun.stripANSI`, but text that was encoded twice is full of them.
  const twice = "open \u00d0\u0090\u00d0\u00bd.txt: user \u00d0\u009b token=";
  expect(redact(`${twice}hunter2`)).toBe(`${twice}[redacted]`);
});

test("redact stays linear on many or unfinished escape sequences", () => {
  const fill = (unit: string) => unit.repeat(Math.ceil(131_072 / unit.length));
  for (const text of [...["\x1b", "\x1b[", "\x1b[1;", "\x1b[36m", "\x1b]0;x", "\x1b]0;x\x07", "\x1bP", "\x1b\n", "\x1b]\n", "\x1b[0mtoken", "\x1b[0mkey-", "\x1b[0ma://"].map(fill), `\x1b]${fill("x")}`, `\x1b[${fill("1;")}`, `${fill("a.")}\x1b[0m=x`]) {
    const t0 = performance.now();
    expect(redact(text)).not.toContain("\x1b");
    expect(performance.now() - t0, JSON.stringify(text.slice(0, 12))).toBeLessThan(1000);
  }
});

test("redact stays linear on a long dotted or dashed run beside a URL", () => {
  // The URL pattern rescanned the rest of the run from every word boundary: 64 KiB took a
  // second and time grew fourfold per doubling, so one remote line froze every machine's panel.
  for (const run of ["a.", "a-", "key-", "-token"]) {
    const line = `${run.repeat(Math.floor(131_072 / run.length))} see https://host/`;
    const t0 = performance.now();
    redact(line);
    expect(performance.now() - t0, JSON.stringify(run)).toBeLessThan(1000);
  }
});

test("redact hides a quoted value whose closing quote was cut off", () => {
  // `\\S+` took only the first word of an open quote and left the rest of the value.
  for (const cut of [`--token "correct horse`, `TOKEN='correct horse`, `password: "correct horse`, `password: "correct horse\\`, `Authorization: "correct horse`, `Bearer "correct horse`,
    `{"password":"correct horse`, `{"Authorization": "Basic horse`, `{\\"password\\":\\"correct horse`, `{'password': 'correct horse`]) {
    const out = redact(cut);
    expect(out, cut).toEndWith("[redacted]");
    expect(out, cut).not.toContain("horse");
    expect(redact(out), cut).toBe(out);
  }
  // Only at the end of the text: a stray quote does not hide the lines after it.
  expect(redact('bad key: "x y\nconnection refused')).toBe("bad key: [redacted] y\nconnection refused");
});

test("redactedTail and redactedHead hide a value the cut would split, wherever it falls", () => {
  const shapes = [`--token ${SECRET} `, `--token\n${SECRET} `, `password : "${SECRET} x" `, `Authorization: Basic ${SECRET} `, `https://me:${SECRET}@host `, `{"token":"${SECRET}"} `];
  for (const shape of shapes) for (const filler of [40, REDACT_MARGIN]) for (let at = 0; at <= shape.length; at++) {
    const where = `${shape} cut at ${at}, ${filler} beyond`;
    const tail = redactedTail(`${"x ".repeat(filler)}${shape}${"y".repeat(500 - at)}`, 500);
    expect(tail, where).not.toContain("secret-value");
    expect(tail, where).toEndWith("yyyy");
    expect(tail.length, where).toBeLessThanOrEqual(500);
    const head = redactedHead(`${"y".repeat(499 - at)} ${shape}${"x ".repeat(filler)}`, 500);
    expect(head, where).not.toContain("hunter2");
    expect(head, where).toStartWith("yyyy");
    expect(head.length, where).toBeLessThanOrEqual(500);
  }
});

test("redactedTail and redactedHead hide a colored value when the cut falls inside a sequence", () => {
  const shapes = [`\x1b[36m--token\x1b[0m \x1b[1;32m${SECRET}\x1b[0m `, `\x1b[34;1m"password"\x1b[0m: \x1b[0;32m"${SECRET} x"\x1b[0m `, `\x1b[4mhttps://me:\x1b[1m${SECRET}\x1b[0m@host\x1b[0m `, `\x1b]0;a title\x07TOKEN\x1b[0m=${SECRET} `];
  const pad = (n: number) => `${"\x1b[0m".repeat(Math.floor(n / 4) - 1)}\x1b[${"0".repeat((n % 4) + 1)}m`; // exactly n characters
  for (const shape of shapes) for (let at = 0; at <= shape.length; at++) {
    const where = `${JSON.stringify(shape)} cut at ${at}`;
    // The text read starts, or ends, `at` characters before the end of the shape. All that follows it
    // is escape sequences, so what is left of the value is close to the text that is returned.
    const tail = redactedTail(`${"x ".repeat(50)}${shape}${pad(500 + REDACT_MARGIN - 15 - at)}\nfatal: refused`, 500);
    expect(tail, where).toBe("\nfatal: refused");
    const head = redactedHead(`refused: ${pad(500 + REDACT_MARGIN - 9 - at)}${shape}${"x ".repeat(50)}`, 500);
    expect(head, where).toStartWith("refused: ");
    expect(head, where).not.toMatch(/hunter2|secret-value|\[\d/);
    expect(head, where).not.toContain("\x1b");
  }
});

test("redactedTail and redactedHead keep the message of a log that is mostly escape sequences", () => {
  // Their margin counts characters read; dropping as many of the stripped text left nothing.
  const spinner = "\x1b[2K\x1b[1G\x1b[36m|\x1b[0m ".repeat(5000);
  const tail = redactedTail(`${spinner}\nfatal: refused`, 500);
  expect(tail).toEndWith("| | \nfatal: refused");
  expect(tail).toHaveLength(500);
  expect(redactedHead(`${"\x1b[2K\x1b[1G".repeat(5000)}fatal: refused by host`, 500)).toBe("fatal: refused by host");
});

test("a value longer than the text read past the cut stays hidden, and other text is not lost", () => {
  // The window starts or ends inside the value, so neither its name nor its `@` is there to match.
  const long = "hunter2".repeat(6000);
  expect(redactedTail(`run --token ${long} refused`, 500)).toBe(" refused");
  expect(redactedTail(`{"token":"${long}`, 500)).toBe("");
  expect(redactedTail(`{"token":"${long}","error":"refused"}`, 500)).toBe(`","error":"refused"}`);
  expect(redactedHead(`{"error":"refused","token":"${"hunter2 ".repeat(6000)}"}`, 500)).toBe(`{"error":"refused","token"`);
  // Masking a long value inside the window must not leave the message empty or cut short.
  const noise = "line ok\n".repeat(REDACT_MARGIN);
  expect(redactedTail(`${noise}Bearer ${"e".repeat(4000)}\nfatal: refused`, 500)).toEndWith("line ok\nBearer [redacted]\nfatal: refused");
  expect(redactedTail(`${noise}Bearer ${"e".repeat(4000)}\nfatal: refused`, 500)).toHaveLength(500);
  expect(redactedHead(`{"token":"${"e".repeat(4000)}","error":"refused"}${noise}`, 500)).toHaveLength(500);
  // Nothing to mask: the plain cut.
  expect(redactedTail(noise, 500)).toBe(tailChars(noise, 500));
  expect(redactedHead(noise, 500)).toBe(headChars(noise, 500));
  expect(redactedHead("a".repeat(100_000), 200)).toBe("a".repeat(200));
  for (const max of [0, -1, NaN]) {
    expect(redactedTail(noise, max)).toBe("");
    expect(redactedHead(noise, max)).toBe("");
  }
});

test("fuzz: redactedTail and redactedHead return a cut of the redacted text and nothing it hides", () => {
  const rand = rng(SEED ^ 0xc07);
  for (let i = 0; i < ITERS; i++) {
    const parts: string[] = [];
    for (let j = 0, n = 1 + Math.floor(rand() * 6); j < n; j++) {
      parts.push(rand() < 0.5 ? fuzzPlanted(rand) : pick(rand, ORDINARY).repeat(1 + Math.floor(rand() * 300)));
    }
    const s = parts.join("\n");
    const max = pick(rand, [1, 20, 123, 500, 4096] as const);
    const where = `iter ${i} seed ${SEED} max ${max} length ${s.length}`;
    const tail = redactedTail(s, max);
    const head = redactedHead(s, max);
    expect(tail.length <= max && head.length <= max, `${where} bound`).toBe(true);
    expect(redact(s).endsWith(tail), `${where} tail`).toBe(true);
    expect(redact(s).startsWith(head), `${where} head`).toBe(true);
    // Callers redact again; that must not bring anything back.
    expect(redact(tail).includes(SECRET) || redact(head).includes(SECRET), `${where} twice`).toBe(false);
  }
});

test("fuzz: redact terminates promptly on credential-word soup and never throws", () => {
  const rand = rng(SEED ^ 0x7e57);
  for (let i = 0; i < ITERS; i++) {
    const { text: input, shaped } = fuzzSoup(rand);
    const t0 = performance.now();
    let out: string;
    try {
      out = redact(input);
    } catch (e) {
      throw new Error(`iter ${i} seed ${SEED} threw: ${e}\ninput:\n${JSON.stringify(input.slice(0, 500))}`, { cause: e });
    }
    const elapsed = performance.now() - t0;
    // Generous: the stall shape took seconds on a 24k word before the name
    // bounds; inputs here stay small, so anything near a second is the bug back.
    expect(elapsed, `iter ${i} seed ${SEED} prompt (${elapsed.toFixed(1)}ms) input ${JSON.stringify(input.slice(0, 200))}`).toBeLessThan(1000);
    expect(typeof out, `iter ${i} output type`).toBe("string");
    void shaped;
    expect(redact(out), `iter ${i} soup idempotent`).toBe(out);
  }
});
