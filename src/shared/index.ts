/* eslint no-console: 0 */

import * as urllib from './url.js';
import util from 'node:util';
import fs from 'node:fs';
import nmfetch from '../fetch/index.js';
import * as errors from '../errors.js';
import type { NodemailerError } from '../errors.js';
import { isProtoKey, copyOwnKeys } from './objects.js';
import { hidePolluted, keepProtections, normalizeOptions, readOption, readUrlOption } from './config.js';
import wellKnown from '../well-known/index.js';
import dns from 'node:dns';
import net from 'node:net';
import os from 'node:os';
import urlModule from 'node:url';
import * as punycode from '../punycode/index.js';
import { finished, type Readable } from 'node:stream';
import type { OutgoingHttpHeaders } from 'node:http';

// re-exported for the callers that already depend on this module, see ./objects
export { isProtoKey, copyOwnKeys };
export { hidePolluted, isSet, readOption } from './config.js';

/**
 * Options for resolveHostname. The object is also handed to dns.Resolver, so its
 * `timeout` and `tries` settings apply to the lookups
 */
export interface ResolveHostnameOptions {
    /** Hostname or IP address to resolve */
    host?: string | undefined;
    /** Server name for TLS, used as the host when no host is set */
    servername?: string | undefined;
    /** Count loopback interfaces when checking which address families are usable */
    allowInternalNetworkInterfaces?: boolean | undefined;
    /** How long a resolved value stays cached, in milliseconds (default 5 minutes) */
    dnsTtl?: number | undefined;
    /** Query timeout in milliseconds, passed to dns.Resolver */
    timeout?: number | undefined;
    /** Number of query attempts, passed to dns.Resolver */
    tries?: number | undefined;
}

/**
 * Resolved value handed to the resolveHostname callback
 */
export interface ResolvedHostname {
    /** Server name to use for TLS, false when an IP literal was given without one */
    servername?: string | false | undefined;
    /** Address to connect to, picked at random from the resolved addresses */
    host?: string | null | undefined;
    /** All resolved addresses, for connection fallback support @internal */
    _addresses?: string[] | undefined;
    /** Whether the value came from the DNS cache */
    cached?: boolean | undefined;
    /** The resolver error when a cached value was used because of it */
    error?: Error | undefined;
}

/** The name @types/nodemailer used for ResolvedHostname */
export type ResolveHostnameValue = ResolvedHostname;

/**
 * Resolved addresses as stored in the DNS cache
 */
export interface DnsCacheValue {
    addresses: string[];
}

/**
 * A DNS cache entry
 */
export interface DnsCacheEntry {
    value: DnsCacheValue;
    /** Expiration time as a timestamp, entries without one never expire */
    expires?: number | undefined;
}

/**
 * Configuration object parsed from a connection url. Query parameters become
 * top level keys, `tls.*` parameters go into `tls`
 */
export interface ConnectionUrlOptions {
    secure?: boolean | undefined;
    direct?: boolean | undefined;
    port?: number | undefined;
    host?: string | undefined;
    /** Well-known service name from the ?service= query parameter */
    service?: string | undefined;
    auth?: { user: string; pass: string } | undefined;
    tls?: { [key: string]: unknown } | undefined;
    [key: string]: unknown;
}

/**
 * Structured data attached to a log line. tnx, sid and cid drive the line prefix
 * of the default console logger
 */
export interface LogEntry {
    /** 'server' or 'client' for SMTP transaction lines */
    tnx?: string | undefined;
    /** Session id */
    sid?: string | undefined;
    /** Connection id */
    cid?: string | number | undefined;
    level?: string | undefined;
    [key: string]: any;
}

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

/** The name @types/nodemailer used for LogLevel */
export type LoggerLevel = LogLevel;

/**
 * A logger supplied by the caller, bunyan style. Any object works, a level it does not
 * implement is routed to one it does, see _logFunc
 */
export interface ExternalLogger {
    trace?(...args: any[]): any;
    debug?(...args: any[]): any;
    info?(...args: any[]): any;
    warn?(...args: any[]): any;
    error?(...args: any[]): any;
    fatal?(...args: any[]): any;
    log?(...args: any[]): any;
    [level: string]: any;
}

/**
 * Options for getLogger
 */
export interface GetLoggerOptions {
    /** A bunyan compatible logger, true for the default console logger, false or unset for no logging */
    logger?: ExternalLogger | boolean | undefined;
}

/**
 * A bunyan style log method: a data object followed by a printf style message, or the
 * message alone
 */
export interface LogMethod {
    (data: LogEntry | undefined, message?: string, ...args: any[]): void;
    (message?: string, ...args: any[]): void;
}

/**
 * The bunyan compatible logger interface returned by getLogger
 */
export interface Logger {
    trace: LogMethod;
    debug: LogMethod;
    info: LogMethod;
    warn: LogMethod;
    error: LogMethod;
    fatal: LogMethod;
}

/**
 * A parsed data URI
 */
export interface ParsedDataURI {
    /** Decoded payload */
    data: Buffer;
    /** 'base64', 'utf8' or 'utf-8' when the URI declared one, null otherwise */
    encoding: string | null;
    contentType: string;
    /** Further `key=value` parameters from the metadata section */
    params: { [key: string]: string };
}

/**
 * Access policy for resolveContent
 */
export interface ResolveContentOptions {
    /** Reject content that points to a file path */
    disableFileAccess?: boolean | undefined;
    /** Reject content that points to a URL */
    disableUrlAccess?: boolean | undefined;
}

/**
 * An object value resolveContent understands. A plain string or Buffer value is returned as
 * is and a readable stream is read into a Buffer, an object carries the content in `content`
 * or points to it with `path` or `href`
 */
