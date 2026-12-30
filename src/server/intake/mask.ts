import "server-only";

const MASK = "[masked]";

/**
 * Names whose value is a secret. The name must end here: `accessToken` counts, `token_count` does not.
 * Before `pass`, only the usual words count, because `compass` and `bypass` are no secrets.
 * `tokens` is also what AI apps call their usage, so a plain number after it stays.
 */
const SECRET_NAME =
  "(?:(?:(?<![a-z])|(?<=db|database|sql|redis|mongo|smtp|mail|ftp|ssh|user|admin|root|auth|login|proxy|key|cert))pass|passw(?:or)?ds?|pwd|passphrases?|passcodes?|secrets?|jwts?|token" +
  "|tokens(?!\\\\?[\"']?\\s{0,5}(?:=>|[:=])\\s{0,5}[\\d.]{1,12}(?![^\\s,;&)}\\]]))" +
  "|(?:api|access|secret|private)[ _-]?keys?|credentials?)(?:[_-]?hash(?:es)?)?";

/**
 * Stand for "[" and "{" while a text is being masked, where a list or object was dealt with and must stay as it is. Half of
 * a surrogate pair, which no valid text has at the start of a value.
 */
const DONE_LIST = "\uDFFE";
const DONE_OBJECT = "\uDFFF";
const DONE = `${DONE_LIST}${DONE_OBJECT}`;

/** A comma that starts another pair: ,name= or ,"name": */
const NEXT_PAIR = ',\\\\?"?[\\w-]{1,40}\\\\?"?[:=]';

/** Values that say what is wrong with a secret and are not one: "Invalid token: expired". Whole words only. */
const PLAIN_WORD = "(?:expired|invalid|missing|undefined|null|required|empty|revoked)";
const WORD_END = `(?=[.,;:!?)\\]}]*(?:\\s|$)|[&;]|${NEXT_PAIR})`;
const NOT_PLAIN =
  `(?![${DONE}]|${PLAIN_WORD}${WORD_END}|"${PLAIN_WORD}"|'${PLAIN_WORD}'|\\\\"${PLAIN_WORD}\\\\"` +
  // "jwt expired" and "jwt malformed", but not "jwt a1b2c3".
  `|jwt(?:${WORD_END}(?!\\s)|\\s{1,5}[a-z]{1,20}${WORD_END}))`;

/** name=, name: and "name": (also when escaped inside another string), or the option --name. */
const NAMED =
  `((?:${SECRET_NAME}\\\\?["']?\\s{0,5}(?:=>|[:=])|(?<!\\S)--?${SECRET_NAME}\\s)\\s{0,5})${NOT_PLAIN}`;

