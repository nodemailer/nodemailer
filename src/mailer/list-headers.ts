// Builds the values of the List-* headers from the `list` message option.
//
// RFC 2369 and RFC 2919 allow each of these fields once per message, so whatever the option
// holds for a field, nested arrays included, ends up in a single header value.

import * as mimeFuncs from '../mime-funcs/index.js';
import * as shared from '../shared/index.js';
import type { MailComposerListHeaders, MailComposerListHeaderEntry } from '../mail-composer/index.js';

interface ListEntry {
    url: string;
    comment: string;
}

// The only value RFC 8058 defines for List-Unsubscribe-Post
const ONE_CLICK = 'List-Unsubscribe=One-Click';

// Schemes that are not followed by '//'. An unknown one can not be told apart from a host
// with a port, 'localhost:3000', so these are listed
const URL_SCHEME = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:https?|ftp|mailto|tel|sms|sips?|xmpp|news):)/i;

// An encoded-word that does not break the comment or the phrase it is in. A phrase allows fewer
// characters than this, but readers decode these too, and encoding one again would show its source
const ENCODED_WORD = /^=\?[^\s()<>@,;:"/[\]?.=]+\?[BbQq]\?[^?\s()<>"\\]+\?=$/;

// Longest encoded-word chunk, the same that other headers use
const ENCODED_WORD_LENGTH = 52;

/**
 * Formats a comment as the content of an RFC 5322 comment or as a phrase
 *
 * @param value Comment text
 * @param quote Formats a piece of plain text for the surrounding construct
 * @returns Formatted value, holds no line breaks
 */
function formatText(value: string, quote: (text: string) => string): string {
    // strip CR/LF so a comment can't inject extra header lines
    const text = value.replace(/\r?\n|\r/g, ' ');
    const words = text.split(/\s+/).filter(word => word);
    const encoded = words.filter(word => ENCODED_WORD.test(word));

    // DEL is neither qtext nor ctext, so it can not be carried literally by either construct.
    // A long run without a folding point would not fit the line length limit, and a word
    // that only resembles an encoded-word might get decoded into something else
    const isPlain = mimeFuncs.isPlainText(text) && !/\x7f|\S{200}|\s{200}/.test(text) && words.every(word => !word.includes('=?') || ENCODED_WORD.test(word));

    if (!isPlain) {
        return mimeFuncs.encodeWord(text, 'Q', ENCODED_WORD_LENGTH);
    }
    if (encoded.length) {
        return words.map(word => (ENCODED_WORD.test(word) ? word : quote(word))).join(' ');
    }
    return quote(text);
}

// The ctext specials go out as quoted-pairs, otherwise a ")" closes the comment early and
// leaves the rest as junk, an unpaired "(" opens a nested comment that never closes, and a
// trailing backslash escapes the closing ")" so the comment swallows whatever follows it
const escapeComment = (text: string): string => text.replace(/[()\\]/g, '\\$&');

const unescape = (text: string): string => text.replace(/\\(.)/gs, '$1');

const encodeDomain = (domain: string): string => (/[^\x00-\x7f]/.test(domain) ? shared.normalizeDomain(domain, false) : domain);

const percentEncode = (value: string): string => value.replace(/[^\x00-\x7f]+/g, mimeFuncs.safeEncodeURIComponent);

// An url has no way to carry a control char or DEL, and the angle brackets around it are not
// a quoting construct, so anything left here would land in the header raw. A line break goes
// together with the indentation of the next line, as in a folded value
const cleanUrl = (url: string): string =>
    url
        .replace(/[\r\n]+[ \t]*/g, '')
        .replace(/[\x00-\x1f\x7f<>]/g, '')
        .trim();

/**
 * Formats an url for a List-* header: adds a missing scheme, encodes what an url can not hold
 *
 * @param value Url, email address or domain name
 * @returns Url in angle brackets, or an empty string if there is no url
 */