export interface ContentDescriptor {
    /** The content itself, a string, a Buffer or a readable stream */
    content?: string | Buffer | Readable | undefined;
    /** Encoding of a string `content`, it is decoded into a Buffer unless it is utf8 or ascii */
    encoding?: string | undefined;
    /** File path, http(s) URL or data URI to read the content from */
    path?: string | undefined;
    /** URL to fetch the content from */
    href?: string | undefined;
    /** Request headers for a URL fetch */
    httpHeaders?: OutgoingHttpHeaders | undefined;
    /** TLS settings for a URL fetch, see nmfetch */
    tls?: { [key: string]: any } | undefined;
}

export type ResolveContentCallback = (err: Error | null, value?: any) => void;

const DNS_TTL = 5 * 60 * 1000;
const CACHE_CLEANUP_INTERVAL = 30 * 1000; // Minimum 30 seconds between cleanups
const MAX_CACHE_SIZE = 1000; // Maximum number of entries in cache

let lastCacheCleanup = 0;
/** @internal */
export const _lastCacheCleanup = () => lastCacheCleanup;
/** @internal */
export const _resetCacheCleanup = () => {
    lastCacheCleanup = 0;
};

export let networkInterfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> | undefined;
let networkInterfacesRead = false;

// Read on first use rather than at load, so that importing the module does not ask for
// the interface table (Deno prompts for --allow-sys on it)
/** @internal */
export const _readNetworkInterfaces = () => {
    if (!networkInterfacesRead) {
        networkInterfacesRead = true;
        try {
            networkInterfaces = os.networkInterfaces();
        } catch (_err) {
            // fails on some systems
        }
    }
    return networkInterfaces;
};

const isFamilySupported = (family: number | string, allowInternal?: boolean): boolean => {
    const addresses = Object.values(_readNetworkInterfaces() || {}).flat() as os.NetworkInterfaceInfo[];
    if (!addresses.length) {
        // hope for the best. Runtimes without an interface table (Cloudflare
        // Workers) report an empty object rather than throwing
        return true;
    }

    return addresses.filter(i => !i.internal || allowInternal).some(i => i.family === 'IPv' + family || i.family === family);
};

const resolve = (
    family: number,
    hostname: string,
    options: ResolveHostnameOptions | undefined,
    callback: (err: Error | null, addresses?: string[]) => void
): dns.Resolver | null => {
    options = options || {};

    if (!isFamilySupported(family, options.allowInternalNetworkInterfaces)) {
        callback(null, []);
        return null;
    }

    const dnsResolver = dns.Resolver ? new dns.Resolver(options) : dns;
    (dnsResolver as any)['resolve' + family](hostname, (err: NodeJS.ErrnoException | null, addresses: string[]) => {
        if (err) {
            switch (err.code) {
                case dns.NODATA:
                case dns.NOTFOUND:
                case dns.NOTIMP:
                case dns.SERVFAIL:
                case dns.CONNREFUSED:
                case dns.REFUSED:
                case 'EAI_AGAIN':
                    return callback(null, []);
            }
            return callback(err);
        }
        return callback(null, Array.isArray(addresses) ? addresses : ([] as string[]).concat(addresses || []));
    });
    return dns.Resolver ? (dnsResolver as dns.Resolver) : null;
};

export const dnsCache = new Map<string, DnsCacheEntry>();

const formatDNSValue = (value: DnsCacheValue | undefined, extra?: Partial<ResolvedHostname>): ResolvedHostname => {
    if (!value) {
        return Object.assign({}, extra || {});
    }

    const addresses = value.addresses || [];

    // Select a random address from available addresses, or null if none
    const host = addresses.length > 0 ? addresses[Math.floor(Math.random() * addresses.length)] : null;

    return Object.assign(
        {
            host,
            // Include all addresses for connection fallback support
            _addresses: addresses
        },
        extra || {}
    );
};

