/* eslint no-await-in-loop:0 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import nodemailer from '../../src/nodemailer.js';
import { closeRawServer, startRawServerAsync, type RawServer } from '../smtp-connection/raw-smtp-server.js';

// Applications build message options out of parsed request bodies, so any field can arrive
// holding a value that can not be turned into text. JSON.parse yields one readily:
// {"toString": 1} is an object whose toString is not a function. SMTP, pooled SMTP and SES
// build the message after sendMail() has returned, so an exception thrown while a header is
// encoded has no caller to land on there. Whatever the value and whichever the transport, a
// send has to end in its callback or promise, never in an uncaught exception
const hostile: any = JSON.parse('{"toString": 1}');

const fields: { [name: string]: any } = {
    'from name': { from: { name: hostile, address: 'sender@example.com' } },
    'to address': { to: { name: 'Rcpt', address: hostile } },
    'replyTo address': { replyTo: { name: 'User', address: hostile } },
    'replyTo name': { replyTo: { name: hostile, address: 'user@example.com' } },
    'sender address': { sender: { name: 'User', address: hostile } },
    subject: { subject: hostile },
    date: { date: hostile },
    messageId: { messageId: hostile },
    inReplyTo: { inReplyTo: hostile },
    references: { references: [hostile] },
    priority: { priority: hostile },
    encoding: { encoding: hostile },
    textEncoding: { textEncoding: hostile },
    text: { text: hostile },
    html: { html: hostile },
    raw: { raw: hostile },
    'custom header': { headers: { 'x-custom': hostile } },
    'prepared header': { headers: { 'x-custom': { prepared: true, value: hostile } } },
    'header list': { headers: [{ key: 'x-custom', value: hostile }] },
    'list header': { list: { help: hostile } },
    'list header url': { list: { unsubscribe: { url: hostile, comment: 'comment' } } },
    'envelope addresses': { envelope: { from: hostile, to: [hostile] } },
    dsn: { dsn: { id: hostile, return: 'headers', notify: 'success', recipient: hostile } },
    'otp code': { otp: { code: hostile, origin: 'https://example.com' } },
    'icalEvent method': { icalEvent: { method: hostile, content: 'BEGIN:VCALENDAR' } },
    'alternative contentType': { alternatives: [{ contentType: hostile, content: 'alt' }] },
    'attachment filename': { attachments: [{ filename: hostile, content: 'a' }] },
    'attachment cid': { attachments: [{ filename: 'a.txt', cid: hostile, content: 'a' }] },
    'attachment contentType': { attachments: [{ filename: 'a.txt', contentType: hostile, content: 'a' }] },
    'attachment contentDisposition': { attachments: [{ filename: 'a.txt', contentDisposition: hostile, content: 'a' }] },
    'attachment contentTransferEncoding': { attachments: [{ filename: 'a.txt', contentTransferEncoding: hostile, content: 'a' }] },
    'attachment headers': { attachments: [{ filename: 'a.txt', headers: { 'x-custom': hostile }, content: 'a' }] },
    'attachment content': { attachments: [{ filename: 'a.txt', content: hostile }] },
    'attachment path': { attachments: [{ path: hostile }] }
};

class SendEmailCommand {
    input: any;
    constructor(input: any) {
        this.input = input;
    }
}

describe('Message options that can not be turned into text', { timeout: 60 * 1000 }, () => {
    let server: RawServer;
    let escaped: Error[] = [];
    const onUncaught = (err: Error) => escaped.push(err);

    const transports: { [name: string]: () => any } = {
        SMTP: () => ({ host: '127.0.0.1', port: server.port, ignoreTLS: true, logger: false }),
        'pooled SMTP': () => ({ pool: true, maxConnections: 1, host: '127.0.0.1', port: server.port, ignoreTLS: true, logger: false }),
        SES: () => ({ SES: { sesClient: { send: () => Promise.resolve({ MessageId: 'abc' }) }, SendEmailCommand } }),
        stream: () => ({ streamTransport: true, buffer: true }),
        JSON: () => ({ jsonTransport: true })
    };

    before(async () => {
        server = await startRawServerAsync({ EHLO: '250 test\r\n' });
        process.on('uncaughtException', onUncaught);
    });

    after(async () => {
        process.removeListener('uncaughtException', onUncaught);
        await closeRawServer(server);
    });

    for (const [transportName, options] of Object.entries(transports)) {
        it(`reports every field through the ${transportName} transport`, async () => {
            const transport = nodemailer.createTransport(options());
            const failed: string[] = [];
            escaped = [];

            try {
                for (const [field, values] of Object.entries(fields)) {
                    const message = { from: 'sender@example.com', to: 'rcpt@example.com', subject: 'test', text: 'hello', ...values };
                    let timer: NodeJS.Timeout | undefined;
                    const result = await Promise.race([
                        // either outcome is fine, some of the values are dropped and the message is sent
                        transport.sendMail(message).then(
                            () => 'settled',
                            () => 'settled'
                        ),
                        new Promise(resolve => {
                            timer = setTimeout(() => resolve('pending'), 2000);
                        })
                    ]);
                    clearTimeout(timer);
                    // an exception thrown from a timer callback surfaces a tick later
                    await new Promise(resolve => setImmediate(resolve));

                    if (result !== 'settled') {
                        failed.push(`${field}: the send never finished`);
                    }
                    for (const err of escaped.splice(0)) {
                        failed.push(`${field}: uncaught ${err.message}`);
                    }
                }
                // and the transport is still usable
                const info = await transport.sendMail({ from: 'sender@example.com', to: 'rcpt@example.com', subject: 'test', text: 'hello' });
                assert.ok(info.messageId);
            } finally {
                transport.close();
            }

            assert.deepStrictEqual(failed, []);
        });
    }
});
