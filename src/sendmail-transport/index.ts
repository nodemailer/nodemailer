import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { pipeline, type Readable } from 'node:stream';
import * as packageData from '../package-info.js';
import * as shared from '../shared/index.js';
import type { Logger } from '../shared/index.js';
import * as errors from '../errors.js';
import type { NodemailerError } from '../errors.js';
import LeWindows from '../mime-node/le-windows.js';
import LeUnix from '../mime-node/le-unix.js';
import type { MimeNodeEnvelope } from '../mime-node/index.js';
import type MailMessage from '../mailer/mail-message.js';
import type { default as Mail, SentMessageInfo, SendMailOptions, TransportOptions } from '../mailer/index.js';

// how long an stdin error waits for the exit code of the process before it is reported
const STDIN_ERROR_EXIT_WAIT = 1000;

/**
 * Options for the Sendmail transport
 */
export interface SendmailTransportOptions extends TransportOptions {
    /** Selects this transport in createTransport, the binary itself is set with `path` */
    sendmail?: boolean | string | undefined;
    /** Path to the sendmail binary, defaults to 'sendmail' */
    path?: string | undefined;
    /** Either 'windows' or 'unix', the line ending of the message piped to sendmail */
    newline?: string | undefined;
    /** Arguments for the sendmail binary, replaces the default '-f <sender>' */
    args?: string[] | undefined;
}

/**
 * The value the Sendmail transport hands to the send callback
 */
export interface SendmailSentMessageInfo extends SentMessageInfo {
    /** The envelope the message was sent with */
    envelope: MimeNodeEnvelope;
    /** Message-ID value of the message */
    messageId: string;
    /** Always 'Messages queued for delivery' */
    response: string;
}

/**
 * Generates a Transport object for Sendmail
 *
 * Possible options can be the following:
 *
 *  * **path** optional path to sendmail binary
 *  * **newline** either 'windows' or 'unix'
 *  * **args** an array of arguments for the sendmail binary
 *
 * @constructor
 * @param optional config parameter for Sendmail
 */
class SendmailTransport {
    declare mailer: Mail<SendmailSentMessageInfo>;
    /** @internal */
    _spawn: typeof spawn;
    options: SendmailTransportOptions;
    name: string;
    version: string;
    path: string;
    args: string[] | false;
    logger: Logger;
    winbreak: boolean;

    constructor(options?: SendmailTransportOptions | string) {
        options = options || {};

        // use a reference to spawn for mocking purposes
        this._spawn = spawn;

        this.options = options as SendmailTransportOptions;

        this.name = 'Sendmail';
        this.version = packageData.version;

        this.path = 'sendmail';
        this.args = false;

        this.logger = shared.getLogger(this.options, {
            component: this.options.component || 'sendmail'
        });

        if (typeof options === 'string') {
            this.path = options;
        } else if (typeof options === 'object') {
            // these name the program to run, so a polluted Object.prototype must not set them
            const path = shared.readOption(options, 'path');
            const args = shared.readOption(options, 'args');
            if (path) {
                this.path = path;
            }
            if (Array.isArray(args)) {
                this.args = args;
            }
        }

        this.winbreak = ['win', 'windows', 'dos', '\r\n'].includes(((options as SendmailTransportOptions).newline || '').toString().toLowerCase());
    }