export const resolveHostname = (options: ResolveHostnameOptions | undefined, callback: (err: Error | null, result?: ResolvedHostname) => void): void => {
    options = options || {};

    if (!options.host && options.servername) {
        options.host = options.servername;
    }

    if (!options.host || net.isIP(options.host)) {
        // nothing to do here
        const value: DnsCacheValue = {
            addresses: [options.host as string]
        };
        return callback(
            null,
            formatDNSValue(value, {
                servername: options.servername || false,
                cached: false
            })
        );
    }

    const host = options.host;
    // The TLS server name belongs to the connection asking, not to the host it resolves. The
    // cache is shared by every transport of the process and keyed by host alone, so a server
    // name stored in it would be the one of whichever transport resolved the host first, and a
    // later transport with its own tls.servername would present and verify that name instead
    const servername = options.servername || host;
    let cached: DnsCacheEntry | undefined;
    if (dnsCache.has(options.host)) {
        cached = dnsCache.get(options.host) as DnsCacheEntry;

        // Lazy cleanup with time throttling
        const now = Date.now();
        if (now - lastCacheCleanup > CACHE_CLEANUP_INTERVAL) {
            lastCacheCleanup = now;

            // Clean up expired entries
            for (const [host, entry] of dnsCache.entries()) {
                if (entry.expires && entry.expires < now) {
                    dnsCache.delete(host);
                }
            }

            // If cache is still too large, remove oldest entries
            if (dnsCache.size > MAX_CACHE_SIZE) {
                const toDelete = Math.floor(MAX_CACHE_SIZE * 0.1); // Remove 10% of entries
                const keys = Array.from(dnsCache.keys()).slice(0, toDelete);
                keys.forEach(key => dnsCache.delete(key));
            }
        }

        if (!cached.expires || cached.expires >= now) {
            return callback(
                null,
                formatDNSValue(cached.value, {
                    servername,
                    cached: true
                })
            );
        }
    }

    // The timeout limits the lookup as a whole. It is also handed to the resolver, but there
    // it applies to every query attempt on its own, and the resolver retries a few times
    let responded = false;
    let deadline: NodeJS.Timeout | undefined;
    const respond = (err: Error | null, result?: ResolvedHostname) => {
        if (responded) {
            return;
        }
        responded = true;
        clearTimeout(deadline);
        callback(err, result);
    };

    // a stale cached value is still better than no value at all
    const respondCached = (error: Error) => {
        if (!cached) {
            return false;
        }
        dnsCache.set(host, {
            value: cached.value,
            expires: Date.now() + (options.dnsTtl || DNS_TTL)
        });
        respond(
            null,
            formatDNSValue(cached.value, {
                servername,
                cached: true,
                error
            })
        );
        return true;
    };

    const resolvers: dns.Resolver[] = [];
    const timeout = Number(options.timeout) || 0;
    if (timeout > 0) {
        deadline = setTimeout(() => {
            for (const resolver of resolvers) {
                if (typeof resolver.cancel === 'function') {
                    resolver.cancel();
                }
            }
            const err: NodemailerError = new Error('DNS lookup for ' + host + ' timed out');
            err.code = dns.TIMEOUT;
            if (!respondCached(err)) {
                respond(err);
            }
        }, timeout);
    }

    // Resolve both IPv4 and IPv6 addresses for fallback support, at the same time
    let ipv4Addresses: string[] = [];
    let ipv6Addresses: string[] = [];
    let ipv4Error: Error | null = null;
    let ipv6Error: Error | null = null;
    let pending = 2;

    const onResolved = (): void => {
        if (--pending || responded) {
            return;
        }

        // Combine addresses: IPv4 first, then IPv6
        const allAddresses = ipv4Addresses.concat(ipv6Addresses);

        if (allAddresses.length) {
            const value: DnsCacheValue = {
                addresses: allAddresses
            };

            dnsCache.set(host, {
                value,
                expires: Date.now() + (options.dnsTtl || DNS_TTL)
            });

            return respond(
                null,
                formatDNSValue(value, {
                    servername,
                    cached: false
                })
            );
        }

        // No addresses from resolve4/resolve6, try dns.lookup as fallback
        if (ipv4Error && ipv6Error && respondCached(ipv4Error)) {
            // Both resolvers had errors
            return;
        }

        try {
            dns.lookup(host, { all: true }, (err, addresses) => {
                if (err) {
                    if (respondCached(err)) {
                        return;
                    }
                    return respond(err);
                }

                // Get all supported addresses from dns.lookup
                const supportedAddresses = addresses ? addresses.filter(addr => isFamilySupported(addr.family)).map(addr => addr.address) : [];

                if (addresses && addresses.length && !supportedAddresses.length) {
                    // there are addresses but none can be used
                    console.warn(`Failed to resolve IPv${addresses[0].family} addresses with current network`);
                }

                if (!supportedAddresses.length && cached) {
                    // nothing was found, fallback to cached value
                    return respond(
                        null,
                        formatDNSValue(cached.value, {
                            servername,
                            cached: true
                        })
                    );
                }

                const value: DnsCacheValue = {
                    addresses: supportedAddresses.length ? supportedAddresses : [host]
                };

                dnsCache.set(host, {
                    value,
                    expires: Date.now() + (options.dnsTtl || DNS_TTL)
                });

                return respond(
                    null,
                    formatDNSValue(value, {
                        servername,
                        cached: false
                    })
                );
            });
        } catch (lookupErr: any) {
            if (respondCached(lookupErr)) {
                return;
            }
            return respond(ipv4Error || ipv6Error || lookupErr);
        }
    };

    for (const family of [4, 6]) {
        const resolver = resolve(family, host, options, (err, addresses) => {
            if (family === 4) {
                ipv4Error = err;
                ipv4Addresses = addresses || [];
            } else {
                ipv6Error = err;
                ipv6Addresses = addresses || [];
            }
            onResolved();
        });
        if (resolver) {
            resolvers.push(resolver);
        }
    }
};
interface ConnectionUrl {
    options: ConnectionUrlOptions;
    /** The url asks for a connection without TLS on port 465 */
    plain: boolean;
    protocol: string | null | undefined;
}

const TLS_PORT = 465;

/**
 * Reads a connection url. The url itself is never a part of a warning, it has a password in it
 *
 * @param str Connection url
 * @param warnings List to add warnings to
 * @return Options and what is needed to merge them
 */
