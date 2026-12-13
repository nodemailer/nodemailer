/**
 * Nodemailer Error Codes
 *
 * Centralized error code definitions for consistent error handling.
 *
 * Usage:
 *   import * as errors from './errors.js';
 *   const err: NodemailerError = new Error('Connection closed');
 *   err.code = errors.ECONNECTION;
 */

/**
 * Error code descriptions for documentation and debugging
 */
export const ERROR_CODES = {
    // Connection errors
    ECONNECTION: 'Connection closed unexpectedly',
    ETIMEDOUT: 'Connection or operation timed out',
    ESOCKET: 'Socket-level error',
    EDNS: 'DNS resolution failed',

    // TLS/Security errors
    ETLS: 'TLS handshake or STARTTLS failed',
    EREQUIRETLS: 'REQUIRETLS not supported by server (RFC 8689)',

    // Protocol errors
    EPROTOCOL: 'Invalid SMTP server response',
    EENVELOPE: 'Invalid mail envelope (sender or recipients)',
    EMESSAGE: 'Message delivery error',
    EOTP: 'Invalid one-time passcode data (otp option)',
    ESTREAM: 'Stream processing error',
    EABORT: 'Message sending aborted',

    // Authentication errors
    EAUTH: 'Authentication failed',
    ENOAUTH: 'Authentication credentials not provided',
    EOAUTH2: 'OAuth2 token generation or refresh error',

    // Resource errors
    EMAXLIMIT: 'Pool resource limit reached (max messages per connection)',
    EMAXRECIPIENTS: 'Recipient count exceeds maxRecipients',

    // Transport-specific errors
    ESENDMAIL: 'Sendmail command error',
    ESES: 'AWS SES transport error',

    // Configuration and access errors
    ECONFIG: 'Invalid configuration',
    EPROXY: 'Proxy connection error',
    EFILEACCESS: 'File access rejected (disableFileAccess is set)',
    EURLACCESS: 'URL access rejected (disableUrlAccess is set)',
    EFETCH: 'HTTP fetch error'
} as const;

/**
 * Union of all known Nodemailer error codes
 */
export type ErrorCode = keyof typeof ERROR_CODES;

// Error codes as string constants
export const ECONNECTION = 'ECONNECTION' satisfies ErrorCode;
export const ETIMEDOUT = 'ETIMEDOUT' satisfies ErrorCode;
export const ESOCKET = 'ESOCKET' satisfies ErrorCode;
export const EDNS = 'EDNS' satisfies ErrorCode;
export const ETLS = 'ETLS' satisfies ErrorCode;
export const EREQUIRETLS = 'EREQUIRETLS' satisfies ErrorCode;
export const EPROTOCOL = 'EPROTOCOL' satisfies ErrorCode;
export const EENVELOPE = 'EENVELOPE' satisfies ErrorCode;
export const EMESSAGE = 'EMESSAGE' satisfies ErrorCode;
export const EOTP = 'EOTP' satisfies ErrorCode;
export const ESTREAM = 'ESTREAM' satisfies ErrorCode;
export const EABORT = 'EABORT' satisfies ErrorCode;
export const EAUTH = 'EAUTH' satisfies ErrorCode;
export const ENOAUTH = 'ENOAUTH' satisfies ErrorCode;
export const EOAUTH2 = 'EOAUTH2' satisfies ErrorCode;
export const EMAXLIMIT = 'EMAXLIMIT' satisfies ErrorCode;
export const EMAXRECIPIENTS = 'EMAXRECIPIENTS' satisfies ErrorCode;
export const ESENDMAIL = 'ESENDMAIL' satisfies ErrorCode;
export const ESES = 'ESES' satisfies ErrorCode;
export const ECONFIG = 'ECONFIG' satisfies ErrorCode;
export const EPROXY = 'EPROXY' satisfies ErrorCode;
export const EFILEACCESS = 'EFILEACCESS' satisfies ErrorCode;
export const EURLACCESS = 'EURLACCESS' satisfies ErrorCode;
export const EFETCH = 'EFETCH' satisfies ErrorCode;

