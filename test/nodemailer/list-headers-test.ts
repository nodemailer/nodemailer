import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import nodemailer from '../../src/nodemailer.js';
import type { SendMailOptions } from '../../src/nodemailer.js';

// Regression tests for GHSA-268h-hp4c-crq3: CRLF in a `list.*.comment` field
// must not be emitted as a real header boundary in the generated message.
describe('List-* header comment CRLF injection', () => {
    const send = (data: SendMailOptions) => {
        const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
        return new Promise<string>((resolve, reject) => {
            transport.sendMail(data, (err, info) => (err ? reject(err) : resolve((info.message as Buffer).toString('utf8'))));
        });
    };

    const listKeys = ['help', 'unsubscribe', 'subscribe', 'post', 'owner', 'archive', 'id'];

    listKeys.forEach(key => {
        it('should not allow header injection via list.' + key + '.comment', async () => {
            const raw = await send({
                from: 'sender@example.test',
                to: 'recipient@example.test',
                subject: 'list ' + key,
                list: {
                    [key]: {
                        url: key === 'id' ? 'example.test' : 'https://example.test/' + key,
                        comment: 'comment\r\nX-Injected-' + key + ': yes'
                    }
                },
                text: 'body'
            });

            // the injected marker must not appear at the start of its own header line
            assert.ok(!new RegExp('\\r\\nX-Injected-' + key + ': yes').test(raw), 'CRLF injected a standalone header for list.' + key);
            // and the (sanitized) comment text is still carried inside the List-* header
            assert.ok(new RegExp('^List-' + key + ':', 'im').test(raw));
        });
    });

    // Regression tests: the scheme-stripping regex used the invalid quantifier `{,2}`
    // (literal in JavaScript), so List-ID kept the `http://` prefix added by
    // _formatListUrl and violated the RFC 2919 `<domain>` form.
    describe('List-ID formatting', () => {
        it('should format a bare domain as <domain>', async () => {
            const raw = await send({
                from: 'sender@example.test',
                to: 'recipient@example.test',
                subject: 'list id',
                list: { id: 'mylist.example.test' },
                text: 'body'
            });

            const line = raw.split('\r\n').find(l => /^List-ID:/i.test(l));
            assert.ok(line);
            assert.ok(line.includes('<mylist.example.test>'), 'expected bare domain form, got: ' + line);
            assert.ok(!line.includes('http://'), 'scheme prefix must be stripped: ' + line);
        });

        it('should strip the scheme from an url form and keep the comment', async () => {
            const raw = await send({
                from: 'sender@example.test',
                to: 'recipient@example.test',
                subject: 'list id',
                list: { id: { url: 'https://mylist.example.test', comment: 'My List' } },
                text: 'body'
            });

            const line = raw.split('\r\n').find(l => /^List-ID:/i.test(l));
            assert.ok(line);
            assert.ok(line.includes('"My List" <mylist.example.test>'), 'expected comment + bare domain, got: ' + line);
        });
    });

    // A comment is inserted into a quoted-string (List-ID) or an RFC 5322 comment
    // (every other List-* header), so the specials of the surrounding construct have
    // to be emitted as quoted-pairs. Stripping CR/LF alone is not enough: without the
    // escaping the comment ends early, never ends, or is read back as different text.
    describe('List-* header comment escaping', () => {
        const listIdValue = async (comment: string) => {
            const raw = await send({
                from: 'sender@example.test',
                to: 'recipient@example.test',
                subject: 'list id',
                list: { id: { url: 'mylist.example.test', comment } },
                text: 'body'
            });

            const line = raw.split('\r\n').find(l => /^List-ID:/i.test(l));
            assert.ok(line, 'no List-ID header');
            return line;
        };

        it('should escape a quote in a List-ID comment', async () => {
            // an unescaped quote ends the quoted-string early, so everything after it,
            // including the <domain>, is no longer where the grammar expects it
            assert.strictEqual(await listIdValue('a"b'), 'List-ID: "a\\"b" <mylist.example.test>');
        });

        it('should escape a trailing backslash in a List-ID comment', async () => {
            // a raw trailing backslash escapes the closing quote, so the quoted-string
            // runs on and swallows the <domain> that identifies the list
            assert.strictEqual(await listIdValue('x\\'), 'List-ID: "x\\\\" <mylist.example.test>');
        });

        it('should escape a backslash inside a List-ID comment', async () => {
            // an unescaped backslash is a quoted-pair, so the receiver reads back "ab"
            assert.strictEqual(await listIdValue('a\\b'), 'List-ID: "a\\\\b" <mylist.example.test>');
        });

        const listUrlValue = async (comment: string) => {
            const raw = await send({
                from: 'sender@example.test',
                to: 'recipient@example.test',
                subject: 'list unsubscribe',
                list: { unsubscribe: { url: 'https://example.test/u', comment } },
                text: 'body'
            });

            const line = raw.split('\r\n').find(l => /^List-Unsubscribe:/i.test(l));
            assert.ok(line, 'no List-Unsubscribe header');
            return line;
        };

        it('should escape a closing parenthesis in a List-* comment', async () => {
            // an unescaped ")" closes the comment early and leaves the remainder as junk
            assert.strictEqual(await listUrlValue('a)b'), 'List-Unsubscribe: <https://example.test/u> (a\\)b)');
        });

        it('should escape an opening parenthesis in a List-* comment', async () => {
            // comments nest, so an unpaired "(" opens one that is never closed
            assert.strictEqual(await listUrlValue('a(b'), 'List-Unsubscribe: <https://example.test/u> (a\\(b)');
        });

        it('should escape a trailing backslash in a List-* comment', async () => {
            assert.strictEqual(await listUrlValue('x\\'), 'List-Unsubscribe: <https://example.test/u> (x\\\\)');
        });

        it('should not let a comment swallow a following url in the same header', async () => {
            const raw = await send({
                from: 'sender@example.test',
                to: 'recipient@example.test',
                subject: 'list unsubscribe',
                // both entries share one header, joined with ", "
                list: { unsubscribe: [[{ url: 'https://example.test/u', comment: 'x\\' }, { url: 'mailto:u@example.test' }]] },
                text: 'body'
            });

            const line = raw.split('\r\n').find(l => /^List-Unsubscribe:/i.test(l));
            // the trailing backslash used to escape the ")", leaving an unterminated
            // comment that consumed the mailto: entry
            assert.strictEqual(line, 'List-Unsubscribe: <https://example.test/u> (x\\\\), <mailto:u@example.test>');
        });

        it('should not escape anything in a non-plaintext comment', async () => {
            // a non-ascii comment becomes an encoded word, which has no specials to escape
            const raw = await send({
                from: 'sender@example.test',
                to: 'recipient@example.test',
                subject: 'list unsubscribe',
                list: { unsubscribe: { url: 'https://example.test/u', comment: 'ünsubscribe' } },
                text: 'body'
            });

            const line = raw.split('\r\n').find(l => /^List-Unsubscribe:/i.test(l));
            assert.strictEqual(line, 'List-Unsubscribe: <https://example.test/u> (=?UTF-8?Q?=C3=BCnsubscribe?=)');
        });

        it('should encode a DEL in a List-* comment', async () => {
            // DEL is neither qtext nor ctext, so escaping can not save it and it has to
            // become an encoded word the same way a non-ascii comment does
            assert.strictEqual(await listIdValue('a\x7fb'), 'List-ID: =?UTF-8?Q?a=7Fb?= <mylist.example.test>');
            assert.strictEqual(await listUrlValue('a\x7fb'), 'List-Unsubscribe: <https://example.test/u> (=?UTF-8?Q?a=7Fb?=)');
        });

        it('should strip control chars from a List-* url', async () => {
            // the angle brackets around a url are not a quoting construct and a url has no
            // way to carry these, so anything left here would land in the header raw
            const raw = await send({
                from: 'sender@example.test',
                to: 'recipient@example.test',
                subject: 'list unsubscribe',
                list: { unsubscribe: { url: 'https://example.test/u\x01n\x7fsub' } },
                text: 'body'
            });

            const line = raw.split('\r\n').find(l => /^List-Unsubscribe:/i.test(l));
            assert.strictEqual(line, 'List-Unsubscribe: <https://example.test/unsub>');
        });
    });

    it('should keep a benign comment intact in the List-* header', async () => {
        const raw = await send({
            from: 'sender@example.test',
            to: 'recipient@example.test',
            subject: 'benign',
            list: { unsubscribe: { url: 'https://example.test/u', comment: 'Unsubscribe here' } },
            text: 'body'
        });

        const line = raw.split('\r\n').find(l => /^List-Unsubscribe:/.test(l));
        assert.ok(line);
        assert.ok(line.includes('(Unsubscribe here)'));
    });
});

