// module to handle cookies

import net from 'node:net';

import * as urllib from '../shared/url.js';

const SESSION_TIMEOUT = 1800; // 30 min

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * Parses an Expires value with the cookie-date algorithm of RFC 6265 section 5.1.1. Unlike
 * `new Date()`, it reads the date as UTC and a two-digit year below 70 as 20xx
 *
 * @param value Expires attribute value
 * @returns The date, or null if it can not be parsed
 */
function parseCookieDate(value: string): Date | null {
    let time: number[] | undefined;
    let day: number | undefined;
    let month: number | undefined;
    let year: number | undefined;

    for (const token of value.split(/[\x09\x20-\x2f\x3b-\x40\x5b-\x60\x7b-\x7e]+/)) {
        let match: RegExpExecArray | null;
        if (time === undefined && (match = /^(\d{1,2}):(\d{1,2}):(\d{1,2})(?:\D|$)/.exec(token))) {
            time = [Number(match[1]), Number(match[2]), Number(match[3])];
        } else if (day === undefined && (match = /^(\d{1,2})(?:\D|$)/.exec(token))) {
            day = Number(match[1]);
        } else if (month === undefined && MONTHS.includes(token.slice(0, 3).toLowerCase())) {
            month = MONTHS.indexOf(token.slice(0, 3).toLowerCase());
        } else if (year === undefined && (match = /^(\d{2,4})(?:\D|$)/.exec(token))) {
            year = Number(match[1]);
        }
    }

    if (time === undefined || day === undefined || month === undefined || year === undefined) {
        return null;
    }

    if (year >= 70 && year <= 99) {
        year += 1900;
    } else if (year <= 69) {
        year += 2000;
    }

    const [hours, minutes, seconds] = time as [number, number, number];
    if (day < 1 || day > 31 || year < 1601 || hours > 23 || minutes > 59 || seconds > 59) {
        return null;
    }

    const date = new Date(Date.UTC(year, month, day, hours, minutes, seconds));
    // a day the month does not have, like 31 February, would roll over into the next month
    return date.getUTCDate() === day ? date : null;
}

/**
 * Options for the Cookies jar
 */
export interface CookiesOptions {
    /** Lifetime in seconds for cookies that do not set their own expiration (default 1800) */
    sessionTimeout?: number | string | undefined;
}

/**
 * A cookie as parsed from a 'Set-Cookie:' header and kept in the jar
 */
export interface Cookie {
    name?: string | undefined;
    value?: string | undefined;
    domain?: string | undefined;
    path?: string | undefined;
    expires?: Date | undefined;
    secure?: boolean | undefined;
    httponly?: boolean | undefined;
}

// the namespace member can not refer to the module level type of the same name directly
type CookieEntry = Cookie;

/**
 * Creates a biskviit cookie jar for managing cookie values in memory
 *
 * @constructor
 * @param [options] Optional options object
 */
class Cookies {
    options: CookiesOptions;
    cookies: Cookie[];

    constructor(options?: CookiesOptions) {
        this.options = options || {};
        this.cookies = [];
    }

