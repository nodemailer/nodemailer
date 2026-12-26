import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nodeUrl, { fileURLToPath } from 'node:url';
import nodemailer from '../../src/nodemailer.js';
import SMTPTransport from '../../src/smtp-transport/index.js';
import SMTPPool from '../../src/smtp-pool/index.js';
import SendmailTransport from '../../src/sendmail-transport/index.js';
import StreamTransport from '../../src/stream-transport/index.js';
import * as shared from '../../src/shared/index.js';

const FILE = fileURLToPath(import.meta.url);
const MESSAGE = { from: 'a@example.com', to: 'b@example.com', text: 'x' };

describe('Transport configuration', () => {
    const optionsOf = (config: any): any => {
        const transport = nodemailer.createTransport(config);
        transport.close();
        return (transport.transporter as any).options;
    };

    describe('options a connection url may set', () => {
        let dir: string;
        let marker: string;
        let query: string;
        let script: string;

        before(() => {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodemailer-config-'));
            marker = path.join(dir, 'marker');
            // -i is the first argument of every sendmail call, sh takes it for "interactive"
            script = `cat > /dev/null; echo x > '${marker}'`;
            query = '?sendmail=true&path=/bin/sh&args=-c&args=' + encodeURIComponent(script);
        });

        beforeEach(() => fs.rmSync(marker, { force: true }));

        after(() => fs.rmSync(dir, { recursive: true, force: true }));

        // port 1 refuses the connection, so a send fails without sending anything
        const configs: { [name: string]: (url: string) => any } = {
            'a string': url => url,
            'the url option': url => ({ url }),
            'a transport instance': url => new SMTPTransport(url),
            'a pool instance': url => new SMTPPool(url)
        };
        Object.keys(configs).forEach(name => {
            it('should not run a program named in ' + name, async () => {
                const transport = nodemailer.createTransport(configs[name]('smtp://127.0.0.1:1/' + query));
                await transport.sendMail(MESSAGE).catch(err => assert.match(err.message, /ECONNREFUSED/));
                transport.close();
                assert.ok(!fs.existsSync(marker), 'the program was run');
            });
        });

        it('should run the program when the options object names it', { skip: process.platform === 'win32' }, async () => {
            await nodemailer.createTransport({ sendmail: true, path: '/bin/sh', args: ['-c', script] }).sendMail(MESSAGE);
            assert.ok(fs.existsSync(marker));
        });

        it('should ignore everything that is not a plain connection setting', () => {
            const names =
                'sendmail path args SES streamTransport jsonTransport buffer newline url auth secured socket connection getSocket customAuth dkim headers tls direct';
            const nested = 'auth.user dkim.privateKey tls.host tls.port tls.path tls.socket tls.lookup tls.checkServerIdentity tls.secureContext';
            const url = 'smtp://example.com/?' + [...names.split(' '), ...nested.split(' ')].map(key => key + '=true').join('&');
            assert.deepStrictEqual(shared.parseConnectionUrl(url), { secure: false, host: 'example.com' });
        });

        it('should ignore a value that is not a number where one is needed', () => {
            const keys = ['socketTimeout', 'connectionTimeout', 'maxConnections', 'maxRecipients'];
            ['abc', 'true', '-1', 'Infinity', 'NaN', '', '%20'].forEach(value => {
                const url = 'smtp://example.com/?' + keys.map(key => key + '=' + value).join('&') + '&socketTimeout=5&socketTimeout=6';
                assert.deepStrictEqual(shared.parseConnectionUrl(url), { secure: false, host: 'example.com' }, value);
            });
            assert.strictEqual(shared.parseConnectionUrl('smtp://example.com/?idleTimeout=-1').idleTimeout, -1);
        });

        it('should fail the send for a proxy that is not a url', async () => {
            for (const pool of ['', '&pool=true']) {
                const transport = nodemailer.createTransport('smtp://127.0.0.1:1/?proxy=abc' + pool);
                // eslint-disable-next-line no-await-in-loop
                await assert.rejects(transport.sendMail(MESSAGE), /Unknown proxy configuration/);
                transport.close();
            }
        });

        it('should not replace the host with one from the query', () => {
            assert.strictEqual(optionsOf('smtp://good.example/?url=smtp%3A%2F%2Fother.example&host=other.example&tls.host=other.example').host, 'good.example');
        });

        it('should use the connection, pool, TLS and access settings', () => {
            const query =
                'pool=true&maxConnections=2&rateLimit=5&requireTLS=true&name=client.example&proxy=http%3A%2F%2Flocalhost&disableFileAccess=true&tls.minVersion=TLSv1.2';
            assert.deepStrictEqual(shared.parseConnectionUrl('smtp://example.com/?' + query), {
                secure: false,
                host: 'example.com',
                pool: true,
                maxConnections: 2,
                rateLimit: 5,
                requireTLS: true,
                name: 'client.example',
                proxy: 'http://localhost',
                disableFileAccess: true,
                tls: { minVersion: 'TLSv1.2' }
            });
        });
    });

    describe('protections of the options object', () => {
        const cases: [string, object, string, object][] = [
            ['secure', { secure: true }, 'smtp://h.example', { secure: true }],
            ['requireTLS', { requireTLS: true }, 'smtp://h.example/?requireTLS=false', { requireTLS: true }],
            ['ignoreTLS', { ignoreTLS: false }, 'smtp://h.example/?ignoreTLS=true', { ignoreTLS: false }],
            ['opportunisticTLS', { opportunisticTLS: false }, 'smtp://h.example/?opportunisticTLS=true', { opportunisticTLS: false }],
            ['disableFileAccess', { disableFileAccess: true }, 'smtp://h.example/?disableFileAccess=false', { disableFileAccess: true }],
            ['disableUrlAccess', { disableUrlAccess: true }, 'smtp://h.example/?disableUrlAccess=false', { disableUrlAccess: true }],
            ['a removed maxRecipients', { maxRecipients: 5 }, 'smtp://h.example/?maxRecipients=0', { maxRecipients: 5 }],
            ['a higher maxRecipients', { maxRecipients: 5 }, 'smtp://h.example/?maxRecipients=50', { maxRecipients: 5 }],
            [
                'tls.rejectUnauthorized',
                { tls: { rejectUnauthorized: true } },
                'smtp://h.example/?tls.rejectUnauthorized=false&tls.servername=a',
                { tls: { rejectUnauthorized: true, servername: 'a' } }
            ]
        ];
        const forms: { [name: string]: (options: object, url: string) => any } = {
            createTransport: (options, url) => optionsOf({ ...options, url }),
            'createTransport with a pool': (options, url) => optionsOf({ ...options, url, pool: true }),
            SMTPTransport: (options, url) => new SMTPTransport({ ...options, url }).options,
            SMTPPool: (options, url) => new SMTPPool({ ...options, url }).options
        };
        Object.keys(forms).forEach(form => {
            cases.forEach(([name, options, url, expected]) => {
                it(`should not let the url switch off ${name} for ${form}`, () => {
                    const result = forms[form](options, url);
                    const picked = Object.fromEntries(Object.keys(expected).map(key => [key, result[key]]));
                    assert.deepStrictEqual(picked, expected);
                });
            });
        });

        it('should let the url make them stricter', () => {
            const options = optionsOf({
                url: 'smtps://h.example/?requireTLS=true&ignoreTLS=false&disableFileAccess=true&maxRecipients=5&tls.rejectUnauthorized=true',
                secure: false,
                requireTLS: false,
                ignoreTLS: true,
                disableFileAccess: false,
                maxRecipients: 50,
                tls: { rejectUnauthorized: false }
            });
            assert.strictEqual(options.secure, true);
            assert.strictEqual(options.requireTLS, true);
            assert.strictEqual(options.ignoreTLS, false);
            assert.strictEqual(options.disableFileAccess, true);
            assert.strictEqual(options.maxRecipients, 5);
            assert.deepStrictEqual(options.tls, { rejectUnauthorized: true });
        });

        it('should let the url win for other options and leave the input unchanged', () => {
            const config = {
                url: 'smtp://user:pass@h.example:26/?name=b&tls.servername=b',
                host: 'a',
                port: 25,
                name: 'a',
                tls: { servername: 'a', ciphers: 'x' }
            };
            const copy = structuredClone(config);
            const { host, port, name, tls } = optionsOf(config);
            assert.deepStrictEqual({ host, port, name, tls }, { host: 'h.example', port: 26, name: 'b', tls: { servername: 'b', ciphers: 'x' } });
            assert.deepStrictEqual(config, copy);
        });

        it('should not let a service named in the url weaken them', () => {
            Object.keys(forms).forEach(form => {
                assert.strictEqual(forms[form]({ secure: true }, 'smtp://h.example/?service=Outlook365').secure, true, form);
                assert.strictEqual(forms[form]({ ignoreTLS: false }, 'smtp://h.example/?service=Maildev').ignoreTLS, false, form);
                assert.strictEqual(forms[form]({}, 'smtp://h.example/?service=Gmail').host, 'smtp.gmail.com', form);
            });
        });

        it('should keep the TLS settings of the options object', () => {
            const tls = { rejectUnauthorized: 1, minVersion: 'TLSv1.3', ca: 'a', ciphers: 'HIGH' };
            const url = 'smtp://h.example/?tls.rejectUnauthorized=false&tls.minVersion=TLSv1&tls.ca=b&tls.ciphers=ALL&tls.maxVersion=TLSv1.3';
            Object.keys(forms).forEach(form => assert.deepStrictEqual(forms[form]({ tls }, url).tls, { ...tls, maxVersion: 'TLSv1.3' }, form));
        });

        it('should accept a tls value that is not an object', () => {
            Object.keys(forms).forEach(form => assert.strictEqual(forms[form]({ tls: true }, 'smtp://h.example').tls, true, form));
        });

        it('should let a well-known service win over both', () => {
            const { host, port, secure } = optionsOf({ url: 'smtp://h.example:25', service: 'Gmail', host: 'a' });
            assert.deepStrictEqual({ host, port, secure }, { host: 'smtp.gmail.com', port: 465, secure: true });
        });
    });

    describe('options of a transport instance', () => {
        // read at the end of the compile step, the SMTP transports load the content once connected
        const flagsOf = (transporter: any, defaults?: any) =>
            new Promise(resolve => {
                const transport = nodemailer.createTransport(transporter, defaults);
                transport.use('compile', (mail: any, callback: any) => {
                    resolve([mail.data.disableFileAccess, mail.data.disableUrlAccess]);
                    callback(new Error('done'));
                });
                transport.sendMail({ ...MESSAGE, disableFileAccess: false, disableUrlAccess: false }, () => transport.close());
            });

        it('should restrict the content for the SMTP transports', async () => {
            const options = { disableFileAccess: true, disableUrlAccess: true };
            assert.deepStrictEqual(await flagsOf(new SMTPTransport(options)), [true, true]);
            assert.deepStrictEqual(await flagsOf(new SMTPPool(options)), [true, true]);
            assert.deepStrictEqual(await flagsOf(new SMTPTransport('smtp://localhost/?disableFileAccess=true&disableUrlAccess=true')), [true, true]);
            assert.deepStrictEqual(await flagsOf(new SMTPTransport({})), [false, false]);
        });

        it('should reject file and url content', async () => {
            const transport = nodemailer.createTransport(new StreamTransport({ buffer: true, disableFileAccess: true, disableUrlAccess: true }));
            const send = (attachment: { path: string }) =>
                transport.sendMail({ ...MESSAGE, disableFileAccess: false, disableUrlAccess: false, attachments: [attachment] });
            await assert.rejects(send({ path: FILE }), /File access rejected/);
            await assert.rejects(send({ path: 'http://127.0.0.1:1/' }), /Url access rejected/);
        });

        it('should not reopen what the defaults or the message closed', async () => {
            for (const value of [false, undefined]) {
                const options = { disableFileAccess: value, disableUrlAccess: value };
                // eslint-disable-next-line no-await-in-loop
                assert.deepStrictEqual(await flagsOf(new SMTPTransport(options), { disableFileAccess: true, disableUrlAccess: true }), [true, true]);
            }
            const transport = nodemailer.createTransport(new StreamTransport({ buffer: true, disableFileAccess: false }));
            await assert.rejects(transport.sendMail({ ...MESSAGE, disableFileAccess: true, attachments: [{ path: FILE }] }), /File access rejected/);
        });

        it('should work with a transport that has a string for its options', { skip: process.platform === 'win32' }, async () => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodemailer-sendmail-'));
            const program = path.join(dir, 'sendmail');
            // it has to read the message, or the transport fails with EPIPE on Linux
            fs.writeFileSync(program, '#!/bin/sh\ncat > /dev/null\n', { mode: 0o755 });
            try {
                const info = await nodemailer.createTransport(new SendmailTransport(program)).sendMail(MESSAGE);
                assert.ok(info.messageId);
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });

        it('should apply maxRecipients', async () => {
            const transport = nodemailer.createTransport(new StreamTransport({ maxRecipients: 1 }));
            await assert.rejects(transport.sendMail({ ...MESSAGE, cc: 'c@example.com' }), { code: 'EMAXRECIPIENTS' });
        });

        it('should keep the restrictions of the defaults', async () => {
            const transport = nodemailer.createTransport(new StreamTransport({ buffer: true }), { disableFileAccess: true });
            await assert.rejects(transport.sendMail({ ...MESSAGE, attachments: [{ path: FILE }] }), /File access rejected/);
        });

        it('should work with a plugin that has no options', async () => {
            const plugin = { name: 'x', version: '1', send: (mail: any, callback: any) => callback(null, { envelope: {}, messageId: 'x' }) };
            const info = await nodemailer.createTransport(plugin as any).sendMail(MESSAGE);
            assert.strictEqual(info.messageId, 'x');
        });
    });

    describe('polluted Object.prototype', () => {
        const proto = Object.prototype as { [key: string]: any };
        const KEYS = ['pool', 'sendmail', 'streamTransport', 'jsonTransport', 'SES', 'url', 'service', 'getSocket', 'path', 'args'];
        afterEach(() => KEYS.forEach(key => delete proto[key]));

        it('should not select a transport or a server', () => {
            ['pool', 'sendmail', 'streamTransport', 'jsonTransport', 'SES'].forEach(key => (proto[key] = true));
            proto.url = 'smtp://other.example';
            proto.service = 'Gmail';
            proto.getSocket = () => assert.fail('must not be called');
            const transport = nodemailer.createTransport({ host: 'h.example' });
            assert.ok(transport.transporter instanceof SMTPTransport);
            assert.strictEqual((transport.transporter as SMTPTransport).options.host, 'h.example');
            assert.ok(!Object.hasOwn(transport.transporter, 'getSocket'));
        });

        it('should not change the program sendmail runs', () => {
            proto.path = '/bin/other';
            proto.args = ['-x'];
            const transport = nodemailer.createTransport({ sendmail: true }).transporter as SendmailTransport;
            assert.strictEqual(transport.path, 'sendmail');
            assert.strictEqual(transport.args, false);
        });

        it('should select a transport from inherited options', () => {
            class Config {
                get jsonTransport() {
                    return true;
                }
            }
            assert.strictEqual((nodemailer.createTransport(new Config() as any).transporter as any).name, 'JSONTransport');
        });
    });

    describe('errors', () => {
        [
            'smtp://user:secret/x@smtp.example.com',
            'smtp://user:secret@bad host',
            'smtp://user:secret@[::1',
            'smtp://user:secret@a%2Fb',
            'smtp://user:sec]secret/x@smtp.example.com',
            'smtp://user:secret@[::1]x:25',
            'smtp://user:secret@smtp.example.com:]',
            'smtp://user%40example.com:2024/secret@smtp.example.com',
            'smtp://user%40example.com:2024?secret@smtp.example.com',
            'user:secret%?@h.example'
        ].forEach(url => {
            it('should not reveal the password in the error for ' + url, t => {
                // the legacy parser prints the url in a warning, but only the first time in a process
                const parse = t.mock.method(nodeUrl, 'parse');
                for (const config of [{ url }, { host: 'localhost', proxy: url }]) {
                    assert.throws(
                        () => nodemailer.createTransport(config),
                        (err: any) => {
                            assert.strictEqual(err.code, 'ERR_INVALID_URL');
                            assert.ok(!JSON.stringify([err.message, err.input, err.stack]).includes('secret'), err.input);
                            return true;
                        }
                    );
                }
                assert.strictEqual(parse.mock.callCount(), 0);
            });
        });

        it('should refuse a host with many brackets fast', () => {
            const started = Date.now();
            assert.throws(() => shared.parseConnectionUrl('smtp://' + '@['.repeat(100000) + ']'));
            assert.ok(Date.now() - started < 1000);
        });
    });
});