describe('List-* header values', () => {
    const U = 'https://example.com/u';

    // Returns the unfolded List-* header lines of the message
    const headersOf = async (list: SendMailOptions['list'], data?: SendMailOptions) => {
        const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
        const info = await transport.sendMail({ from: 'sender@example.com', to: 'recipient@example.com', text: 'body', list, ...data });
        const head = (info.message as Buffer).toString('utf8').split('\r\n\r\n')[0];
        return head
            .replace(/\r\n(?=[ \t])/g, '')
            .split('\r\n')
            .filter(line => /^List-/i.test(line));
    };

    const cases: { [name: string]: [SendMailOptions['list'], string[]] } = {
        // one header per field
        'join a flat array': [{ unsubscribe: [U, 'u@example.com'] }, [`List-Unsubscribe: <${U}>, <mailto:u@example.com>`]],
        'join a nested array': [{ unsubscribe: [[U, 'u@example.com']] }, [`List-Unsubscribe: <${U}>, <mailto:u@example.com>`]],
        'join a mixed array': [{ help: [[U, 'a@example.com'], 'b@example.com'] }, [`List-Help: <${U}>, <mailto:a@example.com>, <mailto:b@example.com>`]],
        'skip empty entries': [{ help: ['', [{ url: '' }, U], ' '] }, [`List-Help: <${U}>`]],
        'send nothing for empty values': [{ help: '', owner: [], archive: [['']], id: { url: ' ' }, post: undefined, unsubscribePost: false }, []],
        'use the first of several ids': [{ id: ['', 'a.example.com', 'b.example.com'] }, ['List-ID: <a.example.com>']],
        'use the first of several nested ids': [{ id: [['a.example.com', 'b.example.com']] }, ['List-ID: <a.example.com>']],

        // urls
        'wrap urls and addresses in angle brackets': [
            { help: [' <https://example.com/u> ', 'mailto:u@example.com', 'ftp://example.com/x', 'u@example.com', 'example.com/u'] },
            ['List-Help: <https://example.com/u>, <mailto:u@example.com>, <ftp://example.com/x>, <mailto:u@example.com>, <http://example.com/u>']
        ],
        'keep an uppercase scheme': [{ help: 'MAILTO:u@example.com' }, ['List-Help: <MAILTO:u@example.com>']],
        'keep other schemes': [{ help: ['tel:+123', 'sms:+123', 'gopher://example.com/'] }, ['List-Help: <tel:+123>, <sms:+123>, <gopher://example.com/>']],
        'not take a host with a port for a scheme': [{ help: 'localhost:3000/u' }, ['List-Help: <http://localhost:3000/u>']],
        'not take a script for an url': [{ help: 'javascript:alert(1)' }, ['List-Help: <http://javascript:alert(1)>']],
        'encode spaces': [{ help: ' u@example.com?subject=stop please ' }, ['List-Help: <mailto:u@example.com?subject=stop%20please>']],
        'encode a non-ascii url': [
            { help: 'https://us\u00e4r@j\u00f5geva.ee:8080/\u00f5?a=\u00e4' },
            ['List-Help: <https://us%C3%A4r@xn--jgeva-dua.ee:8080/%C3%B5?a=%C3%A4>']
        ],
        'encode a non-ascii address': [{ help: '\u00f5@j\u00f5geva.ee?subject=\u00f5' }, ['List-Help: <mailto:%C3%B5@xn--jgeva-dua.ee?subject=%C3%B5>']],
        'not turn a fullwidth @ into another host': [
            { help: 'https://good.example\uff20evil.example/' },
            ['List-Help: <https://good.example%EF%BC%A0evil.example/>']
        ],
        'encode an unpaired surrogate': [{ help: 'https://example.com/\ud800' }, ['List-Help: <https://example.com/%EF%BF%BD>']],
        'accept URL objects': [
            { help: new URL(U), owner: { url: new URL(U), comment: 'x' }, id: new URL('https://l.example.com') },
            [`List-Help: <${U}>`, `List-Owner: <${U}> (x)`, 'List-ID: <l.example.com>']
        ],
        'split a value written as in the header': [{ help: `<${U}> (Web), <mailto:u@example.com>` }, [`List-Help: <${U}> (Web), <mailto:u@example.com>`]],
        'not split a value with something else in it': [{ help: `<${U}>, x` }, [`List-Help: <${U},%20x>`]],
        'drop a line break in an url': [{ help: 'https://example.com/a\r\nX-Injected: 1' }, ['List-Help: <https://example.com/aX-Injected:%201>']],

        'end the domain of an address at a separator': [
            { help: ['mailto:list@example.com;\u00e4@example.com', 'mailto:a@example.com&\u00e4'] },
            ['List-Help: <mailto:list@example.com;%C3%A4@example.com>, <mailto:a@example.com&%C3%A4>']
        ],
        'prefer the url of an entry to its href': [{ help: { href: 'https://a.example/', url: U, comment: 'c' } as any }, [`List-Help: <${U}> (c)`]],
        'split a written value with an escaped comment': [
            { help: `<${U}> (a \\(b\\)), <mailto:u@example.com>` },
            [`List-Help: <${U}> (a \\(b\\)), <mailto:u@example.com>`]
        ],

        // comments
        'pass on a valid encoded-word': [
            { help: { url: U, comment: 'Hi =?utf-8?Q?=C3=95?=' }, id: { url: 'l.example.com', comment: 'Hi, =?utf-8?Q?=C3=95?=' } },
            [`List-Help: <${U}> (Hi =?utf-8?Q?=C3=95?=)`, 'List-ID: "Hi," =?utf-8?Q?=C3=95?= <l.example.com>']
        ],
        'encode an encoded-word that would break the comment': [
            { help: { url: U, comment: '=?utf-8?Q?)?=' } },
            [`List-Help: <${U}> (=?UTF-8?Q?=3D=3Futf-8=3FQ=3F=29=3F=3D?=)`]
        ],

        // List-ID, List-Post and List-Unsubscribe-Post
        'accept an id written as in the header': [{ id: 'My List <l.example.com>' }, ['List-ID: "My List" <l.example.com>']],
        'accept an id with a quoted name': [{ id: '"My \\"x\\"" <l.example.com>' }, ['List-ID: "My \\"x\\"" <l.example.com>']],
        'accept an id with angle brackets in the quoted name': [
            { id: '"Dev <internal> list" <l.example.com>' },
            ['List-ID: "Dev <internal> list" <l.example.com>']
        ],
        'accept an id with an unterminated quote': [{ id: '"Dev <l.example.com>' }, ['List-ID: "\\"Dev" <l.example.com>']],
        'encode the domain of an id with an @': [{ id: 'list@j\u00f5geva.ee' }, ['List-ID: <list@xn--jgeva-dua.ee>']],
        'send NO with a written comment': [{ post: 'NO (not allowed)' }, ['List-Post: NO (not allowed)']],
        'encode a non-ascii id': [{ id: 'l.j\u00f5geva.ee' }, ['List-ID: <l.xn--jgeva-dua.ee>']],
        'send NO for a closed list': [{ post: 'NO' }, ['List-Post: NO']],
        'send NO with a comment': [{ post: { url: 'no', comment: 'closed (sorry)' } }, ['List-Post: NO (closed \\(sorry\\))']],
        'send NO alone': [{ post: ['p@example.com', 'NO'] }, ['List-Post: NO']],
        'use NO for post only': [{ help: 'NO' }, ['List-Help: <http://NO>']],
        'add the one-click header': [
            { unsubscribe: U, unsubscribePost: true },
            [`List-Unsubscribe: <${U}>`, 'List-Unsubscribe-Post: List-Unsubscribe=One-Click']
        ],
        'add the one-click header by its name': [{ 'unsubscribe-post': 'List-Unsubscribe=One-Click' }, ['List-Unsubscribe-Post: List-Unsubscribe=One-Click']]
    };

    Object.keys(cases).forEach(name => {
        it('should ' + name, async () => {
            const [list, expected] = cases[name];
            assert.deepStrictEqual(await headersOf(list), expected);
        });
    });

    it('should replace a custom header of the same name', async () => {
        const headers = { 'list-unsubscribe': ['<https://a.example/>', '<https://b.example/>'], 'List-Help': '<https://c.example/>' };
        assert.deepStrictEqual((await headersOf({ unsubscribe: U, help: '' }, { headers })).sort(), [
            'List-Help: <https://c.example/>',
            `List-Unsubscribe: <${U}>`
        ]);
    });

    it('should split long comments into encoded-words that fit the limits', async () => {
        const comments = ['\u00d5'.repeat(80), 'x'.repeat(1100), 'a' + ' '.repeat(1100) + 'b'];
        await Promise.all(
            comments.map(async comment => {
                const lines = await headersOf({ help: { url: U, comment }, id: { url: 'l.example.com', comment } });
                assert.strictEqual(lines.length, 2);
                lines.forEach(line => {
                    const words = line.match(/[=]\?UTF-8\?Q\?[^?]*\?=/g) || [];
                    assert.ok(words.length > 1 && words.every(word => word.length <= 75), line);
                    const text = words.map(word => word.slice('=?UTF-8?Q?'.length, -'?='.length)).join('');
                    assert.strictEqual(decodeURIComponent(text.replaceAll('_', ' ').replaceAll('=', '%')), comment);
                });
            })
        );
    });
});
