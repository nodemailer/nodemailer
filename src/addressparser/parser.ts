/*
 * Address field parser, driven by the grammar of RFC 5322 (3.2, 3.4 and the obsolete forms of 4.4).
 *
 *   entry    = [name] "<" [route] content ">"  /  content
 *   content  = addr-spec
 *            / 1*word WSP addr-spec          ; tolerated: loose words in front of the address
 *
 * An entry names a mailbox only when ALL of it matches. There is no search for something that
 * looks like an address in a value that does not, so there is no text left over that another
 * reader could take the mailbox from: what an application checked is what the message goes to.
 * An entry that does not match is returned with an empty address and its text as the name.
 *
 * Mistakes are read over only where readers can not disagree on the domain: loose words in front
 * of the address, a missing '>' at the very end of the field, doubled brackets, the same mailbox
 * written twice, also with the first one in single quotes, doubled or trailing dots in the local part, a trailing dot of the domain, ';'
 * between recipients, an unquoted ',' in a name and invisible characters around the address.
 */

import type { Address, GroupAddress, MailboxAddress } from './index.js';
import { quoteString } from '../mime-funcs/index.js';

/* eslint-disable no-bitwise -- gaps are bit flags packed into a typed array */

const ATOM = 1;
const QUOTED = 2;
const LITERAL = 3;
/** Unicode whitespace, invisible and bidi characters: atext per RFC 6532, read differently everywhere */
const ODD = 4;
/** An unterminated quoted string or comment, always runs to the end of the field */
const BAD = 5;
// every other kind is the character code of a special

const GAP_WSP = 1;
const GAP_COMMENT = 2;
/** A control character, or a line break that is no fold */
const GAP_HARD = 4;

const AT = 0x40;
const DOT = 0x2e;
const LT = 0x3c;
const GT = 0x3e;
const COMMA = 0x2c;
const COLON = 0x3a;
const SEMICOLON = 0x3b;

const SPECIALS = '()<>[]:;@\\,."';
/** See ODD */
const ODD_CHAR = /[\s\u0080-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/;
/** The literals SMTP can use: IPv4, IPv6 and "tag:content" (RFC 5321 4.1.3), dtext narrowed to what those need */
const LITERAL_CHAR = /[A-Za-z0-9.:-]/;
const DOT_ATOM = /^[^\s"(),.:;<>@[\\\]\x00-\x1f\x7f]+(?:\.[^\s"(),.:;<>@[\\\]\x00-\x1f\x7f]+)*$/;

/** Whether a local part can go without quotes and still read back as the same address */
function isDotAtom(text: string): boolean {
    return DOT_ATOM.test(text) && !ODD_CHAR.test(text);
}

/** The tokens of a field, kept as offsets into it so that a list of many short entries stays cheap */
class Tokens {
    readonly str: string;
    count = 0;
    /** kind, start, end, gap in front */
    slots = new Int32Array(32);
    /** token index the comment sits in front of, start, end */
    comments: number[] = [];

    constructor(str: string) {
        this.str = str;
    }

    push(kind: number, start: number, end: number, gap: number): void {
        const at = this.count * 4;
        if (at + 4 > this.slots.length) {
            const grown = new Int32Array(this.slots.length * 2);
            grown.set(this.slots);
            this.slots = grown;
        }
        this.slots[at] = kind;
        this.slots[at + 1] = start;
        this.slots[at + 2] = end;
        this.slots[at + 3] = gap;
        this.count++;
    }

    kind(i: number): number {
        return i < this.count ? this.slots[i * 4] : 0;
    }
    start(i: number): number {
        return this.slots[i * 4 + 1];
    }
    end(i: number): number {
        return this.slots[i * 4 + 2];
    }
    gap(i: number): number {
        return this.slots[i * 4 + 3];
    }
    text(i: number): string {
        return this.str.slice(this.start(i), this.end(i));
    }
}

/** Length of the line break at an offset when it is a fold, CRLF or a bare LF with WSP behind it (RFC 5322 3.2.2), 0 otherwise */
function foldLength(str: string, i: number): number {
    if (str.charCodeAt(i) === 0x0d && str.charCodeAt(i + 1) !== 0x0a) {
        return 0;
    }
    const next = str.charCodeAt(i) === 0x0d ? i + 2 : i + 1;
    const code = str.charCodeAt(next);
    return code === 0x20 || code === 0x09 ? next - i : 0;
}