    /**
     * Stores a cookie string to the cookie storage
     *
     * @param cookieStr Value from the 'Set-Cookie:' header
     * @param url Current URL
     */
    set(cookieStr: string, url?: string): boolean {
        const urlparts = urllib.parse(url || '');
        const cookie = this.parse(cookieStr);
        let domain: string;

        if (cookie.domain) {
            domain = cookie.domain.replace(/^\./, '');

            // do not allow cross origin cookies. There is no public suffix list here, so a
            // multi-label suffix like 'co.uk' can not be told apart from a registrable domain
            if (
                // can't be valid if the requested domain is shorter than current hostname
                (urlparts.hostname as string).length < domain.length ||
                // a top level domain is not a valid scope, 'Domain=com' would otherwise be
                // sent to every .com host. A trailing dot does not make 'com.' any better
                domain.indexOf('.') < 0 ||
                domain.endsWith('.') ||
                // an IP address has no subdomains, so cookies set on it stay host-only
                net.isIP(urlparts.hostname as string) ||
                // prefix domains with dot to be sure that partial matches are not used
                !('.' + urlparts.hostname).endsWith('.' + domain)
            ) {
                cookie.domain = urlparts.hostname as string;
            }
        } else {
            cookie.domain = urlparts.hostname as string;
        }

        if (!cookie.path) {
            cookie.path = this.getPath(urlparts.pathname);
        }

        // if no expire date, then use sessionTimeout value
        if (!cookie.expires) {
            cookie.expires = new Date(Date.now() + (Number(this.options.sessionTimeout || SESSION_TIMEOUT) || SESSION_TIMEOUT) * 1000);
        }

        // a non-secure url can not set a Secure cookie, nor overwrite or delete one (RFC 6265bis section 5.7)
        if (urlparts.protocol !== 'https:' && (cookie.secure || this.cookies.some(stored => stored.secure && this.compare(stored, cookie)))) {
            return false;
        }

        return this.add(cookie);
    }

    /**
     * Returns cookie string for the 'Cookie:' header.
     *
     * @param url URL to check for
     * @returns Cookie header or empty string if no matches were found
     */
    get(url?: string): string {
        return this.list(url)
            .map(cookie => cookie.name + '=' + cookie.value)
            .join('; ');
    }

    /**
     * Lists all valied cookie objects for the specified URL
     *
     * @param url URL to check for
     * @returns An array of cookie objects
     */
    list(url?: string): Cookie[] {
        const result: Cookie[] = [];

        for (let i = this.cookies.length - 1; i >= 0; i--) {
            const cookie = this.cookies[i];

            if (this.isExpired(cookie)) {
                this.cookies.splice(i, 1);
                continue;
            }

            if (this.match(cookie, url)) {
                result.unshift(cookie);
            }
        }

        return result;
    }

    /**
     * Parses cookie string from the 'Set-Cookie:' header
     *
     * @param cookieStr String from the 'Set-Cookie:' header
     * @returns Cookie object
     */
    parse(cookieStr?: string): Cookie {
        const cookie: Cookie = {};
        let hasNameValue = false;
        let hasMaxAge = false;

        (cookieStr || '')
            .toString()
            .split(';')
            .forEach(cookiePart => {
                if (!cookiePart.trim()) {
                    // skip empty parts
                    return;
                }

                const valueParts = cookiePart.split('=');
                const name = (valueParts.shift() as string).trim();
                let value = valueParts.join('=').trim();
                let domain: string;

                // the first part is always the name-value pair, so a cookie named
                // like an attribute is not mistaken for one (RFC 6265 section 5.2)
                if (!hasNameValue) {
                    hasNameValue = true;
                    if (name) {
                        // cookie names are case-sensitive, only attribute names are not
                        cookie.name = name;
                        cookie.value = value;
                    }
                    return;
                }

                switch (name.toLowerCase()) {
                    case 'expires': {
                        // formats the cookie-date algorithm rejects, like ISO 8601, are still read as before
                        const expires = parseCookieDate(value) || new Date(value);
                        // ignore date if can not parse it
                        if (expires.toString() !== 'Invalid Date' && !hasMaxAge) {
                            // Max-Age has precedence when both attributes are present (RFC 6265 5.3)
                            cookie.expires = expires;
                        }
                        break;
                    }

                    case 'path':
                        // RFC 6265 5.2.4: a path that does not start with '/' stands for the
                        // default path, which set() fills in when none is given
                        if (value.charAt(0) === '/') {
                            cookie.path = value;
                        } else {
                            delete cookie.path;
                        }
                        break;

                    case 'domain':
                        domain = value.toLowerCase();
                        if (domain.length && domain.charAt(0) !== '.') {
                            domain = '.' + domain; // ensure preceeding dot for user set domains
                        }
                        cookie.domain = domain;
                        break;

                    case 'max-age':
                        cookie.expires = new Date(Date.now() + (Number(value) || 0) * 1000);
                        hasMaxAge = true;
                        break;

                    case 'secure':
                        cookie.secure = true;
                        break;

                    case 'httponly':
                        cookie.httponly = true;
                        break;
                }
            });

        return cookie;
    }

