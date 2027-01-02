import { describe, it, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import dns from 'node:dns';
import SMTPConnection from '../../src/smtp-connection/index.js';
import SMTPTransport from '../../src/smtp-transport/index.js';
import * as shared from '../../src/shared/index.js';
import { closeRawServer as closeServer, createClient, startRawServerAsync as rawServer, type RawServer } from './raw-smtp-server.js';
import { captureLogger, freePort, startServer } from '../smtp-transport/smtp-fixtures.js';
import { closed } from '../helpers/wait.js';
import type { NodemailerError } from '../../src/errors.js';

const EHLO_WITH_STARTTLS = '250-test\r\n250-STARTTLS\r\n250-PIPELINING\r\n250-SIZE 1000\r\n250 AUTH PLAIN LOGIN\r\n';

describe('SMTPConnection STARTTLS upgrade', { timeout: 10000 }, () => {
    it('keeps the extensions of the plaintext session but not AUTH when opportunisticTLS falls back', async () => {
        const server = await rawServer({ EHLO: EHLO_WITH_STARTTLS, STARTTLS: '454 4.7.0 TLS not available\r\n' });
        try {
            const client = createClient(server, { ignoreTLS: false, opportunisticTLS: true });
            await new Promise<void>((resolve, reject) => {
                client.once('error', reject);
                client.connect(() => resolve());
            });

            assert.strictEqual(client.secure, false);
            // credentials are not sent over a connection that failed to encrypt
            assert.strictEqual(client.allowsAuth, false);
            assert.deepStrictEqual(client._supportedAuth, []);
            assert.deepStrictEqual(client._supportedExtensions, ['PIPELINING', 'SIZE']);
            assert.strictEqual(client._maxAllowedSize, 1000);
            client.close();
        } finally {
            await closeServer(server);
        }
    });

    it('times out a TLS handshake the server never completes', async () => {
        // the server agrees to STARTTLS and then never answers the client hello
        const server = await rawServer({
            EHLO: EHLO_WITH_STARTTLS,
            STARTTLS: '220 2.0.0 Ready to start TLS\r\n',
            // the client hello is binary, a line break in it must not make the server answer
            DEFAULT: false
        });
        try {
            const client = createClient(server, { ignoreTLS: false, greetingTimeout: 300, socketTimeout: 60 * 1000 });
            const started = Date.now();
            const err = await new Promise<NodemailerError>((resolve, reject) => {
                client.once('error', resolve);
                client.connect(() => reject(new Error('connected')));
            });

            assert.strictEqual(err.code, 'ETIMEDOUT');
            assert.strictEqual(err.message, 'TLS handshake timed out');
            assert.ok(Date.now() - started < 5000, `took ${Date.now() - started}ms`);
        } finally {
            await closeServer(server);
        }
    });

    it('warns about plaintext that follows the STARTTLS response', async () => {
        const { logger, lines } = captureLogger();
        // the injected line must never be read as a response of the TLS session
        const server = await rawServer({ EHLO: EHLO_WITH_STARTTLS, STARTTLS: '220 2.0.0 Ready to start TLS\r\n250 injected\r\n' });
        try {
            const client = createClient(server, { ignoreTLS: false, greetingTimeout: 300, logger: logger as any });
            await new Promise<void>(resolve => {
                client.once('error', () => resolve());
                client.connect(() => resolve());
            });

            const warnings = lines.filter(line => line.level === 'warn').map(line => line.message);
            assert.ok(warnings.includes('Discarded 12 bytes received in plaintext after the STARTTLS response'), warnings.join('; '));
        } finally {
            await closeServer(server);
        }
    });
});

describe('SMTPConnection close', { timeout: 20000 }, () => {
    it('destroys the socket when the server never closes its side', async () => {
        // the server answers the session but ignores the FIN of the client
        const sockets = new Set<net.Socket>();
        const server = net.createServer({ allowHalfOpen: true }, socket => {
            sockets.add(socket);
            socket.on('error', () => false);
            socket.write('220 test ESMTP\r\n');
            socket.on('data', chunk => {
                if (/^EHLO /i.test(chunk.toString())) {
                    socket.write('250 test\r\n');
                }
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        try {
            const client = createClient({ port: (server.address() as net.AddressInfo).port } as RawServer);
            await new Promise<void>((resolve, reject) => {
                client.once('error', reject);
                client.connect(() => resolve());
            });

            const socket = client._socket as net.Socket;
            client.close();
            assert.ok(!socket.destroyed, 'close() ends the socket gracefully first');
            await new Promise<void>(resolve => socket.once('close', () => resolve()));
        } finally {
            for (const socket of sockets) {
                socket.destroy();
            }
            await new Promise(resolve => server.close(resolve));
        }
    });

    it('closes the TLS socket of an upgraded connection, not the plain socket it wraps', async () => {
        // the fixture disables STARTTLS by default, this test needs the upgrade
        const ts = await startServer({ disabledCommands: ['AUTH'] });
        try {
            const client = new SMTPConnection({
                port: ts.port,
                host: '127.0.0.1',
                tls: { rejectUnauthorized: false }
            });
            await new Promise<void>((resolve, reject) => {
                client.once('error', reject);
                client.connect(() => resolve());
            });
            assert.ok(client.secure, 'the connection was upgraded');

            const tlsSocket = client._socket as tls.TLSSocket & { socket?: net.Socket | undefined; _parent?: net.Socket | undefined };
            // Node 27 exposes the wrapped plain socket as `.socket`, give older versions the same shape
            if (!tlsSocket.socket) {
                tlsSocket.socket = tlsSocket._parent;
            }

            client.close();
            assert.strictEqual(tlsSocket.listenerCount('data'), 0, 'the TLS socket no longer feeds the closed connection');
            await closed(tlsSocket);
        } finally {
            await ts.close();
        }
    });
});

describe('SMTPConnection error logging', { timeout: 10000 }, () => {
    it('logs the error message as is, without reading the server response as a format string', async () => {
        const { logger, lines } = captureLogger();

        const server = await rawServer({ EHLO: '421 4.4.2 %s closing\r\n' });
        try {
            const client = createClient(server, { logger: logger as any });
            const err = await new Promise<NodemailerError>((resolve, reject) => {
                client.once('error', resolve);
                client.connect(() => reject(new Error('connected')));
            });
            assert.deepStrictEqual(
                lines.filter(line => ['warn', 'error', 'fatal'].includes(line.level)).map(line => line.message),
                [err.message]
            );
        } finally {
            await closeServer(server);
        }
    });
});

describe('SMTPConnection connecting', { timeout: 20000 }, () => {
    // resolve4 and resolve6 answer with the given addresses, or never when the value is null
    let originalResolver: any;
    const stubResolver = (answers: { [family: string]: string[] | null }) => {
        (dns as any).Resolver = class {
            resolve4(hostname: string, callback: (err: Error | null, addresses?: string[]) => void) {
                if (answers[4]) {
                    setImmediate(() => callback(null, answers[4] as string[]));
                }
            }
            resolve6(hostname: string, callback: (err: Error | null, addresses?: string[]) => void) {
                if (answers[6]) {
                    setImmediate(() => callback(null, answers[6] as string[]));
                }
            }
            cancel() {
                // nothing to cancel
            }
        };
    };

    beforeEach(() => {
        originalResolver = dns.Resolver;
        shared.dnsCache.clear();
    });
    afterEach(() => {
        (dns as any).Resolver = originalResolver;
        shared.dnsCache.clear();
    });

    const connectError = (client: SMTPConnection): Promise<NodemailerError> =>
        new Promise((resolve, reject) => {
            client.once('error', resolve);
            client.connect(() => reject(new Error('connected')));
        });

    it('counts the DNS lookup against the connection timeout', async () => {
        stubResolver({ 4: null, 6: null });
        const client = new SMTPConnection({
            host: 'silent.example.test',
            port: 25,
            connectionTimeout: 300,
            dnsTimeout: 30000,
            logger: false
        });
        const started = Date.now();
        const err = await connectError(client);
        assert.strictEqual(err.code, 'EDNS');
        assert.ok(Date.now() - started < 3000, `took ${Date.now() - started}ms`);
    });

    it('keeps the system error code of a failed connection', async () => {
        const port = await freePort();
        const err = await connectError(new SMTPConnection({ host: '127.0.0.1', port, logger: false }));
        assert.strictEqual(err.code, 'ESOCKET');
        assert.strictEqual(err.originalCode, 'ECONNREFUSED');
    });

    it('tells the greeting timeout apart from the other timeouts', async () => {
        const server = await rawServer({ greeting: false });
        try {
            const err = await connectError(createClient(server, { greetingTimeout: 200 }));
            assert.strictEqual(err.code, 'ETIMEDOUT');
            assert.strictEqual(err.timeoutType, 'GREETING_TIMEOUT');
        } finally {
            await closeServer(server);
        }
    });

    it('enables TCP keepalive with a short idle delay and turns Nagle off', async t => {
        const calls: unknown[][] = [];
        const noDelay: unknown[][] = [];
        const setKeepAlive = net.Socket.prototype.setKeepAlive;
        const setNoDelay = net.Socket.prototype.setNoDelay;
        t.mock.method(net.Socket.prototype, 'setKeepAlive', function (this: net.Socket, ...args: unknown[]) {
            calls.push(args);
            return setKeepAlive.apply(this, args as [boolean, number]);
        });
        t.mock.method(net.Socket.prototype, 'setNoDelay', function (this: net.Socket, ...args: unknown[]) {
            noDelay.push(args);
            return setNoDelay.apply(this, args as [boolean]);
        });
        const server = await rawServer({});
        try {
            const client = createClient(server);
            await new Promise<void>((resolve, reject) => {
                client.once('error', reject);
                client.connect(() => resolve());
            });
            client.close();
            assert.ok(calls.length >= 1);
            assert.strictEqual(calls[0][0], true);
            assert.ok(Number(calls[0][1]) > 0 && Number(calls[0][1]) <= 60 * 1000, `delay ${calls[0][1]}`);
            assert.deepStrictEqual(noDelay, [[true]]);
        } finally {
            await closeServer(server);
        }
    });

    it('moves on to IPv4 quickly when the IPv6 address does not answer', async t => {
        // 100::1 is in the IPv6 discard prefix, a connection to it never completes
        stubResolver({ 4: ['127.0.0.1'], 6: ['100::1'] });
        const connectOptions: any[] = [];
        const connect = net.connect;
        t.mock.method(net, 'connect', (...args: any[]) => {
            connectOptions.push(args[0]);
            return (connect as any)(...args);
        });
        const server = await rawServer({});
        try {
            const client = new SMTPConnection({
                host: 'dualstack.example.test',
                port: server.port,
                allowInternalNetworkInterfaces: true,
                ignoreTLS: true,
                connectionTimeout: 15000,
                logger: false
            });
            const started = Date.now();
            await new Promise<void>((resolve, reject) => {
                client.once('error', reject);
                client.connect(() => resolve());
            });
            assert.ok(Date.now() - started < 5000, `took ${Date.now() - started}ms`);
            client.close();

            // both families are handed to net.connect at once, IPv6 first
            assert.strictEqual(connectOptions.length, 1);
            assert.strictEqual(connectOptions[0].autoSelectFamily, true);
            const addresses = await new Promise<any>(resolve =>
                connectOptions[0].lookup('dualstack.example.test', { all: true }, (err: any, all: any) => resolve(err || all))
            );
            assert.deepStrictEqual(addresses, [
                { address: '100::1', family: 6 },
                { address: '127.0.0.1', family: 4 }
            ]);
        } finally {
            await closeServer(server);
        }
    });

    it('times out once connectionTimeout has passed when no address answers', async t => {
        // #1891: every address used to get a whole connectionTimeout of its own.
        // 192.0.2.0/24 is a documentation range, connections to it do not complete
        stubResolver({ 4: ['192.0.2.1', '192.0.2.2', '192.0.2.3'], 6: [] });
        const client = new SMTPConnection({
            host: 'unreachable.example.test',
            port: 25,
            connectionTimeout: 600,
            logger: false
        });
        const started = Date.now();
        const err = await connectError(client);
        const elapsed = Date.now() - started;
        if (err.code !== 'ETIMEDOUT') {
            // a host without a route to the range fails right away, nothing to time
            t.skip(`no address hangs here: ${err.code}`);
            return;
        }
        assert.strictEqual(err.timeoutType, 'CONNECT_TIMEOUT');
        assert.ok(elapsed >= 550 && elapsed < 1000, `took ${elapsed}ms`);
    });
});

describe('SMTPConnection idle close and deadlines', { timeout: 10000 }, () => {
    it('ends without an error when the server closes an idle connection', async () => {
        const server = await rawServer({});
        try {
            const client = createClient(server);
            await new Promise<void>((resolve, reject) => {
                client.once('error', reject);
                client.connect(() => resolve());
            });
            const errors: Error[] = [];
            client.on('error', err => errors.push(err));
            const ended = new Promise(resolve => client.once('end', resolve));
            server.closeAll();
            await ended;
            assert.deepStrictEqual(errors, []);
        } finally {
            await closeServer(server);
        }
    });

    it('counts the time a proxy took against connectionTimeout', async () => {
        // the custom socket provider takes most of the time, connecting gets what is left.
        // 192.0.2.1 is in a documentation range, a connection to it does not complete
        const transport = new SMTPTransport({
            host: '192.0.2.1',
            port: 25,
            connectionTimeout: 700,
            logger: false,
            getSocket(options, callback) {
                setTimeout(() => callback(null, false), 500);
            }
        });
        const started = Date.now();
        const err = await new Promise<any>(resolve => transport.verify(err => resolve(err)));
        assert.ok(err);
        assert.ok(Date.now() - started < 1100, `took ${Date.now() - started}ms`);
    });
});

describe('SMTPConnection 421 replies', { timeout: 10000 }, () => {
    // the server answers the command with 421 but keeps the connection open, the client is the
    // one that has to stop waiting for the replies to the commands it sent along
    const sendOnce = (client: SMTPConnection) =>
        new Promise<{ err: NodemailerError | null; calls: number }>(resolve => {
            let calls = 0;
            client.send({ from: 'sender@example.com', to: ['a@example.com', 'b@example.com'] }, 'Subject: x\r\n\r\nhi\r\n', err => {
                calls++;
                setTimeout(() => resolve({ err, calls }), 50);
            });
        });

    for (const pipelining of [true, false]) {
        it(`ends the session on a 421 to RCPT TO ${pipelining ? 'with' : 'without'} PIPELINING`, async () => {
            const server = await rawServer({
                EHLO: pipelining ? '250-test\r\n250 PIPELINING\r\n' : '250 test\r\n',
                RCPT: '421 4.3.2 shutting down\r\n',
                DATA: false
            });
            try {
                const client = createClient(server);
                await new Promise<void>((resolve, reject) => {
                    client.once('error', reject);
                    client.connect(() => resolve());
                });
                const errors: Error[] = [];
                client.on('error', err => errors.push(err));
                const ended = new Promise(resolve => client.once('end', resolve));

                const { err, calls } = await sendOnce(client);
                assert.ok(err);
                assert.strictEqual(calls, 1);
                assert.strictEqual(err.responseCode, 421);
                await ended;
                assert.deepStrictEqual(errors, []);
            } finally {
                await closeServer(server);
            }
        });
    }

    it('keeps the error code of the command a 421 answered', async () => {
        const server = await rawServer({ EHLO: '250-test\r\n250 AUTH PLAIN\r\n', AUTH: '421 4.3.2 shutting down\r\n' });
        try {
            const client = createClient(server);
            await new Promise<void>((resolve, reject) => {
                client.once('error', reject);
                client.connect(() => resolve());
            });
            const ended = new Promise(resolve => client.once('end', resolve));
            const err = await new Promise<NodemailerError | null>(resolve => client.login({ user: 'user', pass: 'pass' }, err => resolve(err)));
            assert.ok(err);
            assert.strictEqual(err.code, 'EAUTH');
            assert.strictEqual(err.responseCode, 421);
            await ended;
        } finally {
            await closeServer(server);
        }
    });
});

describe('SMTPConnection connect()', { timeout: 10000 }, () => {
    it('refuses a second call instead of opening another socket', async () => {
        const server = await rawServer({});
        let connections = 0;
        server.on('connection', () => connections++);
        try {
            const client = createClient(server);
            await new Promise<void>((resolve, reject) => {
                client.once('error', reject);
                client.connect(() => resolve());
            });
            const err = await new Promise<NodemailerError | null | undefined>(resolve => client.connect(err => resolve(err)));
            assert.ok(err);
            assert.strictEqual(err.code, 'ECONNECTION');
            assert.strictEqual(connections, 1);

            // the first connection is still usable
            await new Promise<void>((resolve, reject) => client.reset(err => (err ? reject(err) : resolve())));
            client.close();
        } finally {
            await closeServer(server);
        }
    });
});

describe('SMTPConnection STARTTLS and connectionTimeout', { timeout: 10000 }, () => {
    it('limits a STARTTLS handshake by what is left of connectionTimeout', async () => {
        // the server agrees to STARTTLS and then never answers the client hello
        const server = await rawServer({
            EHLO: EHLO_WITH_STARTTLS,
            STARTTLS: '220 2.0.0 Ready to start TLS\r\n',
            // the client hello is binary, a line break in it must not make the server answer
            DEFAULT: false
        });
        try {
            const client = createClient(server, { ignoreTLS: false, connectionTimeout: 400, greetingTimeout: 30 * 1000 });
            const started = Date.now();
            const err = await new Promise<NodemailerError>((resolve, reject) => {
                client.once('error', resolve);
                client.connect(() => reject(new Error('connected')));
            });
            assert.strictEqual(err.timeoutType, 'UPGRADE_TIMEOUT');
            assert.ok(Date.now() - started < 2000, `took ${Date.now() - started}ms`);
        } finally {
            await closeServer(server);
        }
    });

    it('counts the wait for the greeting against connectionTimeout', async () => {
        // a server that pauses before its greeting for longer than connecting may take
        const server = await rawServer({
            greeting: (line, socket) => {
                setTimeout(() => socket.write('220 test ESMTP\r\n'), 1500);
                return false;
            }
        });
        try {
            const client = createClient(server, { connectionTimeout: 400, greetingTimeout: 30 * 1000 });
            const started = Date.now();
            const err = await new Promise<NodemailerError>((resolve, reject) => {
                client.once('error', resolve);
                client.connect(() => reject(new Error('connected')));
            });
            assert.strictEqual(err.timeoutType, 'GREETING_TIMEOUT');
            assert.ok(Date.now() - started < 1200, `took ${Date.now() - started}ms`);
        } finally {
            await closeServer(server);
        }
    });
});

describe('SMTPConnection EHLO extension parsing', { timeout: 10000 }, () => {
    for (const [label, ehlo] of [
        ['single-line greeting', '250 smtp-starttls.example.com Hello auth dsn size 100 pipelining 8bitmime smtputf8 requiretls\r\n'],
        ['multi-line greeting', '250-mx-starttls.example.com Hello auth dsn size 500 pipelining 8bitmime smtputf8 requiretls\r\n250 HELP\r\n']
    ]) {
        it('does not read extensions or STARTTLS from a ' + label, async () => {
            const server = await rawServer({ EHLO: ehlo });
            try {
                const client = createClient(server, { ignoreTLS: false });
                await new Promise<void>((resolve, reject) => {
                    client.once('error', reject);
                    client.connect(() => resolve());
                });

                assert.ok(!server.commands.includes('STARTTLS'), 'STARTTLS must not be sent for ' + JSON.stringify(ehlo));
                assert.strictEqual(client.allowsAuth, false);
                assert.deepStrictEqual(client._supportedAuth, []);
                assert.deepStrictEqual(client._supportedExtensions, []);
                assert.strictEqual(client._maxAllowedSize, 0);
                client.close();
            } finally {
                await closeServer(server);
            }
        });
    }

    it('ignores prefixed, suffixed, assigned and parameter tokens on EHLO extension lines', async () => {
        const ehlo = [
            '250-test',
            '250-X-STARTTLS',
            '250-STARTTLS-DISABLED',
            '250-NO-PIPELINING',
            '250-PIPELINING=NO',
            '250-X-DSN',
            '250-8BITMIME-EXT',
            '250-SMTPUTF8-OFF',
            '250-X-REQUIRETLS',
            '250-X-AUTH PLAIN',
            '250-AUTH-DISABLED',
            '250-X-SIZE 100',
            '250-SIZE-LIMIT 200',
            '250-SIZED',
            '250 X-CAPS STARTTLS AUTH DSN SIZE 300 PIPELINING 8BITMIME SMTPUTF8 REQUIRETLS',
            ''
        ].join('\r\n');
        const server = await rawServer({ EHLO: ehlo });
        try {
            const client = createClient(server, { ignoreTLS: false });
            await new Promise<void>((resolve, reject) => {
                client.once('error', reject);
                client.connect(() => resolve());
            });

            assert.ok(!server.commands.includes('STARTTLS'));
            assert.strictEqual(client.allowsAuth, false);
            assert.deepStrictEqual(client._supportedAuth, []);
            assert.deepStrictEqual(client._supportedExtensions, []);
            assert.strictEqual(client._maxAllowedSize, 0);
            client.close();
        } finally {
            await closeServer(server);
        }
    });

    it('parses valid EHLO extension keywords case-insensitively without duplicates', async () => {
        const ehlo = [
            '250-test',
            '250-size 2048',
            '250-Size 4096',
            '250-pipelining',
            '250-8bitmime',
            '250-dsn',
            '250-smtputf8',
            '250-requiretls',
            '250 auth',
            ''
        ].join('\r\n');
        const server = await rawServer({ EHLO: ehlo });
        try {
            const client = createClient(server);
            await new Promise<void>((resolve, reject) => {
                client.once('error', reject);
                client.connect(() => resolve());
            });

            assert.strictEqual(client.allowsAuth, true);
            assert.deepStrictEqual(client._supportedAuth, []);
            assert.deepStrictEqual(client._supportedExtensions, ['SMTPUTF8', 'DSN', '8BITMIME', 'REQUIRETLS', 'PIPELINING', 'SIZE']);
            assert.strictEqual(client._maxAllowedSize, 2048);
            client.close();
        } finally {
            await closeServer(server);
        }
    });

    it('parses extension lines after an empty greeting line and a bare SIZE keyword', async () => {
        const server = await rawServer({ EHLO: '250-\r\n250-SIZE\r\n250 PIPELINING\r\n' });
        try {
            const client = createClient(server);
            await new Promise<void>((resolve, reject) => {
                client.once('error', reject);
                client.connect(() => resolve());
            });

            assert.deepStrictEqual(client._ehloLines, ['SIZE', 'PIPELINING']);
            assert.deepStrictEqual(client._supportedExtensions, ['PIPELINING', 'SIZE']);
            assert.strictEqual(client._maxAllowedSize, 0);
            client.close();
        } finally {
            await closeServer(server);
        }
    });
});
