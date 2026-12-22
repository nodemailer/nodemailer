import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { PassThrough, type Readable } from 'node:stream';
import * as packageData from '../package-info.js';
import * as errors from '../errors.js';
import type { NodemailerError } from '../errors.js';
import { copyOwnKeys, isProtoKey } from '../shared/objects.js';
import { redactUrl, safeDecode } from '../shared/url.js';

// Loads message content and OAuth2 tokens from URLs the application chose, often on localhost.
// This is not a general purpose HTTP client. SECURITY.md lists what it promises and what it
// does not (destinations are not filtered, for one), keep the two in step:
//
// - what the caller supplied (headers, credentials, TLS settings) belongs to the origin of the
//   URL it was supplied for. Every request starts out empty and gets it for that origin only
// - only GET and HEAD follow a redirect, and never from https to http
// - the time spent waiting for the server and the size of the response are limited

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
    /** Request headers, keys are lowercased before use. Not sent after a redirect to another origin */
    headers?: http.OutgoingHttpHeaders | undefined;
    /** Overrides the default User-Agent header */
    userAgent?: string | undefined;
    /** Request body: a readable stream, a Buffer, a form object or a string. A stream is destroyed when the request fails */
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
    /** Maximum number of redirects to follow (default 5). A request that is not a GET or a HEAD follows none */
    maxRedirects?: number | undefined;
    /** Resolve responses with a status code of 300 or above instead of emitting an error */
    allowErrorResponse?: boolean | undefined;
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
 * What the caller supplied, and the origin it may be used for
 */
interface OriginSettings {
    origin: string;
    headers: http.OutgoingHttpHeaders;
    tls: { [key: string]: any };
}

/**
 * Resolves a URL only if it is one this module is willing to request. Any scheme but http(s)
 * would otherwise be served over plain HTTP, possibly from an unintended host
 *
 * @param value URL to parse, relative when a base is given
 * @param [base] URL to resolve against
 * @returns Parsed URL, or null if it is not a usable http(s) URL
 */
function parseFetchUrl(value: string, base?: URL): URL | null {
    try {
        const url = new URL(value, base);
        return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
    } catch (_err) {
        return null;
    }
}

/**
 * Adds the credentials a URL carries to the headers, in place of any other authorization
 */
function setUrlCredentials(headers: http.OutgoingHttpHeaders, url: URL): void {
    if (url.username || url.password) {
        const auth = safeDecode(url.username) + (url.password ? ':' + safeDecode(url.password) : '');
        headers.authorization = 'Basic ' + Buffer.from(auth).toString('base64');
    }
}

function getOriginSettings(url: URL, options: FetchOptions): OriginSettings {
    const headers: http.OutgoingHttpHeaders = {};
    const tls: { [key: string]: any } = copyOwnKeys({}, options.tls, key => !TLS_OPTION_KEYS.includes(key));

    for (const [key, value] of Object.entries(options.headers || {})) {
        const name = key.toLowerCase().trim();
        // options.headers is the caller's httpHeaders, straight off an attachment
        if (!isProtoKey(name)) {
            headers[name] = value;
        }
    }
    if (options.userAgent) {
        headers['user-agent'] = options.userAgent;
    }
    setUrlCredentials(headers, url);

    // Node.js throws on any other value once the socket connects, where nothing can catch it
    if (typeof tls.servername !== 'string') {
        delete tls.servername;
    }

    return { origin: url.origin, headers, tls };
}

function isStream(body: FetchOptions['body']): body is Readable {
    return !!body && typeof (body as Readable).pipe === 'function';
}

function encodeBody(body: NonNullable<FetchOptions['body']>): Readable | Buffer {
    if (Buffer.isBuffer(body) || isStream(body)) {
        return body;
    }
    if (typeof body === 'object') {
        // encodeURIComponent can fail on invalid input (partial emoji etc.)
        return Buffer.from(
            Object.entries(body)
                .map(([key, value]) => encodeURIComponent(key) + '=' + encodeURIComponent(value.toString().trim()))
                .join('&')
        );
    }
    return Buffer.from(body.toString().trim());
}

function createInflate(res: http.IncomingMessage): zlib.Unzip | null {
    // content codings are case-insensitive, and x-gzip is an alias (RFC 9110 section 8.4.1)
    const encoding = (res.headers['content-encoding'] || '').trim().toLowerCase();
    return ['gzip', 'x-gzip', 'deflate'].includes(encoding) ? zlib.createUnzip() : null;
}

function limit(value: number | undefined, fallback: number): number {
    return typeof value === 'number' && value >= 0 ? value : fallback;
}

/**
 * A single nmfetch() call, with all the requests its redirects lead to. The first failure is
 * reported on the returned stream, everything after it is ignored
 */