const readConnectionUrl = (str: string, warnings: string[]): ConnectionUrl => {
    const options: ConnectionUrlOptions = {};
    const url = urllib.parse(str, true);
    const query = (url.query || {}) as { [key: string]: string | string[] };

    if (!isNaN(url.port as any) && Number(url.port)) {
        options.port = Number(url.port);
    }

    const plain = url.protocol === 'smtp:' && Object.hasOwn(query, 'secure') && readUrlOption('secure', query.secure, []) === false;

    switch (url.protocol) {
        case 'smtp:':
            options.secure = options.port === TLS_PORT && !plain;
            break;
        case 'smtps:':
            options.secure = true;
            break;
        case 'direct:':
            options.direct = true;
            break;
        default:
            if (str) {
                warnings.push('A connection URL has to start with smtp:// or smtps://');
            }
    }

    if (url.hostname) {
        options.host = url.hostname;
    }

    if (url.username || url.password) {
        options.auth = {
            user: url.username || '',
            pass: url.password || ''
        };
    }

    const ignored: string[] = [];
    Object.keys(query).forEach(key => {
        const value = readUrlOption(key, query[key], ignored);
        if (value === undefined) {
            return;
        }

        let obj: { [key: string]: unknown } = options;
        let lKey = key;
        // tls is nested object
        if (key.startsWith('tls.')) {
            lKey = key.slice(4);
            // an inherited tls object is shared by everything in the process, never write to it
            if (!Object.hasOwn(options, 'tls') || !options.tls) {
                options.tls = {};
            }
            obj = options.tls;
        }

        // Only an own key counts as already set. `in` also matches the keys of a polluted
        // Object.prototype, which dropped options like disableFileAccess or requireTLS
        if (!Object.hasOwn(obj, lKey)) {
            obj[lKey] = value;
        } else if (obj[lKey] !== value) {
            ignored.push(`Option "${key}" is ignored, the connection URL sets it before the query` + (key === 'secure' ? ', use smtps:// for TLS' : ''));
        }
    });

    // An '@' where no setting has one, or next to parameters that make no sense: the host ended
    // early, at a character of the password. The names of the parameters are pieces of it then
    const hash = str.indexOf('#');
    if (
        (url.pathname || '').includes('@') ||
        (hash >= 0 && str.includes('@', hash)) ||
        (ignored.length && Object.keys(query).some(key => (key + query[key]).includes('@')))
    ) {
        warnings.push(
            'The connection URL has an "@" after the host, and a part of it is ignored. Escape "/", "?" and "#" in the user name and password, with encodeURIComponent() for example'
        );
    } else {
        warnings.push(...ignored);
    }

    return { options, plain, protocol: url.protocol };
};

/**
 * Parses connection url to a structured configuration object. Only the query parameters that
 * have `url` set in ./config.ts are used
 *
 * @param str Connection url
 * @return Configuration object
 */
export const parseConnectionUrl = (str?: string | null): ConnectionUrlOptions => readConnectionUrl(str || '', []).options;

/** @internal */
export const _logFunc = (
    logger: ExternalLogger,
    level: string,
    defaults: LogEntry | undefined,
    data: LogEntry | undefined,
    message?: string,
    ...args: any[]
): void => {
    const entry = Object.assign({}, defaults || {}, data || {});
    delete entry.level;

    let logLevel: string | undefined = level;
    if (typeof logger[logLevel] !== 'function') {
        // Provided logger does not implement this level. Fall back to a
        // lower-severity handler instead of throwing.
        logLevel = ['info', 'debug', 'log', 'trace', 'warn', 'error'].find(name => typeof logger[name] === 'function');
    }

    if (logLevel) {
        logger[logLevel](entry, message, ...args);
    }
};

/**
 * Returns a bunyan-compatible logger interface. Uses either provided logger or
 * creates a default console logger
 *
 * @param [options] Options object that might include 'logger' value
 * @param [defaults] Fields merged into every log entry, overridden by the fields of the entry itself
 * @return bunyan compatible logger
 */
export const getLogger = (options?: GetLoggerOptions, defaults?: LogEntry): Logger => {
    options = options || {};

    const response = {} as Logger;
    const levels: LogLevel[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];

    if (!options.logger) {
        // use vanity logger
        levels.forEach(level => {
            response[level] = () => false;
        });
        return response;
    }

    const logger = options.logger === true ? createDefaultLogger(levels) : options.logger;

    levels.forEach(level => {
        response[level] = (...args: any[]) => {
            // the bunyan forms: a data object first, or the message alone
            const data: LogEntry | undefined = typeof args[0] === 'string' ? undefined : args.shift();
            _logFunc(logger, level, defaults, data, ...args);
        };
    });

    return response;
};

/**
 * Percent-decodes a value the way the URL Standard does for the body of a data: URL: every
 * valid %XX escape is the byte it names and everything else is the UTF-8 encoding of the text.
 * An escape stands for a byte, not for UTF-8 text, so 'caf%E9' is the latin1 'caf\xE9' that
 * fetch() returns, where decodeURIComponent() throws. A '%' that does not start a valid
 * escape stays as it is.
 *
 * @param value Value to decode
 * @return The decoded bytes
 */
function percentDecode(value: string): Buffer {
    const input = Buffer.from(value);
    if (!value.includes('%')) {
        return input;
    }
    // decoded in place: a write never passes the read that produced it
    let length = 0;
    for (let i = 0; i < input.length; i++) {
        if (input[i] === 0x25 && i + 2 < input.length) {
            const high = hexValue(input[i + 1]);
            const low = high >= 0 ? hexValue(input[i + 2]) : -1;
            if (low >= 0) {
                input[length++] = high * 16 + low;
                i += 2;
                continue;
            }
        }
        input[length++] = input[i];
    }
    return input.subarray(0, length);
}

/**
 * @param code A byte
 * @return The value of the byte as a hex digit, -1 if it is none
 */
function hexValue(code: number): number {
    if (code >= 0x30 && code <= 0x39) {
        return code - 0x30;
    }
    if (code >= 0x41 && code <= 0x46) {
        return code - 0x41 + 10;
    }
    return code >= 0x61 && code <= 0x66 ? code - 0x61 + 10 : -1;
}

/**
 * Wrapper for creating a callback that either resolves or rejects a promise
 * based on input
 *
 * @param resolve Function to run if callback is called
 * @param reject Function to run if callback ends with an error
 */
export const callbackPromise = (resolve: (...args: any[]) => void, reject: (reason?: any) => void) =>
    function (...args: any[]) {
        const err = args.shift();
        if (err) {
            reject(err);
        } else {
            resolve(...args);
        }
    };

