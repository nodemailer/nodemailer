import http from 'node:http';
import https from 'node:https';
import * as urllib from '../shared/url.js';
import zlib from 'node:zlib';
import { PassThrough, type Readable } from 'node:stream';
import Cookies from './cookies.js';
import * as packageData from '../package-info.js';
import net from 'node:net';
import * as errors from '../errors.js';
import type { NodemailerError } from '../errors.js';
import { isProtoKey } from '../shared/objects.js';

// Loads message content and OAuth2 tokens from URLs the application chose, often on localhost.
// This is not a general purpose HTTP client. SECURITY.md lists what it promises and what it
// does not (destinations are not filtered, for one), keep the two in step

const MAX_REDIRECTS = 5;
// a stalled server would otherwise hold the request, and whatever waits on it, open forever
const DEFAULT_TIMEOUT = 60 * 1000;
// the inactivity timeout above is reset by every byte, so a server dripping one within each
// window could still hold the request, and the message being built from it, open for as
// long as it liked. The whole request, redirects included, has to be done within this. Neither
// limit runs while the reader of the response is behind, as an SMTP server that takes a large
// attachment slowly is, that wait is not the fault of the server the response comes from
const DEFAULT_MAX_TIME = 2 * 60 * 1000;
// the body is usually buffered in memory by the caller, so an unbounded download is refused
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Options for nmfetch
 */
export interface FetchOptions {
    /** HTTP method, defaults to GET, or to POST when a body is given */
    method?: string | undefined;
    /** Request headers, keys are lowercased before use */
    headers?: http.OutgoingHttpHeaders | undefined;
    /** Overrides the default User-Agent header */
    userAgent?: string | undefined;
    /** Cookie string(s) to seed the cookie jar with for this URL */
    cookie?: string | string[] | false | undefined;
    /** Cookie jar shared across redirects, created when missing */
    cookies?: Cookies | undefined;
    /** Request body: a readable stream, a Buffer, a form object or a string */
    body?: Readable | Buffer | { [key: string]: any } | string | false | undefined;
    /** Content-Type header for the body, false leaves it out for a stream body */
    contentType?: string | false | undefined;
    /** TLS settings, only the keys listed in TLS_OPTION_KEYS are used. Not used after a redirect to another origin */
    tls?: { [key: string]: any } | undefined;
    /** Socket inactivity timeout in milliseconds, defaults to 60000, 0 disables it. Does not run while the reader of the response is behind */
    timeout?: number | undefined;
    /**
     * Time limit for the whole request in milliseconds, redirects included, defaults to 120000, 0 disables it.
     * The time spent waiting for the reader of the response does not count
     */
    maxTime?: number | undefined;
    /** Maximum size of the (decoded) response body in bytes, defaults to 64 MB, Infinity disables the limit */
    maxBytes?: number | undefined;
    /** Maximum number of redirects to follow (default 5) */
    maxRedirects?: number | undefined;
    /** Resolve responses with a status code of 300 or above instead of emitting an error */
    allowErrorResponse?: boolean | undefined;
    /** Redirects followed so far, set by nmfetch itself */
    redirects?: number | undefined;
    /** Response stream shared across redirects, set by nmfetch itself */
    fetchRes?: FetchResponse | undefined;
    /** Timestamp the whole request has to be done by, shared across redirects, set by nmfetch itself */
    deadline?: number | undefined;
}

/**
 * The stream nmfetch returns. The response body is piped into it, the status code and
 * headers of the final response are attached once they arrive
 */
export interface FetchResponse extends PassThrough {
    statusCode?: number | undefined;
    headers?: http.IncomingHttpHeaders | undefined;
}

// Only genuine TLS settings are taken from options.tls. That object reaches us straight
// from a user supplied attachment (content.tls), so keys like host, port, path, socketPath
// or lookup would otherwise repoint the request at a destination that never went through
// the URL checks below.
//
// The source of truth is the tls.connect() option list in the Node docs. A key missing
// here is dropped silently, so extend this list rather than working around it.
const TLS_OPTION_KEYS = [
    'ALPNProtocols',
    'ca',
    'cert',
    'checkServerIdentity',
    'ciphers',
    'crl',
    'dhparam',
    'ecdhCurve',
    'honorCipherOrder',
    'key',
    'maxVersion',
    'minVersion',
    'passphrase',
    'pfx',
    'rejectUnauthorized',
    'secureContext',
    'secureOptions',
    'secureProtocol',
    'servername',
    'sessionIdContext',
    'sigalgs'
];

/**
 * Marks an error of the request as a fetch error, unless it is a permission model
 * denial, which keeps its own code (see ERR_ACCESS_DENIED)
 *
 * @param err Error to mark
 */
