/* The cookie jar a handler gets as `event.cookies` (#1326, ADR-0035 F).
 *
 * It reads and writes cookies as SvelteKit's jar does, down to the spelling
 * of the Set-Cookie line, so a browser that comes back after an upgrade holds
 * cookies this reads, and no answer changes by moving. Two things of Kit's are
 * left out, because nothing in the engine relies on them: it fills in no
 * attribute the caller did not name, and it does not match a cookie set
 * earlier in the request against the request's path.
 *
 * The parsing and serialising rules are those of the `cookie` package (MIT),
 * which Kit uses: https://github.com/jshttp/cookie.
 */
import type { ApiCookieOptions, ApiCookies } from "@/server/http/types";

/** cookie-name, as RFC 6265 section 4.1.1 has it, loosened as `cookie` does. */
const NAME = /^[!-:<>-~]+$/u;
/** cookie-value after encoding: no control character, space or `;`. */
const VALUE = /^[!-:<-~]*$/u;
const DOMAIN = /^([.]?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)([.][a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/iu;
/** path-value: any character but a control character or `;`. */
const PATH = /^[ -:=-~]*$/u;
/** A value of these alone is written as it is; `%` is not among them, so it reads back the same. */
const PLAIN_VALUE = /^[!#$&'()*+\-./0-9:<=>?@A-Z[\]^_`a-z{|}~]*$/u;

const PRIORITIES = { low: "Low", medium: "Medium", high: "High" } as const;
const SAME_SITES = { strict: "Strict", lax: "Lax", none: "None" } as const;

/** Without the spaces and tabs round it; no other white space counts. A loop, not a regular expression: a long run of spaces must stay cheap. */
function trimmed(text: string): string {
  const blank = (at: number) => text[at] === " " || text[at] === "\t";
  let start = 0;
  let end = text.length;
  while (start < end && blank(start)) start += 1;
  while (end > start && blank(end - 1)) end -= 1;
  return text.slice(start, end);
}

/** Decoded, or as it came when it does not decode. */
function decoded(value: string): string {
  if (!value.includes("%")) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** The request's cookies by name. The first of a name wins; a part with no `=` is no cookie. */
function parsed(header: string | null): Map<string, string> {
  const found = new Map<string, string>();
  if (header === null || header.length < 2) return found;
  for (const part of header.split(";")) {
    const equals = part.indexOf("=");
    if (equals === -1) continue;
    const name = trimmed(part.slice(0, equals));
    if (!found.has(name)) found.set(name, decoded(trimmed(part.slice(equals + 1))));
  }
  return found;
}

/** One Set-Cookie line, its attributes in the order Kit writes them. */
function line(name: string, value: string, options: ApiCookieOptions): string {
  if (!NAME.test(name)) throw new TypeError(`cookie name is invalid: ${name}`);
  const encoded = PLAIN_VALUE.test(value) ? value : encodeURIComponent(value);
  if (!VALUE.test(encoded)) throw new TypeError(`the value of cookie ${name} is invalid`);
  let text = `${name}=${encoded}`;
  const { maxAge, domain, path, expires, priority, sameSite } = options;
  if (maxAge !== undefined) {
    if (!Number.isInteger(maxAge)) throw new TypeError(`cookie maxAge is invalid: ${maxAge}`);
    text += `; Max-Age=${maxAge}`;
  }
  if (domain) {
    if (!DOMAIN.test(domain)) throw new TypeError(`cookie domain is invalid: ${domain}`);
    text += `; Domain=${domain}`;
  }
  if (path) {
    if (!PATH.test(path)) throw new TypeError(`cookie path is invalid: ${path}`);
    text += `; Path=${path}`;
  }
  if (expires) {
    if (!Number.isFinite(expires.valueOf())) throw new TypeError("cookie expires is invalid");
    text += `; Expires=${expires.toUTCString()}`;
  }
  if (options.httpOnly) text += "; HttpOnly";
  if (options.secure) text += "; Secure";
  if (options.partitioned) text += "; Partitioned";
  if (priority) {
    if (!Object.hasOwn(PRIORITIES, priority)) throw new TypeError(`cookie priority is invalid: ${String(priority)}`);
    text += `; Priority=${PRIORITIES[priority]}`;
  }
  if (sameSite) {
    const site = sameSite === true ? "strict" : sameSite;
    if (!Object.hasOwn(SAME_SITES, site)) throw new TypeError(`cookie sameSite is invalid: ${String(sameSite)}`);
    text += `; SameSite=${SAME_SITES[site]}`;
  }
  return text;
}

type Written = { name: string; value: string; options: ApiCookieOptions };

/** The jar for one request. `setCookieHeaders` is the router's: the lines to append, in order. */
export function cookieJar(headers: Headers): ApiCookies & { setCookieHeaders(): string[] } {
  let received: Map<string, string> | undefined;
  /** By domain, path and name, so a second set of one cookie replaces the first in its place. */
  const written = new Map<string, Written>();
  const request = () => (received ??= parsed(headers.get("cookie")));

  /** Of the cookies set in this request under `name`, the one with the longest path. */
  function latest(name: string): Written | undefined {
    let best: Written | undefined;
    for (const one of written.values()) {
      if (one.name === name && (!best || one.options.path.length > best.options.path.length)) best = one;
    }
    return best;
  }

  const jar = {
    get(name: string): string | undefined {
      const set = latest(name);
      if (set) return set.options.maxAge === 0 ? undefined : set.value;
      return request().get(name);
    },
    getAll() {
      const all = new Map(request());
      for (const { name } of written.values()) {
        const value = jar.get(name);
        if (value === undefined) all.delete(name);
        else all.set(name, value);
      }
      return [...all].map(([name, value]) => ({ name, value }));
    },
    set(name: string, value: string, options: ApiCookieOptions): void {
      written.set(JSON.stringify([options.domain ?? "", options.path, name]), { name, value, options });
    },
    delete(name: string, options: ApiCookieOptions): void {
      jar.set(name, "", { ...options, maxAge: 0 });
    },
    serialize: line,
    setCookieHeaders(): string[] {
      return [...written.values()].map(({ name, value, options }) => line(name, value, options));
    },
  };
  return jar;
}
