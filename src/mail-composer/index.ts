/* eslint no-undefined: 0 */

import MimeNode, {
    type MimeNodeAddressInput,
    type MimeNodeContent,
    type MimeNodeContentObject,
    type MimeNodeEnvelopeInput,
    type MimeNodeHeaderValue,
    type MimeNodeHeaders,
    type MimeNodeOptions
} from '../mime-node/index.js';
import * as mimeFuncs from '../mime-funcs/index.js';
import * as errors from '../errors.js';
import type { NodemailerError } from '../errors.js';
import { parseDataURI, copyOwnKeys, getSourceFilename, type ParsedDataURI } from '../shared/index.js';
import type { Readable } from 'node:stream';
import type { OutgoingHttpHeaders } from 'node:http';

/**
 * A content element, the shape of the text, html, watchHtml, amp and alternatives values.
 * The content is either given in `content`, read from `path` or `href`, or `raw` supplies
 * a pregenerated MIME part
 */
export interface MailComposerAlternative {
    /** The content itself: a string, a Buffer, a readable stream or a content descriptor */
    content?: MimeNodeContent | undefined;
    /** File path, data URI or http(s) URL to read the content from */
    path?: string | false | undefined;
    /** URL or data URI to fetch the content from */
    href?: string | false | undefined;
    /** Request headers for a URL fetch */
    httpHeaders?: OutgoingHttpHeaders | undefined;
    /** TLS settings for a URL fetch, see nmfetch */
    tls?: { [key: string]: any } | undefined;
    /** Encoding of a string `content`, decoded into a Buffer unless it is utf8 or ascii */
    encoding?: string | undefined;
    /** Pregenerated MIME part, used as is instead of building the node */
    raw?: MimeNodeContent | undefined;
    /** Content type, detected from the filename, path or URL when not set */
    contentType?: string | undefined;
    /** Content-Transfer-Encoding for the node, false leaves the choice to the node */
    contentTransferEncoding?: string | false | undefined;
    /** Filename for the node, false suppresses the generated one */
    filename?: string | false | undefined;
    /** Additional headers for the node */
    headers?: MimeNodeHeaders | undefined;
}

/**
 * An attachment, the shape of the attachments entries
 */
export interface MailComposerAttachment extends MailComposerAlternative {
    /** Content-Disposition for the node, 'attachment' by default and 'inline' for a message node or an image with a cid */
    contentDisposition?: string | undefined;
    /** Content-Id for an embedded image, moves the attachment into the multipart/related node beside the html */
    cid?: string | undefined;
}

/**
 * The icalEvent value as an object
 */
export interface MailComposerIcalEvent extends MailComposerAlternative {
    /** iCalendar method, PUBLISH by default */
    method?: string | undefined;
}

/**
 * The attachments as sorted by getAttachments
 */
export interface MailComposerAttachments {
    /** Attachments for the multipart/mixed node, the icalEvent attachment included */
    attached: MailComposerAttachment[];
    /** Attachments with a cid, embedded in the multipart/related node beside the html */
    related: MailComposerAttachment[];
}

/**
 * A List-* header entry, a bare url or an url with a comment. For the post key the value 'NO'
 * marks a list that does not allow posting
 */
export type MailComposerListHeaderEntry = string | URL | { url: string | URL; comment?: string | undefined };

/**
 * The list value: List-* headers keyed by the part after "List-" (help, unsubscribe,
 * subscribe, post, owner, archive, id). The values of an array are joined into one header, as
 * each of these is allowed once per message. For the id key only the first value is used. A
 * header set here replaces one of the same name in the headers option
 */
export interface MailComposerListHeaders {
    /**
     * Adds List-Unsubscribe-Post: List-Unsubscribe=One-Click (RFC 8058). Requires an https url
     * in unsubscribe that accepts POST requests, and a DKIM signature
     */
    unsubscribePost?: boolean | undefined;
    [key: string]: MailComposerListHeaderEntry | (MailComposerListHeaderEntry | MailComposerListHeaderEntry[])[] | boolean | undefined;
}

/**
 * The otp value: a one-time passcode and the origin it is bound to, sent as the OTP-Token
 * header (draft-goto-otp-token)
 */