/** Offset just past the closer of a quoted string or a comment, -1 when it is never closed */
function skipDelimited(str: string, i: number): number {
    const quoted = str.charCodeAt(i) === 0x22;
    let depth = 1;
    for (i++; i < str.length; i++) {
        const code = str.charCodeAt(i);
        if (code === 0x5c) {
            i++;
        } else if (quoted ? code === 0x22 : code === 0x29) {
            if (!--depth) {
                return i + 1;
            }
        } else if (!quoted && code === 0x28) {
            depth++;
        }
    }
    return -1;
}

/** Offset just past the ']' of an address literal, -1 when it is none that SMTP can use */
function skipLiteral(str: string, i: number): number {
    const inner = (at: number) => {
        while (str[at] === ' ' || str[at] === '\t') {
            at++;
        }
        return at;
    };
    const from = inner(i + 1);
    let to = from;
    while (to < str.length && LITERAL_CHAR.test(str[to])) {
        to++;
    }
    const close = inner(to);
    return to > from && str[close] === ']' ? close + 1 : -1;
}

/** Whether a stretch holds a control character or a line break that is no fold */
function hasHardBreak(str: string, from: number, to: number): boolean {
    for (let i = from; i < to; i++) {
        const code = str.charCodeAt(i);
        if (code === 0x0d || code === 0x0a) {
            const fold = foldLength(str, i);
            if (!fold) {
                return true;
            }
            i += fold - 1;
        } else if ((code < 0x20 && code !== 0x09) || code === 0x7f) {
            return true;
        }
    }
    return false;
}

/** The only place that looks at characters. Every rule about quoting and nesting lives here, once. */
function tokenize(str: string): Tokens {
    const tokens = new Tokens(str);
    const len = str.length;
    let gap = 0;
    let i = 0;

    const push = (kind: number, end: number) => {
        tokens.push(kind, i, end, gap);
        gap = 0;
        i = end;
    };

    while (i < len) {
        const code = str.charCodeAt(i);
        if (code === 0x20 || code === 0x09) {
            gap |= GAP_WSP;
            i++;
        } else if (code === 0x0d || code === 0x0a) {
            const fold = foldLength(str, i);
            gap |= fold ? GAP_WSP : GAP_WSP | GAP_HARD;
            i += fold || 1;
        } else if (code < 0x20 || code === 0x7f) {
            gap |= GAP_HARD;
            i++;
        } else if (code === 0x28) {
            const end = skipDelimited(str, i);
            if (end < 0) {
                push(BAD, len);
            } else {
                tokens.comments.push(tokens.count, i, end);
                gap |= hasHardBreak(str, i, end) ? GAP_COMMENT | GAP_HARD : GAP_COMMENT;
                i = end;
            }
        } else if (code === 0x22) {
            const end = skipDelimited(str, i);
            push(end < 0 ? BAD : QUOTED, end < 0 ? len : end);
        } else if (code === 0x5b && tokens.count && tokens.kind(tokens.count - 1) === AT) {
            const end = skipLiteral(str, i);
            push(end < 0 ? code : LITERAL, end < 0 ? i + 1 : end);
        } else if (SPECIALS.includes(str[i])) {
            push(code, i + 1);
        } else {
            const odd = code >= 0x80 && ODD_CHAR.test(str[i]);
            let end = i + 1;
            while (end < len) {
                const next = str.charCodeAt(end);
                if (next <= 0x20 || next === 0x7f || SPECIALS.includes(str[end]) || (next >= 0x80 && ODD_CHAR.test(str[end])) !== odd) {
                    break;
                }
                end++;
            }
            push(odd ? ODD : ATOM, end);
        }
    }
    return tokens;
}

/** Value of a quoted string or a comment: the delimiters, escapes and control characters are no part of it */
function unquote(text: string): string {
    return text
        .slice(1, -1)
        .replace(/\\([\s\S])/g, '$1')
        .replace(/\r?\n(?=[ \t])/g, '')
        .replace(/[\r\n]+/g, ' ')
        .replace(/[\x00-\x08\x0b-\x1f\x7f]+/g, '');
}