export const parseDataURI = (uri: unknown): ParsedDataURI | null => {
    if (typeof uri !== 'string') {
        return null;
    }

    // Early return for non-data URIs to avoid unnecessary processing. The scheme is case
    // insensitive, as every caller that routes a value here tests it with /^data:/i
    if (!/^data:/i.test(uri)) {
        return null;
    }

    // Find the first comma safely - this prevents ReDoS
    const commaPos = uri.indexOf(',');
    if (commaPos === -1) {
        return null;
    }

    const data = uri.substring(commaPos + 1);
    const metaStr = uri.substring('data:'.length, commaPos);

    let encoding: string | undefined;
    const metaEntries = metaStr.split(';');

    if (metaEntries.length > 0) {
        const lastEntry = metaEntries[metaEntries.length - 1].toLowerCase().trim();
        // Only recognize valid encoding types to prevent manipulation
        if (['base64', 'utf8', 'utf-8'].includes(lastEntry) && lastEntry.indexOf('=') === -1) {
            encoding = lastEntry;
            metaEntries.pop();
        }
    }

    const contentType = metaEntries.length > 0 ? metaEntries.shift() : 'application/octet-stream';
    const params: { [key: string]: string } = {};

    for (let i = 0; i < metaEntries.length; i++) {
        const entry = metaEntries[i];
        const sepPos = entry.indexOf('=');
        if (sepPos > 0) {
            // Ensure there's a key before the '='
            const key = entry.substring(0, sepPos).trim();
            const value = entry.substring(sepPos + 1).trim();
            if (key && !isProtoKey(key)) {
                params[key] = value;
            }
        }
    }

    // Decode data based on encoding with proper error handling
    let bufferData: Buffer;
    try {
        // The data part of a URL may be percent-encoded, base64 included ('/' as %2F, '=' as
        // %3D), and is decoded first, as fetch() does. Base64 itself has no '%'
        if (encoding !== 'base64') {
            bufferData = percentDecode(data);
        } else {
            bufferData = Buffer.from(data.includes('%') ? percentDecode(data).toString('latin1') : data, 'base64');
        }
    } catch (_bufferError) {
        bufferData = Buffer.alloc(0);
    }

    return {
        data: bufferData,
        encoding: encoding || null,
        contentType: contentType || 'application/octet-stream',
        params
    };
};

/**
 * Resolves a String or a Buffer value for content value. Useful if the value
 * is a Stream or a file or an URL. If the value is a Stream, overwrites
 * the stream object with the resolved value (you can't stream a value twice).
 *
 * This is useful when you want to create a plugin that needs a content value,
 * for example the `html` or `text` value as a String or a Buffer but not as
 * a file path or an URL.
 *
 * @param data An object or an Array you want to resolve an element for, see ContentDescriptor for the values it understands
 * @param key Property name or an Array index
 * @param callback Callback function with (err, value)
 */
export function resolveContent(data: { [key: string]: any }, key: string | number, callback: ResolveContentCallback): void;
/**
 * Resolves a String or a Buffer value for content value
 *
 * @param data An object or an Array you want to resolve an element for, see ContentDescriptor for the values it understands
 * @param key Property name or an Array index
 * @param options Access policy: { disableFileAccess, disableUrlAccess }
 * @param callback Callback function with (err, value)
 */
export function resolveContent(
    data: { [key: string]: any },
    key: string | number,
    options: ResolveContentOptions | false | undefined,
    callback: ResolveContentCallback
): void;
/**
 * Resolves a String or a Buffer value for content value
 *
 * @param data An object or an Array you want to resolve an element for, see ContentDescriptor for the values it understands
 * @param key Property name or an Array index
 * @param [options] Optional access policy: { disableFileAccess, disableUrlAccess }
 * @returns Promise that resolves with the value
 */
export function resolveContent(data: { [key: string]: any }, key: string | number, options?: ResolveContentOptions | false): Promise<any>;
/**
 * Resolves a String or a Buffer value for content value
 *
 * @param data An object or an Array you want to resolve an element for, see ContentDescriptor for the values it understands
 * @param key Property name or an Array index
 * @param options Access policy: { disableFileAccess, disableUrlAccess }
 * @param callback Callback function with (err, value), a Promise is returned if not set
 */
export function resolveContent(
    data: { [key: string]: any },
    key: string | number,
    options: ResolveContentOptions | false | undefined,
    callback: ResolveContentCallback | undefined
): Promise<any> | void;
export function resolveContent(
    data: { [key: string]: any },
    key: string | number,
    options?: ResolveContentOptions | ResolveContentCallback | false,
    callback?: ResolveContentCallback
): Promise<any> | void {
    // options is optional; support the legacy resolveContent(data, key, callback) signature
    if (!callback && typeof options === 'function') {
        callback = options;
        options = false;
    }
    options = options || {};

    let promise: Promise<any> | undefined;

    if (!callback) {
        promise = new Promise((resolve, reject) => {
            callback = callbackPromise(resolve, reject);
        });
    }

    resolveContentValue(data, key, options as ResolveContentOptions, callback as ResolveContentCallback);

    return promise;
}