class FetchRequest {
    options: FetchOptions;
    fetchRes: FetchResponse;
    /** URL being requested, reported with an error */
    url: string;
    method: string;
    /** What the caller supplied, null once a redirect has left the origin it was supplied for */
    settings: OriginSettings | null;
    redirects: number;
    finished: boolean;
    req: http.ClientRequest | null;
    timeout: number;
    maxTime: number;
    /** Timestamp the whole request has to be done by */
    deadline: number;
    deadlineTimer: NodeJS.Timeout | undefined;

    constructor(url: string, options: FetchOptions) {
        this.options = options;
        this.fetchRes = new PassThrough();
        this.url = url;
        this.method = (options.method || '').toString().trim().toUpperCase() || (options.body ? 'POST' : 'GET');
        this.settings = null;
        this.redirects = 0;
        this.finished = false;
        this.req = null;
        this.timeout = limit(options.timeout, DEFAULT_TIMEOUT);
        this.maxTime = limit(options.maxTime, DEFAULT_MAX_TIME);
        this.deadline = Date.now() + this.maxTime;
        this.deadlineTimer = undefined;

        if (isStream(options.body)) {
            options.body.on('error', err => this.fail(err));
        }

        // a consumer that destroys the response stream before it ended does not want the rest
        // of the body, release the request now instead of when the timeout fires. After the end
        // there may still be a request body on its way, the server can answer before it has it all
        this.fetchRes.once('close', () => {
            if (this.fetchRes.readableEnded) {
                clearTimeout(this.deadlineTimer);
            } else if (this.finish()) {
                this.release();
            }
        });
    }

    start(): void {
        if (this.finished) {
            return;
        }
        const { body } = this.options;
        const url = parseFetchUrl(this.url);
        if (!url) {
            return this.fail(new Error('Unsupported protocol for URL ' + redactUrl(this.url)));
        }
        this.attempt(() => {
            this.settings = getOriginSettings(url, this.options);
            this.request(url, body ? encodeBody(body) : null);
        });
    }

    /**
     * Runs a step that can throw, on a value that can not be encoded or a header Node.js refuses.
     * Nothing that calls fail() may run in here, an exception of the caller's error listener
     * would be hidden
     */
    attempt(step: () => void): void {
        try {
            step();
        } catch (err) {
            this.fail(err as NodemailerError);
        }
    }

    /** Marks the call as done, returns false if it already was */
    finish(): boolean {
        if (this.finished) {
            return false;
        }
        this.finished = true;
        clearTimeout(this.deadlineTimer);
        return true;
    }

    release(): void {
        this.req?.destroy();
        if (isStream(this.options.body)) {
            this.options.body.destroy();
        }
    }

    fail(err: NodemailerError): void {
        if (!this.finish()) {
            return;
        }
        // a permission model denial keeps its own code
        if (err.code !== errors.ERR_ACCESS_DENIED) {
            err.code = errors.EFETCH;
        }
        err.sourceUrl = redactUrl(this.url);
        this.release();
        this.fetchRes.emit('error', err);
    }

    armLimits(req: http.ClientRequest): void {
        req.setTimeout(this.timeout);
        if (this.maxTime) {
            clearTimeout(this.deadlineTimer);
            this.deadlineTimer = setTimeout(
                () => this.fail(new Error('Request exceeded the allowed ' + this.maxTime + ' ms')),
                Math.max(this.deadline - Date.now(), 1)
            );
            // a pending deadline is no reason to keep the process alive
            this.deadlineTimer.unref();
        }
    }

    /**
     * Sends a single request
     *
     * @param url URL to request
     * @param body Request body
     */
    request(url: URL, body: Readable | Buffer | null): void {
        const headers: http.OutgoingHttpHeaders = {
            'accept-encoding': 'gzip,deflate',
            'user-agent': 'nodemailer/' + packageData.version,
            ...this.settings?.headers
        };
        setUrlCredentials(headers, url);

        if (body) {
            if (this.options.contentType !== false || !isStream(body)) {
                headers['content-type'] = this.options.contentType || 'application/x-www-form-urlencoded';
            }
            if (isStream(body)) {
                headers['transfer-encoding'] = 'chunked';
            } else {
                headers['content-length'] = body.length;
            }
        }

        const req = (url.protocol === 'https:' ? https : http).request({
            // Validate TLS certificates by default. Callers that genuinely need to reach a
            // self-signed/internal host opt out with tls = { rejectUnauthorized: false }
            rejectUnauthorized: true,
            ...this.settings?.tls,
            method: this.method,
            // WHATWG keeps the brackets of an IPv6 literal, a socket can not be opened to those
            host: url.hostname.replace(/^\[|\]$/g, ''),
            port: url.port || undefined,
            path: url.pathname + url.search,
            headers,
            agent: false
        });
        this.req = req;

        // a request that was left for a redirect target has nothing more to report
        req.on('error', err => req === this.req && this.fail(err));
        req.on('timeout', () => req === this.req && this.fail(new Error('Request Timeout')));
        req.on('response', res => {
            if (!this.finished) {
                this.handleResponse(req, res, url);
            }
        });
        // Node.js drops the connection without an error unless there is a listener
        req.on('upgrade', (_res, socket) => {
            socket.destroy();
            this.fail(new Error('Unexpected protocol upgrade'));
        });
        this.armLimits(req);

        if (body && isStream(body)) {
            body.pipe(req);
        } else {
            req.end(body || undefined);
        }
    }