    /**
     * <p>Compiles a mailcomposer message and forwards it to handler that sends it.</p>
     *
     * @param mail MailComposer object
     * @param done Callback function to run when the sending is completed
     */
    send(mail: MailMessage<SendmailSentMessageInfo>, done: (err: Error | null, info?: SendmailSentMessageInfo) => void): void {
        // Sendmail strips this header line by itself. send() runs after the message was
        // compiled, so mail.message is set
        mail.message.keepBcc = true;

        const envelope = mail.message.getEnvelope();
        const messageId = mail.message.messageId();
        let returned: boolean | undefined;

        const hasInvalidAddresses = ([] as string[])
            .concat(envelope.from || [])
            .concat(envelope.to || [])
            // a local part is either a dot-atom or a quoted-string, so a leading dash sits at
            // offset 0 or, behind the opening quote, at offset 1. Only the first shape is read
            // as an option by sendmail, but both are the address this guard keeps out of argv
            .some(addr => /^"?-/.test(addr));
        if (hasInvalidAddresses) {
            const err: NodemailerError = new Error('Can not send mail. Invalid envelope addresses.');
            err.code = errors.ESENDMAIL;
            return done(err);
        }

        // force -i to keep single dots
        const args = this.args ? ['-i'].concat(this.args).concat(envelope.to) : ['-i'].concat(envelope.from ? ['-f', envelope.from] : []).concat(envelope.to);

        const callback = (err?: Error | null): void => {
            if (returned) {
                // ignore any additional responses, already done
                return;
            }
            returned = true;
            if (typeof done === 'function') {
                if (err) {
                    return done(err);
                }
                return done(null, {
                    envelope,
                    messageId,
                    response: 'Messages queued for delivery'
                });
            }
        };

        let sendmail: ChildProcessWithoutNullStreams;
        try {
            sendmail = this._spawn(this.path, args);
        } catch (E: any) {
            this.logger.error(
                {
                    err: E,
                    tnx: 'spawn',
                    messageId
                },
                'Error occurred while spawning sendmail. %s',
                E.message
            );
            return callback(E);
        }

        if (sendmail) {
            let stream: Readable | undefined;
            // ended once the whole message was handed to stdin
            const messageWritten = (): boolean => !!stream && stream.readableEnded;
            // an EPIPE says less than the exit code that usually follows it, so it is only
            // reported when the process exits without one
            let stdinError: Error | null = null;

            // releases whatever the message is still being read from
            const release = (): void => {
                if (stream && !messageWritten()) {
                    stream.destroy();
                }
            };

            const fail = (err: Error): void => {
                release();
                callback(err);
            };

            sendmail.on('error', err => {
                this.logger.error(
                    {
                        err,
                        tnx: 'spawn',
                        messageId
                    },
                    'Error occurred when sending message %s. %s',
                    messageId,
                    err.message
                );
                fail(err);
            });

            // 'close' follows 'exit' with the same arguments, it is only listened to in case the
            // process ends without an 'exit' event
            const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
                let err: NodemailerError | null = null;
                if (code) {
                    err = new Error(code === 127 ? 'Sendmail command not found, process exited with code ' + code : 'Sendmail exited with code ' + code);
                } else if (signal) {
                    err = new Error('Sendmail was terminated by ' + signal);
                } else if (!messageWritten()) {
                    // exiting with 0 before the message was written does not mean it was queued
                    err = new Error('Sendmail exited before the message was written');
                } else if (stdinError) {
                    err = stdinError;
                }

                if (!err) {
                    return callback();
                }
                err.code = err.code || errors.ESENDMAIL;

                this.logger.error(
                    {
                        err,
                        tnx: 'stdin',
                        messageId
                    },
                    'Error sending message %s to sendmail. %s',
                    messageId,
                    err.message
                );
                fail(err);
            };
            sendmail.once('exit', onExit);
            sendmail.once('close', onExit);

            sendmail.stdin.on('error', err => {
                this.logger.error(
                    {
                        err,
                        tnx: 'stdin',
                        messageId
                    },
                    'Error occurred when piping message %s to sendmail. %s',
                    messageId,
                    err.message
                );
                if (stdinError) {
                    return;
                }
                stdinError = err;
                release();
                // a process that closed its stdin normally exits right after, with a code that
                // tells more than the EPIPE. Report the EPIPE if it does not
                const exitTimer = setTimeout(() => fail(err), STDIN_ERROR_EXIT_WAIT);
                sendmail.once('exit', () => clearTimeout(exitTimer));
            });

            const recipients = ([] as string[]).concat(envelope.to || []);
            if (recipients.length > 3) {
                recipients.push('...and ' + recipients.splice(2).length + ' more');
            }
            this.logger.info(
                {
                    tnx: 'send',
                    messageId
                },
                'Sending message %s to <%s>',
                messageId,
                recipients.join(', ')
            );

            const sourceStream = mail.message.createReadStream();
            stream = sourceStream;
            if (this.options.newline) {
                // apply the transport-level line ending transform; the message-level
                // `newline` option is handled by MimeNode in createReadStream()
                stream = pipeline(sourceStream, this.winbreak ? new LeWindows() : new LeUnix(), () => false);
            }

            stream.once('error', err => {
                this.logger.error(
                    {
                        err,
                        tnx: 'stdin',
                        messageId
                    },
                    'Error occurred when generating message %s. %s',
                    messageId,
                    err.message
                );
                sendmail.kill('SIGINT'); // do not deliver the message
                callback(err);
            });

            stream.pipe(sendmail.stdin);
        } else {
            const err: NodemailerError = new Error('sendmail was not found');
            err.code = errors.ESENDMAIL;
            return callback(err);
        }
    }
}

/**
 * Type aliases in the layout of @types/nodemailer, so `SendmailTransport.Options` style references keep working
 */
declare namespace SendmailTransport {
    export type Options = SendmailTransportOptions;
    export type MailOptions = SendMailOptions;
    export type SentMessageInfo = SendmailSentMessageInfo;
}

/** The same aliases as module level exports, for `import * as SendmailTransport` and `import SendmailTransport = require()` */
export type { SendmailTransportOptions as Options, SendMailOptions as MailOptions, SendmailSentMessageInfo as SentMessageInfo };

export default SendmailTransport;