function collapse(text: string): string {
    return text
        .replace(/[\x00-\x08\x0e-\x1f\x7f]+/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/** A local part or a domain found at a token */
interface Part {
    /** Index of the token just past it */
    next: number;
    text: string;
    /** The gaps inside and right behind it */
    gaps: number;
    /** Holds a mistake that was read over */
    tolerated: boolean;
}

/** An addr-spec found at a token */
interface Spec {
    /** Index of the token just past the addr-spec */
    next: number;
    local: string;
    domain: string;
    /** Written without whitespace or comments inside */
    compact: boolean;
    /** Holds a mistake that was read over */
    tolerated: boolean;
}

/** What the brackets of an entry hold, or all of an entry without them */
interface Content {
    address: string;
    /** Range of the words in front of the address, empty when there are none */
    leadFrom: number;
    leadTo: number;
}

/** Token indexes of an angle-addr inside an entry */
interface Brackets {
    /** End of the display name, the first of the '<' */
    nameTo: number;
    /** What the brackets hold, a route left out */
    start: number;
    close: number;
    /** Just past the closing brackets */
    next: number;
}

/**
 * Whether an address reads differently once compatibility mapping is applied to it, which is
 * what happens to a domain on its way to DNS (UTS #46): U+FF20 becomes an '@', and U+3002 a
 * dot, while U+00AD is dropped, and both may leave an empty label behind.
 *
 * Mapped one character at a time: normalize() sorts a run of combining marks in quadratic time,
 * so a single long address could block the process. A delimiter or a dot always comes from one
 * character. A mark behind it can only hide it, U+FF1C U+0338 composes to U+226E.
 */
function changesWhenMapped(spec: Pick<Spec, 'local' | 'domain'>): boolean {
    if (!/[^\x00-\x7f]/.test(spec.local + spec.domain)) {
        return false;
    }
    const map = (text: string) => text.replace(/[^\x00-\x7f]/gu, char => char.normalize('NFKC'));
    const delimiters = map((spec.local + spec.domain).replace(/[\x00-\x7f]+/g, ''));
    const domain = map(spec.domain)
        .replace(/\p{Default_Ignorable_Code_Point}+/gu, '')
        .replace(/\u3002/g, '.');
    return /[\s"(),:;<>@[\\\]]/.test(delimiters) || /^\.|\.\.|\.$/.test(domain);
}

class Parser {
    tokens: Tokens;
    /** Cursor of comments() */
    commentAt = 0;

    constructor(str: string) {
        this.tokens = tokenize(str);
    }

    /** Gap in front of a token of a range, there is none past the end of it */
    gapWithin(i: number, to: number): number {
        return i < to ? this.tokens.gap(i) : 0;
    }

    /** local-part = word *("." word), up to and with the '@'. Doubled and trailing dots are read over when all words are atoms */
    localPart(i: number, to: number): Part | null {
        const t = this.tokens;
        const words: string[] = [];
        let gaps = 0;
        let quoted = false;
        let doubledDots = false;

        for (;;) {
            const kind = i < to ? t.kind(i) : 0;
            if (kind === ATOM || kind === QUOTED) {
                if (kind === QUOTED && hasHardBreak(t.str, t.start(i), t.end(i))) {
                    return null;
                }
                quoted = quoted || kind === QUOTED;
                words.push(kind === QUOTED ? unquote(t.text(i)) : t.text(i));
                gaps |= this.gapWithin(++i, to);
            } else if (words.length && (kind === DOT || kind === AT)) {
                words.push('');
                doubledDots = true;
            } else {
                return null;
            }

            const separator = i < to ? t.kind(i) : 0;
            if ((separator !== DOT && separator !== AT) || (doubledDots && quoted)) {
                return null;
            }
            gaps |= this.gapWithin(++i, to);
            if (separator === AT) {
                const local = words.join('.');
                return { next: i, text: doubledDots || isDotAtom(local) ? local : quoteString(local), gaps, tolerated: doubledDots };
            }
        }
    }

    /** domain = domain-literal / atom *("." atom). A dot at the very end of the range is read over */
    domain(i: number, to: number): Part | null {
        const t = this.tokens;
        if (i < to && t.kind(i) === LITERAL) {
            return { next: i + 1, text: t.text(i).replace(/[ \t]+/g, ''), gaps: 0, tolerated: false };
        }

        let text = '';
        let gaps = 0;
        while (i < to && t.kind(i) === ATOM) {
            text += t.text(i++);
            if (i >= to || t.kind(i) !== DOT) {
                return { next: i, text, gaps, tolerated: false };
            }
            gaps |= t.gap(i);
            if (i + 1 === to && !t.gap(i)) {
                return { next: to, text, gaps, tolerated: true };
            }
            text += '.';
            gaps |= this.gapWithin(++i, to);
        }
        return null;
    }

    /**
     * addr-spec = local-part "@" domain (RFC 5322 3.4.1), obs-local-part and obs-domain included.
     * The one definition of an address: every form goes through here. null when it does not match.
     */
    addrSpec(from: number, to: number): Spec | null {
        const local = this.localPart(from, to);
        const domain = local && this.domain(local.next, to);
        if (!local || !domain) {
            return null;
        }
        const gaps = local.gaps | domain.gaps;
        const tolerated = local.tolerated || domain.tolerated;
        // a mistake is read over only when the rest is strict
        if (gaps & GAP_HARD || (tolerated && (gaps || local.text.startsWith('"')))) {
            return null;
        }
        return { next: domain.next, local: local.text, domain: domain.text, compact: !gaps, tolerated };
    }

    /** Narrows a range to what is left once the invisible characters at its edges are taken off */
    trim(from: number, to: number): [number, number] {
        const t = this.tokens;
        while (from < to && t.kind(from) === ODD) {
            from++;
        }
        while (to > from && t.kind(to - 1) === ODD) {
            to--;
        }
        return [from, to];
    }

    /** The addr-spec that takes up all of a range, null when there is none */
    whole(from: number, to: number): Spec | null {
        const spec = this.addrSpec(from, to);
        return spec && spec.next === to && !changesWhenMapped(spec) ? spec : null;
    }

    /**
     * Start of the last '@' of a range together with what is written up against the front of it,
     * -1 unless whitespace parts it from a word in front
     */
    lastWordWithAt(from: number, to: number): number {
        const t = this.tokens;
        let start = to - 1;
        while (start >= from && t.kind(start) !== AT) {
            start--;
        }
        while (start > from && !t.gap(start) && [ATOM, QUOTED, DOT].includes(t.kind(start - 1))) {
            start--;
        }
        const parted = start > from && t.gap(start) & GAP_WSP && !(t.gap(start) & GAP_HARD);
        return parted && [ATOM, QUOTED, LITERAL].includes(t.kind(start - 1)) ? start : -1;
    }

    /**
     * Reads a range that has to be an address as a whole, loose words in front of it aside
     *
     * @return The address with the range of the words in front of it, null when there is none
     */
    content(first: number, end: number): Content | null {
        const [from, to] = this.trim(first, end);
        const spec = this.whole(from, to);
        if (spec) {
            return { address: `${spec.local}@${spec.domain}`, leadFrom: from, leadTo: from };
        }

        const start = this.lastWordWithAt(from, to);
        const last = start > from ? this.whole(start, to) : null;
        if (!last || !last.compact || last.tolerated) {
            return null;
        }
        const address = `${last.local}@${last.domain}`;
        if (!this.namesDomain(from, start)) {
            return { address, leadFrom: from, leadTo: start };
        }
        // the same mailbox written again is no name
        return this.onlyRepeats(from, start, last) ? { address, leadFrom: start, leadTo: start } : null;
    }

    /** Whether unquoted text holds an '@' with something behind it a reader could take for a domain */
    namesDomain(from: number, to: number): boolean {
        const t = this.tokens;
        for (let i = from; i < to; i++) {
            if (t.kind(i) === AT && i + 1 < to) {
                return true;
            }
        }
        return false;
    }

    /** Whether a range holds nothing but '>' */
    onlyClosers(from: number, to: number): boolean {
        while (from < to && this.tokens.kind(from) === GT) {
            from++;
        }
        return from === to;
    }

    /** Whether a range only spells an address again, any number of times */
    onlyRepeats(from: number, to: number, spec: Spec): boolean {
        while (from < to) {
            const again = this.addrSpec(from, to);
            if (!again || !again.compact || again.local !== spec.local || again.domain !== spec.domain) {
                return false;
            }
            from = again.next;
        }
        return true;
    }

    /** obs-route = *(CFWS / ",") "@" domain *("," [CFWS] ["@" domain]) ":" (RFC 5322 4.4). Offset past the ':', or i when there is none */
    route(i: number): number {
        const t = this.tokens;
        let at = i;
        let seen = false;
        for (;;) {
            if (t.kind(at) === COMMA) {
                at++;
            } else if (t.kind(at) === AT) {
                seen = true;
                at++;
                if (t.kind(at) === LITERAL) {
                    at++;
                } else {
                    while (t.kind(at) === ATOM) {
                        at++;
                        if (t.kind(at) !== DOT) {
                            break;
                        }
                        at++;
                    }
                }
            } else {
                return seen && t.kind(at) === COLON ? at + 1 : i;
            }
        }
    }

    /** Display text of a range: words as they stand, quotes and comments taken out */
    name(from: number, to: number, brackets = true): string {
        const t = this.tokens;
        const parts: string[] = [];
        for (let i = from; i < to; i++) {
            if (i > from && t.gap(i) & (GAP_WSP | GAP_COMMENT)) {
                parts.push(' ');
            }
            if (brackets || (t.kind(i) !== LT && t.kind(i) !== GT)) {
                // whitespace inside a quoted string is content (RFC 5322 3.2.4), outside of one any run of it is a single space
                parts.push(t.kind(i) === QUOTED ? unquote(t.text(i)) : t.text(i).replace(/\s+/g, ' '));
            }
        }
        return parts.join('').trim();
    }

    /** Comments of the entry that ends at token `to`. The cursor only moves forward */
    comments(to: number): string {
        const list = this.tokens.comments;
        const found: string[] = [];
        while (this.commentAt < list.length && list[this.commentAt] <= to) {
            found.push(collapse(unquote(this.tokens.str.slice(list[this.commentAt + 1], list[this.commentAt + 2]))));
            this.commentAt += 3;
        }
        return found.filter(text => text).join(' ');
    }

    /** The field as written between two separators */
    source(from: number, to: number): string {
        const t = this.tokens;
        return t.str.slice(from ? t.end(from - 1) : 0, to < t.count ? t.start(to) : t.str.length);
    }

    /** An entry that names no mailbox, its text is kept as the name */
    refuse(from: number, to: number, comment: string): MailboxAddress {
        const raw = this.source(from, to);
        if (from < to && raw.includes('@')) {
            return { address: '', name: collapse(raw) };
        }
        // plain display text, stray brackets only get in the way
        return { address: '', name: this.name(from, to, false) || comment };
    }

    /** Finds the last '<' of an entry and what belongs to it, null when the entry has no '<' */
    brackets(from: number, to: number): Brackets | null {
        const t = this.tokens;
        let open = to - 1;
        while (open >= from && t.kind(open) !== LT) {
            open--;
        }
        if (open < from) {
            return null;
        }

        let nameTo = open;
        while (nameTo > from && t.kind(nameTo - 1) === LT) {
            nameTo--;
        }
        const start = this.route(open + 1);
        let close = start;
        while (close < to && t.kind(close) !== GT) {
            close++;
        }
        let next = close;
        while (next < to && (t.kind(next) === GT || t.kind(next) === ODD)) {
            next++;
        }
        return { nameTo, start, close, next };
    }

    /** The mailbox of an entry with angle brackets, null when it names none */
    bracketed({ nameTo, start, close, next }: Brackets, from: number, to: number): Content | null {
        // nothing may follow the brackets, and a missing '>' is read over only where nothing can follow
        if (next < to || (close === to && to !== this.tokens.count)) {
            return null;
        }
        const read = this.content(start, close);
        // an address in front of the brackets may only spell the same mailbox once more
        if (!read || !this.namesDomain(from, nameTo)) {
            return read;
        }
        const named = this.content(from, nameTo)?.address;
        // some clients put single quotes around it, which are atext and end up in the address
        return named === read.address || named === `'${read.address}'` ? read : null;
    }

    entry(from: number, to: number, comment: string): MailboxAddress {
        if (from < to && this.tokens.kind(to - 1) === BAD) {
            return this.refuse(from, to, comment);
        }
        const brackets = this.brackets(from, to);
        const read = brackets ? this.bracketed(brackets, from, to) : this.content(from, to);
        if (!read) {
            return this.refuse(from, to, comment);
        }
        const words = [brackets ? this.name(from, brackets.nameTo) : '', this.name(read.leadFrom, read.leadTo)];
        const name = words.filter(text => text).join(' ') || comment;
        return { address: read.address, name: name === read.address ? '' : name };
    }

    /** address-list, obs-addr-list, group, and ';' as a separator outside of groups */
    list(): Address[] {
        const t = this.tokens;
        const result: Address[] = [];
        let group: GroupAddress | null = null;
        let from = 0;
        /** Nothing but words so far, which is what a group name is made of (display-name in RFC 5322 3.4) */
        let phrase = true;
        let afterGroup = false;
        /** Plain name-only entries waiting for the mailbox they are a piece of the name of: Joe Foo, PhD <joe@example.com> */
        let fragments: MailboxAddress[] = [];

        for (let i = 0; i <= t.count; i++) {
            const kind = t.kind(i);
            if (i < t.count) {
                if (kind === LT) {
                    phrase = false;
                    i = this.route(i + 1) - 1;
                    continue;
                } else if (kind !== COMMA && kind !== SEMICOLON && (kind !== COLON || !phrase)) {
                    phrase = phrase && kind !== AT;
                    continue;
                }
            }

            const comment = this.comments(i);
            const target: Address[] = group ? group.group : result;
            if (kind === COLON) {
                fragments = [];
                if (!group) {
                    group = { name: this.name(from, i) || comment, group: [] };
                    result.push(group);
                }
                afterGroup = false;
            } else if (i > from && result.length && this.onlyClosers(from, i)) {
                // what is left of '<Undisclosed-Recipient:;>' behind its ';'
                fragments = [];
            } else if (i > from || (comment && !afterGroup)) {
                const entry = this.entry(from, i, comment);
                if (entry.address && entry.name && fragments.length && t.kind(from) !== LT) {
                    entry.name = fragments
                        .map(fragment => fragment.name)
                        .concat(entry.name)
                        .join(', ');
                    target.length -= fragments.length;
                }
                // only plain words can be a piece of a name, an entry that was refused can not
                if (entry.address || !entry.name || this.source(from, i).includes('@')) {
                    fragments = [];
                } else {
                    fragments.push(entry);
                }
                target.push(entry);
                afterGroup = false;
            }

            if (kind === SEMICOLON && group) {
                group = null;
                fragments = [];
                afterGroup = true;
            }
            from = i + 1;
            phrase = true;
        }
        return result;
    }
}

/**
 * Parses an address field
 *
 * @param str Address field
 * @return Mailboxes and groups in the order they are listed
 */
export function parseAddressList(str: string): Address[] {
    return new Parser(str).list();
}

// Nearly every address there is. The grammar reads it the same way, only slower
const SIMPLE_ADDRESS = /^([A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+(?:\.[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+)*)@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)$/;

/** An address split at its '@'. Joined again it can be written into a header or an SMTP command */
export interface AddressSpec {
    /** A dot-atom or a quoted-string */
    local: string;
    /** null for a bare local username, such as 'root' */
    domain: string | null;
}

/**
 * Reads a value that is an address and nothing else, the way an entry of a list is read. A
 * pair of angle brackets around it is allowed, a name is not.
 *
 * A quoted local part that holds an angle bracket is valid, and refused all the same: the
 * bracket would end the path of an SMTP command.
 *
 * @param str Address
 * @return The parts of the address, null when the value is no address
 */
export function parseAddress(str: string): AddressSpec | null {
    const simple = SIMPLE_ADDRESS.exec(str);
    if (simple) {
        return { local: simple[1], domain: simple[2] };
    }

    const parser = new Parser(str);
    const t = parser.tokens;
    const bracketed = t.count > 2 && t.kind(0) === LT && t.kind(t.count - 1) === GT;
    const [from, to] = parser.trim(bracketed ? 1 : 0, bracketed ? t.count - 1 : t.count);
    const spec = parser.whole(from, to);
    if (spec) {
        // doubled and trailing dots were read over, but are valid in a quoted-string only
        const local = spec.local.startsWith('"') || isDotAtom(spec.local) ? spec.local : quoteString(spec.local);
        return /[<>]/.test(local) ? null : { local, domain: spec.domain };
    }
    const bare = from < to ? str.slice(t.start(from), t.end(to - 1)) : '';
    return isDotAtom(bare) && !changesWhenMapped({ local: bare, domain: '' }) ? { local: bare, domain: null } : null;
}