function setFetchCode(err: NodemailerError): void {
    if (err.code !== errors.ERR_ACCESS_DENIED) {
        err.code = errors.EFETCH;
    }
}

/**
 * Resolves a URL only if it is one this module is willing to request.
 *
 * urllib.parse throws for a host that contains forbidden bytes, and it is called for
 * every URL that reaches nmfetch, including ones that arrive from a message attachment
 * or from a redirect Location header. An uncaught throw here takes the process down,
 * so a URL that does not parse is reported the same way as one with a scheme we refuse.
 *
 * @param url URL to parse
 * @returns Parsed URL, or false if it is not a usable http(s) URL
 */
function parseFetchUrl(url: string): urllib.ParsedUrl | false {
    let parsed: urllib.ParsedUrl;
    try {
        parsed = urllib.parse(url);
    } catch (_err) {
        return false;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return false;
    }

    return parsed;
}

// the port a request to the URL goes to, explicit or the default of its scheme
function fetchPort(parsed: urllib.ParsedUrl): number {
    return parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
}

function nmfetch(url: string, options?: FetchOptions): FetchResponse {
    options = options || {};

    options.fetchRes = options.fetchRes || new PassThrough();
    options.cookies = options.cookies || new Cookies();
    options.redirects = options.redirects || 0;
    options.maxRedirects = isNaN(options.maxRedirects as number) ? MAX_REDIRECTS : options.maxRedirects;

    if (!options.deadline) {
        options.maxTime = typeof options.maxTime === 'number' && options.maxTime >= 0 ? options.maxTime : DEFAULT_MAX_TIME;
        // the one deadline is shared with the requests the redirects lead to, every hop
        // gets the time that is left rather than starting over
        options.deadline = options.maxTime ? Date.now() + options.maxTime : 0;
    }

    const fetchRes = options.fetchRes;
    const parsed = parseFetchUrl(url);

    if (!parsed) {
        // Only http(s) URLs can be fetched. Any other scheme (file:, gopher:, a
        // protocol-relative redirect target etc.) would otherwise be silently served over
        // plain HTTP, possibly against an unintended host. Bail out before the cookie jar
        // is touched so a refused URL can not seed it, and release a caller supplied body:
        // this is the one exit that runs before the error handler below is attached to it,
        // so an error on that stream would have nowhere to go and the fd or socket behind
        // it would never be released.
        if (options.body && typeof (options.body as Readable).destroy === 'function') {
            (options.body as Readable).on('error', () => false);
            (options.body as Readable).destroy();
        }
        setImmediate(() => {
            const err: NodemailerError = new Error('Unsupported protocol for URL ' + url);
            err.code = errors.EFETCH;
            err.sourceUrl = url;
            fetchRes.emit('error', err);
        });
        return fetchRes;
    }

    if (options.cookie) {
        ([] as string[]).concat(options.cookie || []).forEach(cookie => {
            (options.cookies as Cookies).set(cookie, url);
        });
        options.cookie = false;
    }

    let method = (options.method || '').toString().trim().toUpperCase() || 'GET';
    let finished = false;
    let cookies: string;
    let body: any;

    const handler = parsed.protocol === 'https:' ? https : http;

    const headers: http.OutgoingHttpHeaders = {
        'accept-encoding': 'gzip,deflate',
        'user-agent': 'nodemailer/' + packageData.version
    };

    Object.keys(options.headers || {}).forEach(key => {
        // options.headers is the caller's httpHeaders, straight off an attachment
        if (isProtoKey(key.toLowerCase().trim())) {
            return;
        }
        headers[key.toLowerCase().trim()] = (options.headers as http.OutgoingHttpHeaders)[key];
    });

    if (options.userAgent) {
        headers['user-agent'] = options.userAgent;
    }

    if (parsed.auth) {
        headers.Authorization = 'Basic ' + Buffer.from(parsed.auth).toString('base64');
    }

    if ((cookies = options.cookies.get(url))) {
        headers.cookie = cookies;
    }

    if (options.body) {
        if (options.contentType !== false) {
            headers['Content-Type'] = options.contentType || 'application/x-www-form-urlencoded';
        }

        if (typeof (options.body as Readable).pipe === 'function') {
            // it's a stream
            headers['Transfer-Encoding'] = 'chunked';
            body = options.body;
            body.on('error', (err: NodemailerError) => {
                if (finished) {
                    return;
                }
                finished = true;
                setFetchCode(err);
                err.sourceUrl = url;
                fetchRes.emit('error', err);
            });
        } else {
            if (options.body instanceof Buffer) {
                body = options.body;
            } else if (typeof options.body === 'object') {
                try {
                    // encodeURIComponent can fail on invalid input (partial emoji etc.)
                    body = Buffer.from(
                        Object.keys(options.body)
                            .map(key => {
                                const value = (options.body as { [key: string]: any })[key].toString().trim();
                                return encodeURIComponent(key) + '=' + encodeURIComponent(value);
                            })
                            .join('&')
                    );
                } catch (E: any) {
                    // the caller attaches its error listener once nmfetch has returned, so
                    // the error is emitted on the next tick and the stream is handed back
                    // the way every other failure is reported
                    finished = true;
                    E.code = errors.EFETCH;
                    E.sourceUrl = url;
                    setImmediate(() => fetchRes.emit('error', E));
                    return fetchRes;
                }
            } else {
                body = Buffer.from(options.body.toString().trim());
            }

            headers['Content-Type'] = options.contentType || 'application/x-www-form-urlencoded';
            headers['Content-Length'] = body.length;
        }
        // if method is not provided, use POST instead of GET
        method = (options.method || '').toString().trim().toUpperCase() || 'POST';
    }

    let req: http.ClientRequest;
    const reqOptions: https.RequestOptions & { [key: string]: any } = {
        method,
        host: parsed.hostname,
        path: parsed.path,
        port: fetchPort(parsed),
        headers,
        // Validate TLS certificates by default. Callers that genuinely need to
        // reach a self-signed/internal host opt out explicitly with
        // options.tls = { rejectUnauthorized: false }.
        rejectUnauthorized: true,
        agent: false
    };

    if (options.tls) {
        // see TLS_OPTION_KEYS
        Object.keys(options.tls).forEach(key => {
            if (TLS_OPTION_KEYS.includes(key)) {
                reqOptions[key] = (options.tls as { [key: string]: any })[key];
            }
        });
    }

    if (parsed.protocol === 'https:' && parsed.hostname && parsed.hostname !== reqOptions.host && !net.isIP(parsed.hostname) && !reqOptions.servername) {
        reqOptions.servername = parsed.hostname;
    }

    try {
        req = handler.request(reqOptions);
    } catch (E: any) {
        finished = true;
        setImmediate(() => {
            setFetchCode(E);
            E.sourceUrl = url;
            fetchRes.emit('error', E);
        });
        return fetchRes;
    }

    // the whole request has to be done by options.deadline, see maxTime. The timer is
    // released on every way out of the request, so it never outlives it
    let deadlineTimer: NodeJS.Timeout | undefined;
    const clearDeadline = (): void => {
        if (deadlineTimer) {
            clearTimeout(deadlineTimer);
            deadlineTimer = undefined;
        }
    };

    // reports the first failure of this request on fetchRes and releases the request
    const fail = (err: NodemailerError, sourceUrl: string = url): void => {
        if (finished) {
            return;
        }
        finished = true;
        clearDeadline();
        setFetchCode(err);
        err.sourceUrl = sourceUrl;
        fetchRes.emit('error', err);
        req.abort();
    };

    const armDeadline = (): void => {
        if (options.deadline) {
            deadlineTimer = setTimeout(
                () => fail(new Error('Request exceeded the allowed ' + options.maxTime + ' ms')),
                Math.max(options.deadline - Date.now(), 1)
            );
            // a pending deadline is no reason to keep the process alive
            deadlineTimer.unref();
        }
    };

    const timeout = typeof options.timeout === 'number' && options.timeout >= 0 ? options.timeout : DEFAULT_TIMEOUT;
    if (timeout) {
        req.setTimeout(timeout, () => fail(new Error('Request Timeout')));
    }
    armDeadline();

    // Holds both time limits while the reader has not taken what was already received.
    // Has to be listening after the pipe to fetchRes, which is what fills it
    const trackReader = (source: Readable, res: http.IncomingMessage): void => {
        let behindSince = 0;
        source.on('data', () => {
            if (finished || behindSince || !fetchRes.writableNeedDrain) {
                return;
            }
            behindSince = Date.now();
            clearDeadline();
            req.setTimeout(0);
            fetchRes.once('drain', () => {
                const waited = Date.now() - behindSince;
                behindSince = 0;
                if (finished || res.readableEnded) {
                    return;
                }
                if (options.deadline) {
                    options.deadline += waited;
                }
                armDeadline();
                req.setTimeout(timeout);
            });
        });
    };

    req.on('error', (err: NodemailerError) => fail(err));

    // a consumer that destroys the response stream before it ended does not want the rest of
    // the body, release the request now instead of when the timeout fires
    fetchRes.once('close', () => {
        clearDeadline();
        if (finished || fetchRes.readableEnded) {
            return;
        }
        finished = true;
        req.destroy();
    });

    req.on('response', res => {
        let inflate: zlib.Unzip | undefined;

        if (finished) {
            return;
        }

        switch (res.headers['content-encoding']) {
            case 'gzip':
            case 'deflate':
                inflate = zlib.createUnzip();
                break;
        }

        if (res.headers['set-cookie']) {
            ([] as string[]).concat(res.headers['set-cookie'] || []).forEach(cookie => {
                (options.cookies as Cookies).set(cookie, url);
            });
        }

        if ([301, 302, 303, 307, 308].includes(res.statusCode as number) && res.headers.location) {
            // redirect
            (options.redirects as number)++;
            if ((options.redirects as number) > (options.maxRedirects as number)) {
                return fail(new Error('Maximum redirect count exceeded'));
            }
            // redirect does not include POST body
            options.method = 'GET';
            options.body = false;

            let redirectUrl: string;
            try {
                redirectUrl = urllib.resolve(url, res.headers.location);
            } catch (_err) {
                // the legacy resolver throws on a Location the WHATWG parser also refused,
                // so fall through to the check below with what the server actually sent
                redirectUrl = res.headers.location;
            }
            const redirectParsed = parseFetchUrl(redirectUrl);

            if (!redirectParsed) {
                // Refuse the redirect target here rather than leaving it to the recursive
                // call: that call gets its own `finished` flag and no handle on this
                // request, so this one would stay open and could emit a second error on
                // the shared fetchRes once it times out. Callers listen with req.once().
                return fail(new Error('Unsupported protocol for URL ' + redirectUrl), redirectUrl);
            }

            // Do not forward the caller's headers when the redirect leaves the origin: a
            // different scheme, host or port is a different security context (an https to
            // http downgrade would also put them on the wire in cleartext). Any of them may
            // carry a credential (x-api-key, x-token and the like, not only Authorization),
            // so none are sent to the redirect target. The defaults are rebuilt for every
            // request, and cookies come from the jar, which is scoped by domain. Replace the
            // map rather than deleting from it, it is the caller's own httpHeaders object.
            const crossOrigin =
                redirectParsed.protocol !== parsed.protocol || redirectParsed.hostname !== parsed.hostname || fetchPort(redirectParsed) !== fetchPort(parsed);
            if (crossOrigin) {
                options.headers = {};
                // The TLS settings were given for the first origin as well: the target must not
                // be shown the client certificate, nor be trusted by a private CA or without
                // validation (GHSA-3p5m-c923-8vwg)
                options.tls = undefined;
            }

            // this request is done with, release it so its socket and timeout do not
            // outlive it and report a late error on the shared fetchRes
            finished = true;
            clearDeadline();
            res.resume();
            req.abort();

            return nmfetch(redirectUrl, options);
        }

        fetchRes.statusCode = res.statusCode;
        fetchRes.headers = res.headers;

        if ((res.statusCode as number) >= 300 && !options.allowErrorResponse) {
            return fail(new Error('Invalid status code ' + res.statusCode));
        }

        res.on('error', (err: NodemailerError) => fail(err));
        // the response is in, whatever is left of it is in memory and no longer on the network
        res.once('end', () => clearDeadline());

        const maxBytes = typeof options.maxBytes === 'number' && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_BYTES;
        const source: Readable = inflate || res;
        let received = 0;
        source.on('data', (chunk: Buffer) => {
            received += chunk.length;
            if (received <= maxBytes || finished) {
                return;
            }
            source.unpipe(fetchRes);
            fail(new Error('Response size exceeds the allowed ' + maxBytes + ' bytes'));
        });

        if (inflate) {
            res.pipe(inflate).pipe(fetchRes);
            inflate.on('error', (err: NodemailerError) => fail(err));
        } else {
            res.pipe(fetchRes);
        }
        trackReader(source, res);
    });

    setImmediate(() => {
        if (body) {
            try {
                if (typeof body.pipe === 'function') {
                    return body.pipe(req);
                }
                req.write(body);
            } catch (err: any) {
                return fail(err);
            }
        }
        req.end();
    });

    return fetchRes;
}

nmfetch.Cookies = Cookies;
nmfetch.DEFAULT_TIMEOUT = DEFAULT_TIMEOUT;
nmfetch.DEFAULT_MAX_TIME = DEFAULT_MAX_TIME;

// the namespace member can not refer to the class of the same name directly
type CookiesJar = Cookies;

/**
 * Type aliases in the layout of @types/nodemailer, so `fetch.Options` style references keep working
 */
declare namespace nmfetch {
    export type Options = FetchOptions;
    export type WritableResponse = FetchResponse;
    export type Cookies = CookiesJar;
}

/** The same aliases as module level exports, for `import * as fetch` and `import fetch = require()` */
export type { FetchOptions as Options, FetchResponse as WritableResponse, Cookies };

export default nmfetch;
