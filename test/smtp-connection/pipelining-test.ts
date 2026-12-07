import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type net from 'node:net';
import { closeRawServer as closeServer, createClient, startRawServerAsync, type RawReply, type RawServer, type RawServerScript } from './raw-smtp-server.js';
import type SMTPConnection from '../../src/smtp-connection/index.js';
import type { NodemailerError } from '../../src/errors.js';

const EHLO = '250-test\r\n250 PIPELINING\r\n';

const rawServer = (script: RawServerScript): Promise<RawServer> => startRawServerAsync({ EHLO, ...script });

async function connect(server: RawServer): Promise<SMTPConnection> {
    const client = createClient(server);
    await new Promise<void>((resolve, reject) => {
        client.once('error', reject);
        client.connect(() => resolve());
    });
    return client;
}

function send(client: SMTPConnection, to: string[]): Promise<{ err: NodemailerError | null; info: any }> {
    return new Promise(resolve => client.send({ from: 'sender@example.com', to }, 'Subject: test\r\n\r\nhello\r\n', (err, info) => resolve({ err, info })));
}

// RFC 2920: with PIPELINING the client sends MAIL FROM, every RCPT TO and DATA without waiting for
// the replies in between
describe('SMTPConnection envelope pipelining', { timeout: 10000 }, () => {
    it('sends the whole envelope before reading any reply', async () => {
        // the server answers nothing until DATA arrives, a client that waits for a reply in
        // between never gets there
        const server = await rawServer({
            MAIL: false,
            RCPT: false,
            DATA: (line, socket) => {
                socket.write('250 2.1.0 ok\r\n250 2.1.5 ok\r\n250 2.1.5 ok\r\n');
                return '354 go ahead\r\n';
            }
        });
        try {
            const client = await connect(server);
            const { err, info } = await send(client, ['a@example.com', 'b@example.com']);
            assert.ifError(err);
            assert.deepStrictEqual(info.accepted, ['a@example.com', 'b@example.com']);
            assert.deepStrictEqual(server.commands.slice(1), ['MAIL FROM:<sender@example.com>', 'RCPT TO:<a@example.com>', 'RCPT TO:<b@example.com>', 'DATA']);
            assert.strictEqual(server.messages.length, 1);
            client.close();
        } finally {
            await closeServer(server);
        }
    });

    it('reports the recipients the server rejected', async () => {
        const server = await rawServer({ RCPT: line => (/missing/.test(line) ? '550 5.1.1 no such user\r\n' : '250 2.1.5 ok\r\n') });
        try {
            const client = await connect(server);
            const { err, info } = await send(client, ['a@example.com', 'missing@example.com']);
            assert.ifError(err);
            assert.deepStrictEqual(info.accepted, ['a@example.com']);
            assert.deepStrictEqual(info.rejected, ['missing@example.com']);
            client.close();
        } finally {
            await closeServer(server);
        }
    });

    it('reports a rejected sender after reading the replies sent along with it', async () => {
        const server = await rawServer({
            MAIL: '550 5.7.1 sender refused\r\n',
            RCPT: '503 5.5.1 need MAIL first\r\n',
            DATA: '503 5.5.1 need RCPT first\r\n'
        });
        try {
            const client = await connect(server);
            const { err } = await send(client, ['a@example.com']);
            assert.ok(err);
            assert.strictEqual(err.code, 'EENVELOPE');
            assert.strictEqual(err.command, 'MAIL FROM');
            assert.strictEqual(err.responseCode, 550);

            // every reply was read, the next message is answered with its own replies
            const second = await send(client, ['a@example.com']);
            assert.ok(second.err);
            assert.strictEqual(second.err.command, 'MAIL FROM');
            client.close();
        } finally {
            await closeServer(server);
        }
    });

    it('reports a closing server right away', async () => {
        const server = await rawServer({
            MAIL: (line, socket) => {
                socket.end('421 4.3.2 shutting down\r\n');
            },
            RCPT: false,
            DATA: false
        });
        try {
            const client = await connect(server);
            client.on('error', () => false);
            const { err } = await send(client, ['a@example.com']);
            assert.ok(err);
            assert.strictEqual(err.responseCode, 421);
            assert.strictEqual(err.command, 'MAIL FROM');
        } finally {
            await closeServer(server);
        }
    });

    it('ends the data mode of a server that accepted DATA without a recipient', async () => {
        // a server must refuse DATA once every recipient was rejected, this one does not
        const server = await rawServer({
            RCPT: line => (/missing/.test(line) ? '550 5.1.1 no such user\r\n' : '250 2.1.5 ok\r\n'),
            DATA_END: () => (server.messages[server.messages.length - 1] === '' ? '554 5.5.1 no valid recipients\r\n' : '250 2.0.0 queued\r\n')
        });
        try {
            const client = await connect(server);
            const { err } = await send(client, ['missing@example.com']);
            assert.ok(err);
            assert.strictEqual(err.code, 'EENVELOPE');
            assert.deepStrictEqual(err.rejected, ['missing@example.com']);
            // the data mode was ended with nothing in it
            assert.deepStrictEqual(server.messages, ['']);

            const second = await send(client, ['a@example.com']);
            assert.ifError(second.err);
            client.close();
        } finally {
            await closeServer(server);
        }
    });

    it('drops the connection instead of ending data mode after a refused sender', async () => {
        // a server that refuses MAIL FROM and still takes DATA could deliver whatever follows
        const server = await rawServer({ MAIL: '550 5.7.1 sender refused\r\n', RCPT: '250 2.1.5 ok\r\n', DATA: '354 go ahead\r\n' });
        try {
            const client = await connect(server);
            const ended = new Promise(resolve => client.once('end', resolve));
            const { err } = await send(client, ['a@example.com']);
            assert.ok(err);
            assert.strictEqual(err.command, 'MAIL FROM');
            await ended;
            assert.deepStrictEqual(server.messages, []);
        } finally {
            await closeServer(server);
        }
    });
});

