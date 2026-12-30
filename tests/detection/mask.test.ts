import { describe, expect, it } from "vitest";
import { maskJson, maskText } from "@/server/intake/mask";

// Assembled here, so that secret scanners do not mistake the file for a leak.
const FAKE = "EXAMPLEexample0123456789";
const join = (...parts: string[]) => parts.join("");
const JWT = join("ey", "JhbGciOiJub25lIn0", ".", "ey", "JzdWIiOiJleGFtcGxlIn0", ".", FAKE);
const PEM = join("-----BEGIN RSA PRIV", "ATE KEY-----");
const PEM_END = join("-----END RSA PRIV", "ATE KEY-----");

describe("maskText, for lists and objects printed as text", () => {
  it.each([
    ["a list of cookies", "headers: { 'set-cookie': [ 'sid=abc; Path=/', 'b=2' ], host: 'a' }", "headers: { 'set-cookie': '[masked]', host: 'a' }"],
    ["an object of cookies", '{"cookies":{"sid":"abc","theme":"dark"},"user":"bob"}', '{"cookies":"[masked]","user":"bob"}'],
    ["a list of tokens", '{"tokens":["abc","def"],"user":"bob"}', '{"tokens":"[masked]","user":"bob"}'],
    ["nested values", '{"credentials":{"a":[{"b":"x]}"}],"c":"y"},"user":"bob"}', '{"credentials":"[masked]","user":"bob"}'],
    ["quotes and brackets in a value", "{ secrets: [ 'it\\'s ] }', \"}\" ], a: 1 }", "{ secrets: [masked], a: 1 }"],
    ["JSON inside a string", '{"msg":"sent {\\"tokens\\":[\\"a]\\\\\\"b\\"],\\"n\\":1}"}', '{"msg":"sent {\\"tokens\\":\\"[masked]\\",\\"n\\":1}"}'],
    ["several lines", "{\n  cookies: {\n    sid: 'abc'\n  },\n  a: 1\n}", "{\n  cookies: [masked],\n  a: 1\n}"],
    ["what Node.js prints for parsed cookies", "tokens: [Object: null prototype] { sid: 'abc' }, a: 1", "tokens: [masked], a: 1"],
    ["a map and a set", "{ tokens: Set(1) { 'abc' }, secrets: Map(1) { 'a' => 'abc' }, n: 1 }", "{ tokens: [masked], secrets: [masked], n: 1 }"],
    ["a password before an object", "password=hunter2 { user: 'bob' }", "password=[masked] { user: 'bob' }"],
    ["a list without quotes", "passwords: [abc, def] found", "passwords: [masked] found"],
    ["a list that was cut off", '{"tokens":["abc","de', '{"tokens":"[masked]"'],
    ["a cookie after a bracket", "Cookie: [a]; sid=xyz", "Cookie: [masked]"],
    ["cookies after an empty list", "Cookie: []; sid=xyz", "Cookie: [masked]"],
    ["a password with brackets", "password=[]hunter2 password={a}b token=[", "password=[masked] password=[masked] token=[masked]"],
    ["a header list", "rawHeaders: [ 'Host', 'a', 'Cookie', 'sid=abc', 'X-Api-Key', 'abc', 'Accept', '*/*' ]", "rawHeaders: [ 'Host', 'a', 'Cookie', '[masked]', 'X-Api-Key', '[masked]', 'Accept', '*/*' ]"],
    ["a header as name and value", '[{"name":"Authorization","value":"abc"},{"name":"Accept","value":"*"}]', '[{"name":"Authorization","value":"[masked]"},{"name":"Accept","value":"*"}]'],
    ["a name with a space", "DB password: hunter2", "DB password: [masked]"],
    ["numbers in a list of passwords", "passwords: [1234]", "passwords: [masked]"],
    ["cookies after a number and a comma", "cookies: 12, sid=abc", "cookies: [masked]"],
    ["cookies that start with a number", "cookies: 12 sid=abc", "cookies: [masked]"],
  ])("masks %s", (_, text, expected) => {
    expect(maskText(text)).toBe(expected);
    expect(maskText(expected)).toBe(expected);
  });

  it.each([
    'missingFields: ["password","email"]',
    '{"missingFields":["password","email"],"a":1}',
    "Too many cookies: 12 found",
    "Too many cookies: 12",
    '{"cookies":12,"user":"bob"}',
    "usage { tokens: { input: 512, output: 90 }, ms: 4 }",
    '{"tokens":{"input":512,"output":90},"max_tokens":4096}',
    "{ cookies: {}, tokens: [], secrets: [Object], a: 1 }",
    "Invalid token: [object Object]",
    "Unexpected token } in JSON at position 4",
    "Fields [password] and {token} are required",
  ])("leaves ordinary text alone: %s", (text) => {
    expect(maskText(text)).toBe(text);
  });
});

