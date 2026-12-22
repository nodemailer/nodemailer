import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { SMTPServer } from 'smtp-server';
import nodemailer, { type NodemailerError, type SendMailOptions } from '../../src/nodemailer.js';

const AMBIGUOUS = 'a@evil.example@good.example';

const json = () => nodemailer.createTransport({ jsonTransport: true });
const message = (options: SendMailOptions): SendMailOptions => ({ from: 'sender@example.com', text: 'test', ...options });

const failure = async (options: SendMailOptions): Promise<NodemailerError> => {
    try {
        await json().sendMail(message(options));
    } catch (err) {
        return err as NodemailerError;
    }
    assert.fail('the message was sent');
};

describe('Addresses that name no mailbox', () => {
    it('should send to the valid recipients and list the others as rejected', async () => {
        const info = await json().sendMail(
            message({ to: `ok@example.com, ${AMBIGUOUS}`, cc: ['john@example.com John', { name: 'N', address: 'x@@y' }], bcc: 'Team: b@example.com, <c@d;' })
        );

        const rejected = [AMBIGUOUS, 'john@example.com John', 'N <x@@y>', '<c@d'];
        assert.deepStrictEqual(info.envelope, { from: 'sender@example.com', to: ['ok@example.com', 'b@example.com'] });
        assert.deepStrictEqual(info.rejected, rejected);
        assert.deepStrictEqual(
            info.rejectedErrors?.map(err => [err.code, err.command, err.recipient, err.message]),
            rejected.map(value => ['EENVELOPE', 'API', value, `Invalid recipient ${JSON.stringify(value)}`])
        );
    });

    it('should not add anything to the result when every recipient is valid', async () => {
        const info = await json().sendMail(message({ to: 'ok@example.com', cc: '', bcc: 'undisclosed-recipients:;' }));
        assert.deepStrictEqual(Object.keys(info).sort(), ['envelope', 'message', 'messageId']);
    });

    it('should fail when none of the recipients is valid', async () => {
        const err = await failure({ to: AMBIGUOUS, cc: 'Just A Name' });
        assert.strictEqual(err.code, 'EENVELOPE');
        assert.strictEqual(err.command, 'API');
        assert.deepStrictEqual(err.rejected, [AMBIGUOUS, 'Just A Name']);
        assert.deepStrictEqual(
            err.rejectedErrors?.map(entry => entry.recipient),
            err.rejected
        );
    });

    it('should leave a message that was given no recipients to the transport', async () => {
        const inputs: SendMailOptions[] = [{}, { to: '' }, { to: [] }, { to: 'undisclosed-recipients:;' }, { to: [{ name: '', address: '' }] }];
        const results = await Promise.all(inputs.map(options => json().sendMail(message(options))));
        results.forEach((info, i) => assert.deepStrictEqual(info.envelope.to, [], JSON.stringify(inputs[i])));
    });

    it('should report a recipient object that has a name only', async () => {
        const info = await json().sendMail(message({ to: ['ok@example.com', { name: 'Missing', address: undefined as any }] }));
        assert.deepStrictEqual(info.rejected, ['Missing']);
    });

    it('should fail when the sender is not valid', async () => {
        const senders = [AMBIGUOUS, { name: 'Shop', address: 'a@b@c' }, 'Just A Name', '"quoted@example.com"'];
        const errors = await Promise.all(senders.map(from => failure({ from, to: 'ok@example.com' })));
        errors.forEach((err, i) => {
            assert.strictEqual(err.code, 'EENVELOPE', JSON.stringify(senders[i]));
            assert.match(err.message, /^Invalid sender "/);
        });
    });

    it('should not send as the Reply-To address when From is not valid (security)', async () => {
        const err = await failure({ from: 'Just A Name', replyTo: 'visitor@evil.example', to: 'ok@example.com' });
        assert.strictEqual(err.message, 'Invalid sender "Just A Name"');
    });

    it('should not send when From lists a value that is not valid beside a valid one', async () => {
        const errors = await Promise.all([`${AMBIGUOUS}, ok@example.com`, `ok@example.com, ${AMBIGUOUS}`].map(from => failure({ from, to: 'ok@example.com' })));
        errors.forEach(err => assert.strictEqual(err.message, `Invalid sender "${AMBIGUOUS}"`));

        const info = await json().sendMail(message({ from: 'Smith, sender@example.com', to: 'ok@example.com' }));
        assert.strictEqual(info.envelope.from, 'sender@example.com');
    });

    it('should report a value of nothing but control characters', async () => {
        const err = await failure({ from: { name: '', address: '\x00' }, to: 'ok@example.com' });
        assert.strictEqual(err.message, 'Invalid sender "\\"\\\\u0000\\""');
        const info = await json().sendMail(message({ to: ['ok@example.com', { name: '', address: '\x01' }] }));
        assert.deepStrictEqual(info.rejected, ['"\\u0001"']);
    });

    it('should not read the group of an object that is a mailbox (security)', async () => {
        const groups: any[] = [[{ name: '', address: 'victim@evil.example' }], [], 'admins', [{ address: 'x> y\r\n' }]];
        const cases = groups.flatMap(group => {
            const entry: any = { name: 'x', address: 'ok@example.com', group };
            const values: any[] = [{ to: entry }, { to: [[entry]] }, { to: { name: 'g', group: [entry] } }, { envelope: { from: entry, to: entry } }];
            return values.concat({ from: entry, to: 'ok@example.com' }).map(options => ({ options, entry, group }));
        });
        await Promise.all(
            cases.map(async ({ options, entry, group }) => {
                const info = await json().sendMail(message(options));
                const from = options.from || options.envelope ? 'ok@example.com' : 'sender@example.com';
                assert.deepStrictEqual(info.envelope, { from, to: ['ok@example.com'] }, JSON.stringify(options));
                assert.doesNotMatch(JSON.stringify(info), /evil/);
                assert.strictEqual(entry.group, group);
            })
        );
    });

    it('should refuse a domain that is no domain once it is mapped, in the header and the envelope alike (security)', async () => {
        const values = [
            'a@\u00ad.good.example',
            'a@good\u00ad.\u00ad.example',
            'a@good.example.\ufe0f',
            '\u00e9@a%b.xn--evilx-sj33a.good.example',
            '\u00e9@xn--dca.a%b.example',
            { name: '', address: 'a\uff20evil.example' }
        ];
        const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
        await Promise.all(
            values.map(async value => {
                const info = await transport.sendMail(message({ to: ['ok@example.com', value] }));
                assert.deepStrictEqual(info.envelope.to, ['ok@example.com'], JSON.stringify(value));
                assert.strictEqual(info.rejected?.length, 1, JSON.stringify(value));
                assert.match(info.message.toString(), /^To: ok@example\.com\r$/m);
                await failure({ from: value, to: 'ok@example.com' });
            })
        );
        const info = await json().sendMail(message({ to: 'ok@example.com', envelope: { from: 'a@example.com', to: ['root', 'a\uff20evil.example'] } }));
        assert.deepStrictEqual(info.envelope.to, ['root']);
    });

    it('should not fail over a Reply-To that is not valid', async () => {
        const info = await json().sendMail(message({ replyTo: AMBIGUOUS, to: 'ok@example.com' }));
        assert.strictEqual(info.envelope.from, 'sender@example.com');
        assert.strictEqual(info.rejected, undefined);
    });

    it('should read an explicit envelope the same way', async () => {
        const info = await json().sendMail(message({ from: AMBIGUOUS, envelope: { from: 'bounce@example.com', to: ['root', 'ok@example.com', AMBIGUOUS] } }));
        assert.deepStrictEqual(info.envelope, { from: 'bounce@example.com', to: ['root', 'ok@example.com'] });
        assert.deepStrictEqual(info.rejected, [AMBIGUOUS]);

        const err = await failure({ envelope: { from: AMBIGUOUS, to: 'ok@example.com' } });
        assert.strictEqual(err.message, `Invalid sender "${AMBIGUOUS}"`);
    });

    it('should allow the null sender of a bounce', async () => {
        const senders = ['', false, '<>', undefined] as const;
        const results = await Promise.all(senders.map(from => json().sendMail(message({ envelope: { from, to: 'ok@example.com' } }))));
        results.forEach(info => assert.deepStrictEqual(info.envelope, { from: false, to: ['ok@example.com'] }));
    });

    it('should count refused recipients towards maxRecipients', async () => {
        const err = await failure({ to: ['ok@example.com', 'a@@b', 'c@@d'], maxRecipients: 2 });
        assert.strictEqual(err.code, 'EMAXRECIPIENTS');
    });

    it('should check the message plugins leave behind', async () => {
        const transport = json();
        transport.use('stream', (mail, callback) => {
            mail.message.setEnvelope({ from: 'sender@example.com', to: ['fixed@example.com', 'a@@b'] });
            callback();
        });
        const info = await transport.sendMail(message({ to: AMBIGUOUS }));
        assert.deepStrictEqual(info.envelope.to, ['fixed@example.com']);
        assert.deepStrictEqual(info.rejected, ['a@@b']);
    });

    it('should report through a transport that has no rejected list of its own', async () => {
        let sent = 0;
        const transport = nodemailer.createTransport({
            name: 'custom',
            version: '1.0.0',
            send(mail: any, callback: any) {
                sent++;
                callback(null, { envelope: mail.message.getEnvelope(), messageId: mail.message.messageId() });
            }
        } as any);

        const info: any = await transport.sendMail(message({ to: ['ok@example.com', AMBIGUOUS] }));
        assert.deepStrictEqual(info.rejected, [AMBIGUOUS]);
        await assert.rejects(transport.sendMail(message({ to: AMBIGUOUS })), { code: 'EENVELOPE' });
        assert.strictEqual(sent, 1);
    });

    describe('over SMTP', () => {
        let server: any;
        let port: number;

        before((t, done) => {
            server = new SMTPServer({
                disabledCommands: ['AUTH', 'STARTTLS'],
                logger: false,
                onRcptTo: (address: any, session: any, callback: any) => callback(/^no@/.test(address.address) ? new Error('No such user') : null),
                onData: (stream: any, session: any, callback: any) => stream.resume().on('end', callback)
            });
            server.listen(0, '127.0.0.1', () => {
                port = (server.server.address() as AddressInfo).port;
                done();
            });
        });

        after((t, done) => {
            server.close(done);
        });

        it('should list them when the server rejects all the other recipients', async () => {
            const transport = nodemailer.createTransport({ host: '127.0.0.1', port });
            await assert.rejects(transport.sendMail(message({ to: `no@example.com, ${AMBIGUOUS}` })), (err: NodemailerError) => {
                assert.deepStrictEqual(err.rejected, ['no@example.com', AMBIGUOUS]);
                assert.deepStrictEqual(
                    err.rejectedErrors?.map(entry => entry.command),
                    ['RCPT TO', 'API']
                );
                return true;
            });
        });

        for (const pool of [false, true]) {
            it(`should list them after the ones the server rejected${pool ? ', pooled' : ''}`, async () => {
                const transport = nodemailer.createTransport({ host: '127.0.0.1', port, pool } as any);
                const info: any = await transport.sendMail(message({ to: `ok@example.com, ${AMBIGUOUS}, no@example.com, "a>b"@example.com` }));
                transport.close();

                assert.deepStrictEqual(info.accepted, ['ok@example.com']);
                assert.deepStrictEqual(info.rejected, ['no@example.com', AMBIGUOUS, '"a>b"@example.com']);
                assert.deepStrictEqual(
                    info.rejectedErrors.map((err: NodemailerError) => [err.command, err.recipient]),
                    [
                        ['RCPT TO', 'no@example.com'],
                        ['API', AMBIGUOUS],
                        ['API', '"a>b"@example.com']
                    ]
                );
            });
        }
    });
});
