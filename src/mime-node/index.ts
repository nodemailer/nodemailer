/* eslint no-undefined: 0, prefer-spread: 0, no-control-regex: 0 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { PassThrough, finished, pipeline, type Duplex, type Readable, type TransformOptions, type Writable } from 'node:stream';
import * as shared from '../shared/index.js';

import * as mimeFuncs from '../mime-funcs/index.js';
import * as qp from '../qp/index.js';
import * as base64 from '../base64/index.js';
import { parseAddress } from '../addressparser/parser.js';
import addressparser, { type Address } from '../addressparser/index.js';
import nmfetch from '../fetch/index.js';
import { redactUrl } from '../shared/url.js';
import * as errors from '../errors.js';
import type { NodemailerError, ResultCallback } from '../errors.js';
import type { OutgoingHttpHeaders } from 'node:http';
import LastNewline from './last-newline.js';

import LeWindows from './le-windows.js';
import LeUnix from './le-unix.js';
import LineBreaks from '../shared/line-breaks.js';

/**
 * Options for a MimeNode
 */
export interface MimeNodeOptions {
    /** root node for this tree */
    rootNode?: MimeNode | undefined;
    /** immediate parent for this node */
    parentNode?: MimeNode | undefined;
    /** filename for an attachment node */
    filename?: string | undefined;
    /** shared part of the unique multipart boundary */
    baseBoundary?: string | undefined;
    /** prefix for the generated multipart boundaries, defaults to '--_NmP' */
    boundaryPrefix?: string | undefined;
    /** If true, do not exclude Bcc from the generated headers */
    keepBcc?: boolean | undefined;
    /** method to normalize header keys for custom caseing */
    normalizeHeaderKey?: ((key: string, value: string) => string) | undefined;
    /** either 'Q' (the default) or 'B' */
    textEncoding?: string | undefined;
    /** Hostname for default message-id values */
    hostname?: string | undefined;
    /** If set to 'win' then uses \r\n, if 'linux' then \n. If not set (or `raw` is used) then newlines are kept as is */
    newline?: string | undefined;
    /** Reject content that points to a file path, for this node and every node below it */
    disableFileAccess?: boolean | undefined;
    /** Reject content that points to a URL, for this node and every node below it */
    disableUrlAccess?: boolean | undefined;
}

/**
 * An address object as accepted in address headers and produced by getAddresses. Either a
 * mailbox with an address or a group holding a list of addresses
 */
export interface MimeNodeAddress {
    name?: string | undefined;
    address?: string | undefined;
    group?: MimeNodeAddress[] | undefined;
}

/**
 * Addresses as accepted by address headers and envelope fields: an address string, an
 * address object, or an array of these, nested arrays included
 */
export type MimeNodeAddressInput = string | MimeNodeAddress | MimeNodeAddressInput[];

/**
 * A header value object. When `prepared` is set the value is emitted as is, without
 * encoding, and folded only if `foldLines` is set as well
 */
export interface MimeNodePreparedHeaderValue {
    value?: unknown;
    prepared?: boolean | undefined;
    foldLines?: boolean | undefined;
}

/**
 * The values a header can hold: a string, a number, a Date (for the Date header), address
 * objects (for the address headers), a prepared value object, or a list of these
 */
export type MimeNodeHeaderValue = string | number | boolean | Date | MimeNodeAddress | MimeNodePreparedHeaderValue | MimeNodeHeaderValue[] | null | undefined;

/**
 * Options for the static MimeNode.encodeHeaderValue
 */
export interface MimeNodeHeaderEncodingOptions {
    /** Either 'Q' (the default) or 'B' */
    textEncoding?: string | undefined;
}

/**
 * A single header, the shape the headers are stored in and one of the list forms
 * setHeader and addHeader accept
 */
export interface MimeNodeHeader {
    key: string;
    value: MimeNodeHeaderValue;
}

/**
 * Several headers keyed by header name
 */
export interface MimeNodeHeaderMap {
    [key: string]: MimeNodeHeaderValue;
}

/**
 * Several headers at once, as accepted by setHeader and addHeader: a single {key, value}
 * pair, a list of them, or an object keyed by header name
 */
export type MimeNodeHeaders = MimeNodeHeader | MimeNodeHeader[] | MimeNodeHeaderMap;

/**
 * A content descriptor object, see setContent. Points to the content instead of carrying it
 */
export interface MimeNodeContentObject {
    /** File path to read the content from */
    path?: string | undefined;
    /** URL to fetch the content from */
    href?: string | undefined;
    /** Request headers for a URL fetch */
    httpHeaders?: OutgoingHttpHeaders | undefined;
    /** TLS settings for a URL fetch, see nmfetch */
    tls?: { [key: string]: any } | undefined;
    /** Read the content once and reuse the buffered value for every stream. MailComposer sets it on the icalEvent content, which is used twice @internal */
    _resolve?: boolean | undefined;
    /** The buffered content once _resolve has run @internal */
    _resolvedValue?: Buffer | undefined;
}

/**
 * Body content as accepted by setContent and setRaw: a string, a Buffer, a readable stream
 * or an object pointing to the content
 */
export type MimeNodeContent = string | Buffer | Readable | MimeNodeContentObject;

/**
 * SMTP envelope as returned by getEnvelope. Custom fields of an envelope set with
 * setEnvelope are carried along
 */
export interface MimeNodeEnvelope {
    from: string | false;
    to: string[];
    [key: string]: unknown;
}

/**
 * Senders and recipients that were given but name no mailbox, as returned by
 * getRefusedAddresses. None of them is a part of the envelope
 */
export interface MimeNodeRefusedAddresses {
    /** The sender as it was given, false when the envelope has a sender or none was given */
    from: string | false;
    /** Every To, Cc and Bcc entry that names no mailbox, as it was given */
    to: string[];
}

/**
 * Envelope as accepted by setEnvelope. Recipients are collected from to, cc and bcc, any
 * other field is copied to the envelope as is. A `from` of false is the null sender of a
 * bounce message, it is sent as MAIL FROM:<>
 */
export interface MimeNodeEnvelopeInput {
    from?: MimeNodeAddressInput | false | undefined;
    to?: MimeNodeAddressInput | undefined;
    cc?: MimeNodeAddressInput | undefined;
    bcc?: MimeNodeAddressInput | undefined;
    [key: string]: unknown;
}

/**
 * Parsed address headers as returned by getAddresses, keyed by lowercase header name
 */
export interface MimeNodeAddresses {
    from?: MimeNodeAddress[] | undefined;
    sender?: MimeNodeAddress[] | undefined;
    'reply-to'?: MimeNodeAddress[] | undefined;
    to?: MimeNodeAddress[] | undefined;
    cc?: MimeNodeAddress[] | undefined;
    bcc?: MimeNodeAddress[] | undefined;
}

/**
 * Options for createReadStream. Handed to the PassThrough the message is written to and to
 * the base64 / quoted-printable encoders, which read `lineLength` from it
 */
export interface MimeNodeStreamOptions extends TransformOptions {
    /** Maximum line length for base64 and quoted-printable bodies, false disables wrapping */
    lineLength?: number | false | undefined;
}

/**
 * A transform stream the message is piped through, or a function returning one
 */
export type MimeNodeTransform = Duplex | (() => Duplex);

/**
 * A post process function, takes the message stream and returns the stream to expose instead
 */
export type MimeNodeProcessFunc = (input: Readable) => Readable;

/**
 * Callback for build
 */
export type MimeNodeBuildCallback = (err: NodemailerError | null, message: Buffer) => void;

const MONTH = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)';

// A date in the format of RFC 5322 section 3.3, with an optional comment
const MESSAGE_DATE = new RegExp(`^(?:[a-z]{3}, )?\\d{1,2} ${MONTH} \\d{4} \\d\\d:\\d\\d(?::\\d\\d)? [+-]\\d{4}(?: \\([^()\\\\]*\\))?$`, 'i');

// The formats Date.parse is trusted with: ISO 8601, and a date that spells out the month and has
// a year with four digits. It reads almost any other text with a number in it as some date too
const PARSEABLE_DATE = new RegExp(`^\\d{4}-\\d\\d-\\d\\d(?:[T ]|$)|^(?=.*\\b${MONTH})(?=.*\\b\\d{4}\\b)`, 'i');

// Headers that hold free text, so all of the value can be turned into encoded words. Any other
// custom header may have a syntax of its own that an encoded word would break
const TEXT_HEADER = /^(Subject|Comments|Content-Description|X-.*)$/i;

// The most octets a line can have (RFC 5322 section 2.1.1)
const MAX_LINE_LENGTH = 998;

const FORMATTED_HEADERS = [
    'From',
    'Sender',
    'To',
    'Cc',
    'Bcc',
    'Reply-To',
    'Date',
    'References',
    'Resent-From',
    'Resent-Sender',
    'Resent-To',
    'Resent-Cc',
    'Resent-Bcc',
    'Resent-Reply-To',
    'Resent-Date',
    'Resent-Message-ID'
];

// An address that carries no special anywhere can be emitted bare in a header, everything
// else goes into angle brackets so that the header can not be read as more addresses than
// the envelope carries
const PLAIN_ADDRESS = /^[^\s"(),:;<>@[\\\]]+@[^\s"(),:;<>@[\\\]]+$/;

