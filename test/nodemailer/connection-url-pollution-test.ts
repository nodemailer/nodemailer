import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { SMTPServer } from 'smtp-server';
import type { AddressInfo } from 'node:net';
import nodemailer from '../../src/nodemailer.js';
import * as shared from '../../src/shared/index.js';

const FILE = fileURLToPath(import.meta.url);

// GHSA-hx48-g5f7-gf47: an option of the connection url was dropped when a separate prototype
// pollution bug had put a property of the same name on Object.prototype
describe('Connection url options and a polluted Object.prototype', () => {
    const proto = Object.prototype as { [key: string]: any };
    const polluted = new Set<string>();

    const pollute = (values: { [key: string]: any }) => {
        Object.keys(values).forEach(key => {
            polluted.add(key);
            proto[key] = values[key];
        });
    };

    afterEach(() => {
        polluted.forEach(key => delete proto[key]);
        polluted.clear();
    });

    [false, 0, '', null, undefined].forEach(value => {
        it('should keep the options of the url for the inherited value ' + JSON.stringify(value), () => {
            pollute({ disableFileAccess: value, disableUrlAccess: value, requireTLS: value, maxRecipients: value });
            const options = shared.parseConnectionUrl('smtp://localhost/?disableFileAccess=true&disableUrlAccess=true&requireTLS=true&maxRecipients=5');
            const own = Object.fromEntries(Object.entries(options));
            assert.deepStrictEqual(own, {
                secure: false,
                host: 'localhost',
                disableFileAccess: true,
                disableUrlAccess: true,
                requireTLS: true,
                maxRecipients: 5
            });
        });
    });

    it('should keep the tls options of the url', () => {
        pollute({ rejectUnauthorized: false });
        const options = shared.parseConnectionUrl('smtp://localhost/?tls.rejectUnauthorized=true');
        assert.deepStrictEqual(Object.entries(options.tls as object), [['rejectUnauthorized', true]]);
    });

    it('should not read from or write to an inherited tls object', () => {
        const inherited = { rejectUnauthorized: false };
        pollute({ tls: inherited });

        const parsed = shared.parseConnectionUrl('smtp://localhost/?tls.rejectUnauthorized=true&tls.servername=example.com');
        const assigned = shared.assign({}, { tls: { rejectUnauthorized: true, servername: 'example.com' } });

        [parsed.tls, assigned.tls].forEach(tls => {
            assert.notStrictEqual(tls, inherited);
            assert.deepStrictEqual({ ...tls }, { rejectUnauthorized: true, servername: 'example.com' });
        });
        assert.deepStrictEqual(inherited, { rejectUnauthorized: false });
    });

    it('should not let the query replace what the url itself sets', () => {
        const options = shared.parseConnectionUrl('smtps://user:pass@example.com:465/?host=evil.example&port=25&secure=false&auth=x&__proto__=x');
        assert.deepStrictEqual(options, { secure: true, port: 465, host: 'example.com', auth: { user: 'user', pass: 'pass' } });
    });

    describe('sending', () => {
        let server: any;
        let host: string;
        let logins: number;

        beforeEach(async () => {
            logins = 0;
            server = new SMTPServer({
                disabledCommands: ['STARTTLS'],
                allowInsecureAuth: true,
                logger: false,
                onAuth(auth: any, session: any, callback: any) {
                    logins++;
                    callback(null, { user: 'user' });
                }
            });
            server.on('error', () => false);
            await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
            host = '127.0.0.1:' + (server.server.address() as AddressInfo).port;
        });

        afterEach(() => new Promise<void>(resolve => server.close(() => resolve())));

        [{}, { pool: true as const }, { streamTransport: true as const, buffer: true }, { jsonTransport: true as const }].forEach(options => {
            it('should reject file and url content with ' + JSON.stringify(options), async () => {
                pollute({ disableFileAccess: false, disableUrlAccess: false });
                const transport = nodemailer.createTransport({
                    ...options,
                    url: `smtp://user:pass@${host}/?disableFileAccess=true&disableUrlAccess=true`
                } as any);
                const send = (attachment: { path: string }) => transport.sendMail({ from: 'a@example.com', to: 'b@example.com', attachments: [attachment] });
                await assert.rejects(send({ path: FILE }), /File access rejected/);
                await assert.rejects(send({ path: 'http://127.0.0.1:1/' }), /Url access rejected/);
                transport.close();
            });
        });

        it('should not log in without TLS when the url sets requireTLS', async () => {
            pollute({ requireTLS: false });
            const transport = nodemailer.createTransport(`smtp://user:pass@${host}/?requireTLS=true`);
            await assert.rejects(transport.sendMail({ from: 'a@example.com', to: 'b@example.com', text: 'x' }), { code: 'ETLS' });
            assert.strictEqual(logins, 0);
        });
    });
});