function resolveContentValue(data: { [key: string]: any }, key: string | number, options: ResolveContentOptions, callback: ResolveContentCallback): void {
    let content = (data && data[key] && data[key].content) || data[key];
    if (content && content.content === '' && !content.path && !content.href) {
        content = '';
    }
    const encoding = ((typeof data[key] === 'object' && data[key].encoding) || 'utf8')
        .toString()
        .toLowerCase()
        .replace(/[-_\s]/g, '');

    if (!content) {
        return callback(null, content);
    }

    if (typeof content === 'object') {
        if (typeof content.pipe === 'function') {
            return resolveStream(content, (err, value) => {
                if (err) {
                    return callback(err);
                }
                // we can't stream twice the same content, so we need
                // to replace the stream object with the streaming result
                if (data[key].content) {
                    data[key].content = value;
                } else {
                    data[key] = value;
                }
                callback(null, value);
            });
        } else if (/^data:/i.test(content.path || content.href)) {
            const parsedDataUri = parseDataURI(content.path || content.href);

            return callback(null, parsedDataUri && parsedDataUri.data ? parsedDataUri.data : Buffer.alloc(0));
        } else if (content.href || /^https?:\/\//i.test(content.path)) {
            // An href is always a URL, and so is a path that looks like one. Let nmfetch
            // decide whether it is fetchable, it validates the parsed URL. Testing the raw
            // string here instead would let a file: href fall through to the "return as is"
            // default below and travel on inside the resolved message.
            const url = content.href || content.path;
            if (options.disableUrlAccess) {
                setImmediate(() => {
                    const err: NodemailerError = new Error('Url access rejected for ' + urllib.redactUrl(url));
                    err.code = errors.EURLACCESS;
                    callback(err);
                });
                return;
            }
            return resolveStream(nmfetch(url, { headers: content.httpHeaders, tls: content.tls }), callback);
        } else if (content.path) {
            if (options.disableFileAccess) {
                setImmediate(() => {
                    const err: NodemailerError = new Error('File access rejected for ' + content.path);
                    err.code = errors.EFILEACCESS;
                    callback(err);
                });
                return;
            }
            return resolveStream(fs.createReadStream(content.path), callback);
        }
    }

    if (typeof data[key].content === 'string' && !['utf8', 'usascii', 'ascii'].includes(encoding)) {
        content = Buffer.from(data[key].content, encoding as BufferEncoding);
    }

    // default action, return as is
    setImmediate(() => callback(null, content));
}

/**
 * The file name for an attachment that was given none, the last segment of its path or URL.
 * Recipients see it, so nothing but the path of a URL may end up in it: the user name, the
 * password and the query can be secrets, and a host is no file name either
 *
 * @param source Path or URL the content is loaded from
 * @returns File name, an empty string if the source has none
 */