    /**
     * Checks if a cookie object is valid for a specified URL
     *
     * @param cookie Cookie object
     * @param url URL to check for
     * @returns true if cookie is valid for specifiec URL
     */
    match(cookie: Cookie, url?: string): boolean {
        const urlparts = urllib.parse(url || '');

        // check if hostname matches
        // .foo.com also matches subdomains, foo.com does not
        if (
            urlparts.hostname !== cookie.domain &&
            ((cookie.domain as string).charAt(0) !== '.' || ('.' + urlparts.hostname).substr(-(cookie.domain as string).length) !== cookie.domain)
        ) {
            return false;
        }

        // check if the request path path-matches the cookie path (RFC 6265 section 5.1.4):
        // identical paths match, otherwise the cookie path must be a directory prefix
        const pathname = urlparts.pathname || '/';
        const cookiePath = cookie.path as string;
        const pathMatches =
            pathname === cookiePath || (pathname.startsWith(cookiePath) && (cookiePath.endsWith('/') || pathname.charAt(cookiePath.length) === '/'));
        if (!pathMatches) {
            return false;
        }

        // check secure argument
        if (cookie.secure && urlparts.protocol !== 'https:') {
            return false;
        }

        return true;
    }

    /**
     * Adds (or updates/removes if needed) a cookie object to the cookie storage
     *
     * @param cookie Cookie value to be stored
     */
    add(cookie: Cookie): boolean {
        // nothing to do here
        if (!cookie || !cookie.name) {
            return false;
        }

        // overwrite if has same params
        for (let i = 0, len = this.cookies.length; i < len; i++) {
            if (this.compare(this.cookies[i], cookie)) {
                // check if the cookie needs to be removed instead
                if (this.isExpired(cookie)) {
                    this.cookies.splice(i, 1); // remove expired/unset cookie
                    return false;
                }

                this.cookies[i] = cookie;
                return true;
            }
        }

        // add as new if not already expired
        if (!this.isExpired(cookie)) {
            this.cookies.push(cookie);
        }

        return true;
    }

    /**
     * Checks if two cookie objects are the same cookie. A cookie is identified by its
     * name, domain and path (RFC 6265 section 5.3), the Secure and HttpOnly flags are
     * attributes of the stored cookie that an update replaces
     *
     * @param a Cookie to check against
     * @param b Cookie to check against
     * @returns True, if the cookies are the same
     */
    compare(a: Cookie, b: Cookie): boolean {
        return a.name === b.name && a.path === b.path && a.domain === b.domain;
    }

    /**
     * Checks if a cookie is expired
     *
     * @param cookie Cookie object to check against
     * @returns True, if the cookie is expired
     */
    isExpired(cookie: Cookie): boolean {
        return (cookie.expires && cookie.expires < new Date()) || !cookie.value;
    }

    /**
     * Returns the default path for an URL path argument, the default-path of
     * RFC 6265 section 5.1.4. A cookie that carries no Path attribute is scoped
     * to the directory of the URL it was set from
     *
     * @param pathname
     * @returns Default path
     */
    getPath(pathname?: string | null): string {
        const pathParts = (pathname || '/').split('/');
        pathParts.pop(); // remove filename part
        const path = pathParts.join('/').trim();

        // a path that holds no more than one '/' is scoped to the root path, and so
        // is one that does not start with '/' at all
        if (path.charAt(0) !== '/') {
            return '/';
        }

        return path;
    }
}

/**
 * Type aliases in the layout of @types/nodemailer, so `Cookies.Cookie` style references keep working
 */
declare namespace Cookies {
    export type Options = CookiesOptions;
    export type Cookie = CookieEntry;
}

/** The same alias as a module level export, for `import * as Cookies` and `import Cookies = require()` */
export type { CookiesOptions as Options };

export default Cookies;
