import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import nodemailer from '../../src/nodemailer.js';
import { startRawServerAsync as withRawServer, closeRawServer } from '../smtp-connection/raw-smtp-server.js';

describe('Well-known services without STARTTLS on the wire', () => {
    for (const pool of [false, true]) {
        // somebody on the network path removes STARTTLS from the EHLO reply (GHSA-66j7-cqp9-q65m)
        it(`should not send credentials to a server that hides STARTTLS, ${pool ? 'pool' : 'single connection'}`, async () => {
            const server = await withRawServer({ EHLO: '250-smtp.office365.com\r\n250 AUTH LOGIN PLAIN\r\n' });
            const transporter = nodemailer.createTransport({
                service: 'Outlook365',
                pool,
                auth: { user: 'user@example.com', pass: 'secret' },
                getSocket: (options: unknown, callback: (err: Error | null, socketOptions: { connection: net.Socket }) => void) => {
                    const connection = net.connect(server.port, '127.0.0.1', () => callback(null, { connection }));
                }
            } as any);
            try {
                await assert.rejects(transporter.sendMail({ from: 'user@example.com', to: 'to@example.com', text: 'x' }), { code: 'ETLS' });
            } finally {
                transporter.close();
                await closeRawServer(server);
            }
            assert.deepStrictEqual(
                server.commands.map(command => command.split(' ')[0]).filter(command => command !== 'QUIT'),
                ['EHLO', 'STARTTLS']
            );
        });
    }
});
