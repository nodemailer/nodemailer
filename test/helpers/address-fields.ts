// Generators of address fields and the checks built on them, shared by the addressparser tests and
// scripts/fuzz-addressparser.js. Seeded, so a failure can be repeated

import type { Address } from '../../src/addressparser/index.js';
import { seededRandom } from './chunking.js';

type Parse = (input: string) => Address[];

/** Random numbers from 0 up to 1 */
export function random(seed: number): () => number {
    const next = seededRandom(seed);
    return () => next(2 ** 30) / 2 ** 30;
}

interface Written {
    text: string;
    value: string;
}

/**
 * Generates an address field from the grammar of RFC 5322 together with the mailboxes it names,
 * so that the expected result does not come from a parser
 *
 * @param next Random number source
 * @param obsolete Use the obsolete forms of section 4.4 as well
 * @return The field, and [local part value, domain] of every mailbox as JSON
 */
export function generateField(next: () => number, obsolete: boolean): { text: string; mailboxes: string[] } {
    const pick = <T>(list: T[]): T => list[Math.floor(next() * list.length)];
    const chance = (probability: number): boolean => next() < probability;
    const repeat = (min: number, max: number, make: () => string): string => Array.from({ length: min + Math.floor(next() * (max - min + 1)) }, make).join('');
    /** Joins with a separator made for every gap */
    const join = (parts: string[], separator: () => string): string => parts.reduce((text, part) => text + separator() + part);

    const wsp = () => pick([' ', ' ', '\t', '  ']);
    const fws = () => (chance(0.25) ? (chance(0.5) ? wsp() : '') + '\r\n' + wsp() : wsp()) + (obsolete && chance(0.1) ? '\r\n ' : '');
    const quotedPair = () => '\\' + pick(['"', '\\', '(', ')', '@', 'a', ' ', '<']);
    const ctext = () => pick(['a', 'x@evil.test', '<', '>', ',', ';', ':', '"', '@company.test', '[', '\u00e9']);
    const comment = (depth = 0): string => {
        const content = () => (chance(0.3) ? fws() : '') + pick([ctext, quotedPair, () => (depth < 2 ? comment(depth + 1) : 'n')])();
        return '(' + repeat(0, 3, content) + (chance(0.2) ? fws() : '') + ')';
    };
    const cfws = () => (chance(0.5) ? fws() : (chance(0.5) ? fws() : '') + comment() + (chance(0.3) ? comment() : '') + (chance(0.5) ? fws() : ''));
    const optional = (probability: number) => (chance(probability) ? cfws() : '');
    const dot = () => (obsolete ? optional(0.15) + '.' + optional(0.15) : '.');

    const atom = () => repeat(1, 4, () => pick([...'abcXYZ019-+=_!', "'", '\u00e9', '\u6f22']));
    const quoted = (): Written => {
        let text = '';
        let value = '';
        for (let left = Math.floor(next() * 5); left > 0; left--) {
            const part = pick([
                () => [' ', ' '],
                () => ['\r\n ', ' '],
                () => {
                    const pair = quotedPair();
                    return [pair, pair[1]];
                },
                () => Array(2).fill(pick(['a', 'b', '@', '.', ',', ';', ':', '<', '>', '(', ')', '[', ']', 'x@evil.test', '\u00e9']))
            ])();
            text += part[0];
            value += part[1];
        }
        return { text: `"${text}"`, value };
    };
    const domain = (): Written => {
        if (chance(0.12)) {
            const literal = pick(['1.2.3.4', 'IPv6:2001:db8::1', 'IPv6:::1']);
            const pad = () => (chance(0.1) ? ' ' : '');
            return { text: `${optional(0.1)}[${pad()}${literal}${pad()}]`, value: `[${literal}]` };
        }
        const labels = Array.from({ length: 1 + Math.floor(next() * 3) }, () => repeat(1, 4, () => pick([...'abcxyz019', '\u00e9'])));
        return { text: optional(0.1) + join(labels, dot), value: labels.join('.') };
    };
    const addrSpec = (): Written => {
        let words = Array.from({ length: 1 + Math.floor(next() * 3) }, (): Written => {
            const text = atom();
            return chance(0.2) ? quoted() : { text, value: text };
        });
        if (!obsolete && words.some(word => word.text.startsWith('"'))) {
            words = [quoted()];
        }
        const local = join(
            words.map(word => word.text),
            dot
        );
        const host = domain();
        return {
            text: optional(0.15) + local + optional(0.08) + '@' + host.text + optional(0.15),
            value: JSON.stringify([words.map(word => word.value).join('.'), host.value])
        };
    };
    const word = () => (chance(0.3) ? quoted().text : atom());
    const phrase = () => {
        let text = optional(0.2) + word();
        for (let left = Math.floor(next() * 3); left > 0; left--) {
            text += (obsolete && chance(0.3) ? '.' : '') + cfws() + word();
        }
        return text + optional(0.2);
    };

    const mailboxes: string[] = [];
    const mailbox = (): string => {
        const address = addrSpec();
        mailboxes.push(address.value);
        if (chance(0.4)) {
            return address.text;
        }
        const route = obsolete && chance(0.15) ? `${chance(0.1) ? ',' : ''}@${domain().text}${chance(0.4) ? `,${optional(0.2)}@${domain().text}` : ''}:` : '';
        return `${chance(0.7) ? phrase() : optional(0.2)}<${route}${address.text}>${optional(0.2)}`;
    };
    const list = (make: () => string): string => {
        const separator = () => (obsolete && chance(0.1) ? `,${optional(0.2)},` : ',');
        return (obsolete && chance(0.1) ? `${optional(0.2)},` : '') + join(Array.from({ length: 1 + Math.floor(next() * 3) }, make), separator);
    };
    const group = () => `${phrase()}:${chance(0.2) ? optional(0.2) : list(mailbox)};${optional(0.2)}`;

    return { text: list(() => (chance(0.12) ? group() : mailbox())), mailboxes };
}