export interface MailComposerOtp {
    /** The passcode, printable ascii */
    code: string;
    /** Origin the code is bound to, https or a loopback http origin. A full url is reduced to its origin */
    origin: string;
}

/**
 * Encoding for the non-ascii header values: quoted-printable ('Q', the default) or base64
 * ('B'). Only the first letter is read, so the short forms work as well
 */
export type MailComposerTextEncoding = 'quoted-printable' | 'base64' | 'Q' | 'B';

/**
 * Mail options, the message data MailComposer builds the MIME tree from. The address
 * fields, subject, messageId, date, inReplyTo and references become headers of the root
 * node. Some fields are read by the mailer that hands the data to MailComposer rather than
 * by MailComposer itself, these are marked as such
 */
export interface MailComposerOptions {
    from?: MimeNodeAddressInput | undefined;
    sender?: MimeNodeAddressInput | undefined;
    to?: MimeNodeAddressInput | undefined;
    cc?: MimeNodeAddressInput | undefined;
    bcc?: MimeNodeAddressInput | undefined;
    replyTo?: MimeNodeAddressInput | undefined;
    inReplyTo?: string | undefined;
    references?: string | string[] | undefined;
    subject?: string | undefined;
    /** Message-ID header value, generated when missing */
    messageId?: string | undefined;
    /** Date header value, the current time when missing */
    date?: Date | string | undefined;
    /** Plaintext version of the message */
    text?: string | Buffer | Readable | MailComposerAlternative | undefined;
    /** HTML version of the message */
    html?: string | Buffer | Readable | MailComposerAlternative | undefined;
    /** Apple Watch specific HTML version of the message */
    watchHtml?: string | Buffer | Readable | MailComposerAlternative | undefined;
    /** AMP4EMAIL version of the message */
    amp?: string | Buffer | Readable | MailComposerAlternative | undefined;
    /** iCalendar event, included both as a text/calendar alternative and as an application/ics attachment */
    icalEvent?: string | Buffer | Readable | MailComposerIcalEvent | undefined;
    attachments?: MailComposerAttachment[] | undefined;
    /** Further alternatives for the multipart/alternative node, after text, watchHtml, amp, html and the calendar event */
    alternatives?: MailComposerAlternative[] | undefined;
    /** Custom headers for the root node, the standard headers above override them */
    headers?: MimeNodeHeaders | undefined;
    /** List-* headers, read by the mailer */
    list?: MailComposerListHeaders | undefined;
    /** One-time passcode for the OTP-Token header. An invalid value makes compile() throw an EOTP error */
    otp?: MailComposerOtp | undefined;
    /** SMTP envelope to use instead of the one generated from the headers */
    envelope?: MimeNodeEnvelopeInput | undefined;
    /** Content-Transfer-Encoding to force for the text/* nodes that do not set their own */
    encoding?: string | undefined;
    /** Header string encoding, 'Q' (the default) or 'B', 'quoted-printable' and 'base64' are accepted as well */
    textEncoding?: MailComposerTextEncoding | undefined;
    /** Pregenerated rfc822 message, used as is instead of building one */
    raw?: MimeNodeContent | undefined;
    /** Reject content that points to a URL */
    disableUrlAccess?: boolean | undefined;
    /** Reject content that points to a file path */
    disableFileAccess?: boolean | undefined;
    /** Convert data: images in the html into embedded attachments, read by the mailer */
    attachDataUrls?: boolean | undefined;
    /** Prefix for the generated multipart boundaries */
    boundaryPrefix?: string | undefined;
    /** Shared part of the unique multipart boundary */
    baseBoundary?: string | undefined;
    /** 'win' for CRLF and 'linux' for LF line breaks in the generated message, kept as is when not set */
    newline?: string | undefined;
    /** Method to normalize header keys for custom caseing */
    normalizeHeaderKey?: MimeNodeOptions['normalizeHeaderKey'] | undefined;
    /** 'high', 'normal' or 'low', sets the priority headers, read by the mailer */
    priority?: string | undefined;
    /** X-Mailer header value, false leaves the header out, read by the mailer */
    xMailer?: string | false | undefined;
}

/**
 * Creates the object for composing a MimeNode instance out from the mail options
 *
 * @constructor
 * @param mail Mail options
 */
/**
 * Tells whether a content value is a content descriptor object (something to load or to
 * use as is) rather than the content itself
 */