    handleResponse(req: http.ClientRequest, res: http.IncomingMessage, url: URL): void {
        const statusCode = res.statusCode as number;

        if ([301, 302, 303, 307, 308].includes(statusCode) && res.headers.location) {
            return this.redirect(req, res.headers.location, url);
        }

        this.fetchRes.statusCode = statusCode;
        this.fetchRes.headers = res.headers;

        if (statusCode >= 300 && !this.options.allowErrorResponse) {
            return this.fail(new Error('Invalid status code ' + statusCode));
        }

        this.receive(req, res);
    }

    redirect(req: http.ClientRequest, location: string, url: URL): void {
        // the redirected request would be a GET without the body, so what it returns is not an
        // answer to this one. A token endpoint could be made to hand over a token of another server
        if (this.method !== 'GET' && this.method !== 'HEAD') {
            return this.fail(new Error('Unexpected redirect for a ' + this.method + ' request'));
        }
        if (++this.redirects > limit(this.options.maxRedirects, MAX_REDIRECTS)) {
            return this.fail(new Error('Maximum redirect count exceeded'));
        }

        const target = parseFetchUrl(location, url);
        if (!target) {
            this.url = location;
            return this.fail(new Error('Unsupported protocol for URL ' + redactUrl(location)));
        }
        if (url.protocol === 'https:' && target.protocol === 'http:') {
            return this.fail(new Error('Refused a redirect from https to ' + redactUrl(target.href)));
        }

        // for good, a chain that comes back later gets nothing either
        if (this.settings?.origin !== target.origin) {
            this.settings = null;
        }
        this.url = target.href;
        // this request is done with, do not keep its socket open for the rest of the response
        req.destroy();
        this.attempt(() => this.request(target, null));
    }

    receive(req: http.ClientRequest, res: http.IncomingMessage): void {
        const { fetchRes } = this;
        const maxBytes = limit(this.options.maxBytes || undefined, DEFAULT_MAX_BYTES);
        const inflate = createInflate(res);
        const source: Readable = inflate || res;
        let received = 0;

        res.on('error', err => this.fail(err));
        // the response is in, whatever is left of it is in memory and no longer on the network
        res.once('end', () => clearTimeout(this.deadlineTimer));

        source.on('data', (chunk: Buffer) => {
            received += chunk.length;
            if (received > maxBytes && !this.finished) {
                source.unpipe(fetchRes);
                this.fail(new Error('Response size exceeds the allowed ' + maxBytes + ' bytes'));
            }
        });

        if (inflate) {
            inflate.on('error', err => this.fail(err));
            res.pipe(inflate);
        }
        source.pipe(fetchRes);
        this.trackReader(req, res, source);
    }

    /**
     * Holds both time limits while the reader has not taken what was already received. Has to
     * be called after the source is piped to fetchRes, which is what fills it
     */
    trackReader(req: http.ClientRequest, res: http.IncomingMessage, source: Readable): void {
        const { fetchRes } = this;
        let behindSince = 0;

        source.on('data', () => {
            if (this.finished || behindSince || !fetchRes.writableNeedDrain) {
                return;
            }
            behindSince = Date.now();
            clearTimeout(this.deadlineTimer);
            req.setTimeout(0);
            fetchRes.once('drain', () => {
                this.deadline += Date.now() - behindSince;
                behindSince = 0;
                if (!this.finished && !res.readableEnded) {
                    this.armLimits(req);
                }
            });
        });
    }
}

function nmfetch(url: string, options?: FetchOptions): FetchResponse {
    const request = new FetchRequest(url, options || {});
    // the caller attaches its listeners once this function has returned
    setImmediate(() => request.start());
    return request.fetchRes;
}

nmfetch.DEFAULT_TIMEOUT = DEFAULT_TIMEOUT;
nmfetch.DEFAULT_MAX_TIME = DEFAULT_MAX_TIME;

/**
 * Type aliases in the layout of @types/nodemailer, so `fetch.Options` style references keep working
 */
declare namespace nmfetch {
    export type Options = FetchOptions;
    export type WritableResponse = FetchResponse;
}

/** The same aliases as module level exports, for `import * as fetch` and `import fetch = require()` */
export type { FetchOptions as Options, FetchResponse as WritableResponse };

export default nmfetch;
