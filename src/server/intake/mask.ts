import "server-only";

const MASK = "[masked]";

/**
 * Names whose value is a secret. The name must end here: `accessToken` counts, `token_count` does not.
 * `tokens` is also what AI apps call their usage, so a plain number after it stays.
 */
const SECRET_NAME =
  "(?:(?<![a-z])pass|passw(?:or)?ds?|pwd|passphrases?|passcodes?|secrets?|jwts?|token" +
  "|tokens(?!\\\\?[\"']?\\s{0,5}(?:=>|[:=])\\s{0,5}[\\d.]{1,12}(?![^\\s,;&)}\\]]))" +
  "|(?:api|access|secret|private)[ _-]?keys?|credentials?)(?:[_-]?hash(?:es)?)?";

/** A comma that starts another pair: ,name= or ,"name": */
const NEXT_PAIR = ',\\\\?"?[\\w-]{1,40}\\\\?"?[:=]';

/** Values that say what is wrong with a secret and are not one: "Invalid token: expired". Whole words only. */
const PLAIN_WORD = "(?:expired|invalid|missing|undefined|null|required|empty|revoked)";
const WORD_END = `(?=[.,;:!?)\\]}]*(?:\\s|$)|[&;]|${NEXT_PAIR})`;
const NOT_PLAIN =
  `(?!${PLAIN_WORD}${WORD_END}|"${PLAIN_WORD}"|'${PLAIN_WORD}'|\\\\"${PLAIN_WORD}\\\\"` +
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
      `(authorization\\\\?["']?\\s{0,5}[:=]\\s{0,5}\\\\?["']?)(?!${PLAIN_WORD}${WORD_END})(?:[a-z]{1,20} {1,5})?[^\\s"',;\\\\]+`,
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

/** The same names as an attribute key, a header name or a command option. */
const SECRET_KEY = new RegExp(`^\\S*(?:${SECRET_NAME}|authorization|cookies?)$`, "i");
const NAME_KEYS = /^(?:name|key|header|field)$/i;
const VALUE_KEYS = /^(?:values?|val)$/i;

export function maskText(text: string): string {
  const masked = maskBasic(maskCookies(text));
  return PATTERNS.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), masked);
}

/** Masks a JSON value: everything under a secret name, and secrets inside any other text. */
export function maskJson(value: unknown): unknown {
  if (typeof value === "string") return maskText(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    // ["Cookie", "sid=1"], alone or among other headers, and ["--password", "abc"].
    return value.map((item, index) => (index > 0 && isSecretName(value[index - 1]) ? maskValue(item) : maskJson(item)));
  }
  const entries = Object.entries(value);
  // { name: "Cookie", value: "sid=1" }
  const namesSecret = entries.some(([key, inner]) => NAME_KEYS.test(key) && isSecretName(inner));
  return Object.fromEntries(
    entries.map(([key, inner]) => {
      if (/tokens$/i.test(key) && holdsOnlyNumbers(inner)) return [key, inner];
      const secret = SECRET_KEY.test(key) || (namesSecret && VALUE_KEYS.test(key));
      return [key, secret ? maskValue(inner) : maskJson(inner)];
    }),
  );
}

const isSecretName = (value: unknown) => typeof value === "string" && value.length <= 100 && SECRET_KEY.test(value);

const maskValue = (value: unknown) => (value === null ? null : MASK);

/** Usage such as { input: 512, output: 90 }. */
function holdsOnlyNumbers(value: unknown): boolean {
  if (value === null || typeof value !== "object") return typeof value === "number";
  return Object.values(value).every(holdsOnlyNumbers);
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
  let result = "";
  let done = 0;
  while (header.exec(text)) {
    let start = header.lastIndex;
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