function isContentObject(value: unknown): value is MailComposerAlternative {
    const content = value as MailComposerAlternative;
    // an empty string is content as well, the descriptor holding it must not be taken for the content
    return typeof value === 'object' && !!(content.content || content.content === '' || content.path || content.href || content.raw);
}

/**
 * Tells whether attachment content is a string or a Buffer that 7bit can describe: ASCII
 * only, no NUL and no line over the 998 octets of RFC 5322. Anything else, a stream or a
 * file path included, can not be checked here
 */
function fitsSevenBit(content: unknown): boolean {
    let at: (i: number) => number;
    let length: number;
    if (typeof content === 'string') {
        at = i => content.charCodeAt(i);
        length = content.length;
    } else if (Buffer.isBuffer(content)) {
        at = i => content[i];
        length = content.length;
    } else {
        return false;
    }
    let lineLength = 0;
    for (let i = 0; i < length; i++) {
        const c = at(i);
        if (c === 0 || c > 0x7f) {
            return false;
        }
        if (c === 0x0a || c === 0x0d) {
            lineLength = 0;
        } else if (++lineLength > 998) {
            return false;
        }
    }
    return true;
}

/**
 * Returns the content type of a data URI with the charset it declares, if that is a valid token
 */
function dataUriContentType(parsed: ParsedDataURI): string {
    const key = Object.keys(parsed.params).find(key => key.toLowerCase() === 'charset');
    const charset = key ? parsed.params[key].replace(/^"(.*)"$/, '$1') : '';
    return parsed.contentType + (/^[\w!#$%&'*+.^`{|}~-]+$/.test(charset) ? '; charset=' + charset : '');
}

class MailComposer {
    mail: MailComposerOptions;
    message: MimeNode | false;

    // set by compile, declared without a runtime field to keep the shape the constructor produces
    /** @internal */
    declare _alternatives: MailComposerAlternative[];
    /** @internal */
    declare _htmlNode: MailComposerAlternative | undefined;
    /** @internal */
    declare _attachments: MailComposerAttachments;
    /** @internal */
    declare _useRelated: boolean;
    /** @internal */
    declare _useAlternative: boolean;
    /** @internal */
    declare _useMixed: boolean | number;
    /** @internal */
    declare _icalEvent: MailComposerIcalEvent | undefined;

    constructor(mail?: MailComposerOptions) {
        this.mail = mail || {};
        this.message = false;
    }

    /**
     * Builds MimeNode instance
     */
    compile(): MimeNode {
        this._alternatives = this.getAlternatives();
        this._htmlNode = this._alternatives.filter(alternative => /^text\/html\b/i.test(alternative.contentType as string)).pop();
        this._attachments = this.getAttachments(!!this._htmlNode);

        this._useRelated = !!(this._htmlNode && this._attachments.related.length);
        this._useAlternative = this._alternatives.length > 1;
        this._useMixed = this._attachments.attached.length > 1 || (this._alternatives.length && this._attachments.attached.length === 1);

        // Compose MIME tree
        if (this.mail.raw) {
            this.message = new MimeNode('message/rfc822', {
                newline: this.mail.newline,
                disableUrlAccess: this.mail.disableUrlAccess,
                disableFileAccess: this.mail.disableFileAccess
            }).setRaw(this.mail.raw);
        } else if (this._useMixed) {
            this.message = this._createMixed();
        } else if (this._useAlternative) {
            this.message = this._createAlternative();
        } else if (this._useRelated) {
            this.message = this._createRelated();
        } else {
            this.message = this._createContentNode(
                false,
                ([] as MailComposerAlternative[])
                    .concat(this._alternatives || [])
                    .concat(this._attachments.attached || [])
                    .shift() || {
                    contentType: 'text/plain',
                    content: ''
                }
            );
        }

        // Add custom headers
        if (this.mail.headers) {
            this.message.addHeader(this.mail.headers);
        }

        // after the custom headers, so it replaces an OTP-Token from them, the field may appear only once
        if (this.mail.otp) {
            this.message.setHeader('OTP-Token', formatOtpToken(this.mail.otp));
        }

        // Add headers to the root node, always overrides custom headers
        ['from', 'sender', 'to', 'cc', 'bcc', 'reply-to', 'in-reply-to', 'references', 'subject', 'message-id', 'date'].forEach(header => {
            const key = header.replace(/-(\w)/g, (o, c) => c.toUpperCase());
            if (this.mail[key as keyof MailComposerOptions]) {
                (this.message as MimeNode).setHeader(header, this.mail[key as keyof MailComposerOptions] as MimeNodeHeaderValue);
            }
        });

        // Sets custom envelope
        if (this.mail.envelope) {
            this.message.setEnvelope(this.mail.envelope);
        }

        // ensure Message-Id value
        this.message.messageId();

        return this.message;
    }

    /**
     * List all attachments. Resulting attachment objects can be used as input for MimeNode nodes
     *
     * @param findRelated If true separate related attachments from attached ones
     * @returns An object of arrays (`related` and `attached`)
     */
    getAttachments(findRelated?: boolean): MailComposerAttachments {
        let eventObject: MailComposerAttachment | undefined;
        const attachments = ([] as MailComposerAttachment[]).concat(this.mail.attachments || []).map((attachment, i) => {
            if (/^data:/i.test((attachment.path || attachment.href) as string)) {
                attachment = this._processDataUrl(attachment);
            }

            const contentType = attachment.contentType || mimeFuncs.detectMimeType(attachment.filename || attachment.path || attachment.href || 'bin');

            const isImage = /^image\//i.test(contentType);
            const isMessageNode = /^message\//i.test(contentType);

            const contentDisposition = attachment.contentDisposition || (isMessageNode || (isImage && attachment.cid) ? 'inline' : 'attachment');

            let contentTransferEncoding: string | false | undefined;
            if ('contentTransferEncoding' in attachment) {
                // also contains `false`, to set
                contentTransferEncoding = attachment.contentTransferEncoding;
            } else if (isMessageNode) {
                // a message/* part can not be encoded (RFC 2046 5.2.1), so the label has to describe
                // the content as it is. A stream or a file might hold non-ASCII bytes that can not be
                // checked here, so only content at hand that fits 7bit is labelled as such
                // content with an `encoding` is decoded later, so what it decodes to is not known here either
                contentTransferEncoding = !attachment.encoding && fitsSevenBit(attachment.content) ? '7bit' : '8bit';
            } else {
                contentTransferEncoding = 'base64'; // the default
            }

            const data: MailComposerAttachment = {
                contentType,
                contentDisposition,
                contentTransferEncoding
            };

            if (attachment.filename) {
                data.filename = attachment.filename;
            } else if (!isMessageNode && attachment.filename !== false) {
                data.filename = getSourceFilename(attachment.path || attachment.href) || 'attachment-' + (i + 1);
                if (data.filename.indexOf('.') < 0) {
                    data.filename += '.' + mimeFuncs.detectExtension(data.contentType);
                }
            }

            if (/^https?:\/\//i.test(attachment.path as string)) {
                attachment.href = attachment.path;
                attachment.path = undefined;
            }

            if (attachment.cid) {
                data.cid = attachment.cid;
            }

            if (attachment.raw) {
                data.raw = attachment.raw;
            } else if (attachment.path) {
                data.content = {
                    path: attachment.path
                };
            } else if (attachment.href) {
                data.content = {
                    href: attachment.href,
                    httpHeaders: attachment.httpHeaders,
                    tls: attachment.tls
                };
            } else {
                data.content = attachment.content || '';
            }

            if (attachment.encoding) {
                data.encoding = attachment.encoding;
            }

            if (attachment.headers) {
                data.headers = attachment.headers;
            }

            return data;
        });

        if (this.mail.icalEvent) {
            eventObject = Object.assign({}, this._getIcalEvent());

            eventObject.contentType = 'application/ics';
            eventObject.filename = eventObject.filename || 'invite.ics';
            // not set through `headers`, the calendar alternative and the caller share that object
            eventObject.contentDisposition = 'attachment';
            eventObject.contentTransferEncoding = 'base64';
        }

        if (!findRelated) {
            return {
                attached: attachments.concat(eventObject || []),
                related: []
            };
        }

        return {
            attached: attachments.filter(attachment => !attachment.cid).concat(eventObject || []),
            related: attachments.filter(attachment => !!attachment.cid)
        };
    }

    /**
     * Returns the icalEvent value with `path`/`href`/data uri input normalized into
     * a `content` entry, the same way as for regular attachments. The same event is
     * included twice (as a text/calendar alternative and as an application/ics
     * attachment), so the shared content object is marked to be resolved just once
     * and the buffered result is reused by the second node.
     *
     * @returns Normalized icalEvent data
     * @internal
     */
    _getIcalEvent(): MailComposerIcalEvent {
        if (!this._icalEvent) {
            let icalEvent: MailComposerIcalEvent;
            if (isContentObject(this.mail.icalEvent)) {
                // an own "__proto__" key would make the copy inherit path/href from caller
                // data, and the mapping below then replaces the content the caller did set
                icalEvent = copyOwnKeys({} as MailComposerIcalEvent, this.mail.icalEvent);
            } else {
                icalEvent = {
                    content: this.mail.icalEvent
                };
            }

            if (/^data:/i.test((icalEvent.path || icalEvent.href) as string)) {
                icalEvent = this._processDataUrl(icalEvent);
            }

            if (/^https?:\/\//i.test(icalEvent.path as string)) {
                icalEvent.href = icalEvent.path;
                icalEvent.path = undefined;
            }

            if (!icalEvent.raw) {
                // map file path and URL values into `content`, otherwise the content
                // nodes would render an empty body
                if (icalEvent.path) {
                    icalEvent.content = {
                        path: icalEvent.path
                    };
                    icalEvent.path = undefined;
                } else if (icalEvent.href) {
                    icalEvent.content = {
                        href: icalEvent.href,
                        httpHeaders: icalEvent.httpHeaders,
                        tls: icalEvent.tls
                    };
                    icalEvent.href = undefined;
                }
            }

            if (icalEvent.content && typeof icalEvent.content === 'object') {
                // we are going to have the same attachment twice, so mark this to be
                // resolved just once
                (icalEvent.content as MimeNodeContentObject)._resolve = true;
            }

            this._icalEvent = icalEvent;
        }

        return this._icalEvent;
    }

    /**
     * List alternatives. Resulting objects can be used as input for MimeNode nodes
     *
     * @returns An array of alternative elements. Includes the `text` and `html` values as well
     */
    getAlternatives(): MailComposerAlternative[] {
        const alternatives: MailComposerAlternative[] = [];
        let text: MailComposerAlternative | undefined,
            html: MailComposerAlternative | undefined,
            watchHtml: MailComposerAlternative | undefined,
            amp: MailComposerAlternative | undefined,
            eventObject: MailComposerIcalEvent | undefined;

        if (this.mail.text) {
            if (isContentObject(this.mail.text)) {
                text = this.mail.text;
            } else {
                text = {
                    content: this.mail.text
                };
            }
            text.contentType = 'text/plain; charset=utf-8';
        }

        if (this.mail.watchHtml) {
            if (isContentObject(this.mail.watchHtml)) {
                watchHtml = this.mail.watchHtml;
            } else {
                watchHtml = {
                    content: this.mail.watchHtml
                };
            }
            watchHtml.contentType = 'text/watch-html; charset=utf-8';
        }

        if (this.mail.amp) {
            if (isContentObject(this.mail.amp)) {
                amp = this.mail.amp;
            } else {
                amp = {
                    content: this.mail.amp
                };
            }
            amp.contentType = 'text/x-amp-html; charset=utf-8';
        }

        // NB! when including attachments with a calendar alternative you might end up in a blank screen on some clients
        if (this.mail.icalEvent) {
            eventObject = Object.assign({}, this._getIcalEvent());

            eventObject.filename = false;
            eventObject.contentType = 'text/calendar; charset=utf-8; method=' + (eventObject.method || 'PUBLISH').toString().trim().toUpperCase();
            if (!eventObject.headers) {
                eventObject.headers = {};
            }
        }

        if (this.mail.html) {
            if (isContentObject(this.mail.html)) {
                html = this.mail.html;
            } else {
                html = {
                    content: this.mail.html
                };
            }
            html.contentType = 'text/html; charset=utf-8';
        }

        ([] as MailComposerAlternative[])
            .concat(text || [])
            .concat(watchHtml || [])
            .concat(amp || [])
            .concat(html || [])
            .concat(eventObject || [])
            .concat(this.mail.alternatives || [])
            .forEach(alternative => {
                if (/^data:/i.test((alternative.path || alternative.href) as string)) {
                    alternative = this._processDataUrl(alternative);
                }

                const data: MailComposerAlternative = {
                    contentType: alternative.contentType || mimeFuncs.detectMimeType(alternative.filename || alternative.path || alternative.href || 'txt'),
                    contentTransferEncoding: alternative.contentTransferEncoding
                };

                if (alternative.filename) {
                    data.filename = alternative.filename;
                }

                if (/^https?:\/\//i.test(alternative.path as string)) {
                    alternative.href = alternative.path;
                    alternative.path = undefined;
                }

                if (alternative.raw) {
                    data.raw = alternative.raw;
                } else if (alternative.path) {
                    data.content = {
                        path: alternative.path
                    };
                } else if (alternative.href) {
                    data.content = {
                        href: alternative.href,
                        httpHeaders: alternative.httpHeaders,
                        tls: alternative.tls
                    };
                } else {
                    data.content = alternative.content || '';
                }

                if (alternative.encoding) {
                    data.encoding = alternative.encoding;
                }

                if (alternative.headers) {
                    data.headers = alternative.headers;
                }

                alternatives.push(data);
            });

        return alternatives;
    }

    /**
     * Builds multipart/mixed node. It should always contain different type of elements on the same level
     * eg. text + attachments
     *
     * @param parentNode Parent for this note. If it does not exist, a root node is created
     * @returns MimeNode node element
     * @internal
     */
    _createMixed(parentNode?: MimeNode): MimeNode {
        const node = parentNode
            ? parentNode.createChild('multipart/mixed', {
                  disableUrlAccess: this.mail.disableUrlAccess,
                  disableFileAccess: this.mail.disableFileAccess,
                  normalizeHeaderKey: this.mail.normalizeHeaderKey,
                  newline: this.mail.newline
              })
            : new MimeNode('multipart/mixed', {
                  baseBoundary: this.mail.baseBoundary,
                  textEncoding: this.mail.textEncoding,
                  boundaryPrefix: this.mail.boundaryPrefix,
                  disableUrlAccess: this.mail.disableUrlAccess,
                  disableFileAccess: this.mail.disableFileAccess,
                  normalizeHeaderKey: this.mail.normalizeHeaderKey,
                  newline: this.mail.newline
              });

        if (this._useAlternative) {
            this._createAlternative(node);
        } else if (this._useRelated) {
            this._createRelated(node);
        }

        ([] as MailComposerAlternative[])
            .concat((!this._useAlternative && this._alternatives) || [])
            .concat(this._attachments.attached || [])
            .forEach(element => {
                // if the element is a html node from related subpart then ignore it
                if (!this._useRelated || element !== this._htmlNode) {
                    this._createContentNode(node, element);
                }
            });

        return node;
    }

    /**
     * Builds multipart/alternative node. It should always contain same type of elements on the same level
     * eg. text + html view of the same data
     *
     * @param parentNode Parent for this note. If it does not exist, a root node is created
     * @returns MimeNode node element
     * @internal
     */
    _createAlternative(parentNode?: MimeNode): MimeNode {
        const node = parentNode
            ? parentNode.createChild('multipart/alternative', {
                  disableUrlAccess: this.mail.disableUrlAccess,
                  disableFileAccess: this.mail.disableFileAccess,
                  normalizeHeaderKey: this.mail.normalizeHeaderKey,
                  newline: this.mail.newline
              })
            : new MimeNode('multipart/alternative', {
                  baseBoundary: this.mail.baseBoundary,
                  textEncoding: this.mail.textEncoding,
                  boundaryPrefix: this.mail.boundaryPrefix,
                  disableUrlAccess: this.mail.disableUrlAccess,
                  disableFileAccess: this.mail.disableFileAccess,
                  normalizeHeaderKey: this.mail.normalizeHeaderKey,
                  newline: this.mail.newline
              });

        this._alternatives.forEach(alternative => {
            if (this._useRelated && this._htmlNode === alternative) {
                this._createRelated(node);
            } else {
                this._createContentNode(node, alternative);
            }
        });

        return node;
    }

    /**
     * Builds multipart/related node. It should always contain html node with related attachments
     *
     * @param parentNode Parent for this note. If it does not exist, a root node is created
     * @returns MimeNode node element
     * @internal
     */
    _createRelated(parentNode?: MimeNode): MimeNode {
        const node = parentNode
            ? parentNode.createChild('multipart/related; type="text/html"', {
                  disableUrlAccess: this.mail.disableUrlAccess,
                  disableFileAccess: this.mail.disableFileAccess,
                  normalizeHeaderKey: this.mail.normalizeHeaderKey,
                  newline: this.mail.newline
              })
            : new MimeNode('multipart/related; type="text/html"', {
                  baseBoundary: this.mail.baseBoundary,
                  textEncoding: this.mail.textEncoding,
                  boundaryPrefix: this.mail.boundaryPrefix,
                  disableUrlAccess: this.mail.disableUrlAccess,
                  disableFileAccess: this.mail.disableFileAccess,
                  normalizeHeaderKey: this.mail.normalizeHeaderKey,
                  newline: this.mail.newline
              });

        this._createContentNode(node, this._htmlNode);

        this._attachments.related.forEach(alternative => this._createContentNode(node, alternative));

        return node;
    }

    /**
     * Creates a regular node with contents
     *
     * @param parentNode Parent for this note. If it does not exist, a root node is created
     * @param element Node data
     * @returns MimeNode node element
     * @internal
     */
    _createContentNode(parentNode: MimeNode | false, element?: MailComposerAttachment): MimeNode {
        element = element || {};
        element.content = element.content || '';

        const encoding = (element.encoding || 'utf8')
            .toString()
            .toLowerCase()
            .replace(/[-_\s]/g, '');

        const node = parentNode
            ? parentNode.createChild(element.contentType, {
                  filename: element.filename as string | undefined,
                  textEncoding: this.mail.textEncoding,
                  disableUrlAccess: this.mail.disableUrlAccess,
                  disableFileAccess: this.mail.disableFileAccess,
                  normalizeHeaderKey: this.mail.normalizeHeaderKey,
                  newline: this.mail.newline
              })
            : new MimeNode(element.contentType, {
                  filename: element.filename as string | undefined,
                  baseBoundary: this.mail.baseBoundary,
                  textEncoding: this.mail.textEncoding,
                  boundaryPrefix: this.mail.boundaryPrefix,
                  disableUrlAccess: this.mail.disableUrlAccess,
                  disableFileAccess: this.mail.disableFileAccess,
                  normalizeHeaderKey: this.mail.normalizeHeaderKey,
                  newline: this.mail.newline
              });

        // add custom headers
        if (element.headers) {
            node.addHeader(element.headers);
        }

        if (element.cid) {
            node.setHeader('Content-Id', '<' + element.cid.replace(/[<>]/g, '') + '>');
        }

        if (element.contentTransferEncoding) {
            node.setHeader('Content-Transfer-Encoding', element.contentTransferEncoding);
        } else if (this.mail.encoding && /^text\//i.test(element.contentType as string)) {
            node.setHeader('Content-Transfer-Encoding', this.mail.encoding);
        }

        if (!/^text\//i.test(element.contentType as string) || element.contentDisposition) {
            node.setHeader(
                'Content-Disposition',
                element.contentDisposition || (element.cid && /^image\//i.test(element.contentType as string) ? 'inline' : 'attachment')
            );
        }

        if (typeof element.content === 'string' && !['utf8', 'usascii', 'ascii'].includes(encoding)) {
            element.content = Buffer.from(element.content, encoding as BufferEncoding);
        }

        // an attachment always has a disposition, the text and its alternatives never do
        node._isMessageText = !element.contentDisposition;

        // prefer pregenerated raw content
        if (element.raw) {
            node.setRaw(element.raw);
        } else {
            node.setContent(element.content);
        }

        return node;
    }

    /**
     * Parses data uri and converts it to a Buffer
     *
     * @param element Content element
     * @return Parsed element
     * @internal
     */
    _processDataUrl<T extends MailComposerAlternative>(element: T): T {
        const dataUrl = element.path || element.href;

        // Early validation to prevent ReDoS
        if (!dataUrl || typeof dataUrl !== 'string') {
            return element;
        }

        if (!/^data:/i.test(dataUrl)) {
            return element;
        }

        // A data: url never names a file. Returned as is, one that can not be decoded would be
        // opened as a relative file path, and on Windows "data:x;/../" climbs out of the
        // working directory, so it becomes empty content instead
        const emptyContent = (contentType: string): T =>
            Object.assign(copyOwnKeys({} as T, element), {
                path: false,
                href: false,
                content: Buffer.alloc(0),
                contentType: element.contentType || contentType
            });

        if (dataUrl.length > 52428800) {
            // 52428800 chars = 50MB limit for data URL string (~37.5MB decoded image)
            // Extract content type before rejecting to preserve MIME type
            let detectedType = 'application/octet-stream';
            const commaPos = dataUrl.indexOf(',');

            if (commaPos > 0 && commaPos < 200) {
                // Parse header safely with size limit
                const header = dataUrl.substring(5, commaPos); // skip 'data:'
                const parts = header.split(';');
                if (parts[0] && parts[0].includes('/')) {
                    detectedType = parts[0].trim();
                }
            }

            // Return empty content for excessively long data URLs
            return emptyContent(detectedType);
        }

        let parsedDataUri: ParsedDataURI | null;
        try {
            parsedDataUri = parseDataURI(dataUrl);
        } catch (_err) {
            parsedDataUri = null;
        }

        if (!parsedDataUri) {
            return emptyContent('application/octet-stream');
        }

        element.content = parsedDataUri.data;
        element.contentType = element.contentType || dataUriContentType(parsedDataUri);

        if ('path' in element) {
            element.path = false;
        }

        if ('href' in element) {
            element.href = false;
        }

        return element;
    }
}

/**
 * Type alias in the layout of the other modules (@types/nodemailer had no namespace for MailComposer)
 */
declare namespace MailComposer {
    export type Options = MailComposerOptions;
}

/**
 * Returns the value of the OTP-Token header for the otp option. The header is defined by
 * draft-goto-otp-token-01, an Internet-Draft that expires on 25 March 2027. By then check
 * for a newer revision of the draft or a published RFC, the header name and its
 * parameters are still open questions in the draft.
 */
function formatOtpToken(otp: MailComposerOtp): string {
    // a structured field String can only hold printable ascii. The code is a secret the recipient
    // compares against the one in the message body, so it is rejected rather than cleaned up
    if (typeof otp.code !== 'string' || !/^[\x20-\x7e]+$/.test(otp.code)) {
        throw otpError('The otp code must be a non-empty string of printable ASCII characters');
    }

    // a structured field String escapes the same two characters as a quoted-string
    return mimeFuncs.quoteString(otp.code) + '; origin=' + mimeFuncs.quoteString(getOtpOrigin(otp.origin));
}

/**
 * Returns the canonical ascii serialization of the origin the code is bound to. The draft
 * requires a potentially trustworthy origin, so only https is accepted, plus http on a
 * loopback host for local development
 */
function getOtpOrigin(origin: unknown): string {
    let url: URL | undefined;
    try {
        url = new URL(String(origin));
    } catch {
        // handled below
    }

    // the WHATWG parser lets characters such as a quote or a brace into a host, which the
    // origin grammar the draft requires (RFC 6454) does not allow, so a receiver would discard
    // the header. Only a DNS name, an IPv4 address or a bracketed IPv6 address is accepted.
    // Userinfo is refused as well, an origin never has it and it turns a value built as
    // 'https://example.com' + input into the origin of whatever host follows an "@"
    if (!url || url.username || url.password || !/^([a-z0-9_-]+\.)*[a-z0-9_-]+$|^\[[0-9a-f:.]+\]$/.test(url.hostname)) {
        throw otpError('The otp origin must be an absolute https URL');
    }

    const isLoopback = /^(localhost|.+\.localhost|127(\.\d+){3}|\[::1\])$/.test(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback)) {
        throw otpError('The otp origin must be an https URL, or an http URL on a loopback host');
    }

    // the URL parser already lowercases the host, converts it to punycode and drops the default port
    return url.origin;
}

function otpError(message: string): NodemailerError {
    const err: NodemailerError = new Error(message);
    err.code = errors.EOTP;
    return err;
}

/** The same alias as a module level export, for `import * as MailComposer` and `import MailComposer = require()` */
export type { MailComposerOptions as Options };

export default MailComposer;