// gh-1937: a server that refuses part of a pipelined envelope and then drops the connection without
// a 421 never answers DATA, the send must still fail with the refusal and not a connection error
describe('SMTPConnection pipelined refusal followed by a lost connection', { timeout: 10000 }, () => {
    async function sendWith(script: RawServerScript, to: string[] = ['a@example.com']): Promise<NodemailerError> {
        const server = await rawServer(script);
        try {
            const client = await connect(server);
            client.on('error', () => false);
            const { err } = await send(client, to);
            assert.ok(err);
            return err;
        } finally {
            await closeServer(server);
        }
    }

    // the reply is the last thing the server sends, the commands after it get no answer
    const thenClose =
        (reply: string): RawReply =>
        (line, socket) => {
            socket.end(reply);
        };
    const thenReset =
        (reply: string): RawReply =>
        (line, socket) => {
            // Linux holds back a small write behind an unacknowledged one (Nagle plus delayed
            // ACKs), the reset would then discard a reply the client never got to read
            socket.setNoDelay(true);
            socket.write(reply, () => setTimeout(() => socket.resetAndDestroy(), 20));
        };

    for (const [how, lose] of [
        ['closes', thenClose],
        ['resets the connection', thenReset]
    ] as const) {
        it(`reports a refused sender when the server ${how}`, async () => {
            const err = await sendWith({ MAIL: lose('550 5.7.1 Client host blocked\r\n'), RCPT: false, DATA: false });
            assert.strictEqual(err.code, 'EENVELOPE');
            assert.strictEqual(err.command, 'MAIL FROM');
            assert.strictEqual(err.responseCode, 550);
            assert.strictEqual(err.permanent, true);
        });

        it(`reports refused recipients when the server ${how} before answering DATA`, async () => {
            // the MAIL FROM reply goes in the same write, so nothing is left waiting for an ACK
            const err = await sendWith({ MAIL: false, RCPT: lose('250 2.1.0 OK\r\n550 5.1.1 No such user\r\n'), DATA: false });
            assert.strictEqual(err.code, 'EENVELOPE');
            assert.strictEqual(err.command, 'RCPT TO');
            assert.strictEqual(err.responseCode, 550);
            assert.deepStrictEqual(err.rejected, ['a@example.com']);
        });
    }

    it('keeps the connection error while some RCPT TO replies are missing', async () => {
        // the second recipient was never answered, it may have been accepted
        let rcpt = 0;
        const err = await sendWith(
            {
                RCPT: (line, socket) => {
                    if (++rcpt === 1) {
                        socket.end('550 5.1.1 No such user\r\n');
                    }
                },
                DATA: false
            },
            ['a@example.com', 'b@example.com']
        );
        assert.strictEqual(err.code, 'ECONNECTION');
    });

    it('keeps the connection error when nothing was refused', async () => {
        const err = await sendWith({ RCPT: thenClose('250 2.1.5 ok\r\n'), DATA: false });
        assert.strictEqual(err.code, 'ECONNECTION');
    });

    it('handles the replies that arrive in the same chunk as the close', async () => {
        // over TLS the 'close' event usually runs before the replies queued for the next tick,
        // feed the chunk and the close in one go to get that order every time
        const server = await rawServer({ MAIL: false, RCPT: false, DATA: false });
        try {
            const client = await connect(server);
            client.on('error', () => false);
            const result = send(client, ['a@example.com']);
            await new Promise<void>(resolve => server.on('command', line => line === 'DATA' && resolve()));
            client._onData(Buffer.from('250 2.1.0 OK\r\n451 4.7.1 Try again later\r\n554 5.5.1 No valid recipients\r\n'));
            client._onClose();
            const { err } = await result;
            assert.ok(err);
            assert.strictEqual(err.code, 'EENVELOPE');
            assert.strictEqual(err.responseCode, 451);
            assert.strictEqual(err.permanent, false);
        } finally {
            await closeServer(server);
        }
    });

    it('handles the replies written together with the FIN', async () => {
        const err = await sendWith({
            MAIL: false,
            RCPT: false,
            DATA: thenClose('250 2.1.0 OK\r\n451 4.7.1 Try again later\r\n554 5.5.1 No valid recipients\r\n')
        });
        assert.strictEqual(err.code, 'EENVELOPE');
        assert.strictEqual(err.responseCode, 451);
    });

    // a reset is reported through the socket 'error' event, which also runs before the replies
    // queued for the next tick
    for (const [what, replies, command] of [
        ['refused recipients', '250 2.1.0 OK\r\n451 4.7.1 Try again later\r\n554 5.5.1 No valid recipients\r\n', 'RCPT TO'],
        ['a refused DATA', '250 2.1.0 OK\r\n250 2.1.5 OK\r\n451 4.3.0 Try again later\r\n', 'DATA']
    ] as const) {
        it(`reports ${what} sent in the same chunk as a reset`, async () => {
            const server = await rawServer({ MAIL: false, RCPT: false, DATA: false });
            try {
                const client = await connect(server);
                client.on('error', () => false);
                const result = send(client, ['a@example.com']);
                await new Promise<void>(resolve => server.on('command', line => line === 'DATA' && resolve()));
                client._onData(Buffer.from(replies));
                client._onSocketError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
                const { err } = await result;
                assert.ok(err);
                assert.strictEqual(err.code, 'EENVELOPE');
                assert.strictEqual(err.command, command);
                assert.strictEqual(err.responseCode, 451);
            } finally {
                await closeServer(server);
            }
        });
    }

    it('reports refused recipients when the socket is gone before the dot that ends DATA', async () => {
        // the queued replies and the 'close' event may run in either order, both leave the dot
        // with a destroyed socket
        const server = await rawServer({ MAIL: false, RCPT: false, DATA: false });
        try {
            const client = await connect(server);
            client.on('error', () => false);
            const result = send(client, ['a@example.com']);
            await new Promise<void>(resolve => server.on('command', line => line === 'DATA' && resolve()));
            client._onData(Buffer.from('250 2.1.0 OK\r\n550 5.1.1 No such user\r\n354 go ahead\r\n'));
            (client._socket as net.Socket).destroy();
            const { err } = await result;
            assert.ok(err);
            assert.strictEqual(err.code, 'EENVELOPE');
            assert.strictEqual(err.command, 'RCPT TO');
            assert.strictEqual(err.responseCode, 550);
        } finally {
            await closeServer(server);
        }
    });

    it('reports refused recipients when the server takes DATA and then closes', async () => {
        // the client ends the empty data mode with a dot, by then the socket is already gone
        const err = await sendWith({ MAIL: false, RCPT: false, DATA: thenClose('250 2.1.0 OK\r\n550 5.1.1 No such user\r\n354 go ahead\r\n') });
        assert.strictEqual(err.code, 'EENVELOPE');
        assert.strictEqual(err.command, 'RCPT TO');
        assert.strictEqual(err.responseCode, 550);
        assert.deepStrictEqual(err.rejected, ['a@example.com']);
    });
});