/**
 * Text that stands for an address object that names no mailbox, the way it would be written
 * in a header. Reported to the caller, it never gets into a message
 *
 * @param name Name of the address object
 * @param address Address of the address object, not a valid one
 * @returns Single line of text
 */
function describeRefused(name: unknown, address: unknown): string {
    const text = [name, address].map(value => (value || '').toString()).filter(value => value);
    const value = text.length > 1 ? `${text[0]} <${text[1]}>` : text.join('');
    // a value of nothing but control characters was given all the same, so it has to show
    return value.replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim() || (value.trim() && JSON.stringify(value));
}

/**
 * The refused entry that makes a sender invalid. Next to a valid address only one that was
 * meant to be an address counts, as the message would go out under the name of another author
 *
 * @param refused Text of the refused entries
 * @param list Valid addresses given with them
 * @returns Refused entry, undefined when the sender can be used
 */
function refusedSender(refused: string[], list: MimeNodeAddress[]): string | undefined {
    return list.length ? refused.find(text => text.includes('@')) : refused[0];
}

/**
 * Removes the whitespace inside every <...> of a References value. A "<" with no ">" after
 * it is left as it is. An index scan, the regex /<[^>]*>/g rescans the rest of the value
 * from every such "<"
 *
 * @param value References header value
 * @returns The value with the msg-ids closed up
 */
function stripWhitespaceInAngleBrackets(value: string): string {
    let result = '';
    let pos = 0;
    for (;;) {
        const open = value.indexOf('<', pos);
        if (open < 0) {
            break;
        }
        const close = value.indexOf('>', open + 1);
        if (close < 0) {
            break;
        }
        result += value.slice(pos, open) + value.slice(open, close + 1).replace(/\s/g, '');
        pos = close + 1;
    }
    return result + value.slice(pos);
}

/**
 * Formats a Date for the Date header
 */
function formatDate(date: Date): string {
    return date.toUTCString().replace(/GMT/, '+0000');
}

/**
 * Converts a date string in another format, an ISO date from a JSON document for example, to
 * the format of the Date header
 *
 * @returns The date, or an empty string when the value has to be used as it is
 */
function formatDateString(value: string): string {
    value = value.trim();
    // no date is this long, and the patterns are not meant for arbitrary input
    if (value.length > 100 || MESSAGE_DATE.test(value) || !PARSEABLE_DATE.test(value)) {
        return '';
    }
    const date = new Date(value);
    const year = date.getUTCFullYear();
    // false for an invalid date as well
    return year >= 1900 && year <= 9999 ? formatDate(date) : '';
}

/**
 * Tells whether folding leaves a line of the header value over the length limit. A word and the
 * white space before it always end up on the same line, and white space at the end of the value
 * is added to whatever line comes last
 */
function hasUnfoldableText(value: string): boolean {
    if (value.length < MAX_LINE_LENGTH - 80) {
        return false;
    }
    const text = value.trimEnd();
    const words = text.match(/\s*\S+/g) || [''];
    const trailing = value.length - text.length;
    return words.some(word => word.length >= MAX_LINE_LENGTH) || (trailing > 0 && words[words.length - 1].length + trailing + 80 >= MAX_LINE_LENGTH);
}

// pipeline() needs a callback to not throw, the errors it sees reach the last stream anyway
const PIPELINE_NOOP = () => false;

// The error a node streaming into an output that was destroyed stops with
function abortedError(): NodemailerError {
    const err: NodemailerError = new Error('Message stream was closed before the message was generated');
    err.code = errors.ESTREAM;
    return err;
}

/**
 * Removes the characters that must never reach a multipart delimiter line.
 *
 * A line break splits the delimiter, so the boundary declared in the header can never
 * match it again and the parts go out as body lines instead. The other C0 controls and
 * DEL do not split anything but must not be written either: RFC 5321 does not allow a
 * NUL in DATA at all, and an MTA or a scanner that stops at one reads a different
 * message than a client that does not, which is the same parser disagreement a split
 * delimiter creates. Both sides are cleaned together, since the declared value and the
 * delimiters come from this one result.
 *
 * @param value Value to clean
 * @return Value with every control character removed
 */
function _stripBoundaryControls(value: string): string {
    return value.replace(/[\x00-\x1f\x7f]+/g, '');
}

/**
 * Creates a new mime tree node. Assumes 'multipart/*' as the content type
 * if it is a branch, anything else counts as leaf. If rootNode is missing from
 * the options, assumes this is the root.
 *
 * @param contentType Define the content type for the node. Can be left blank for attachments (derived from filename)
 * @param [options] optional options
 * @param [options.rootNode] root node for this tree
 * @param [options.parentNode] immediate parent for this node
 * @param [options.filename] filename for an attachment node
 * @param [options.baseBoundary] shared part of the unique multipart boundary
 * @param [options.keepBcc] If true, do not exclude Bcc from the generated headers
 * @param [options.normalizeHeaderKey] method to normalize header keys for custom caseing
 * @param [options.textEncoding] either 'Q' (the default) or 'B'
 */
class MimeNode {
    nodeCounter: number;
    baseBoundary: string;
    boundaryPrefix: string;
    disableFileAccess: boolean;
    disableUrlAccess: boolean;
    normalizeHeaderKey: MimeNodeOptions['normalizeHeaderKey'];
    date: Date | null;
    rootNode: MimeNode;
    keepBcc: boolean;
    textEncoding: string;
    parentNode: MimeNode | undefined;
    hostname: string | undefined;
    newline: string | undefined;
    childNodes: MimeNode[];
    /** @internal */
    _nodeId: number;
    /** @internal */
    _headers: MimeNodeHeader[];
    /** @internal */
    _isPlainText: boolean;
    /** @internal */
    _hasLongLines: boolean;
    /** The content is text of the message itself, not a file that has to arrive byte for byte @internal */
    _isMessageText: boolean;
    /** @internal */
    _envelope: MimeNodeEnvelope | false;
    /** What an explicitly set envelope left out @internal */
    _refused: MimeNodeRefusedAddresses;
    /** @internal */
    _raw: MimeNodeContent | Error | false;
    /** @internal */
    _transforms: MimeNodeTransform[];
    /** @internal */
    _processFuncs: MimeNodeProcessFunc[];

    // these are only set later, by setContent, setRaw and the header build, so they are
    // declared without a runtime field to keep the node shape the constructor produces
    /** Filename for this node. Useful with attachments */
    declare filename?: string | undefined;
    /** Body content */
    declare content?: MimeNodeContent | Error | undefined;
    /** Lowercase content type, set when the headers are built */
    declare contentType?: string | undefined;
    /** Multipart subtype, false for a non-multipart node, set when the headers are built */
    declare multipart?: string | false | undefined;
    /** Multipart boundary, false for a non-multipart node, set when the headers are built */
    declare boundary?: string | false | undefined;

    constructor(contentType?: string | false, options?: MimeNodeOptions) {
        this.nodeCounter = 0;

        options = options || {};

        /**
         * shared part of the unique multipart boundary. Control characters are dropped
         * here rather than at the delimiter, see _stripBoundaryControls
         */
        this.baseBoundary = _stripBoundaryControls(options.baseBoundary || crypto.randomBytes(8).toString('hex'));
        this.boundaryPrefix = _stripBoundaryControls(options.boundaryPrefix || '--_NmP');

        this.disableFileAccess = !!options.disableFileAccess;
        this.disableUrlAccess = !!options.disableUrlAccess;

        this.normalizeHeaderKey = options.normalizeHeaderKey;

        /**
         * If date headers is missing and current node is the root, this value is used instead
         */
        this.date = options.parentNode ? null : new Date();

        /**
         * Root node for current mime tree
         */
        this.rootNode = options.rootNode || this;

        /**
         * If true include Bcc in generated headers (if available)
         */
        this.keepBcc = !!options.keepBcc;

        /**
         * If filename is specified but contentType is not (probably an attachment)
         * detect the content type from filename extension
         */
        if (options.filename) {
            /**
             * Filename for this node. Useful with attachments
             */
            this.filename = options.filename;
            if (!contentType) {
                contentType = mimeFuncs.detectMimeType(this.filename.split('.').pop());
            }
        }

        /**
         * Indicates which encoding should be used for header strings: "Q" or "B"
         */
        this.textEncoding = (options.textEncoding || '').toString().trim().charAt(0).toUpperCase();

        /**
         * Immediate parent for this node (or undefined if not set)
         */
        this.parentNode = options.parentNode;

        /**
         * Hostname for default message-id values
         */
        this.hostname = options.hostname;

        /**
         * If set to 'win' then uses \r\n, if 'linux' then \n. If not set (or `raw` is used) then newlines are kept as is.
         */
        this.newline = options.newline;

        /**
         * An array for possible child nodes
         */
        this.childNodes = [];

        /**
         * Used for generating unique boundaries (prepended to the shared base)
         */
        this._nodeId = ++this.rootNode.nodeCounter;

        /**
         * A list of header values for this node in the form of [{key:'', value:''}]
         */
        this._headers = [];

        /**
         * True if the content only uses ASCII printable characters
         * @type {Boolean}
         */
        this._isPlainText = false;

        /**
         * True if the content is plain text but has longer lines than allowed
         * @type {Boolean}
         */
        this._hasLongLines = false;

        this._isMessageText = false;

        /**
         * If set, use instead this value for envelopes instead of generating one
         * @type {Boolean}
         */
        this._envelope = false;
        this._refused = { from: false, to: [] };

        /**
         * If set then use this value as the stream content instead of building it
         * @type {String|Buffer|Stream}
         */
        this._raw = false;

        /**
         * Additional transform streams that the message will be piped before
         * exposing by createReadStream
         * @type {Array}
         */
        this._transforms = [];

        /**
         * Additional process functions that the message will be piped through before
         * exposing by createReadStream. These functions are run after transforms
         * @type {Array}
         */
        this._processFuncs = [];

        /**
         * If content type is set (or derived from the filename) add it to headers
         */
        if (contentType) {
            this.setHeader('Content-Type', contentType);
        }
    }