// Messages come from outside, so no pattern may become slow on hostile text: repeats are bounded, or have nothing
// after them that can fail. The order matters. A later pattern may meet "[masked]" and leaves it as it is.
const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----[^]*?(?:-----END [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----|$)/g, MASK],
  // postgres://user:password@host. A web address can have a port and a later "@", so its password ends at a slash.
  [/\b((?!https?:)[a-z][a-z\d+.-]{1,30}:\/\/[^\s:@/]{0,200}:)[^\s"']{1,1000}@/gi, `$1${MASK}@`],
  [/\b(https?:\/\/[^\s:@/]{0,200}:)[^\s"'/]{1,1000}@/gi, `$1${MASK}@`],
  // A scheme and then the secret: "Authorization: Basic abc".
  [
    new RegExp(
      `(authorization\\\\?["']?\\s{0,5}[:=]\\s{0,5}\\\\?["']?)(?![${DONE}]|${PLAIN_WORD}${WORD_END})(?:[a-z]{1,20} {1,5})?[^\\s"',;\\\\]+`,
      "gi",
    ),
    `$1${MASK}`,
  ],
  [/\b(bearer[\s:=]{1,5})(?!authentication|authorization|credential)[\w.~+/=-]{6,}/gi, `$1${MASK}`],
  [/(?<![\w-])eyJ[\w-]{5,}\.[\w-]{5,}(?:\.[\w-]*)*/g, MASK],
  // Keys issued by well-known services, and OpsPilot's own project keys.
  [/(?<![a-z\d])(?:(?:sk|rk|op|whsec|sbp|npm|hf|gh[opsur]|github_pat|sb_secret)_|sk-|glpat-|xox[a-z]-)[\w-]{12,}/gi, MASK],
  [/(?<![A-Za-z\d])(?:(?:AKIA|ASIA)[A-Z\d]{16}|AIza[\w-]{30,})/g, MASK],
  // Values of secret names: \"value\", "value", 'value' and plain.
  [new RegExp(`${NAMED}\\\\"[^"]*"?`, "gi"), `$1\\"${MASK}\\"`],
  [new RegExp(`${NAMED}"(?:[^"\\\\]|\\\\[^])*"?`, "gi"), `$1"${MASK}"`],
  [new RegExp(`${NAMED}'(?:[^'\\\\]|\\\\[^])*'?`, "gi"), `$1'${MASK}'`],
  // Includes the secret in "token: jwt abc". Ends at a space, quote, "&" or ";", or at a comma that starts another pair.
  [new RegExp(`${NAMED}(?!\\\\")(?:jwt\\s{1,5})?(?:(?!,\\s|${NEXT_PAIR})[^\\s"'&;])+`, "gi"), `$1${MASK}`],
];

/** The same names at the end of an attribute key, such as "DB password". */
const SECRET_KEY = new RegExp(`(?:${SECRET_NAME}|authorization|cookies?)$`, "i");
/** As one word in a list: a header name or a command option. "Reset the password" is a sentence. */
const SECRET_WORD = new RegExp(`^\\S*${SECRET_KEY.source}`, "i");
/** A list under such a key holds names, not names and values: missingFields: ["password", "email"]. */
const LIST_OF_NAMES = /(?:fields?|columns?|names?|required|missing)$/i;
const NAME_KEYS = /^(?:name|key|header|field)$/i;
const VALUE_KEYS = /^(?:values?|val)$/i;

export function maskText(text: string): string {
  const masked = maskBasic(maskCookies(maskHeaderPairs(maskGroups(text))));
  return PATTERNS.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), masked)
    .replaceAll(DONE_LIST, (_, index: number, all: string) => (isHighSurrogate(all, index - 1) ? DONE_LIST : "["))
    .replaceAll(DONE_OBJECT, (_, index: number, all: string) => (isHighSurrogate(all, index - 1) ? DONE_OBJECT : "{"));
}

/** Masks a JSON value: everything under a secret name, and secrets inside any other text. */
export function maskJson(value: unknown): unknown {
  if (typeof value === "string") return maskText(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    // ["Cookie", "sid=1"], alone or among other headers, and ["--password", "abc"].
    return value.map((item, index) => (index > 0 && isSecretWord(value[index - 1]) ? maskValue(item) : maskJson(item)));
  }
  const entries = Object.entries(value);
  // { name: "Cookie", value: "sid=1" }
  const namesSecret = entries.some(([key, inner]) => NAME_KEYS.test(key) && isSecretName(inner));
  return Object.fromEntries(
    entries.map(([key, inner]) => {
      if (/tokens$/i.test(key) && holdsOnlyNumbers(inner)) return [key, inner];
      if (/cookies$/i.test(key) && typeof inner === "number") return [key, inner];
      if (LIST_OF_NAMES.test(key) && Array.isArray(inner) && inner.every((name) => typeof name === "string")) {
        return [key, inner.map(maskText)];
      }
      const secret = SECRET_KEY.test(key) || (namesSecret && VALUE_KEYS.test(key));
      return [maskText(key), secret ? maskValue(inner) : maskJson(inner)];
    }),
  );
}

const isSecretWord = (value: unknown) => typeof value === "string" && value.length <= 100 && SECRET_WORD.test(value);

const isSecretName = (value: unknown) => typeof value === "string" && value.length <= 100 && SECRET_KEY.test(value);

const maskValue = (value: unknown) => (value === null ? null : MASK);

/** Usage such as { input: 512, output: 90 }. */
function holdsOnlyNumbers(value: unknown): boolean {
  if (value === null || typeof value !== "object") return typeof value === "number";
  return Object.values(value).every(holdsOnlyNumbers);
}

const isHighSurrogate = (text: string, index: number) => /[\uD800-\uDBFF]/.test(text[index] ?? "");

/** A secret name and then a list or object, as JSON or as Node.js prints it: "tokens":[, 'set-cookie': [, cookies: Map(1) {. */
const GROUP = new RegExp(
  `(?:${SECRET_NAME}|authorization|(cookies?))(\\\\{0,7}["'\`])?\\s{0,5}(?:=>|[:=])\\s{0,5}` +
    // [Object: null prototype] {, Set(1) {, Headers {
    `((?:\\[[A-Z]\\w{0,40}: null prototype\\] |\\w{1,40}\\(\\d{1,9}\\) |(?:headers|headerslist|urlsearchparams) )?)(?=[[{])`,
  "gi",
);
/** Node.js prints these for what it leaves out, and code prints the second one by mistake. Also what this file writes. */
const NO_CONTENT = /^(?:\[(?:masked|Object|Array|Circular \*\d{1,3}|object \w{1,40})\]|\[\s*\]|\{\s*\})$/;
const KEY_IN_GROUP = /\\{0,7}["']?[\w-]{1,40}\\{0,7}["']?\s{0,5}:/g;

/**
 * Masks everything in a list or object that has a secret name. Goes through the text once: what a group contains is not
 * looked at again. One that never ends was cut off, so it is masked to the end.
 */
function maskGroups(text: string): string {
  let result = "";
  let done = 0;
  GROUP.lastIndex = 0;
  for (let match; (match = GROUP.exec(text)); ) {
    const [, cookie, quote = "", prefix = ""] = match;
    const start = GROUP.lastIndex;
    const end = endOfGroup(text, start);
    const group = text.slice(start, end);
    // password=[]abc is a password that starts with brackets. Cookies can go on after a semicolon.
    const isWhole = (cookie ? /\s{0,5}(?:$|[,}\]\r\n])/y : /$|[\s.,;:)}\]"'\\]/y);
    isWhole.lastIndex = end;
    const whole = isWhole.test(text);
    const usage = /tokens["'\\]*\s*(?:=>|[:=])\s*$/i.test(text.slice(Math.max(done, start - 30), start)) &&
      /^[\s\d.,:{}[\]-]*$/.test(group.replace(KEY_IN_GROUP, ""));
    if (whole && !prefix && (usage || NO_CONTENT.test(group))) {
      result += text.slice(done, start) + (group[0] === "[" ? DONE_LIST : DONE_OBJECT);
      done = start + 1;
    } else {
      const mask = quote + (whole && !quote ? MASK.replace("[", DONE_LIST) : MASK) + quote;
      result += text.slice(done, start - prefix.length) + mask;
      done = end;
    }
    GROUP.lastIndex = end;
  }
  return result + text.slice(done);
}

