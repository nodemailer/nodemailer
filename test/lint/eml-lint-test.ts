// Lints the messages Nodemailer generates against the RFCs. Every message is checked twice, as
// the output of the stream transport and, signed with DKIM, as the bytes an SMTP server receives

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { lint, resolverFromCache } from '@postalsys/eml-lint';
import { closeRawServer, startRawServerAsync, type RawServer } from '../smtp-connection/raw-smtp-server.js';
import nodemailer, { type SendMailOptions } from '../../src/nodemailer.js';

const DATE = 'Fri, 25 Dec 2026 10:00:00 +0000';
const TEXT = 'Õhtune jäääär 日本語テスト 😀 ';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const ICS = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//x//y//EN', 'METHOD:REQUEST', 'END:VCALENDAR', ''];
const EMBEDDED = [
    'From: a@example.com',
    'Subject: inner',
    'Date: ' + DATE,
    'Message-ID: <inner@example.com>',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    'jõgeva',
    ''
].join('\r\n');

// Findings that are accepted, with the reason
const ENCODED_NAME = { 'encword/in-parameter': 'name= is an encoded word for clients that do not read filename*' };
const UNFOLDABLE = { 'format/line-length-recommended': 'a word can not be folded' };
const UTF8_ADDRESS = { 'header/utf8-needs-smtputf8': 'the address can not be written without UTF-8' };
const TEXT_FILE = { 'charset/text-line-breaks': 'an attachment keeps the bytes of the file' };

interface Case {
    /** Message data, a function when it holds a stream that can be read only once */
    data: SendMailOptions | (() => SendMailOptions);
    /** Every rule that is expected to report something */
    accepted?: Record<string, string>;
    /** The same for the unsigned message only */
    unsigned?: Record<string, string>;
}

const mail = (data: SendMailOptions, accepted?: Record<string, string>): Case => (accepted ? { data, accepted } : { data });
const file = (attachment: object, accepted?: Record<string, string>) => mail({ attachments: [attachment] }, accepted);
const named = (name: string) => mail({ from: { name, address: 'a@example.com' } });