const APPROVED = 'company.test';

// prettier-ignore
const FRAGMENTS = [
    'a@evil.test', 'a@evil.test', '@company.test', '@company.test', 'b@company.test', 'company.test', '.company.test', 'evil.test',
    'a', 'Name', '@', '.', '(', ')', '(x)', '()', '<', '>', '<>', '"', '""', '"x"', '\\', '[', ']', '[1.2.3.4]', ':', ' ', ' ', '\t',
    '\r\n ', '\n', '\r', '\0', '\v', '\u00a0', '\u3000', '\u200b', '\u202e', '\uff20', '\u3002',
    "'", "'a@evil.test'", "'b@company.test'", '<a@evil.test>', '<b@company.test>'
];

/** A single entry put together from the pieces the reported bypasses were made of, often ending in the approved domain */
export function attackString(next: () => number): string {
    let text = '';
    for (let left = 1 + Math.floor(next() * 8); left > 0; left--) {
        text += FRAGMENTS[Math.floor(next() * FRAGMENTS.length)];
    }
    if (next() < 0.5) {
        return `${text}@${APPROVED}`;
    }
    return next() < 0.3 ? `a@evil.test${text}` : text;
}

/** Ways an application checks that an address is in the approved domain. Each tells whether it lets a mailbox of another domain through */
const readers: { [name: string]: (input: string, domain: string) => boolean } = {
    'a check of the end of the string': (input, domain) => input.trim().endsWith(APPROVED) && !domain.endsWith(APPROVED),
    "a check of the end with the '@'": (input, domain) => input.trim().endsWith(`@${APPROVED}`) && domain !== APPROVED,
    "a check of the text after the last '@'": (input, domain) => input.trim().split('@').pop() === APPROVED && domain !== APPROVED,
    // a quoted name or a comment in front of an address may hold anything, so with one of these the
    // text after the first '@' says nothing about the address, however it is parsed
    "a check of the text after the first '@'": (input, domain) => !/["(]/.test(input) && input.trim().split('@')[1] === APPROVED && domain !== APPROVED
};

/** Every address of a parsed field, group members included */
export function addressesOf(list: Address[]): string[] {
    return list.flatMap(entry => (entry.group ? addressesOf(entry.group) : entry.address ? [entry.address] : []));
}

/** Local part value and domain, so that two spellings of one mailbox compare equal. null when it is no address */
function mailboxOf(address: string): [string, string] | null {
    const parsed = /^("(?:[^"\\]|\\.)*"|[^\s"(),:;<>@[\\\]]+)@(\[[A-Za-z0-9.:-]+\]|[^\s"(),:;<>@[\\\]]+)$/s.exec(address);
    if (!parsed) {
        return null;
    }
    return [parsed[1].startsWith('"') ? parsed[1].slice(1, -1).replace(/\\(.)/gs, '$1') : parsed[1], parsed[2]];
}

/**
 * Checks that every generated field names exactly the mailboxes it was generated from
 *
 * @return A line for every field that does not, at most 20
 */
export function checkGrammar(parse: Parse, count: number, seed: number): string[] {
    const failures: string[] = [];
    for (const obsolete of [false, true]) {
        const next = random(seed);
        for (let i = 0; i < count && failures.length < 20; i++) {
            const { text, mailboxes } = generateField(next, obsolete);
            const read = addressesOf(parse(text)).map(address => JSON.stringify(mailboxOf(address)));
            if (read.join() !== mailboxes.join()) {
                failures.push(`${JSON.stringify(text)} names ${mailboxes}, read as ${read}`);
            }
        }
    }
    return failures;
}

/**
 * Checks that no entry an application would approve for one domain is read as a mailbox at
 * another one, and that an address reads back as itself
 *
 * @return A line for every entry that fails, at most 20
 */
export function checkAttacks(parse: Parse, count: number, seed: number): string[] {
    const failures: string[] = [];
    const next = random(seed);
    let read = 0;
    for (let i = 0; i < count && failures.length < 20; i++) {
        const input = attackString(next);
        for (const address of addressesOf(parse(input))) {
            read++;
            const mailbox = mailboxOf(address);
            const reader = mailbox && Object.keys(readers).find(name => readers[name](input, mailbox[1]));
            if (!mailbox || reader) {
                failures.push(`${JSON.stringify(input)} read as ${address}, ${reader ? `approved by ${reader}` : 'which is no address'}`);
            } else if (addressesOf(parse(address)).join() !== address) {
                failures.push(`${JSON.stringify(input)} read as ${address}, which does not read back`);
            }
        }
    }
    // a parser that refuses everything passes all of the above
    return read < count / 100 ? failures.concat(`only ${read} of ${count} entries were read`) : failures;
}