describe("maskText", () => {
  it.each([
    ["a service key", join("using sk_", "live_", FAKE, " now"), "using [masked] now"],
    ["a project key", join("key op_", "live_", FAKE), "key [masked]"],
    ["an AI key", join("sk-", "proj-", FAKE), "[masked]"],
    ["a Git token", join("https://gh", "p_", FAKE, "@git.example/x"), "https://[masked]@git.example/x"],
    ["a cloud key ID", join("id AK", "IA", "EXAMPLE012345678"), "id [masked]"],
    ["a named API key", "x-api-key: abc123 sent", "x-api-key: [masked] sent"],
    ["an API key in an address", "GET /v1?api_key=abc123&page=2", "GET /v1?api_key=[masked]&page=2"],
    ["a bearer token", `401 for Bearer ${FAKE}.x-y_z`, "401 for Bearer [masked]"],
    ["an authorization header", "Authorization: Basic dXNlcjpwYXNz, retry", "Authorization: [masked], retry"],
    ["a bearer header in JSON", '{"authorization":"Bearer abc.def"}', '{"authorization":"[masked]"}'],
    ["a cookie", "Cookie: a=1; sid=xyz", "Cookie: [masked]"],
    ["a cookie after a quoted one", 'Cookie: theme="dark"; sid=xyz\nHost: a', "Cookie: [masked]\nHost: a"],
    ["a quoted cookie", 'Set-Cookie: sid="xyz"; Path=/', "Set-Cookie: [masked]"],
    ["a cookie in JSON", '{"cookie":"theme=\\"dark\\"; sid=xyz","user":"bob"}', '{"cookie":"[masked]","user":"bob"}'],
    ["a cookie in escaped JSON", '"{\\"cookie\\":\\"a=1; sid=xyz\\",\\"a\\":1}"', '"{\\"cookie\\":\\"[masked]\\",\\"a\\":1}"'],
    ["a cookie header in a quoted string", '{"msg":"sent Cookie: a=1; sid=xyz","user":"bob"}', '{"msg":"sent Cookie: [masked]","user":"bob"}'],
    ["a cookie option", "curl -H 'Cookie: a=\"1\"; sid=xyz' https://a.example", "curl -H 'Cookie: [masked]' https://a.example"],
    ["a cookie after a stray quote", '5" screen, Cookie: a="1"; sid=xyz', '5" screen, Cookie: [masked]'],
    ["bare basic credentials", "sent Basic dXNlcjpwYXNz to proxy", "sent Basic [masked] to proxy"],
    ["several passwords", "passwords=abc apiKeys: def tokens=ghi", "passwords=[masked] apiKeys: [masked] tokens=[masked]"],
    ["a password that starts with a plain word", "password=empty-room-42 token: nullable", "password=[masked] token: [masked]"],
    ["a password of plain words with more", 'password="expired milk" token: jwt a1b2c3', 'password="[masked]" token: [masked]'],
    ["a password", "login password=hunter2 failed", "login password=[masked] failed"],
    ["a password with symbols", "password=hun,ter$2! failed", "password=[masked] failed"],
    ["pairs without spaces", "password=abc,user=bob", "password=[masked],user=bob"],
    ["a password in JSON", '{"password":"hun \\"ter\\" 2","user":"bob"}', '{"password":"[masked]","user":"bob"}'],
    ["a password in escaped JSON", '"{\\"password\\":\\"hunter 2\\",\\"a\\":1}"', '"{\\"password\\":\\"[masked]\\",\\"a\\":1}"'],
    ["a password in single quotes", "{ password: 'hunter 2', a: 1 }", "{ password: '[masked]', a: 1 }"],
    ["a password option", "run --password hunter2 --verbose", "run --password [masked] --verbose"],
    ["an environment variable", "DB_PASS=hunter2 PGPASSWORD=x", "DB_PASS=[masked] PGPASSWORD=[masked]"],
    ["an access token", "accessToken: 'abc'", "accessToken: '[masked]'"],
    ["a connection string", "postgres://shop:p@ss/w:rd@db.internal:5432/shop", "postgres://shop:[masked]@db.internal:5432/shop"],
    ["a connection string without a user", "redis://:hunter2@cache:6379", "redis://:[masked]@cache:6379"],
    ["a web address with a password", "https://bob:hunter2@example.com/a", "https://bob:[masked]@example.com/a"],
    ["a key-value connection string", "Server=db;Password=hunter2;Database=shop", "Server=db;Password=[masked];Database=shop"],
    ["a signed token", `session ${JWT} ended`, "session [masked] ended"],
    ["a private key", `${PEM}\nabc\ndef\n${PEM_END} loaded`, "[masked] loaded"],
    ["a private key that was cut off", `key ${PEM}\nabc\ndef`, "key [masked]"],
  ])("masks %s", (_, text, expected) => {
    expect(maskText(text)).toBe(expected);
    expect(maskText(expected)).toBe(expected);
  });

  it.each([
    "Payment provider timeout after 5000ms",
    "GET http://localhost:8080/users/@me returned 500",
    "Used token_count=512 of max_tokens=4096",
    "Bearer authentication is required",
    "The password was wrong 3 times",
    "Basic authentication failed for the Basic plan",
    "Invalid token: jwt expired",
    "Invalid token: jwt malformed",
    "Invalid token: expired",
    "password: undefined",
    'token: "revoked", password=missing, secret is required',
    '{"token":null,"tokens":512}',
    "authorization: missing",
    "Reply used tokens: 512, max_tokens=4096",
    "risk-assessment-for-order-99120 finished, bypass: true",
    "Cannot read properties of undefined (reading 'id') at /app/src/cart.ts:14:7",
  ])("leaves ordinary text alone: %s", (text) => {
    expect(maskText(text)).toBe(text);
  });

  it("stays fast on hostile messages of the maximum length", () => {
    const seeds = [
      "a", " ", "a.", "a:", "aa://", "aa://a:", "://a:b", "eyJ", "eyJaaaaa.", "-eyJaaaaa", "-----BEGIN PRIVATE KEY-----", "BEGIN ",
      "password", "password=", 'password="', 'password="\\', 'password=\\"', "password='", "password=a,", "--password ", "password ",
      "authorization", "authorization: a ", "cookie:", "bearer ", "bearer aaaaa ", "sk-", "sk_a", "AKIA", "AIza", '\\"', "a,b", "pass", "api key ",
      "cookie: a=\"", '"cookie:a"', "'cookie:a", 'cookie=\\"', "basic ", "basic aaaa ", "token: jwt ", "token: expired", "tokens: 1", "jwt a",
      "password:[", "password:{", "tokens:[]", "tokens:[1],", "tokens:{", "cookies: 1 ", "cookies: {}", "cookies: {'", "secrets:['a", 'tokens:["\\', 'tokens:[\\\\"',
      "token: Set(1) ", "token: [Object: ", "token: [Object] ", "'Cookie', '", "'Cookie', ", '"x-a-key","value":', "'x-", "[", '{"', "cookies:\n", "= cookies: 1",
    ];
    for (const seed of seeds) {
      const text = seed.repeat(Math.ceil(8_000 / seed.length)).slice(0, 8_000);
      const start = performance.now();
      maskText(text);
      maskText(`password=${text}`);
      maskText(`tokens: [${text}`);
      expect(performance.now() - start, seed).toBeLessThan(250);
    }
  });
});