function formatUrl(value: string): string {
    let url = cleanUrl(value);
    if (!url) {
        return '';
    }

    if (!URL_SCHEME.test(url)) {
        url = (/^[^@]+@[^@]+$/.test(url) ? 'mailto:' : 'http://') + url;
    }

    if (/^mailto:/i.test(url)) {
        const queryPos = url.indexOf('?');
        const addresses = queryPos < 0 ? url : url.slice(0, queryPos);
        url = addresses.replace(/@([^@,;&]+)/g, (match, domain: string) => '@' + encodeDomain(domain)) + url.slice(addresses.length);
    } else {
        url = url.replace(/^([^:]+:\/\/(?:[^/?#@]*@)?)([^/?#@:]+)/, (match, prefix: string, host: string) => prefix + encodeDomain(host));
    }

    return '<' + percentEncode(url).replace(/ /g, '%20') + '>';
}

/**
 * Splits a value that is already written the way it is in the header, '<url> (comment), <url>'
 *
 * @param value Value to split
 * @returns List of entries, or false if the value is something else
 */
function splitWrittenValue(value: string): ListEntry[] | false {
    const pattern = /\s*<([^<>]*)>\s*(?:\(((?:[^()\\]|\\.)*)\)\s*)?(?:,|$)/sy;
    const entries: ListEntry[] = [];
    while (pattern.lastIndex < value.length) {
        const match = pattern.exec(value);
        if (!match) {
            return false;
        }
        entries.push({ url: match[1], comment: unescape(match[2] || '') });
    }
    return entries;
}

function formatUrlEntry(entry: ListEntry): string {
    const entries = splitWrittenValue(entry.url) || [entry];
    if (entry.comment && entries.length) {
        entries[entries.length - 1].comment = entry.comment;
    }
    return entries
        .map(({ url, comment }) => {
            const formatted = formatUrl(url);
            return formatted && comment ? formatted + ' (' + formatText(comment, escapeComment) + ')' : formatted;
        })
        .filter(value => value)
        .join(', ');
}

/**
 * Formats a List-ID value: "comment" <domain>. The identifier is a bare domain-like value,
 * so a scheme is removed from it
 */
function formatIdEntry(entry: ListEntry): string {
    // already written as 'My List <list.example.com>'
    const written = entry.url.match(/^((?:"(?:[^"\\]|\\.)*"|[^<"])*)<([^<>]*)>/s) || entry.url.match(/^([^<]*)<([^<>]*)>/);
    const url = written ? written[2] : entry.url;
    const comment = entry.comment || (written ? written[1].trim().replace(/^"(.*)"$/s, (match, text: string) => unescape(text)) : '');

    const id = percentEncode(cleanUrl(url).replace(/\s+/g, '').replace(URL_SCHEME, '').replace(/\/$/, '').replace(/[^@]+/g, encodeDomain));
    if (!id) {
        return '';
    }
    return (comment ? formatText(comment, mimeFuncs.quoteString) + ' ' : '') + '<' + id + '>';
}

function formatPostEntry(entry: ListEntry): string {
    // the list does not allow posting
    const closed = entry.url.match(/^\s*no\s*(?:\(((?:[^()\\]|\\.)*)\)\s*)?$/is);
    if (closed) {
        const comment = entry.comment || unescape(closed[1] || '');
        return 'NO' + (comment ? ' (' + formatText(comment, escapeComment) + ')' : '');
    }
    return formatUrlEntry(entry);
}

function normalizeEntry(value: unknown): ListEntry {
    if (!value || typeof value !== 'object') {
        return { url: typeof value === 'string' ? value : '', comment: '' };
    }
    if ('href' in value && !('url' in value)) {
        // an URL object
        return { url: String(value.href), comment: '' };
    }
    const { url, comment } = value as Exclude<MailComposerListHeaderEntry, string | URL>;
    return { url: String(url || ''), comment: String(comment || '') };
}

/**
 * Builds a List-* header from an entry of the `list` message option
 *
 * @param key Key in the list option, the part after "List-"
 * @param value Value in the list option
 * @returns Lowercase header key and the header value, which is empty if there is nothing to send
 */
export function buildListHeader(key: string, value: MailComposerListHeaders[string]): { key: string; value: string } {
    key = key.toLowerCase().trim();

    if (key === 'unsubscribepost' || key === 'unsubscribe-post') {
        return { key: 'list-unsubscribe-post', value: value ? ONE_CLICK : '' };
    }

    const entries = [value].flat(2).map(normalizeEntry);
    let values: string[];
    if (key === 'id') {
        // a message has a single list identifier
        values = entries
            .map(formatIdEntry)
            .filter(value => value)
            .slice(0, 1);
    } else if (key === 'post') {
        values = entries.map(formatPostEntry);
        // NO is not an url that the others could be alternatives to
        const closed = values.find(value => value.startsWith('NO'));
        values = closed ? [closed] : values;
    } else {
        values = entries.map(formatUrlEntry);
    }

    return { key: 'list-' + key, value: values.filter(value => value).join(', ') };
}