const cases: Record<string, Record<string, Case>> = {
    text: {
        'plain text': mail({}),
        'no content': mail({ text: '' }),
        'html only': mail({ text: '', html: '<p>Hi</p>' }),
        'text and html': mail({ html: '<p>Hi</p>' }),
        'LF line breaks': mail({ text: 'a\nb\n\n.c\n' }),
        'non-ASCII text': mail({ text: TEXT.repeat(20) + '\nnext\n', html: '<p>' + TEXT.repeat(20) + '</p>\n' }),
        'mostly latin text': mail({ text: 'Tere tulemast jõgevale\nhead aega\n' }),
        'base64 text encoding': mail({ subject: TEXT.repeat(5), text: 'jõgeva\nb\n', textEncoding: 'base64' }),
        'long lines': mail({ text: 'word '.repeat(300), html: 'x'.repeat(2000) }),
        'trailing white space': mail({ text: 'a   \nõ\t\n-- \nsig' }),
        'control characters': mail({ text: 'a\x00b\x07c' }),
        'text from a buffer': mail({ text: Buffer.from('jõgeva\nb') }),
        'text from a stream': { data: () => ({ text: Readable.from([Buffer.from('jõgeva\n'), Buffer.from('b\n')]) }) },
        '7bit encoding with 8bit data': mail({ encoding: '7bit', text: 'jõgeva' }),
        '8bit encoding': mail({ encoding: '8bit', text: 'jõgeva' }),
        'quoted-printable encoding': mail({ encoding: 'quoted-printable', text: TEXT.repeat(9) + '  \n.' }),
        'base64 encoding': mail({ encoding: 'base64', text: TEXT.repeat(9) + '\nx\n' })
    },
    headers: {
        'non-ASCII subject': mail({ subject: TEXT.repeat(20) }),
        'long subject': mail({ subject: 'word '.repeat(60) }),
        'subject with a long word': mail({ subject: 'x'.repeat(300) }, UNFOLDABLE),
        'subject over the line length limit': mail({ subject: 'x'.repeat(1100) }),
        'subject of emojis': mail({ subject: '😀'.repeat(60) }),
        'subject with a long run of spaces': mail({ subject: 'a' + ' '.repeat(60) + 'b' }),
        'subject with a longer run of spaces': mail({ subject: 'a' + ' '.repeat(120) + 'b' }, UNFOLDABLE),
        'subject that looks like an encoded word': mail({ subject: 'see =?utf-8?Q?x y?= ok' }),
        'subject that is an encoded word': mail({ subject: '=?UTF-8?Q?J=C3=B5geva?=' }),
        'subject with line breaks': mail({ subject: 'a\r\nX-Injected: b' }),
        'subject with a control character': mail({ subject: 'a\x01b' }),
        'date object': mail({ date: new Date(0) }),
        'date with GMT': mail({ date: 'Fri, 25 Dec 2026 10:00:00 GMT' }),
        'ISO date': mail({ date: '2026-12-25T10:00:00Z' }),
        'message id without brackets': mail({ messageId: 'x@example.com' }),
        references: mail({ inReplyTo: 'a@example.com', references: Array.from({ length: 80 }, (_, i) => i + '-abcdefghijk@example.com') }),
        'custom headers': mail({ headers: { 'X-Long': 'value '.repeat(100), 'X-Utf8': 'jõgeva '.repeat(40), 'X-List': ['1', '2'], 'X-Empty': '' } }),
        'read receipt': mail({ headers: { 'Disposition-Notification-To': 'Jõgeva <a@example.com>' } }),
        priority: mail({ priority: 'high' }),
        'one-time code': mail({ otp: { code: '123456', origin: 'https://example.com' } }),
        'list headers': mail({
            list: {
                id: { url: 'mylist.example.com', comment: 'Õ list' },
                help: 'admin@example.com?subject=help',
                unsubscribe: { url: 'https://example.com', comment: 'a) (b' },
                post: [['https://example.com/post', { url: 'admin@example.com?subject=post', comment: 'Õ' }]]
            }
        }),
        'list header from a flat array': mail({ list: { help: ['https://example.com/help', 'admin@example.com'] } }),
        'list header set twice': mail({ list: { help: 'https://example.com/help' }, headers: { 'List-Help': '<https://example.com/other>' } }),
        'list header with several ids': mail({ list: { id: ['list.example.com', 'other.example.com'] } }),
        'list header with a long comment': mail({
            list: {
                help: { url: 'https://example.com/help', comment: '\u00d5'.repeat(80) },
                owner: { url: 'admin@example.com', comment: 'x'.repeat(1100) },
                archive: { url: 'https://example.com/archive', comment: '=?utf-8?Q?a b?=' },
                id: { url: 'list.example.com', comment: '\u00d5'.repeat(80) }
            }
        }),
        'list header with non-ascii urls': mail({
            list: { help: 'https://j\u00f5geva.ee/\u00f5', owner: 'admin@j\u00f5geva.ee?subject=L\u00f5peta see', id: 'list.j\u00f5geva.ee' }
        }),
        'list that does not allow posting': mail({ list: { post: { url: 'NO', comment: 'posting not allowed' } } }),
        'one-click unsubscribe': {
            ...mail({ list: { unsubscribe: 'https://example.com/u' }, headers: { 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } }),
            unsigned: { 'list/one-click-signed': 'requires a DKIM signature' }
        }
    },
    addresses: {
        'non-ASCII name': named('Jõgeva Mees'),
        'name with a comma': named('Doe, John'),
        'name with quotes and a backslash': named('John "X" \\ Doe'),
        'name with a dot': named('John Q. Public'),
        'non-ASCII name with specials': named('Jõgeva, "Mees" (x) @'),
        'long non-ASCII name': named(TEXT.repeat(10)),
        'long name': named('Long Name '.repeat(20)),
        'name with a control character': named('a\x01b'),
        'address as the name': named('x@example.net'),
        'many recipients': mail({ to: Array.from({ length: 60 }, (_, i) => ({ name: 'User õ ' + i, address: `user${i}@example.com` })) }),
        'cc, bcc and reply-to': mail({ cc: 'c@example.com', bcc: 'd@example.com', replyTo: 'R <r@example.com>' }),
        'several senders': mail({ from: 'a@example.com, b@example.com', sender: 'a@example.com' }),
        'internationalized domain': mail({ from: 'a@jõgeva.ee', to: 'x@jõgeva.ee' }),
        'internationalized local part': mail({ to: 'jõgeva@example.com' }, UTF8_ADDRESS),
        group: mail({ to: 'Team: a@example.com, "B, C" <b@example.com>;' }),
        'non-ASCII group name': mail({ to: 'Jõgeva: a@example.com;' }),
        'empty group': mail({ to: 'undisclosed-recipients:;', bcc: 'a@example.com' }),
        'quoted local part': mail({ to: '"a b"@example.com' }),
        'needless quotes': mail({ to: '"ab"@example.com' }),
        'consecutive dots': mail({ to: 'a..b@example.com' }),
        'domain literal': mail({ to: 'x@[127.0.0.1]' }),
        'name in a comment': mail({ to: 'x@example.com (Some One)' })
    },
    attachments: {
        binary: file({ filename: 'a.bin', content: Buffer.alloc(500, 200) }),
        text: file({ filename: 'a.txt', content: 'jõgeva' }),
        'text with LF line breaks': file({ filename: 'a.txt', content: 'a\nb\n' }, TEXT_FILE),
        empty: file({ filename: 'a.txt', content: '' }),
        'without a filename': file({ content: 'x' }),
        'without any text': mail({ text: '', attachments: [{ filename: 'a.txt', content: 'x' }] }),
        'data URI': file({ path: 'data:text/plain;charset=utf-8,j%C3%B5geva' }),
        'non-ASCII filename': file({ filename: 'jõgeva 日本.txt', content: 'x' }, ENCODED_NAME),
        'long non-ASCII filename': file({ filename: TEXT.repeat(10) + '.txt', content: 'x' }, ENCODED_NAME),
        'long filename': file({ filename: 'long name '.repeat(20) + '.txt', content: 'x' }),
        'filename with specials': file({ filename: 'a"b\\c;d\'e%(f)=.txt', content: 'x' }, ENCODED_NAME),
        'filename with line breaks': file({ filename: 'a\r\nb\x01.txt', content: 'x' }, ENCODED_NAME),
        'quoted-printable': file({ filename: 'a.txt', content: 'jõgeva \n', contentTransferEncoding: 'quoted-printable' }),
        '7bit with long lines': file({ filename: 'a.txt', content: 'x'.repeat(1200), contentTransferEncoding: '7bit' }),
        'custom headers': file({ filename: 'a', content: 'x', headers: { 'Content-Description': 'Jõgeva fail' } }),
        message: file({ contentType: 'message/rfc822', content: EMBEDDED }),
        'embedded image': mail({ html: '<img src="cid:i@x">', attachments: [{ filename: 'i.png', cid: 'i@x', content: PNG }] }),
        'calendar event': mail({ html: '<p>x</p>', icalEvent: { method: 'REQUEST', content: ICS.join('\r\n') } }),
        'every kind of content': mail(
            {
                html: '<img src="cid:i@x">\n',
                watchHtml: 'w',
                amp: '<!doctype html><html amp4email></html>',
                icalEvent: { method: 'REQUEST', content: ICS.join('\n') },
                alternatives: [{ contentType: 'text/x-web-markdown', content: '**x**\n' }],
                attachments: [
                    { filename: 'i.png', cid: 'i@x', content: PNG },
                    { filename: 'õ.txt', content: 'x' },
                    { contentType: 'message/rfc822', content: EMBEDDED }
                ]
            },
            ENCODED_NAME
        )
    },
    raw: {
        'CRLF line breaks': mail({ raw: EMBEDDED }),
        'LF line breaks': mail({ raw: EMBEDDED.replace(/\r\n/g, '\n') })
    }
};

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});
const dkim = { domainName: 'example.com', keySelector: 'test', privateKey };
const resolver = resolverFromCache({ 'test._domainkey.example.com': { TXT: [['v=DKIM1; k=rsa; p=' + publicKey.toString('base64')]] } });