it("masks lists of cookies and tokens, and headers given as names and values", () => {
  expect(maskJson({
    cookies: { sid: "abc" }, tokens: ["abc"], passwords: "abc", secrets: { a: 1 }, apiKeys: ["abc"],
    rawHeaders: ["Host", "a.example", "Cookie", "sid=abc", "Authorization", "Basic abc", "Accept", "*/*"],
    pairs: [["Set-Cookie", ["sid=abc"]], ["X-Api-Key", "abc"], ["Accept", "*/*"]],
    list: [{ name: "Cookie", value: "sid=abc" }, { Key: "password", Value: "abc" }, { name: "Accept", value: "*/*" }],
    args: ["run", "--password", "abc", "--verbose"],
    usage: { tokens: { input: 512, output: 90 }, maxTokens: 4096 },
  })).toEqual({
    cookies: "[masked]", tokens: "[masked]", passwords: "[masked]", secrets: "[masked]", apiKeys: "[masked]",
    rawHeaders: ["Host", "a.example", "Cookie", "[masked]", "Authorization", "[masked]", "Accept", "*/*"],
    pairs: [["Set-Cookie", "[masked]"], ["X-Api-Key", "[masked]"], ["Accept", "*/*"]],
    list: [{ name: "Cookie", value: "[masked]" }, { Key: "password", Value: "[masked]" }, { name: "Accept", value: "*/*" }],
    args: ["run", "--password", "[masked]", "--verbose"],
    usage: { tokens: { input: 512, output: 90 }, maxTokens: 4096 },
  });
});