/** Creates the error reported when a caller cancels an individual send. @internal */
export const createAbortError = (signal: AbortSignal): NodemailerError => {
    const err: NodemailerError = new Error('Message sending aborted', { cause: signal.reason });
    err.name = 'AbortError';
    err.code = EABORT;
    return err;
};

/**
 * Tells whether the error ended the connection rather than rejected what was sent over it
 */
export const isTransientError = (err: { code?: string | undefined; responseCode?: number | undefined }): boolean =>
    err.responseCode === 421 || err.code === ECONNECTION || err.code === ESOCKET || err.code === ETIMEDOUT;

/**
 * Tells whether an SMTP reply code is a permanent rejection, one that retrying the same
 * message would get again. RFC 5321 makes every 5yz reply a permanent negative completion
 * and every 4yz reply a transient one. 503 (bad sequence of commands) is the exception: it
 * says the session was in the wrong state for the command rather than that the message was
 * refused, so the same message can go through on a new connection. 2yz and 3yz replies are
 * only an error when the client expected something else, and are not permanent either.
 *
 * @param responseCode SMTP reply code
 * @returns true for a permanent rejection
 */
export const isPermanentResponseCode = (responseCode: number): boolean => responseCode >= 500 && responseCode < 600 && responseCode !== 503;

/**
 * Code Node.js sets on an error when its permission model (`--permission`) denies an
 * operation. It is not replaced with the Nodemailer code of the failing step (`ESOCKET`,
 * `EDNS`, `EFETCH`, ...), so a missing grant such as `--allow-net` stays recognizable.
 */
export const ERR_ACCESS_DENIED = 'ERR_ACCESS_DENIED';

/**
 * An Error together with the properties Nodemailer attaches to the errors it
 * hands to callers. Every property is optional, the set that is present
 * depends on where the error originated. Socket level errors keep the errno
 * and syscall fields Node.js sets on them. `code` (see ERROR_CODES) is
 * inherited from ErrnoException, not redeclared, so it follows the
 * consumer's @types/node.
 */
export interface NodemailerError extends NodeJS.ErrnoException {
    /** SMTP command that was in flight when the server replied with an error */
    command?: string | undefined;
    /** Raw SMTP server response */
    response?: string | undefined;
    /** Numeric SMTP response code */
    responseCode?: number | undefined;
    /**
     * Set together with responseCode, from the reply class: true when the server rejected the
     * message for good (5xx except 503), false when the same message may be accepted on a later
     * attempt (4xx, 503, or an unexpected 2xx or 3xx). Not set on an error that carries no SMTP
     * reply, such as a connection failure or missing credentials, see isPermanentResponseCode
     */
    permanent?: boolean | undefined;
    /** URL of the resource that could not be fetched */
    sourceUrl?: string | undefined;
    /** Recipient address the error applies to */
    recipient?: string | undefined;
    /** Recipient addresses rejected by the server */
    rejected?: string[] | undefined;
    /** Per-recipient errors for the rejected addresses */
    rejectedErrors?: NodemailerError[] | undefined;
    /** The code the error had before Nodemailer set its own, such as ECONNREFUSED for an ESOCKET error */
    originalCode?: string | undefined;
    /** Which wait an ETIMEDOUT error ended: connecting, the greeting, a TLS upgrade or an idle socket */
    timeoutType?: 'CONNECT_TIMEOUT' | 'GREETING_TIMEOUT' | 'UPGRADE_TIMEOUT' | 'SOCKET_TIMEOUT' | undefined;
}

/**
 * Node style callback: called with an error, or with null and the result
 */
export type Callback<T> = (err: NodemailerError | null, result: T) => void;

/**
 * Callback as the library calls it on its error paths: with an error alone, or with null and
 * the result. The public signatures use Callback, internally the error paths cast to this
 */
export type ResultCallback<T> = (err: NodemailerError | null, result?: T) => void;

/**
 * The callback Nodemailer hands to a transport's send(), which the transport calls when it is
 * done. Any falsy error means success, so a transport may report it with undefined as well as
 * with null (#1949). Only this callback takes undefined: a callback the caller hands to
 * Nodemailer keeps the narrower ResultCallback or Callback, so one typed
 * `(err: Error | null) => void` still compiles.
 */
export type TransportCallback<T> = (err: NodemailerError | null | undefined, result?: T) => void;