    /////// PUBLIC METHODS

    /**
     * Creates and appends a child node.Arguments provided are passed to MimeNode constructor
     *
     * @param [contentType] Optional content type
     * @param [options] Optional options object
     * @return Created node object
     */
    createChild(contentType?: string | false | MimeNodeOptions, options?: MimeNodeOptions): MimeNode {
        if (!options && typeof contentType === 'object') {
            options = contentType;
            contentType = undefined;
        }
        const node = new MimeNode(contentType as string | false | undefined, options);
        this.appendChild(node);
        return node;
    }

    /**
     * Appends an existing node to the mime tree. Removes the node from an existing
     * tree if needed
     *
     * @param childNode node to be appended
     * @return Appended node object
     */
    appendChild(childNode: MimeNode): MimeNode {
        // Take the node out of the tree it is in first. Leaving it there keeps it in that
        // parent's childNodes, so it still streams as part of the old tree while parentNode
        // already points at the new one, and anything read off the parent chain answers for
        // the wrong tree.
        if (childNode.parentNode && childNode.parentNode !== this) {
            childNode.remove();
        }

        if (childNode.rootNode !== this.rootNode) {
            childNode.rootNode = this.rootNode;
            childNode._nodeId = ++this.rootNode.nodeCounter;
        }

        childNode.parentNode = this;

        this.childNodes.push(childNode);
        return childNode;
    }

    /**
     * Replaces current node with another node
     *
     * @param node Replacement node
     * @return Replacement node
     */
    replace(node: MimeNode): MimeNode {
        if (node === this) {
            return this;
        }

        (this.parentNode as MimeNode).childNodes.forEach((childNode, i) => {
            if (childNode === this) {
                node.rootNode = this.rootNode;
                node.parentNode = this.parentNode;
                node._nodeId = this._nodeId;

                this.rootNode = this;
                this.parentNode = undefined;

                (node.parentNode as MimeNode).childNodes[i] = node;
            }
        });

        return node;
    }

    /**
     * Removes current node from the mime tree
     *
     * @return removed node
     */
    remove(): MimeNode | undefined {
        if (!this.parentNode) {
            return this;
        }

        for (let i = this.parentNode.childNodes.length - 1; i >= 0; i--) {
            if (this.parentNode.childNodes[i] === this) {
                this.parentNode.childNodes.splice(i, 1);
                this.parentNode = undefined;
                this.rootNode = this;
                return this;
            }
        }
    }

    /**
     * Sets a header value. If the value for selected key exists, it is overwritten.
     * You can set multiple values as well by using [{key:'', value:''}] or
     * {key: 'value'} as the first argument.
     *
     * @param key Header key or a list of key value pairs
     * @param value Header value
     * @return current node
     */
    setHeader(key: string | MimeNodeHeaders, value?: MimeNodeHeaderValue): this {
        let added = false;

        // Allow setting multiple headers at once
        if (!value && key && typeof key === 'object') {
            // allow {key:'content-type', value: 'text/plain'}
            if ((key as MimeNodeHeader).key && 'value' in key) {
                this.setHeader((key as MimeNodeHeader).key, (key as MimeNodeHeader).value);
            } else if (Array.isArray(key)) {
                // allow [{key:'content-type', value: 'text/plain'}]
                key.forEach(i => {
                    this.setHeader(i.key, i.value);
                });
            } else {
                // allow {'content-type': 'text/plain'}
                Object.keys(key).forEach(i => {
                    this.setHeader(i, (key as MimeNodeHeaderMap)[i]);
                });
            }
            return this;
        }

        key = this._normalizeHeaderKey(key as string);

        const headerValue = {
            key,
            value
        };

        // Check if the value exists and overwrite
        for (let i = 0, len = this._headers.length; i < len; i++) {
            if (this._headers[i].key === key) {
                if (!added) {
                    // replace the first match
                    this._headers[i] = headerValue;
                    added = true;
                } else {
                    // remove following matches
                    this._headers.splice(i, 1);
                    i--;
                    len--;
                }
            }
        }

        // match not found, append the value
        if (!added) {
            this._headers.push(headerValue);
        }

        return this;
    }

    /**
     * Adds a header value. If the value for selected key exists, the value is appended
     * as a new field and old one is not touched.
     * You can set multiple values as well by using [{key:'', value:''}] or
     * {key: 'value'} as the first argument.
     *
     * @param key Header key or a list of key value pairs
     * @param value Header value
     * @return current node
     */
    addHeader(key: string | MimeNodeHeaders, value?: MimeNodeHeaderValue): this {
        // Allow setting multiple headers at once
        if (!value && key && typeof key === 'object') {
            // allow {key:'content-type', value: 'text/plain'}
            if ((key as MimeNodeHeader).key && (key as MimeNodeHeader).value) {
                this.addHeader((key as MimeNodeHeader).key, (key as MimeNodeHeader).value);
            } else if (Array.isArray(key)) {
                // allow [{key:'content-type', value: 'text/plain'}]
                key.forEach(i => {
                    this.addHeader(i.key, i.value);
                });
            } else {
                // allow {'content-type': 'text/plain'}
                Object.keys(key).forEach(i => {
                    this.addHeader(i, (key as MimeNodeHeaderMap)[i]);
                });
            }
            return this;
        } else if (Array.isArray(value)) {
            value.forEach(val => {
                this.addHeader(key, val);
            });
            return this;
        }

        this._headers.push({
            key: this._normalizeHeaderKey(key as string),
            value
        });

        return this;
    }

    /**
     * Retrieves the first mathcing value of a selected key
     *
     * @param key Key to search for
     * @retun Value for the key
     */
    getHeader(key: string): MimeNodeHeaderValue {
        key = this._normalizeHeaderKey(key);
        for (let i = 0, len = this._headers.length; i < len; i++) {
            if (this._headers[i].key === key) {
                return this._headers[i].value;
            }
        }
    }

    /**
     * Sets body content for current node. If the value is a string, charset is added automatically
     * to Content-Type (if it is text/*). If the value is a Buffer, you need to specify
     * the charset yourself
     *
     * @param content Body content
     * @return current node
     */
    setContent(content: MimeNodeContent): this {
        this.content = content;
        if (typeof (this.content as Readable).pipe === 'function') {
            // pre-stream handler. might be triggered if a stream is set as content
            // and 'error' fires before anything is done with this stream
            shared.recordStreamErrors(this.content as Readable);
        } else if (typeof this.content === 'string') {
            this._isPlainText = mimeFuncs.isPlainText(this.content);
            if (this._isPlainText && mimeFuncs.hasLongerLines(this.content, 76)) {
                // If there are lines longer than 76 symbols/bytes do not use 7bit
                this._hasLongLines = true;
            }
        }
        return this;
    }

    build(): Promise<Buffer>;
    build(callback: MimeNodeBuildCallback): void;
    build(callback?: MimeNodeBuildCallback): Promise<Buffer> | void {
        let promise: Promise<Buffer> | undefined;

        if (!callback) {
            promise = new Promise((resolve, reject) => {
                callback = shared.callbackPromise(resolve, reject);
            });
        }
        const done = callback as ResultCallback<Buffer>;

        const stream = this.createReadStream();
        const buf: Buffer[] = [];
        let buflen = 0;
        let returned = false;

        stream.on('readable', () => {
            let chunk: Buffer;

            while ((chunk = stream.read()) !== null) {
                buf.push(chunk);
                buflen += chunk.length;
            }
        });

        stream.once('error', err => {
            if (returned) {
                return;
            }
            returned = true;

            return done(err);
        });

        stream.once('end', (chunk?: Buffer) => {
            if (returned) {
                return;
            }
            returned = true;

            if (chunk && chunk.length) {
                buf.push(chunk);
                buflen += chunk.length;
            }
            return done(null, Buffer.concat(buf, buflen));
        });

        return promise;
    }

    getTransferEncoding(): string | false {
        let transferEncoding: string | false = false;
        const contentType = (this.getHeader('Content-Type') || '').toString().toLowerCase().trim();

        if (this.content) {
            transferEncoding = (this.getHeader('Content-Transfer-Encoding') || '').toString().toLowerCase().trim();
            if (!transferEncoding || !['base64', 'quoted-printable'].includes(transferEncoding)) {
                if (/^text\//i.test(contentType)) {
                    // If there are no special symbols, no need to modify the text
                    if (this._isPlainText && !this._hasLongLines) {
                        transferEncoding = '7bit';
                    } else if (typeof this.content === 'string' || this.content instanceof Buffer) {
                        // detect preferred encoding for string value
                        transferEncoding = this._getTextEncoding(this.content) === 'Q' ? 'quoted-printable' : 'base64';
                    } else {
                        // we can not check content for a stream, so either use preferred encoding or fallback to QP
                        transferEncoding = this.textEncoding === 'B' ? 'base64' : 'quoted-printable';
                    }
                } else if (!/^(multipart|message)\//i.test(contentType)) {
                    transferEncoding = transferEncoding || 'base64';
                }
            }
        }
        return transferEncoding;
    }