it("masks attributes whose name has a space, and leaves lists of field names", () => {
  expect(maskJson({
    "DB password": "abc", "session cookie": "sid=1", list: [{ name: "Admin password", value: "abc" }], "password policy": "8 characters",
    missingFields: ["password", "email"], required: ["token", "name"], pair: ["password", "abc"], cookies: 12, notes: ["Reset the password", "Try again"],
  })).toEqual({
    "DB password": "[masked]", "session cookie": "[masked]", list: [{ name: "Admin password", value: "[masked]" }], "password policy": "8 characters",
    missingFields: ["password", "email"], required: ["token", "name"], pair: ["password", "[masked]"], cookies: 12, notes: ["Reset the password", "Try again"],
  });
});

it("masks attributes by name and by content, at any depth", () => {
  expect(maskJson({
    requestId: "req_1", retries: 2, ok: true, none: null, password: 12345, apiKey: ["a", "b"], tokenCount: 90, token: null,
    request: { headers: { Authorization: "Basic abc", "Set-Cookie": "sid=1" }, urls: ["postgres://a:b@c"] },
  })).toEqual({
    requestId: "req_1", retries: 2, ok: true, none: null, password: "[masked]", apiKey: "[masked]", tokenCount: 90, token: null,
    request: { headers: { Authorization: "[masked]", "Set-Cookie": "[masked]" }, urls: ["postgres://a:[masked]@c"] },
  });
});

it("masks a secret in the name of an attribute, and what stands under names such as dbPass", () => {
  const key = join("op_", "live_", FAKE);
  expect(maskJson({ [key]: 1, dbPass: "a", smtpPass: "b", bypass: "c", compass: "d" }))
    .toEqual({ "[masked]": 1, dbPass: "[masked]", smtpPass: "[masked]", bypass: "c", compass: "d" });
  expect(maskText("dbPass=hunter2 bypass=on")).toBe("dbPass=[masked] bypass=on");
});
