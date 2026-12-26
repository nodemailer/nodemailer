// Rules for transport options that arrive from more than one place: the options object, the
// connection url and the defaults of a well-known service.

import { isProtoKey, copyOwnKeys } from './objects.js';

type OptionBag = { [key: string]: any };

// The options a connection url may set in its query. A url often comes from a less trusted
// place than the code that uses it, a settings form for example, so anything that is not a
// plain connection setting has to be set in the options object. Selecting another transport
// from here let a url run a program: ?sendmail=true&path=/bin/sh&args=...
const URL_OPTIONS = new Set([
    // connection
    'host',
    'secure',
    'service',
    'name',
    'localAddress',
    'proxy',
    'lmtp',
    'allowInternalNetworkInterfaces',
    // TLS and authentication
    'servername',
    'ignoreTLS',
    'requireTLS',
    'opportunisticTLS',
    'authMethod',
    'forceAuth',
    // pool, logging and messages
    'pool',
    'logger',
    'debug',
    'transactionLog',
    'component',
    'disableFileAccess',
    'disableUrlAccess',
    'attachDataUrls'
]);

// The options a connection url may set to a number only. A timer throws for anything else, and
// that happens in the middle of a connection where nothing catches it
const URL_NUMBER_OPTIONS = new Set([
    'port',
    'connectionTimeout',
    'greetingTimeout',
    'socketTimeout',
    'socketCloseTimeout',
    'dnsTimeout',
    'maxConnections',
    'maxMessages',
    'maxRequeues',
    'rateLimit',
    'rateDelta',
    'idleTimeout',
    'maxRecipients'
]);

// The tls.* options a connection url may set, the ones of tls.connect() that take a plain
// value. Keys like host, port, path or socket would lead the connection somewhere else
const URL_TLS_OPTIONS = new Set([
    'ca',
    'cert',
    'ciphers',
    'crl',
    'dhparam',
    'ecdhCurve',
    'honorCipherOrder',
    'key',
    'maxVersion',
    'minDHSize',
    'minVersion',
    'passphrase',
    'rejectUnauthorized',
    'secureOptions',
    'secureProtocol',
    'servername',
    'sigalgs'
]);

/**
 * Checks if a connection url may set an option
 *
 * @param key Query parameter, 'tls.' prefix included
 * @param value Value of the parameter
 * @returns true if the option may be set to this value
 */
export const isUrlOption = (key: string, value: unknown): boolean => {
    if (key.startsWith('tls.')) {
        return URL_TLS_OPTIONS.has(key.slice(4));
    }
    if (URL_NUMBER_OPTIONS.has(key)) {
        // a negative idleTimeout keeps idle connections open
        return typeof value === 'string' && !!value.trim() && Number.isFinite(Number(value)) && (Number(value) >= 0 || key === 'idleTimeout');
    }
    return URL_OPTIONS.has(key);
};

/**
 * Checks if somebody who configured the transporter set an option. The options may be an
 * instance of a class or inherit from other options, so an inherited key counts. What sits on
 * Object.prototype does not, it can only come from a prototype pollution bug elsewhere in the
 * application (GHSA-cmwp-c7pw-77gh)
 *
 * @param options Options object
 * @param key Option name
 * @returns true if the option is set
 */
export const isSet = (options: object | null | undefined, key: string): boolean =>
    // plugins may keep a plain value in their options, new SendmailTransport('/path') does
    !!options &&
    (typeof options === 'object' || typeof options === 'function') &&
    !isProtoKey(key) &&
    (Object.hasOwn(options, key) || (key in options && (options as OptionBag)[key] !== (Object.prototype as OptionBag)[key]));

/**
 * Reads an option that isSet() accepts
 *
 * @param options Options object
 * @param key Option name
 * @returns The value, undefined if the option is not set
 */
export const readOption = <T extends object, K extends keyof T & string>(options: T, key: K): T[K] | undefined =>
    isSet(options, key) ? options[key] : undefined;

/**
 * Restores the protections of the options object that the connection url next to it switched
 * off. The url wins for everything else, but it can only make these stricter
 *
 * @param merged Options with the values of the url applied, modified in place
 * @param options Options object given to the transport
 * @returns The merged options
 */
export const keepProtections = <T extends object>(merged: T, options: object): T => {
    const target = merged as OptionBag;
    const source = options as OptionBag;

    for (const key of ['secure', 'requireTLS', 'disableFileAccess', 'disableUrlAccess']) {
        if (isSet(source, key) && source[key]) {
            target[key] = source[key];
        }
    }

    for (const key of ['ignoreTLS', 'opportunisticTLS']) {
        if (isSet(source, key) && source[key] === false) {
            target[key] = false;
        }
    }

    // The url may name the server, all other TLS settings of the options object stay
    const tls: unknown = isSet(source, 'tls') && source.tls;
    if (tls && typeof tls === 'object' && target.tls !== tls) {
        target.tls = copyOwnKeys({ ...target.tls }, tls, key => {
            const value = (tls as OptionBag)[key];
            return key === 'servername' || value === undefined || (key === 'rejectUnauthorized' && value === false);
        });
    }

    // 0 stands for no limit
    const limit = isSet(source, 'maxRecipients') ? Number(source.maxRecipients) : 0;
    if (limit > 0 && !(target.maxRecipients > 0 && target.maxRecipients < limit)) {
        target.maxRecipients = source.maxRecipients;
    }

    return merged;
};