/** Where the list or object that starts at `start` ends. Brackets inside quoted text do not count. */
function endOfGroup(text: string, start: number): number {
  let depth = 0;
  let backslashes = 0;
  /** The quote that is open, and how many backslashes stand before it: more than none inside JSON that is itself a string. */
  let open: { quote: string; level: number } | null = null;
  for (let index = start; index < text.length; index++) {
    const char = text[index]!;
    if (char === "\\") {
      backslashes++;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      if (open) {
        // Each level of JSON doubles the backslashes of the text inside it and adds one before its quotes.
        if (char === open.quote && backslashes % (2 * (open.level + 1)) === open.level) open = null;
      } else if (/[\s[{(,:=>]/.test(text[index - backslashes - 1]!)) {
        // Not the apostrophe in "don't".
        open = { quote: char, level: backslashes };
      }
    } else if (!open) {
      if (char === "[" || char === "{") depth++;
      else if ((char === "]" || char === "}") && --depth === 0) return index + 1;
    }
    backslashes = 0;
  }
  return text.length;
}

/** The value after a quoted header name: 'Cookie', 'sid=abc' and "name":"Cookie","value":"sid=abc". */
const HEADER_PAIR =
  /(["'])(?:(?:set-)?cookie|(?:proxy-)?authorization|x-[\w-]{0,40}(?:key|token|secret))\1\s{0,5},\s{0,5}(?:["']?value["']?\s{0,5}:\s{0,5})?(["'])/gi;

function maskHeaderPairs(text: string): string {
  let result = "";
  let done = 0;
  HEADER_PAIR.lastIndex = 0;
  for (let match; (match = HEADER_PAIR.exec(text)); ) {
    const start = HEADER_PAIR.lastIndex;
    const end = closingQuote(text, match[2]!, start);
    result += text.slice(done, start) + MASK;
    done = end;
    HEADER_PAIR.lastIndex = Math.max(end, start);
  }
  return result + text.slice(done);
}

/** Basic credentials are "user:password" in base64, which tells them apart from "Basic authentication". */
function maskBasic(text: string): string {
  return text.replace(/\b(basic\s{1,5})([a-z\d+/]{4,}={0,2})/gi, (all, scheme: string, encoded: string) => {
    const [user, password] = Buffer.from(encoded, "base64").toString("utf8").split(":", 2);
    return password === undefined || /[\p{Cc}\uFFFD]/u.test(user!) ? all : scheme + MASK;
  });
}

/**
 * A cookie value can contain quotes itself, so a cookie header is masked to the end of its line. Only a header that
 * is inside a quoted string, or whose value is one, ends with that string.
 */
function maskCookies(text: string): string {
  const header = /cookies?\\?["']?\s{0,5}[:=]\s{0,5}/gi;
  const nextEquals = finder(text, /=/g);
  const nextLine = finder(text, /[\r\n]/g);
  let result = "";
  let done = 0;
  for (let match; (match = header.exec(text)); ) {
    let start = header.lastIndex;
    if (DONE.includes(text[start] ?? " ")) continue;
    // "Too many cookies: 12 found" and "cookies":12, but not "cookies: 12 sid=abc".
    if (/^cookies/i.test(match[0])) {
      const count = /\d{1,9}(?:([,}\]])|[.\s]|$)/y;
      count.lastIndex = start;
      const number = count.exec(text);
      const inJson = number?.[1] && /["']/.test(match[0]);
      if (number && (inJson || nextEquals(start) >= nextLine(start))) continue;
    }
    const before = text.slice(text.lastIndexOf("\n", start - 1) + 1, start);
    let end: number;
    if (text.startsWith('\\"', start)) {
      start += 2;
      end = indexOf(text, /(?<!\\)\\"/g, start);
    } else if (text[start] === '"' || text[start] === "'") {
      start += 1;
      end = closingQuote(text, text[start - 1]!, start);
    } else {
      const quote = openQuote(before.replace(/cookies?\\?["']?\s*[:=]\s*$/i, ""));
      end = quote ? closingQuote(text, quote, start) : indexOf(text, /[\r\n]/g, start);
    }
    if (end > start) {
      result += text.slice(done, start) + MASK;
      done = end;
    }
    header.lastIndex = Math.max(end, start);
  }
  return result + text.slice(done);
}

/** Finds the next match from positions that only grow, without reading any part of the text twice. */
function finder(text: string, pattern: RegExp): (from: number) => number {
  let found = -1;
  return (from) => (found < from ? (found = indexOf(text, pattern, from)) : found);
}

function indexOf(text: string, pattern: RegExp, from: number): number {
  pattern.lastIndex = from;
  return pattern.exec(text)?.index ?? text.length;
}

/** Skips quotes escaped with a backslash. */
function closingQuote(text: string, quote: string, from: number): number {
  let index = from;
  while (index < text.length && text[index] !== quote) index += text[index] === "\\" ? 2 : 1;
  return Math.min(index, text.length);
}

/** The quote that is still open at the end of `line`, judged by its last unescaped quote. */
function openQuote(line: string): string | null {
  for (let index = line.length - 1; index >= 0; index--) {
    if ((line[index] === '"' || line[index] === "'") && line[index - 1] !== "\\") {
      // An opening quote starts a word: `"Cookie` and `: "Cookie`, but not `theme="dark" Cookie` or `5" Cookie`.
      return index === 0 || /[\s:,=([{]/.test(line[index - 1]!) ? line[index]! : null;
    }
  }
  return null;
}
