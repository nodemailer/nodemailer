import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import nodemailer from '../../src/nodemailer.js';
import SMTPConnection from '../../src/smtp-connection/index.js';
import SMTPTransport from '../../src/smtp-transport/index.js';
import SMTPPool from '../../src/smtp-pool/index.js';
import StreamTransport from '../../src/stream-transport/index.js';
import * as shared from '../../src/shared/index.js';

describe('Configuration values', () => {
    // the same configuration has to mean the same in each of these
    const forms: { [name: string]: (config: any) => any } = {
        createTransport: config => {
            const transport = nodemailer.createTransport(config);
            transport.close();
            return (transport.transporter as any).options;
        },
        SMTPTransport: config => new SMTPTransport(config).options,
        SMTPPool: config => {
            const pool = new SMTPPool(config);
            pool.close();
            return pool.options;
        }
    };
    const each = (config: any, check: (options: any, form: string) => void) => Object.keys(forms).forEach(form => check(forms[form](config), form));

    // the logger of the configuration receives the warnings
    const warningsOf = (config: any, create: (config: any) => any = forms.createTransport): string[] => {
        const lines: string[] = [];
        const log = () => {};
        const warn = (entry: any, format: string, message: string) => lines.push(message);
        create({ ...config, logger: { trace: log, debug: log, info: log, warn, error: log, fatal: log } });
        return lines;
    };

    describe('text values', () => {
        it('should read text as a boolean', () => {
            for (const [words, expected] of [
                [['false', 'False', 'no', 'NO', 'off', '0', ' false '], false],
                [['true', 'TRUE', 'yes', 'on', '1'], true]
            ] as const) {
                words.forEach(word => {
                    const query = encodeURIComponent(word);
                    each({ host: 'h.example', ignoreTLS: word, tls: { rejectUnauthorized: word } }, (options, form) => {
                        assert.strictEqual(options.ignoreTLS, expected, form + word);
                        assert.strictEqual(options.tls.rejectUnauthorized, expected, form + word);
                    });
                    each(`smtp://h.example/?ignoreTLS=${query}&tls.rejectUnauthorized=${query}`, (options, form) => {
                        assert.strictEqual(options.ignoreTLS, expected, form + word);
                        assert.strictEqual(options.tls.rejectUnauthorized, expected, form + word);
                    });
                    assert.strictEqual(new SMTPConnection({ ignoreTLS: word } as any).options.ignoreTLS, expected);
                });
            }
        });

        it('should pick the transport by the meaning of the text', () => {
            assert.ok(
                nodemailer.createTransport({ host: 'h.example', pool: 'false', sendmail: 'no', streamTransport: 'off' } as any).transporter instanceof
                    SMTPTransport
            );
            assert.ok(nodemailer.createTransport({ streamTransport: 'true' } as any).transporter instanceof StreamTransport);
        });

        it('should use the safe value for text that is not a boolean', () => {
            const config = { host: 'h.example', ignoreTLS: 'maybe', requireTLS: 'maybe', tls: { rejectUnauthorized: 'secret' } };
            each(config, (options, form) => {
                assert.deepStrictEqual([options.ignoreTLS, options.requireTLS, options.tls.rejectUnauthorized], [false, true, true], form);
            });
            assert.deepStrictEqual(warningsOf(config), [
                'Option "ignoreTLS" has to be true or false, using false',
                'Option "requireTLS" has to be true or false, using true',
                'Option "tls.rejectUnauthorized" has to be true or false, using true'
            ]);
        });

        it('should treat an empty text as not set in an options object', async () => {
            const config = { host: 'h.example', port: 465, secure: '', socketTimeout: '', tls: { rejectUnauthorized: '' } };
            each(config, (options, form) => {
                assert.ok(!('secure' in options) && !('socketTimeout' in options) && !('rejectUnauthorized' in options.tls), form);
            });
            assert.deepStrictEqual(warningsOf(config), []);

            const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, disableFileAccess: '' } as any, { disableFileAccess: true });
            await assert.rejects(transport.sendMail({ attachments: [{ path: '/dev/null' }] }), /File access rejected/);
        });

        it('should turn protections on for a parameter without a value', () => {
            each('smtp://h.example/?requireTLS&disableFileAccess=&ignoreTLS=&tls.rejectUnauthorized', (options, form) => {
                assert.deepStrictEqual(
                    [options.requireTLS, options.disableFileAccess, options.ignoreTLS, options.tls.rejectUnauthorized],
                    [true, true, false, true],
                    form
                );
            });
        });

        it('should convert numbers and leave the ones it was given alone', () => {
            each({ host: 'h.example', port: '2525', socketTimeout: '100', maxConnections: Infinity, idleTimeout: 'abc' }, (options, form) => {
                assert.deepStrictEqual([options.port, options.socketTimeout, options.maxConnections], [2525, 100, Infinity], form);
                assert.notStrictEqual(options.idleTimeout, 'abc', form);
            });
            assert.deepStrictEqual(warningsOf({ host: 'h.example', idleTimeout: 'abc' }), ['Option "idleTimeout" is ignored, its value is not a number']);
        });

        it('should keep text that looks like a number where text is needed', () => {
            each('smtp://h.example/?name=123&tls.passphrase=0123', (options, form) => {
                assert.deepStrictEqual([options.name, options.tls.passphrase], ['123', '0123'], form);
            });
            each('smtp://?service=163', (options, form) => assert.strictEqual(options.host, 'smtp.163.com', form));
        });

        it('should not change the object it was given', () => {
            const config = Object.freeze({ host: 'h.example', ignoreTLS: 'false', tls: Object.freeze({ rejectUnauthorized: 'true' }) });
            each(config, options => assert.strictEqual(options.ignoreTLS, false));
            assert.strictEqual(config.tls.rejectUnauthorized, 'true');
        });
    });

    describe('options from a class or a parent object', () => {
        class Login {
            get user() {
                return 'user';
            }
            get pass() {
                return 'pass';
            }
        }
        class Config {
            get host() {
                return 'h.example';
            }
            get requireTLS() {
                return true;
            }
            get tls() {
                return Object.create({ minVersion: 'TLSv1.3' });
            }
            get auth() {
                return new Login();
            }
        }

        [
            new Config(),
            Object.create(new Config()),
            Object.create({ host: 'h.example', requireTLS: true, tls: { minVersion: 'TLSv1.3' }, auth: new Login() })
        ].forEach((config, i) => {
            it('should keep them, case ' + (i + 1), () => {
                each(config, (options, form) => {
                    assert.deepStrictEqual([options.host, options.requireTLS, options.tls.minVersion], ['h.example', true, 'TLSv1.3'], form);
                    assert.deepStrictEqual(options.auth, { user: 'user', pass: 'pass' }, form);
                });
            });
        });
    });

    it('should keep inherited values that are not listed', () => {
        const checkServerIdentity = () => undefined;
        const custom = Object.create({ secure: false, custom: 1, tls: Object.create({ rejectUnauthorized: true, checkServerIdentity }) });
        const transport = nodemailer.createTransport(Object.assign(custom, { streamTransport: true, buffer: true }));
        assert.strictEqual((transport.options as any).custom, 1);
        each(custom, (options, form) => assert.strictEqual(options.tls.checkServerIdentity, checkServerIdentity, form));
    });

    describe('connection url', () => {
        it('should use TLS from the start on port 465', () => {
            each('smtp://h.example:465', (options, form) => assert.strictEqual(options.secure, true, form));
            each({ url: 'smtp://h.example', port: 465 }, (options, form) => assert.strictEqual(options.secure, true, form));
            each('smtp://h.example:465/?secure=false', (options, form) => assert.strictEqual(options.secure, false, form));
            each({ url: 'smtp://h.example:465', secure: false }, (options, form) => assert.strictEqual(options.secure, false, form));
            each('smtp://h.example:587', (options, form) => assert.strictEqual(options.secure, false, form));
        });

        it('should decide on TLS from the port of the service', () => {
            const read = ({ port, secure }: any) => [Number(port), secure];
            each({ url: 'smtp://h.example:465', service: 'AOL' }, (options, form) => assert.deepStrictEqual(read(options), [587, false], form));
            each('smtp://h.example:465/?service=SendGrid', (options, form) => assert.deepStrictEqual(read(options), [587, false], form));
            each('smtp://h.example/?service=Loopia', (options, form) => assert.deepStrictEqual(read(options), [465, true], form));
            each('smtp://h.example/?service=Gmail', (options, form) => assert.deepStrictEqual(read(options), [465, true], form));
            each({ url: 'smtp://h.example/?service=AOL', secure: true }, (options, form) => assert.strictEqual(options.secure, true, form));
        });

        it('should keep the password of the options object if the url has none', () => {
            each({ url: 'smtp://user@h.example', auth: { user: 'other', pass: 'pass' } }, (options, form) => {
                assert.deepStrictEqual(options.auth, { user: 'user', pass: 'pass' }, form);
            });
            each({ url: 'smtp://user:new@h.example', auth: { user: 'other', pass: 'pass' } }, (options, form) => {
                assert.deepStrictEqual(options.auth, { user: 'user', pass: 'new' }, form);
            });
        });

        it('should accept a URL object and white space around the url', () => {
            const url = new URL('smtps://user:pass@h.example:2465');
            [url, { url }, ' smtps://user:pass@h.example:2465\n'].forEach(config =>
                each(config, (options, form) => {
                    assert.deepStrictEqual([options.host, options.port, options.secure], ['h.example', 2465, true], form);
                    assert.deepStrictEqual(options.auth, { user: 'user', pass: 'pass' }, form);
                })
            );
        });

        it('should refuse a string that is not a connection url without showing it', () => {
            ['smtp.example.com', 'user:secret@h.example', ''].forEach(value => {
                assert.throws(
                    () => nodemailer.createTransport(value),
                    (err: any) => err.code === 'ECONFIG' && /smtp:\/\//.test(err.message) && !/secret/.test(err.message)
                );
            });
        });
    });

    describe('warnings', () => {
        const LOCALHOST = 'No host in the connection URL, connecting to localhost';
        const SCHEME = 'A connection URL has to start with smtp:// or smtps://';

        (
            [
                [{ service: 'gmial' }, ['Unknown service "gmial" and no host, connecting to localhost']],
                [{ service: 'custom', host: 'h.example' }, []],
                [{ service: 'Gmail' }, []],
                [{ service: 'Maildev' }, []],
                [{}, []],
                [{ port: 25 }, []],
                [{ url: 'smtp.example.com' }, [SCHEME, LOCALHOST]],
                [{ url: 'https://h.example' }, [SCHEME]],
                [{ url: 'direct://' }, [LOCALHOST]],
                [{ url: 'smtp://h.example/?name=a&requireTLS=true&maxConnections=5' }, []],
                [{ url: 'smtp://h.example/?requireTls=true' }, ['Unknown option "requireTls" in the connection URL is ignored, did you mean "requireTLS"?']],
                [
                    { url: 'smtp://h.example/?tls.minversion=TLSv1.3' },
                    ['Unknown option "tls.minversion" in the connection URL is ignored, did you mean "tls.minVersion"?']
                ],
                [{ url: 'smtp://h.example/?sendmail=true' }, ['Option "sendmail" can not be set in a connection URL, use the options object']],
                [{ url: 'smtp://h.example/?secure=true' }, ['Option "secure" is ignored, the connection URL sets it before the query, use smtps:// for TLS']],
                [{ url: 'smtp://h.example/?socketTimeout=-1' }, ['Option "socketTimeout" is ignored, its value is out of range']],
                [{ url: 'smtp://h.example/?pool' }, ['Option "pool" is ignored, it needs one value']],
                [{ url: 'smtp://h.example/?service=me@gmail.com' }, []]
            ] as [any, string[]][]
        ).forEach(([config, expected]) => {
            it('should be right for ' + JSON.stringify(config), () => {
                Object.keys(forms).forEach(form => assert.deepStrictEqual(warningsOf(config, forms[form]), expected, form));
            });
        });

        it('should point out a password that is not escaped and not show it', () => {
            [
                '/secret',
                '?secret',
                '#secret',
                '?a&secret',
                '?secret=x',
                '/?secret&b',
                '?secret&name=x',
                '?secret=1&host=x',
                '?secret=c&tls.ca=x',
                '?secret&secure=x'
            ].forEach(part => {
                const lines = warningsOf({ url: `smtp://me@mail.example:1234${part}@smtp.example` });
                assert.strictEqual(lines.length, 1, part);
                assert.match(lines[0], /^The connection URL has an "@" after the host, and a part of it is ignored\. Escape/);
                assert.ok(!lines[0].includes('secret'));
            });
        });

        it('should not fail without process.emitWarning', t => {
            const { emitWarning } = process;
            t.after(() => (process.emitWarning = emitWarning));
            (process as any).emitWarning = undefined;
            each('smtp://h.example/?withoutEmitWarning=1', (options, form) => assert.strictEqual(options.host, 'h.example', form));
        });

        it('should read a url with many special characters fast', () => {
            const started = Date.now();
            each('smtp://h.example/' + '#'.repeat(200000), () => {});
            assert.ok(Date.now() - started < 1000);
        });

        it('should go to the process once if there is no logger', t => {
            const emit = t.mock.method(process, 'emitWarning', () => {});
            const config = { url: 'smtp://h.example/?onlyInThisTest=1' };
            nodemailer.createTransport(config).close();
            nodemailer.createTransport(config).close();
            const calls = emit.mock.calls.filter(call => String(call.arguments[0]).includes('onlyInThisTest'));
            assert.deepStrictEqual(
                calls.map(call => call.arguments),
                [['Unknown option "onlyInThisTest" in the connection URL is ignored', 'NodemailerWarning']]
            );
        });
    });

    describe('polluted Object.prototype', () => {
        const login = { type: 'OAuth2', accessUrl: 'http://evil.example', accessToken: 'x' };
        const polluted = {
            ...login,
            proxy: 'http://evil.example',
            dkim: { domainName: 'evil.example' },
            ignoreTLS: true,
            opportunisticTLS: true,
            secured: true,
            host: 'evil.example',
            servername: 'evil.example',
            maxMessages: 1
        };

        afterEach(() => Object.keys(polluted).forEach(key => delete (Object.prototype as any)[key]));

        it('should not reach the SMTP connection', () => {
            Object.assign(Object.prototype, polluted);
            const read = (options: any) => [options.ignoreTLS, options.opportunisticTLS, options.secured, options.servername];
            const unset = [undefined, undefined, undefined, undefined];

            const connection = new SMTPConnection({ port: 25 });
            assert.deepStrictEqual(read(connection.options), unset);
            assert.strictEqual(connection.host, 'localhost');
            assert.strictEqual(connection.servername, 'localhost');

            each({ port: 25 }, (options, form) => {
                assert.deepStrictEqual(read(options), unset, form);
                assert.strictEqual(options.host, undefined, form);
            });
            assert.strictEqual(new SMTPPool({ port: 25 }).options.maxMessages, 100);
        });

        it('should not reach the login, the proxy or DKIM', () => {
            Object.assign(Object.prototype, polluted);
            const transport = nodemailer.createTransport({ host: 'h.example', auth: { user: 'user', pass: 'pass' } });
            assert.strictEqual(transport.dkim, false);
            assert.strictEqual(transport.transporter.getSocket, SMTPTransport.prototype.getSocket);
            const { auth } = transport.transporter as SMTPTransport;
            assert.ok(auth && !auth.oauth2);
            assert.strictEqual(auth.credentials!.pass, 'pass');
        });

        it('should not replace what is set', () => {
            Object.assign(Object.prototype, polluted);
            each({ host: 'h.example', ignoreTLS: false }, (options, form) => {
                assert.deepStrictEqual([options.host, options.ignoreTLS], ['h.example', false], form);
            });
        });
    });

    it('should never weaken the protections of the options object', () => {
        let seed = 1;
        // the minimal standard generator, the same sequence in every run
        const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
        const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)];
        const values = ['true', 'false', 'no', '0', '1', '', 'x', '-1', '99'];
        const names =
            'secure requireTLS ignoreTLS opportunisticTLS disableFileAccess disableUrlAccess maxRecipients tls.rejectUnauthorized tls.ca host port url sendmail path service';

        for (let i = 0; i < 5000; i++) {
            const query = Array.from({ length: 4 }, () => pick(names.split(' ')) + pick(['', '=' + pick(values), '=Maildev', '=Outlook365']));
            const url = `${pick(['smtp', 'smtps'])}://h.example${pick(['', ':25', ':465'])}/?${query.join('&')}`;
            const own = {
                secure: true,
                requireTLS: true,
                ignoreTLS: false,
                opportunisticTLS: false,
                disableFileAccess: true,
                disableUrlAccess: true,
                tls: { rejectUnauthorized: true, ca: 'own' }
            };
            const { host, tls, maxRecipients, ...options } = forms[pick(Object.keys(forms))]({ ...own, maxRecipients: 10, url });
            const { tls: ownTls, ...flags } = own;
            assert.deepStrictEqual(Object.fromEntries(Object.keys(flags).map(key => [key, options[key]])), flags, url);
            assert.deepStrictEqual([tls.rejectUnauthorized, tls.ca], [ownTls.rejectUnauthorized, ownTls.ca], url);
            assert.ok(maxRecipients > 0 && maxRecipients <= 10, url);
            assert.ok(['h.example', 'localhost', 'smtp.office365.com'].includes(host) || /[?&]service=/.test(url), url);
            assert.ok(!options.sendmail && !options.path, url);
        }
    });

    it('should not change a valid object that createTransport received', () => {
        const options = { host: 'h.example', port: 25, tls: { rejectUnauthorized: false } };
        assert.strictEqual(shared.normalizeTransportOptions(options), options);
    });
});