const messageData = ({ data }: Case): SendMailOptions => ({
    from: 'Sender <sender@example.com>',
    to: 'rcpt@example.com',
    subject: 'Hello',
    text: 'Hello world',
    ...(typeof data === 'function' ? data() : data)
});

async function assertFindings(message: Buffer, accepted: Record<string, string> = {}, signed?: boolean): Promise<void> {
    const result = await lint(message, { resolver });
    const unexpected = result.findings.filter(finding => !(finding.rule in accepted));
    assert.deepStrictEqual(
        unexpected.map(({ rule, line, message, found }) => ({ rule, line, message, found })),
        [],
        message.toString()
    );
    // an accepted finding that is gone has to be removed from the list
    assert.deepStrictEqual([...new Set(result.findings.map(finding => finding.rule))].sort(), Object.keys(accepted).sort());
    assert.deepStrictEqual(
        result.signatures.map(signature => signature.status),
        signed ? ['pass'] : []
    );
}

describe('Generated messages against the RFCs', { timeout: 60 * 1000 }, () => {
    // keeps the message as it was sent, bare line breaks included
    let server: RawServer;

    const deliver = async (data: SendMailOptions): Promise<Buffer> => {
        await nodemailer.createTransport({ host: '127.0.0.1', port: server.port, secure: false, ignoreTLS: true, dkim }).sendMail(data);
        return Buffer.from(server.messages.pop() + '\r\n');
    };

    before(async () => {
        server = await startRawServerAsync({ EHLO: '250-test\r\n250 SMTPUTF8\r\n' });
    });

    after(() => closeRawServer(server));

    for (const [group, entries] of Object.entries(cases)) {
        describe(group, () => {
            for (const [name, entry] of Object.entries(entries)) {
                it(name, async () => {
                    const { message } = await nodemailer
                        .createTransport({ streamTransport: true, buffer: true, newline: 'windows' })
                        .sendMail(messageData(entry));
                    await assertFindings(message as Buffer, { ...entry.accepted, ...entry.unsigned });
                    await assertFindings(await deliver(messageData(entry)), entry.accepted, true);
                });
            }
        });
    }

    describe('bare CR line breaks', () => {
        for (const [name, data] of Object.entries<SendMailOptions>({
            text: { text: 'a\rb\n.c\r.d', html: 'a\rb' },
            attachment: { attachments: [{ filename: 'a.txt', content: 'a\rb', contentTransferEncoding: '7bit' }] },
            raw: { raw: EMBEDDED.replace('jõgeva', 'a\rb\r.c') }
        })) {
            it('should not break the signature of ' + name, async () => {
                await assertFindings(await deliver(messageData({ data })), {}, true);
            });
        }
    });
});