export const getSourceFilename = (source?: string | false | null): string => {
    let path = (source || '').toString();
    const isUrl = /^\s*https?:[\\/]*/i.exec(path);
    if (isUrl) {
        path = path
            .slice(isUrl[0].length)
            .replace(/[?#][\s\S]*$/, '')
            .replace(/^[^\\/]*/, '');
    }
    // a backslash separates as well, so a Windows path does not put the sender's directories in the headers
    return (path.split(/[/\\]/).pop() as string).split('?').shift() as string;
};

/**
 * Copies properties from source objects to target objects
 */
export const assign = function (...args: ({ [key: string]: any } | false | null | undefined)[]): { [key: string]: any } {
    const target = args.shift() || {};

    args.forEach(source => {
        Object.keys(source || {}).forEach(key => {
            if (isProtoKey(key)) {
                return;
            }
            if (['tls', 'auth'].includes(key) && (source as { [key: string]: any })[key] && typeof (source as { [key: string]: any })[key] === 'object') {
                // tls and auth are special keys that need to be enumerated separately
                // other objects are passed as is. Enumerating is a copy of user supplied
                // keys just like the loop above, so it gets the same treatment. The target
                // has to be its own object, an inherited one is shared by the whole process
                target[key] = copyOwnKeys((Object.hasOwn(target, key) && target[key]) || {}, (source as { [key: string]: any })[key]);
            } else {
                target[key] = (source as { [key: string]: any })[key];
            }
        });
    });
    return target;
};

const reported = new Set<string>();

/**
 * Tells about configuration that can not be used as it is. Goes to the logger of the options,
 * or to the console of the process, once for each message, if there is none
 */
const reportWarnings = (warnings: string[], options: { [key: string]: any }): void => {
    if (!warnings.length) {
        return;
    }
    const external = readOption(options, 'logger');
    const logger = getLogger({ logger: external }, { component: readOption(options, 'component') || 'config' });
    warnings.forEach(message => {
        if (external) {
            logger.warn({ tnx: 'config' }, '%s', message);
        } else if (!reported.has(message) && reported.size < 100) {
            reported.add(message);
            // not every runtime has it
            if (typeof process !== 'undefined' && typeof process.emitWarning === 'function') {
                process.emitWarning(message, 'NodemailerWarning');
            }
        }
    });
};

/**
 * Prepares an options object that has no connection url, see normalizeOptions in ./config.ts
 *
 * @param options Options object, not modified
 * @return The same object if there was nothing to change, otherwise a copy
 */
export const normalizeTransportOptions = <T extends object>(options: T): T => {
    const warnings: string[] = [];
    const normalized = normalizeOptions(options, warnings);
    reportWarnings(warnings, normalized);
    return normalized;
};

/**
 * Builds the options of a transport from the places they can come from: the options object,
 * the connection url, which wins over it but can not switch off its protections, and the
 * settings of a well-known service. A service named in the options object wins over
 * everything, one named in the url has the same limits as the url
 *
 * @param input Options object or connection url
 * @param [preferUrlService] The service of the url wins over the one of the options object
 * @return A new options object
 */
export const resolveTransportOptions = (input: object | string, preferUrlService?: boolean): { [key: string]: any } => {
    const warnings: string[] = [];
    const options: { [key: string]: any } = typeof input === 'string' || input instanceof URL ? { url: input } : normalizeOptions(input, warnings);
    const written = readOption(options, 'url');
    const url = written ? readConnectionUrl(String(written).trim(), warnings) : undefined;

    const merged = assign(false, options, url && url.options);
    const ownService = !(preferUrlService && url && url.options.service) && readOption(options, 'service');
    const service = ownService || (url && url.options.service);
    const serviceOptions = service ? wellKnown(String(service)) : false;

    if (url) {
        const { auth } = url.options;
        const ownAuth = readOption(options, 'auth');
        if (auth && ownAuth && typeof ownAuth === 'object') {
            // 'smtp://user@host' leaves the password to the options object
            (['user', 'pass'] as const).forEach(key => {
                if (!auth[key] && ownAuth[key]) {
                    merged.auth[key] = ownAuth[key];
                }
            });
        }
        if (ownService) {
            keepProtections(merged, options);
        }
    }
    assign(merged, serviceOptions);
    if (url && url.protocol === 'smtp:' && !(serviceOptions && 'secure' in serviceOptions)) {
        // decided last, a service may have replaced the port
        merged.secure = readOption(options, 'secure') ?? (Number(merged.port) === TLS_PORT && !url.plain);
    }
    if (url && !ownService) {
        keepProtections(merged, options);
    }

    if ((url || service) && !serviceOptions && !['host', 'socket', 'connection', 'getSocket'].some(key => readOption(merged, key))) {
        warnings.push(
            (service ? `Unknown service ${JSON.stringify(String(service).slice(0, 100))} and no host` : 'No host in the connection URL') +
                ', connecting to localhost'
        );
    }
    reportWarnings(warnings, merged);
    return merged;
};

/**
 * The options of an SMTP transport, see resolveTransportOptions
 *
 * @param options Options object or connection url
 * @return A new options object that does not show what a polluted Object.prototype sets
 */
export const resolveSMTPOptions = (options: object | string): { [key: string]: any } => hidePolluted(resolveTransportOptions(options));

export const encodeXText = (str: string): string => {
    // ! 0x21
    // + 0x2B
    // = 0x3D
    // ~ 0x7E
    if (!/[^\x21-\x2A\x2C-\x3C\x3E-\x7E]/.test(str)) {
        return str;
    }
    const buf = Buffer.from(str);
    let result = '';
    for (let i = 0, len = buf.length; i < len; i++) {
        const c = buf[i];
        if (c < 0x21 || c > 0x7e || c === 0x2b || c === 0x3d) {
            result += '+' + (c < 0x10 ? '0' : '') + c.toString(16).toUpperCase();
        } else {
            result += String.fromCharCode(c);
        }
    }
    return result;
};

// The first error a stream emitted, see recordStreamErrors
const streamErrors = new WeakMap<Readable, Error>();

/**
 * Keeps the first error a content stream emits before it is read, so the error is reported
 * when the stream is read instead of being thrown as unhandled. The listener stays attached
 * for good, a stream that emits 'error' more than once never throws the later ones either
 *
 * @param stream Readable stream
 */
export function recordStreamErrors(stream: Readable): void {
    stream.on('error', err => {
        if (!streamErrors.has(stream)) {
            streamErrors.set(stream, err);
        }
    });
}

/**
 * Destroys a value if it is a readable stream that was not destroyed yet
 *
 * @param value Any content value
 */
export function destroyStream(value: unknown): void {
    const stream = value as Readable | undefined;
    if (stream && typeof stream.pipe === 'function' && typeof stream.destroy === 'function' && !stream.destroyed) {
        stream.destroy();
    }
}

/**
 * Tells why a stream can not be read from start to end anymore. A stream that ended or was
 * destroyed before anyone read it would never emit 'end' to a new reader, or, when piped, would
 * end the destination right away and turn into an empty value without any error
 *
 * @param stream Readable stream
 * @returns The error the stream failed with, an ESTREAM error, or null when it can be read
 */
export function unreadableStreamError(stream: Readable): NodemailerError | null {
    const err = streamErrors.get(stream) || stream.errored;
    if (err) {
        return err as NodemailerError;
    }
    if (stream.readableEnded || stream.destroyed) {
        const unreadable: NodemailerError = new Error('Content stream was already read or destroyed');
        unreadable.code = errors.ESTREAM;
        return unreadable;
    }
    return null;
}

/**
 * Streams a stream value into a Buffer
 *
 * @param stream Readable stream
 * @param callback Callback function with (err, value)
 */
export function resolveStream(stream: Readable, callback: (err: Error | null, value?: Buffer) => void): void {
    let responded = false;
    const respond = (err: Error | null, value?: Buffer) => {
        if (responded) {
            return;
        }
        responded = true;
        callback(err, value);
    };

    const unreadable = unreadableStreamError(stream);
    if (unreadable) {
        // absorbs a later 'error' from the stream, there is nobody left to report it to
        stream.on('error', () => false);
        setImmediate(() => respond(unreadable));
        return;
    }

    const chunks: Buffer[] = [];
    let chunklen = 0;

    stream.on('data', (chunk: Buffer | string) => {
        if (typeof chunk === 'string') {
            chunk = Buffer.from(chunk);
        }
        chunks.push(chunk);
        chunklen += chunk.length;
    });

    // finished() also reports a stream that is destroyed before 'end', which would otherwise
    // leave the callback waiting forever
    finished(stream, { writable: false }, err => {
        if (err) {
            return respond(err);
        }

        let value: Buffer;
        try {
            value = Buffer.concat(chunks, chunklen);
        } catch (E: any) {
            return respond(E);
        }
        respond(null, value);
    });
}

/**
 * Generates a bunyan-like logger that prints to console
 *
 * @returns Bunyan logger instance
 */
function createDefaultLogger(levels: LogLevel[]): ExternalLogger {
    const levelMaxLen = levels.reduce((max, level) => Math.max(max, level.length), 0);
    const levelNames = new Map<string, string>();

    levels.forEach(level => {
        let levelName = level.toUpperCase();
        if (levelName.length < levelMaxLen) {
            levelName += ' '.repeat(levelMaxLen - levelName.length);
        }
        levelNames.set(level, levelName);
    });

    const print = (level: string, entry: LogEntry | undefined, message: any, ...args: any[]) => {
        let prefix = '';
        if (entry) {
            if (entry.tnx === 'server') {
                prefix = 'S: ';
            } else if (entry.tnx === 'client') {
                prefix = 'C: ';
            }

            if (entry.sid) {
                prefix = '[' + entry.sid + '] ' + prefix;
            }

            if (entry.cid) {
                prefix = '[#' + entry.cid + '] ' + prefix;
            }
        }

        message = util.format(message, ...args);
        message.split(/\r?\n/).forEach((line: string) => {
            console.log('[%s] %s %s', new Date().toISOString().substr(0, 19).replace(/T/, ' '), levelNames.get(level), prefix + line);
        });
    };

    const logger: ExternalLogger = {};
    levels.forEach(level => {
        logger[level] = print.bind(null, level);
    });

    return logger;
}

// domainToASCII and domainToUnicode are WHATWG host parsers rather than plain IDNA
// mappers, so they do more than map: they cut the host at '/', '\\', '?' and '#', drop C0
// controls, and percent-decode. Handing them 'evil.example/mail.corp.example' returns the
// deliverable 'evil.example', which would turn a value the bundled codec leaves as
// unroutable garbage into mail for a domain the sender never named. None of these
// characters are legal in a domain, so keep them away from the mapper.
const URL_PARSER_UNSAFE = /[/\\?#%\x00-\x20\x7F]/;

// Any code point outside ASCII, see normalizeDomain
const NON_ASCII = /[^\x00-\x7F]/;

// RFC 1035 bounds a label at 63 octets and a domain at 253. An A-label is never shorter than
// the code points it encodes, so anything past these bounds could not have become a valid
// domain whichever way it is encoded. The bundled codec is super-linear in the length of a
// label, a 60 KB label of distinct code points took seconds to encode, several times per
// address, so it is only handed what could be a domain
const MAX_DOMAIN_LENGTH = 253;
const MAX_LABEL_LENGTH = 63;

/**
 * Checks a domain against the DNS length limits, counted in code points per label and in
 * total. The label separators are the ones the bundled codec splits on.
 *
 * @param domain Domain to check
 * @return true if a label or the domain as a whole is too long to be a valid domain
 */
function exceedsDomainLimits(domain: string): boolean {
    let total = 0;
    let label = 0;
    for (const char of domain) {
        total++;
        if (char === '.' || char === '。' || char === '．' || char === '｡') {
            label = 0;
        } else if (++label > MAX_LABEL_LENGTH) {
            return true;
        }
    }
    return total > MAX_DOMAIN_LENGTH;
}

/**
 * Encodes a domain the way browsers, the WHATWG URL Standard and DNS facing resolvers do,
 * which is with UTS-46 mapping applied before the Punycode step.
 *
 * The bundled codec is plain RFC 3492 and maps nothing, so it disagrees with every
 * conformant parser on any domain holding a mapped or ignored code point. An invisible
 * U+00AD in 'compa\u00ADny.com' encoded to 'xn--company-pka.com' where a validator reads
 * 'company.com', which let an allow-listed domain be checked and a different one mailed.
 *
 * Anything the URL parser does not accept as a hostname comes back empty. An ASCII value, an
 * address literal such as '[127.0.0.1]' included, falls through to the bundled codec, which
 * leaves it as it was supplied apart from lowercasing it. A non-ASCII value is returned as
 * supplied, because the codec would encode it into an A-label no conformant reader produces.
 *
 * The mapper gets the domain as supplied, since UTS-46 does its own case mapping and
 * toLowerCase() differs from it: it turns U+1E9E into U+00DF where Node 20 and 22 map it
 * to 'ss', and a word-final U+03A3 into U+03C2 where UTS-46 gives U+03C3. Lowercasing
 * first sent 'user@stra\u1E9Ee.de', which a validator reads as strasse.de, to xn--strae-oqa.de.
 *
 * @param domain Domain to encode
 * @param toUnicode Return the U-label form instead of the A-label form
 * @return Encoded domain
 */
export function normalizeDomain(domain: string, toUnicode: boolean): string {
    // domainToASCII and domainToUnicode landed in Node 7, the bundled codec covers Node 6
    const hasMapper = typeof urlModule.domainToASCII === 'function' && typeof urlModule.domainToUnicode === 'function';
    if (hasMapper && !URL_PARSER_UNSAFE.test(domain)) {
        // The U-label form is decoded from the A-label form rather than from the input:
        // Deno's domainToASCII returns an empty string for a label it cannot decode, while
        // its domainToUnicode returns the label with U+FFFD in place of the bad part
        const ascii = urlModule.domainToASCII(domain);
        const mapped = ascii && toUnicode ? urlModule.domainToUnicode(ascii) : ascii;
        if (mapped) {
            return mapped;
        }
    }

    domain = domain.toLowerCase();

    // A domain holding non-ASCII code points that the mapper turned down is no domain to any
    // conformant reader. The bundled codec would still encode each of its labels wholesale,
    // manufacturing an A-label nobody else reads: 'good.com\uFF20evil.com' (a fullwidth '@',
    // which UTS-46 maps to a character no domain may hold) became the registrable
    // 'good.xn--comevil-ky93b.com'. Keep it as it is apart from lowercasing, which no resolver delivers to
    // (GHSA-f2c2-38w6-2hm2). Only ASCII input, which the codec leaves alone, goes on to it
    if (hasMapper && NON_ASCII.test(domain)) {
        return domain;
    }

    if (exceedsDomainLimits(domain)) {
        // too long to be a domain whichever way it is encoded, keep it as supplied
        return domain;
    }

    return toUnicode ? punycode.toUnicode(domain) : punycode.toASCII(domain);
}