    /**
     * Returns the transfer encoding a multipart needs because of the parts that go out without
     * being encoded (RFC 2045 section 6.4)
     *
     * @return '8bit' or 'binary', false when every part is 7bit data
     * @internal
     */
    _getUnencodedLabel(): string | false {
        let label: string | false = false;
        for (const child of this.childNodes) {
            const contentType = (child.getHeader('Content-Type') || '').toString().trim();
            const encoding = child.childNodes.length
                ? child._getUnencodedLabel()
                : // text is always encoded unless it is 7bit, whatever its header says
                  child.content && !/^text\//i.test(contentType) && child.getTransferEncoding();
            if (encoding === 'binary') {
                return encoding;
            }
            label = encoding === '8bit' ? encoding : label;
        }
        return label;
    }

    /**
     * Builds the header block for the mime node. Append \r\n\r\n before writing the content
     *
     * @returns Headers
     */
    buildHeaders(): string {
        const transferEncoding = this.getTransferEncoding();
        const headers: string[] = [];

        if (transferEncoding) {
            this.setHeader('Content-Transfer-Encoding', transferEncoding);
        } else if (this.childNodes.length && !this.getHeader('Content-Transfer-Encoding')) {
            // without a label a multipart is 7bit, which is wrong when a part of it is not
            const unencoded = this._getUnencodedLabel();
            if (unencoded) {
                this.setHeader('Content-Transfer-Encoding', unencoded);
            }
        }

        if (this.filename && !this.getHeader('Content-Disposition')) {
            this.setHeader('Content-Disposition', 'attachment');
        }

        // Ensure mandatory header fields
        if (this.rootNode === this) {
            if (!this.getHeader('Date')) {
                this.setHeader('Date', formatDate(this.date as Date));
            }

            // ensure that Message-Id is present
            this.messageId();

            if (!this.getHeader('MIME-Version')) {
                this.setHeader('MIME-Version', '1.0');
            }

            // Ensure that Content-Type is the last header for the root node
            for (let i = this._headers.length - 2; i >= 0; i--) {
                const header = this._headers[i];
                if (header.key === 'Content-Type') {
                    this._headers.splice(i, 1);
                    this._headers.push(header);
                }
            }
        }

        this._headers.forEach(header => {
            let key = header.key;
            let value: any = header.value;
            let structured: mimeFuncs.ParsedHeaderValue;
            let param: string;
            const options: { prepared?: boolean; foldLines?: boolean } = {};
            const formattedHeaders = FORMATTED_HEADERS;

            // A { value, prepared } object is unwrapped for every header, formatted ones
            // included: it is the only object shape that carries a 'value' key, an address
            // object, a list of addresses and a Date do not
            if (
                value &&
                typeof value === 'object' &&
                (!formattedHeaders.includes(key) || (!Array.isArray(value) && !(value instanceof Date) && Object.prototype.hasOwnProperty.call(value, 'value')))
            ) {
                // the keys come from a caller supplied header object and `options.prepared`
                // below decides whether the value is emitted raw, so an own "__proto__" key
                // here would turn an unfolded value into header injection
                shared.copyOwnKeys(options, value, optionKey => optionKey === 'value');
                value = (value.value || '').toString();
                if (!value.trim()) {
                    return;
                }
            }

            if (options.prepared) {
                // header value is
                if (options.foldLines) {
                    headers.push(mimeFuncs.foldLines(key + ': ' + value));
                } else {
                    headers.push(key + ': ' + value);
                }
                return;
            }

            switch (header.key) {
                // The comments of a MIME header are not part of its value and are dropped, so a
                // caller supplied 'boundary=b (comment)' is the boundary b it names, and the
                // header goes out without the comment
                case 'Content-Disposition':
                    structured = mimeFuncs.parseHeaderValue(value, { stripComments: true });
                    if (this.filename) {
                        structured.params.filename = this.filename;
                    }
                    value = mimeFuncs.buildHeaderValue(structured);
                    break;

                case 'Content-Type':
                    structured = mimeFuncs.parseHeaderValue(value, { stripComments: true });

                    // the type token decides multipart and charset below, so clean it before
                    // those run and not just on the way out, otherwise a control char makes
                    // the checks miss and the header ends up claiming a type it is not set up for
                    structured.value = (structured.value || '').toString().replace(/[\x00-\x1f\x7f]/g, '');

                    this._handleContentType(structured);

                    if (structured.value.match(/^text\/plain\b/) && typeof this.content === 'string' && /[\u0080-\uFFFF]/.test(this.content)) {
                        structured.params.charset = 'utf-8';
                    }

                    if (this.filename) {
                        // the name parameter is derived from the filename below, so a name that
                        // arrived inside the content type is dropped first (a plain parameter or
                        // rfc2231 continuation sections), otherwise the header carries two and a
                        // receiver that reads the first sees a name the filename does not match
                        for (const paramKey of Object.keys(structured.params)) {
                            if (/^name(\*|$)/i.test(paramKey)) {
                                delete structured.params[paramKey];
                            }
                        }
                    }

                    value = mimeFuncs.buildHeaderValue(structured);

                    if (this.filename) {
                        // add support for non-compliant clients like QQ webmail
                        // we can't build the value with buildHeaderValue as the value is non standard and
                        // would be converted to parameter continuation encoding that we do not want
                        // control chars can not be quoted here: HT is a fold point that unfolding would
                        // turn into a space, CR/LF can not appear in a header at all and DEL is not
                        // qtext, so force the mime encoded word that a non-ascii filename would get anyway
                        param = /[\x00-\x1f\x7f]/.test(this.filename)
                            ? mimeFuncs.encodeWord(this.filename, this._getTextEncoding(this.filename), 52)
                            : this._encodeWords(this.filename);

                        if (param !== this.filename || /[\s'"\\;:/=(),<>@[\]?]|^-/.test(param)) {
                            // include value in quotes if needed, escaping backslashes and quotes as
                            // quoted-pairs exactly like buildHeaderValue does for filename=, otherwise
                            // a trailing backslash would escape the closing quote
                            param = JSON.stringify(param);
                        }
                        value += '; name=' + param;
                    }
                    break;

                case 'Bcc':
                case 'Resent-Bcc':
                    if (!this.keepBcc) {
                        // skip BCC values
                        return;
                    }
                    break;
            }

            value = this.encodeHeaderValue(key, value);

            // skip empty lines
            if (!(value || '').toString().trim()) {
                return;
            }

            if (typeof this.normalizeHeaderKey === 'function') {
                const normalized = this.normalizeHeaderKey(key, value);
                // the result replaces the key on the way into the header, so it gets the same
                // treatment the key it replaces already had. a line break here would end the
                // header and start one of the caller's own
                const cleaned = typeof normalized === 'string' ? normalized.replace(/[\x00-\x1f\x7f]/g, '') : '';
                if (cleaned) {
                    key = cleaned;
                }
            }

            headers.push(mimeFuncs.foldLines(key + ': ' + value, 76));
        });

        return headers.join('\r\n');
    }

    /**
     * Streams the rfc2822 message from the current node. If this is a root node,
     * mandatory header fields are set if missing (Date, Message-Id, MIME-Version)
     *
     * @return Compiled message
     */
    createReadStream(options?: MimeNodeStreamOptions): Readable {
        options = options || {};

        const stream = new PassThrough(options);

        this.stream(stream, options, err => {
            if (err) {
                stream.destroy(err);
                return;
            }
            stream.end();
        });

        // the content streams of the nodes the message did not get to are not going to be read
        stream.once('close', () => {
            if (!stream.writableFinished) {
                this._destroyContentStreams();
            }
        });

        // The stages are joined with pipeline, which destroys all of them when any one fails
        // or is destroyed. An error anywhere reaches the returned stream exactly once, and a
        // consumer that destroys the returned stream stops the tree from reading its sources
        const stages: Duplex[] = [stream];
        for (const transform of this._transforms) {
            stages.push(typeof transform === 'function' ? transform() : transform);
        }
        // ensure terminating newline after possible user transforms
        stages.push(new LastNewline());

        let outputStream: Readable = pipeline(stages, PIPELINE_NOOP) as unknown as Duplex;

        // dkim and stuff. A process function reads its input itself and reports the errors of
        // that input on its output, so only a consumer abort has to be carried back upstream
        for (const processFunc of this._processFuncs) {
            const input = outputStream;
            outputStream = processFunc(input);
            if (outputStream !== input) {
                finished(outputStream, err => {
                    if (err) {
                        input.destroy();
                    }
                });
            }
        }

        if (this.newline) {
            const winbreak = ['win', 'windows', 'dos', '\r\n'].includes(this.newline.toString().toLowerCase());
            outputStream = pipeline(outputStream, winbreak ? new LeWindows() : new LeUnix(), PIPELINE_NOOP);
        }

        return outputStream;
    }

    /**
     * Appends a transform stream object to the transforms list. Final output
     * is passed through this stream before exposing
     *
     * @param transform Read-Write stream
     */
    transform(transform: MimeNodeTransform): void {
        this._transforms.push(transform);
    }

    /**
     * Appends a post process function. The functon is run after transforms and
     * uses the following syntax
     *
     *   processFunc(input) -> outputStream
     *
     * @param processFunc Read-Write stream
     */
    processFunc(processFunc: MimeNodeProcessFunc): void {
        this._processFuncs.push(processFunc);
    }

    stream(outputStream: Writable, options: MimeNodeStreamOptions, done: (err?: Error | null) => void): void {
        let transferEncoding: string | false;
        let headers = '';
        try {
            transferEncoding = this.getTransferEncoding();
            if (!this._raw) {
                headers = this.buildHeaders();
            }
        } catch (err) {
            // a header value that can not be turned into text, such as an object with a
            // toString that is not a function. SMTP, pooled SMTP and SES build the message
            // after sendMail() has returned, and a child node is always built from a timer,
            // so thrown from here the error would reach no caller and end the process
            return done(err as Error);
        }

        // the streams this node is reading from. A consumer that goes away mid-message destroys
        // the output, and these are released with it instead of staying paused with a file or a
        // socket open behind them
        let activeStreams: Readable[] = [];

        // protect actual callback against multiple triggering
        let returned = false;
        const callback = (err?: Error | null) => {
            if (returned) {
                return;
            }
            returned = true;
            outputStream.removeListener('close', onOutputClose);
            done(err);
        };

        function onOutputClose(): void {
            for (const stream of activeStreams) {
                stream.destroy();
            }
            return callback(abortedError());
        }

        // reads the streams into the output. The listener is only attached while the node reads
        // something, a deeply nested tree would otherwise stack one per level on the output
        const readInto = (...streams: Readable[]) => {
            if (!activeStreams.length) {
                outputStream.once('close', onOutputClose);
            }
            activeStreams = streams;
        };

        // stops here if the output was destroyed in the meantime
        const aborted = (): boolean => {
            if (outputStream.destroyed) {
                callback(abortedError());
                return true;
            }
            return false;
        };

        // for multipart nodes, push child nodes
        // for content nodes end the stream
        const finalize = () => {
            let childId = 0;
            const processChildNode = () => {
                if (aborted()) {
                    return;
                }
                if (childId >= this.childNodes.length) {
                    outputStream.write('\r\n--' + this.boundary + '--\r\n');
                    return callback();
                }
                const child = this.childNodes[childId++];
                outputStream.write((childId > 1 ? '\r\n' : '') + '--' + this.boundary + '\r\n');
                child.stream(outputStream, options, err => {
                    if (err) {
                        return callback(err);
                    }
                    setImmediate(processChildNode);
                });
            };

            if (this.multipart) {
                setImmediate(processChildNode);
            } else {
                return callback();
            }
        };

        // pushes node content
        const sendContent = () => {
            if (aborted()) {
                return;
            }

            if (!this.content) {
                return setImmediate(finalize);
            }

            const createStream = () => {
                if (aborted()) {
                    return;
                }

                const contentError = this._takeStreamContent(this.content as MimeNodeContent);
                if (contentError) {
                    return callback(contentError);
                }

                const localStream = this._getStream(this.content);

                if (['quoted-printable', 'base64'].includes(transferEncoding as string)) {
                    const contentStream =
                        transferEncoding === 'base64'
                            ? new base64.Encoder(options)
                            : // outside of text a lone CR or LF is data, encoding it keeps it from being
                              // turned into a line break by a newline transform or the receiving side
                              new qp.Encoder(Object.assign({}, options, { binary: !/^text\//i.test(this.contentType || '') }));
                    // Encoded text has to use CRLF line breaks (RFC 2046 section 4.1.1). The
                    // quoted-printable encoder writes a line break as one in any case, base64
                    // hides the bytes from every newline transform that follows
                    const lineBreaks = transferEncoding === 'base64' && this._hasTextLineBreaks() ? [new LineBreaks({ lf: true })] : [];
                    readInto(localStream, ...lineBreaks, contentStream);
                    contentStream.pipe(outputStream, {
                        end: false
                    });
                    // pipeline reports errors and tears both streams down. It calls back once the
                    // encoder took all of its input, the encoded output may still be waiting to
                    // be read, so the node is only done once the encoder's readable side ended
                    pipeline([localStream, ...lineBreaks, contentStream], err => err && callback(err));
                    finished(contentStream, { writable: false }, err => (err ? callback(err) : finalize()));
                } else {
                    // anything that is not QP or Base54 passes as-is
                    readInto(localStream);
                    localStream.pipe(outputStream, {
                        end: false
                    });
                    finished(localStream, { writable: false }, err => (err ? callback(err) : finalize()));
                }
            };

            if ((this.content as MimeNodeContentObject)._resolve) {
                const sourceStream = this._getStream(this.content);
                readInto(sourceStream);
                shared.resolveStream(sourceStream, (err, value) => {
                    if (err) {
                        return callback(err);
                    }
                    if (returned) {
                        return;
                    }
                    (this.content as MimeNodeContentObject)._resolve = false;
                    (this.content as MimeNodeContentObject)._resolvedValue = value;
                    setImmediate(createStream);
                });
            } else {
                setImmediate(createStream);
            }
        };

        if (this._raw) {
            setImmediate(() => {
                if (aborted()) {
                    return;
                }

                const rawError = this._takeStreamContent(this._raw as MimeNodeContent);
                if (rawError) {
                    return callback(rawError);
                }

                const raw = this._getStream(this._raw);
                readInto(raw);
                raw.pipe(outputStream, {
                    end: false
                });
                finished(raw, { writable: false }, err => (err ? callback(err) : finalize()));
            });
        } else {
            outputStream.write(headers + '\r\n\r\n');
            setImmediate(sendContent);
        }
    }

    /**
     * Sets envelope to be used instead of the generated one
     *
     * @return SMTP envelope in the form of {from: 'from@example.com', to: ['to@example.com']}
     */
    setEnvelope(envelope: MimeNodeEnvelopeInput): this {
        let list: MimeNodeAddress[];

        this._envelope = {
            from: false,
            to: []
        };
        this._refused = {
            from: false,
            to: []
        };

        if (envelope.from) {
            list = [];
            const refused = this._collectAddresses(envelope.from, list, new Set(), true);
            if (list.length) {
                this._envelope.from = list[0].address as string;
            }
            this._refused.from = refusedSender(refused, list) || false;
        }
        const refused: string[][] = [];
        const seenRecipients = new Set<string>();
        const recipients: MimeNodeAddress[] = [];
        ['to', 'cc', 'bcc'].forEach(key => {
            if (envelope[key]) {
                refused.push(this._collectAddresses(envelope[key] as MimeNodeAddressInput, recipients, seenRecipients, true));
            }
        });

        this._envelope.to = recipients.map(to => to.address as string);
        this._refused.to = refused.flat();

        const standardFields = ['to', 'cc', 'bcc', 'from'];
        shared.copyOwnKeys(this._envelope, envelope, key => standardFields.includes(key));

        return this;
    }

    /**
     * Generates and returns an object with parsed address fields
     *
     * @return Address object
     */
    getAddresses(): MimeNodeAddresses {
        const addresses: MimeNodeAddresses = {};
        const seenByKey = new Map<string, Set<string>>();

        this._headers.forEach(header => {
            const key = header.key.toLowerCase() as keyof MimeNodeAddresses;
            if (['from', 'sender', 'reply-to', 'to', 'cc', 'bcc'].includes(key)) {
                if (!Array.isArray(addresses[key])) {
                    addresses[key] = [];
                    seenByKey.set(key, new Set());
                }

                this._convertAddresses(this._parseAddresses(header.value as MimeNodeAddressInput), addresses[key], seenByKey.get(key));
            }
        });

        return addresses;
    }

    /**
     * Generates and returns SMTP envelope with the sender address and a list of recipients addresses
     *
     * @return SMTP envelope in the form of {from: 'from@example.com', to: ['to@example.com']}
     */
    getEnvelope(): MimeNodeEnvelope {
        return this._readEnvelope().envelope;
    }

    /**
     * Returns the senders and recipients that were given but name no mailbox. They are left
     * out of the headers and of the envelope, and are listed here so that a caller can tell
     *
     * @return Refused values in the form of {from: false, to: ['a@example.com@example.net']}
     */
    getRefusedAddresses(): MimeNodeRefusedAddresses {
        return this._readEnvelope().refused;
    }

    /**
     * Adds the mailboxes of a value to a list, each address once
     *
     * @param value Addresses to be parsed
     * @param list Array to be populated with addresses
     * @param seen Addresses already added to the list
     * @param [bareLocal] Read a bare local username as an address
     * @return The text of every entry that names no mailbox
     * @internal
     */
    _collectAddresses(value: MimeNodeAddressInput, list: MimeNodeAddress[], seen: Set<string>, bareLocal?: boolean): string[] {
        const refused: string[] = [];
        const collect = (entries: MimeNodeAddress[]): void =>
            entries.forEach(entry => {
                // the same order as in _convertAddresses, or the header would show another recipient
                if (entry.address) {
                    if (!seen.has(entry.address)) {
                        seen.add(entry.address);
                        list.push(entry);
                    }
                } else if (entry.group) {
                    collect(entry.group);
                } else {
                    refused.push(entry.name as string);
                }
            });
        collect(this._parseAddresses(value, bareLocal));
        // an entry with no text at all, such as '<>', says nothing that could be reported
        return refused.filter(text => text);
    }

    /**
     * Returns the envelope and what was left out of it: the ones set with setEnvelope, or read
     * from the address headers, which costs a parse of every one of them
     *
     * @internal
     */
    _readEnvelope(): { envelope: MimeNodeEnvelope; refused: MimeNodeRefusedAddresses } {
        if (this._envelope) {
            return { envelope: this._envelope, refused: this._refused };
        }

        const envelope: MimeNodeEnvelope = {
            from: false,
            to: []
        };

        // Built once and carried across the headers. Letting _convertAddresses seed it per
        // call would cost O(headers x recipients), and a message can carry many address
        // headers: `headers: { to: [...] }` emits one To per entry.
        const seenRecipients = new Set<string>();
        const recipients: MimeNodeAddress[] = [];
        const refusedRecipients: string[][] = [];
        // the message is not sent as someone else when it has a From that is no address
        let from: string | undefined;
        let sender: string | undefined;

        this._headers.forEach(header => {
            const list: MimeNodeAddress[] = [];
            if (header.key === 'From' || (!envelope.from && ['Reply-To', 'Sender'].includes(header.key))) {
                const refused = this._collectAddresses(header.value as MimeNodeAddressInput, list, new Set());
                if (list.length) {
                    envelope.from = list[0].address as string;
                }
                if (header.key === 'From') {
                    from = from || refusedSender(refused, list);
                } else if (header.key === 'Sender') {
                    sender = sender || refusedSender(refused, list);
                }
            } else if (['To', 'Cc', 'Bcc'].includes(header.key)) {
                refusedRecipients.push(this._collectAddresses(header.value as MimeNodeAddressInput, recipients, seenRecipients));
            }
        });

        envelope.to = recipients.map(to => to.address as string);

        return {
            envelope,
            refused: {
                from: from || (!envelope.from && sender) || false,
                to: refusedRecipients.flat()
            }
        };
    }

    /**
     * Returns Message-Id value. If it does not exist, then creates one
     *
     * @return Message-Id value
     */
    messageId(): string {
        let messageId = this.getHeader('Message-ID') as string;
        // You really should define your own Message-Id field!
        if (!messageId) {
            messageId = this._generateMessageId();
            this.setHeader('Message-ID', messageId);
        }
        return messageId;
    }

    /**
     * Sets pregenerated content that will be used as the output of this node
     *
     * @param raw Raw MIME contents
     */
    setRaw(raw: MimeNodeContent): this {
        this._raw = raw;

        if (this._raw && typeof (this._raw as Readable).pipe === 'function') {
            // pre-stream handler. might be triggered if a stream is set as content
            // and 'error' fires before anything is done with this stream
            shared.recordStreamErrors(this._raw as Readable);
        }

        return this;
    }

    /////// PRIVATE METHODS

    /**
     * Checks an access policy flag for this node and every node above it. The flags are set
     * from the options the node was built with, and createChild only ever sees the options
     * the caller passed, so a child of a closed tree starts out open. Reading the answer off
     * the parent chain keeps it right whatever order the tree was assembled in.
     *
     * @param flag Either 'disableFileAccess' or 'disableUrlAccess'
     * @return true if this node or an ancestor closed that access
     * @internal
     */
    _accessDisabled(flag: 'disableFileAccess' | 'disableUrlAccess'): boolean {
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        let node: MimeNode | undefined = this;
        while (node) {
            if (node[flag]) {
                return true;
            }
            node = node.parentNode;
        }
        return false;
    }

    /**
     * Tells whether the line breaks of the content can be converted: only in message text, and
     * only when a line break is a single byte in its charset, unlike in UTF-16
     *
     * @internal
     */
    _hasTextLineBreaks(): boolean {
        const contentType = (this.getHeader('Content-Type') || '').toString();
        return this._isMessageText && /^\s*text\//i.test(contentType) && !/charset\s*=\s*["']?(?:utf-?(?:16|32)|ucs-?[24]|iso-10646)/i.test(contentType);
    }

    /**
     * Destroys the content streams of this node and of every node below it
     *
     * @internal
     */
    _destroyContentStreams(): void {
        shared.destroyStream(this.content);
        shared.destroyStream(this._raw);
        for (const child of this.childNodes) {
            child._destroyContentStreams();
        }
    }

    /**
     * Checks that a content value can still be read before the node streams it. A stream is
     * refused once it errored, ended or was destroyed: piping it would either never finish or
     * produce an empty body without any error
     *
     * @param content Node content or raw value
     * @returns The error to stop with, or null when the content can be read
     * @internal
     */
    _takeStreamContent(content: MimeNodeContent | Error): Error | null {
        if (Object.prototype.toString.call(content) === '[object Error]') {
            return content as Error;
        }
        if (!content || typeof (content as Readable).pipe !== 'function' || (content as MimeNodeContentObject)._resolvedValue) {
            // the value of a resolved stream is read from the buffered copy
            return null;
        }
        return shared.unreadableStreamError(content as Readable);
    }

    /**
     * Detects and returns handle to a stream related with the content.
     *
     * @param content Node content
     * @returns Stream object
     * @internal
     */
    _getStream(content: any): Readable {
        let contentStream: PassThrough;

        if (content._resolvedValue) {
            // pass string or buffer content as a stream
            contentStream = new PassThrough();

            setImmediate(() => {
                try {
                    contentStream.end(content._resolvedValue);
                } catch (_err) {
                    contentStream.emit('error', _err);
                }
            });

            return contentStream;
        }

        if (typeof content.pipe === 'function') {
            // assume as stream
            return content;
        }

        if (content && typeof content.path === 'string' && !content.href) {
            if (/^data:/i.test(content.path)) {
                // a data: url never names a file, the same rule as in resolveContent and
                // MailComposer. Opened as a path it could resolve out of the working directory
                const parsed = shared.parseDataURI(content.path);
                contentStream = new PassThrough();
                setImmediate(() => contentStream.end(parsed ? parsed.data : Buffer.alloc(0)));
                return contentStream;
            }
            if (this._accessDisabled('disableFileAccess')) {
                contentStream = new PassThrough();
                setImmediate(() => {
                    const err: NodemailerError = new Error('File access rejected for ' + content.path);
                    err.code = errors.EFILEACCESS;
                    contentStream.emit('error', err);
                });
                return contentStream;
            }
            // read file
            return fs.createReadStream(content.path);
        }

        if (content && typeof content.href === 'string') {
            if (this._accessDisabled('disableUrlAccess')) {
                contentStream = new PassThrough();
                setImmediate(() => {
                    const err: NodemailerError = new Error('Url access rejected for ' + redactUrl(content.href));
                    err.code = errors.EURLACCESS;
                    contentStream.emit('error', err);
                });
                return contentStream;
            }
            // fetch URL. nmfetch refuses any scheme that is not http(s), and it decides
            // that on the parsed URL. Testing the raw string here instead would reject
            // forms the parser accepts, such as a leading space or a slash-less authority
            return nmfetch(content.href, { headers: content.httpHeaders, tls: content.tls });
        }

        // pass string or buffer content as a stream
        contentStream = new PassThrough();

        setImmediate(() => {
            try {
                contentStream.end(content || '');
            } catch (_err) {
                contentStream.emit('error', _err);
            }
        });
        return contentStream;
    }

    /**
     * Parses addresses. Takes in a single address or an array or an
     * array of address arrays (eg. To: [[first group], [second group],...])
     *
     * @param addresses Addresses to be parsed
     * @param [bareLocal] Read a bare local username, such as 'root', as an address
     * @return An array of address objects
     * @internal
     */
    _parseAddresses(addresses: MimeNodeAddressInput | undefined, bareLocal?: boolean): MimeNodeAddress[] {
        const flattened: MimeNodeAddress[] = [];

        // Nested arrays are flattened iteratively. concat.apply throws once a recipient list
        // is long enough to pass the argument limit, and an array handed to addressparser is
        // stringified, which recurses once per nesting level and exhausts the call stack on
        // a deep enough value. Every array is walked once, which also ends a self-referential
        // input. The members of a group are collected into the group the same way, and as
        // groups do not nest, a group inside of a group adds its members to the outer one
        const seen = new WeakSet<any[]>();
        const stack: { list: any[]; pos: number; target: MimeNodeAddress[] }[] = [];
        const enter = (list: any[], target: MimeNodeAddress[]) => {
            if (!seen.has(list)) {
                seen.add(list);
                stack.push({ list, pos: 0, target });
            }
        };

        enter(Array.isArray(addresses) ? addresses : [addresses], flattened);

        while (stack.length) {
            const frame = stack[stack.length - 1];
            if (frame.pos >= frame.list.length) {
                stack.pop();
                continue;
            }

            const address = frame.list[frame.pos++];
            if (Array.isArray(address)) {
                enter(address, frame.target);
                continue;
            }

            if (address && Array.isArray(address.group) && !address.address) {
                let target = frame.target;
                if (address.name && target === flattened) {
                    const entry = { name: address.name.toString(), group: [] };
                    flattened.push(entry);
                    target = entry.group;
                }
                enter(address.group, target);
                continue;
            }

            if (address && typeof address === 'object' && ('address' in address || 'name' in address)) {
                frame.target.push(this._parseAddressObject(address));
                continue;
            }

            for (const entry of addressparser(address)) {
                frame.target.push(this._normalizeParsedAddress(entry, bareLocal));
            }
        }

        return flattened;
    }

    /**
     * Normalizes an address object handed in by the caller. The address has to be an address
     * as a whole, it is not searched for one. When it is none, the entry names no mailbox
     *
     * @param address Address object
     * @return The same object when there is nothing to rewrite, a copy of it otherwise
     * @internal
     */
    _parseAddressObject(address: MimeNodeAddress): MimeNodeAddress {
        const normalized = this._normalizeAddress(address.address);
        if (!normalized) {
            return { address: '', name: describeRefused(address.name, address.address) };
        }

        if (normalized === address.address && typeof address.name === 'string' && !('group' in address)) {
            // there is nothing to rewrite, so there is nothing to keep off the original
            return address;
        }

        // rewriting would land on the object the caller passed in and might
        // still hold a reference to, so rewrite a copy of it instead. An own
        // "__proto__" key would make the copy inherit from caller data, and
        // _convertAddresses reads `group` off it straight into the envelope.
        // For the same reason a mailbox does not keep a group of its own, which is not checked
        const copy = shared.copyOwnKeys({} as MimeNodeAddress, address, key => key === 'group');
        copy.address = normalized;
        copy.name = (address.name || '').toString();
        return copy;
    }

    /**
     * Normalizes a freshly parsed address entry, group members included, so that an address
     * reads the same whether it arrived as an object or was parsed out of a header value.
     *
     * An envelope value is an addr-spec and never a display name, so a bare local username
     * such as 'root' is the address there. A header has to read the same value as a display
     * name, as a value with no '@' in it can not be an addr-spec in a header.
     *
     * @param entry Address entry, as returned by addressparser
     * @param [bareLocal] Read a name that can be a local username as the address
     * @return The same entry
     * @internal
     */
    _normalizeParsedAddress(entry: Address, bareLocal?: boolean): Address {
        // addressparser builds these objects, so no caller holds a reference to rewrite around
        if (entry.group) {
            entry.group = entry.group.map(member => this._normalizeParsedAddress(member));
        } else if (entry.address) {
            const address = this._normalizeAddress(entry.address);
            if (!address) {
                return { address: '', name: describeRefused(entry.name, entry.address) };
            }
            entry.address = address;
        } else if (bareLocal && entry.name && !entry.name.includes('@')) {
            const address = this._normalizeAddress(entry.name);
            return address ? { address, name: '' } : entry;
        }
        return entry;
    }

    /**
     * Normalizes a header key, uses Camel-Case form, except for uppercase MIME-
     *
     * @param key Key to be normalized
     * @return key in Camel-Case form
     * @internal
     */
    _normalizeHeaderKey(key: string): string {
        key = (key || '')
            .toString()
            // a field name is printable ascii without the colon, so a control char, DEL,
            // whitespace or a colon can only be dropped, there is no quoting construct
            // around a field name. A colon or a space left in place ends the name early on
            // the wire: the key 'From: ceo@example.com (' with the value ')' was emitted as a
            // second From header that neither setHeader() nor the Bcc filter could match
            .replace(/[\s\x00-\x20\x7f:]/g, '')
            .toLowerCase()
            // use uppercase words, except MIME
            .replace(/^X-SMTPAPI$|^(MIME|DKIM|ARC|BIMI)\b|^OTP(?=-Token$)|^[a-z]|-(SPF|FBL|ID|MD5)$|-[a-z]/gi, c => c.toUpperCase())
            // special case
            .replace(/^Content-Features$/i, 'Content-features');

        return key;
    }

    /**
     * Checks if the content type is multipart and defines boundary if needed.
     * Doesn't return anything, modifies object argument instead.
     *
     * @param structured Parsed header value for 'Content-Type' key
     * @internal
     */
    _handleContentType(structured: mimeFuncs.StructuredHeaderValue): void {
        this.contentType = (structured.value as string).trim().toLowerCase();

        this.multipart = /^multipart\//i.test(this.contentType) ? this.contentType.substr(this.contentType.indexOf('/') + 1) : false;

        if (this.multipart) {
            // The declared value and the delimiters are assigned from the same expression
            // here, so whatever the header emitter then does with it, the two sides cannot
            // disagree about which characters the boundary is made of.
            //
            // Stripping runs before the fallback rather than over the whole chain: a
            // boundary made only of control characters would otherwise strip to '' and
            // leave the node declaring no boundary and streaming bare '--' delimiters.
            // _generateBoundary cleans what it builds, but this is the one place the boundary
            // is written, so it cleans the value it is about to write rather than trusting
            // where it came from. MimeNode is exported and subclassable, so the generator is
            // not necessarily the one below. Stripping twice costs nothing, it is idempotent.
            const declared = _stripBoundaryControls((structured.params as Record<string, string>).boundary || this.boundary || '');
            this.boundary = (structured.params as Record<string, string>).boundary = declared || _stripBoundaryControls(this._generateBoundary());
        } else {
            this.boundary = false;
        }
    }

    /**
     * Generates a multipart boundary value
     *
     * @return boundary value
     * @internal
     */
    _generateBoundary(): string {
        // baseBoundary and boundaryPrefix are public, so they may hold something the
        // constructor never cleaned, and the -Part_ suffix keeps the result non empty
        return _stripBoundaryControls(this.rootNode.boundaryPrefix + '-' + this.rootNode.baseBoundary) + '-Part_' + this._nodeId;
    }

    /**
     * Encodes a header value the way this node encodes it in the generated message:
     * address headers are punycoded and mime encoded, message id headers get their
     * angle brackets, a Date object is formatted and any other value is mime encoded
     * when it holds non-ascii or control characters (using the node's `textEncoding`).
     *
     * The result is a single unfolded line without the key. Fold it before writing it
     * into a message, `key + ': ' + value` folded at 76 characters is what the node does.
     *
     * @param key Header key, case insensitive
     * @param value Header value
     * @returns Encoded header value
     */
    encodeHeaderValue(key: string, value: MimeNodeHeaderValue): string {
        key = this._normalizeHeaderKey(key);

        switch (key) {
            // Structured headers
            case 'From':
            case 'Sender':
            case 'To':
            case 'Cc':
            case 'Bcc':
            case 'Reply-To':
                return this._convertAddresses(this._parseAddresses(value as MimeNodeAddressInput));

            // Headers that hold addresses without naming recipients of this message:
            // Disposition-Notification-To (RFC 8098 section 2.1) and the resent fields
            // (RFC 5322 section 3.6.6), which describe an earlier sending of the message.
            // An entry that names no mailbox is not reported as refused, the value is
            // kept as the text it is instead
            case 'Disposition-Notification-To':
            case 'Resent-From':
            case 'Resent-Sender':
            case 'Resent-To':
            case 'Resent-Cc':
            case 'Resent-Bcc':
            case 'Resent-Reply-To': {
                if (value && typeof value === 'object') {
                    return this._convertAddresses(this._parseAddresses(value as MimeNodeAddressInput));
                }
                const text = (value || '').toString().replace(/\r?\n|\r/g, ' ');
                const addresses: MimeNodeAddress[] = [];
                const refused = this._collectAddresses(text, addresses, new Set());
                return refused.length || !addresses.length ? this._encodeHeaderText(text) : this._convertAddresses(this._parseAddresses(text));
            }

            // values enclosed in <>
            case 'Message-ID':
            case 'Resent-Message-ID':
            case 'In-Reply-To':
            case 'Content-ID':
                // a msg-id is structured, so an encoded word inside the angle brackets would
                // be read as literal text. drop the characters that can not appear in a header
                // at all, but leave HT alone, it separates the ids of a multi id value
                value = (value || '')
                    .toString()
                    .replace(/\r?\n|\r/g, ' ')
                    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
                    // the brackets are added around what is left, so a line break that came
                    // along with an id read from a file would end up inside of them
                    .trim();

                if (value.charAt(0) !== '<') {
                    value = '<' + value;
                }

                if (value.charAt(value.length - 1) !== '>') {
                    value = value + '>';
                }
                return value;

            // a structured field (RFC 9651) that can not be mime encoded, an encoded word would
            // turn its quoted strings into text that no structured field parser reads. Only
            // the characters that can not appear in a header at all are removed
            case 'OTP-Token':
                return (value || '')
                    .toString()
                    .replace(/\r?\n|\r/g, ' ')
                    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');

            // space separated list of values enclosed in <>
            case 'References': {
                const ids: string[] = [];
                for (const entry of ([] as MimeNodeHeaderValue[]).concat(value || '')) {
                    const elm = (entry || '')
                        .toString()
                        .replace(/\r?\n|\r/g, ' ')
                        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
                        .trim();
                    for (let id of stripWhitespaceInAngleBrackets(elm).split(/\s+/)) {
                        if (id.charAt(0) !== '<') {
                            id = '<' + id;
                        }
                        if (id.charAt(id.length - 1) !== '>') {
                            id = id + '>';
                        }
                        ids.push(id);
                    }
                }

                return ids.join(' ').trim();
            }

            case 'Date':
            case 'Resent-Date':
                if (Object.prototype.toString.call(value) === '[object Date]') {
                    return formatDate(value as Date);
                }

                value = (value || '').toString().replace(/\r?\n|\r/g, ' ');
                return formatDateString(value) || this._encodeHeaderText(value);

            case 'Content-Type':
            case 'Content-Disposition':
                // if it includes a filename then it is already encoded
                return (value || '').toString().replace(/\r?\n|\r/g, ' ');

            default:
                value = (value || '').toString().replace(/\r?\n|\r/g, ' ');
                if (TEXT_HEADER.test(key) && hasUnfoldableText(value)) {
                    return mimeFuncs.encodeWord(value, this._getTextEncoding(value), 52);
                }
                return this._encodeHeaderText(value);
        }
    }

    /**
     * Encodes a header value without a node at hand. Same as the instance method of a
     * node created with the given options.
     *
     * @param key Header key, case insensitive
     * @param value Header value
     * @param [options] Encoding options
     * @param [options.textEncoding] either 'Q' (the default) or 'B'
     * @returns Encoded header value
     */
    static encodeHeaderValue(key: string, value: MimeNodeHeaderValue, options?: MimeNodeHeaderEncodingOptions): string {
        return new MimeNode(false, { textEncoding: options?.textEncoding }).encodeHeaderValue(key, value);
    }

    /**
     * Alias of encodeHeaderValue, kept for callers that used the method before it was public
     *
     * @internal
     */
    _encodeHeaderValue(key: string, value: MimeNodeHeaderValue): string {
        return this.encodeHeaderValue(key, value);
    }

    /**
     * Rebuilds address object using punycode and other adjustments
     *
     * @param addresses An array of address objects
     * @param [uniqueList] An array to be populated with addresses
     * @param [seenAddresses] Addresses already added to uniqueList, shared with recursive calls to keep deduplication linear
     * @return address string
     * @internal
     */
    _convertAddresses(addresses: MimeNodeAddress | MimeNodeAddress[] | undefined, uniqueList?: MimeNodeAddress[], seenAddresses?: Set<string>): string {
        const values: string[] = [];

        uniqueList = uniqueList || [];

        // Membership is checked once per address, so scanning uniqueList itself would make
        // a recipient list cost O(n^2). Groups recurse with the same set so that a nested
        // group still dedupes against the addresses collected around it, and a caller that
        // passes a partly filled list (To, then Cc, then Bcc) keeps deduping across headers.
        if (!seenAddresses) {
            seenAddresses = new Set();
            for (let i = 0; i < uniqueList.length; i++) {
                seenAddresses.add(uniqueList[i].address as string);
            }
        }

        ([] as MimeNodeAddress[]).concat(addresses || []).forEach(address => {
            if (address.address) {
                address.address = this._normalizeAddress(address.address);
                if (!address.address) {
                    return;
                }

                if (!address.name) {
                    // an address that carries a special, be it a quoted local part or a domain
                    // that could not be normalized, is only unambiguous inside angle brackets.
                    // Without them a ',' or a ';' anywhere in it reads as a recipient separator
                    // and the header would list more recipients than the envelope carries
                    values.push(PLAIN_ADDRESS.test(address.address) ? address.address : `<${address.address}>`);
                } else {
                    values.push(`${this._encodeAddressName(address.name)} <${address.address}>`);
                }

                if (!seenAddresses.has(address.address)) {
                    seenAddresses.add(address.address);
                    uniqueList.push(address);
                }
            } else if (address.group) {
                const groupListAddresses = (address.group.length ? this._convertAddresses(address.group, uniqueList, seenAddresses) : '').trim();
                const name = this._encodeAddressName(address.name as string);
                // an encoded word has to be separated from the colon (RFC 2047 section 5)
                values.push(`${name}${name.endsWith('?=') ? ' ' : ''}:${groupListAddresses};`);
            }
        });

        return values.join(', ');
    }

    /**
     * Normalizes an email address. The value has to be an address as a whole, or a bare local
     * username, it is not searched for one: 'a@example.com@example.net' is no address, as it
     * is up to the reader which '@' splits the domain off.
     *
     * @param address Email address
     * @return Normalized address, an empty string if the value is no address
     * @internal
     */
    _normalizeAddress(address?: string | false): string {
        const spec = parseAddress((address || '').toString().trim());
        if (!spec) {
            return '';
        }
        const { local } = spec;
        if (spec.domain === null) {
            return local;
        }

        const utf8 = /[\x80-\uFFFF]/.test(local);
        let domain = spec.domain;
        let stable = true;
        try {
            // Domains are punycoded when the local part is ASCII ('safe@jõgeva.ee' -> 'safe@xn--jgeva-dua.ee').
            // A non-ASCII local part already requires SMTPUTF8, so the domain is kept (or decoded
            // back) as UTF-8 for symmetry on both sides of the '@' rather than encoded to an A-label
            domain = shared.normalizeDomain(domain, utf8);
            // header and envelope may normalize an address a different number of times
            stable = domain === spec.domain || shared.normalizeDomain(domain, utf8) === domain;
        } catch (_err) {
            // keep domain as supplied
        }

        if (domain !== spec.domain) {
            // mapping may drop characters or decode a label into ones a domain can not hold
            const mapped = parseAddress(`${local}@${domain}`);
            if (!stable || !mapped || mapped.local !== local || mapped.domain !== domain) {
                return '';
            }
        }

        return `${local}@${domain}`;
    }

    /**
     * If needed, mime encodes the name part
     *
     * @param name Name part of an address
     * @returns Mime word encoded string if needed
     * @internal
     */
    _encodeAddressName(name: string): string {
        if (!/^[\w ]*$/.test(name)) {
            if (/^[\x20-\x7e]*$/.test(name)) {
                return mimeFuncs.quoteString(name);
            } else {
                return mimeFuncs.encodeWord(name, this._getTextEncoding(name), 52);
            }
        }
        return name;
    }

    /**
     * Encodes an unstructured header value. Such a value can only carry VCHAR and WSP, so a
     * control char or DEL has to be forced into the mime encoded word that a non-ascii value
     * would get anyway. HT stays as it is, it is valid folding whitespace here.
     *
     * @param value Header value to encode
     * @returns Mime word encoded string if needed
     * @internal
     */
    _encodeHeaderText(value: string): string {
        return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)
            ? mimeFuncs.encodeWord(value, this._getTextEncoding(value), 52)
            : // encodeWords only encodes if needed, otherwise the original string is returned
              this._encodeWords(value);
    }

    /**
     * If needed, mime encodes the name part
     *
     * @param value Name part of an address
     * @returns Mime word encoded string if needed
     * @internal
     */
    _encodeWords(value: string): string {
        // set encodeAll parameter to true even though it is against the recommendation of RFC2047,
        // by default only words that include non-ascii should be converted into encoded words
        // but some clients (eg. Zimbra) do not handle it properly and remove surrounding whitespace
        return mimeFuncs.encodeWords(value, this._getTextEncoding(value), 52, true);
    }

    /**
     * Detects best mime encoding for a text value
     *
     * @param value Value to check for
     * @return either 'Q' or 'B'
     * @internal
     */
    _getTextEncoding(value?: string | Buffer): string {
        value = (value || '').toString();

        if (this.textEncoding) {
            return this.textEncoding;
        }

        // count latin alphabet symbols and 8-bit range symbols + control symbols
        // if there are more latin characters, then use quoted-printable
        // encoding, otherwise use base64
        let nonLatinLen = 0;
        let latinLen = 0;
        for (let i = 0, len = value.length; i < len; i++) {
            const code = value.charCodeAt(i);
            if ((code >= 0x00 && code <= 0x08) || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code >= 0x80) {
                nonLatinLen++;
            } else if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) {
                latinLen++;
            }
        }
        // if there are more latin symbols than binary/unicode, then prefer Q, otherwise B
        return nonLatinLen < latinLen ? 'Q' : 'B';
    }

    /**
     * Generates a message id
     *
     * @return Random Message-ID value
     * @internal
     */
    _generateMessageId(): string {
        return (
            '<' +
            [2, 2, 2, 6].reduce(
                // crux to generate UUID-like random strings
                (prev, len) => prev + '-' + crypto.randomBytes(len).toString('hex'),
                crypto.randomBytes(4).toString('hex')
            ) +
            '@' +
            // try to use the domain of the FROM address or fallback to server hostname
            (this.getEnvelope().from || this.hostname || 'localhost').split('@').pop() +
            '>'
        );
    }
}

/**
 * Type aliases in the layout of @types/nodemailer, so `MimeNode.Options` style references keep working
 */
declare namespace MimeNode {
    export type Options = MimeNodeOptions;
    export type Addresses = MimeNodeAddresses;
    export type Envelope = MimeNodeEnvelope;
    export type HeaderEncodingOptions = MimeNodeHeaderEncodingOptions;
}

/** The same aliases as module level exports, for `import * as MimeNode` and `import MimeNode = require()` */
export type {
    MimeNodeOptions as Options,
    MimeNodeAddresses as Addresses,
    MimeNodeEnvelope as Envelope,
    MimeNodeHeaderEncodingOptions as HeaderEncodingOptions
};

export default MimeNode;
