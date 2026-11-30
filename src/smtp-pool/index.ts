import { EventEmitter } from 'node:events';
import PoolResource from './pool-resource.js';
import SMTPConnection, { type SMTPConnectionAuth } from '../smtp-connection/index.js';
import wellKnown, { type WellKnownService } from '../well-known/index.js';
import * as shared from '../shared/index.js';
import * as errors from '../errors.js';
import type { NodemailerError, ResultCallback } from '../errors.js';
import * as packageData from '../package-info.js';
import type { SMTPTransportOptions, SMTPTransportGetSocketCallback, SMTPTransportSendCallback, SMTPSentMessageInfo } from '../smtp-transport/index.js';
import type MailMessage from '../mailer/mail-message.js';
import type { default as Mail, SendMailOptions, VerifyCallback } from '../mailer/index.js';

/**
 * Options for the pooled SMTP transport, the SMTP transport options plus the pool settings
 */
export interface SMTPPoolOptions extends SMTPTransportOptions {
    /** Set to true to get this pooled transport from createTransport */
    pool?: boolean | undefined;
    /** Maximum number of open connections, defaults to 5 */
    maxConnections?: number | undefined;
    /** Number of messages a connection sends before it is closed and replaced, defaults to 100 */
    maxMessages?: number | undefined;
    /** Maximum number of messages to send in rateDelta milliseconds, unlimited when not set */
    rateLimit?: number | undefined;
    /** Time window for rateLimit in milliseconds, defaults to 1000 */
    rateDelta?: number | undefined;
    /** How many times a message is requeued when its connection closes while sending, defaults to 5, a negative value means unlimited */
    maxRequeues?: number | undefined;
    /** Time in milliseconds a connection may stay idle before it is closed, defaults to 4 minutes, 0 keeps it open until the server closes it */
    idleTimeout?: number | undefined;
}

/** First delay before a requeued message is retried, doubled on every further requeue */
const REQUEUE_BASE_DELAY = 50;
/** Upper bound for the requeue delay */
const REQUEUE_MAX_DELAY = 2000;

/**
 * The pool options once the constructor has applied the defaults
 */
export type SMTPPoolResolvedOptions = SMTPPoolOptions & {
    maxConnections: number;
    maxMessages: number;
    maxRequeues: number;
    idleTimeout: number;
};

/**
 * Result of a message sent through the pool, same as for the SMTP transport
 */
export type SMTPPoolSentMessageInfo = SMTPSentMessageInfo;

/**
 * Callback for send()
 */
export type SMTPPoolSendCallback = SMTPTransportSendCallback;

/**
 * A message waiting in the pool queue
 */
export interface SMTPPoolQueueEntry {
    /** The message to send */
    mail: MailMessage;
    /** How many times the entry was put back on the queue after its connection closed */
    requeueAttempts: number;
    /** Callback to run once the message is sent or failed */
    callback: SMTPPoolSendCallback;
    /** Message-ID value without the angle brackets, set when the entry is assigned to a connection */
    messageId?: string | undefined;
    /** Assigned resource, retained while its close handler waits to requeue the entry. @internal */
    resource?: PoolResource | undefined;
}

/**
 * Rate limiter state of the pool
 */
export interface SMTPPoolRateLimit {
    /** Messages assigned within the current window */
    counter: number;
    /** Timer that clears the current window */
    timeout: NodeJS.Timeout | null;
    /** Availability callbacks waiting for the window to clear */
    waiting: Array<() => void>;
    /** Start of the current window as a timestamp, false when no window is open */
    checkpoint: number | false;
    /** Window length in milliseconds */
    delta: number;
    /** Maximum number of messages per window, 0 for no limit */
    limit: number;
}

/**
 * Creates a SMTP pool transport object for Nodemailer
 *
 * @constructor
 * @param options SMTP Connection options
 */
class SMTPPool extends EventEmitter {
    readonly supportsAbortSignal = true;
    options: SMTPPoolResolvedOptions;
    logger: shared.Logger;
    name: string;
    version: string;
    /** @internal */
    _rateLimit: SMTPPoolRateLimit;
    /** @internal */
    _closed: boolean;
    /** @internal */
    _queue: SMTPPoolQueueEntry[];
    /** @internal */
    _connections: PoolResource[];
    /** @internal */
    _connectionCounter: number;
    /** @internal */
    _pending: number;
    idling: boolean;

    /**
     * The Mail instance using this transport, assigned by Mail
     */
    declare mailer?: Mail<SMTPPoolSentMessageInfo, SMTPPoolOptions> | undefined;

    constructor(options?: SMTPPoolOptions | string) {
        super();

        options = options || {};
        if (typeof options === 'string') {
            options = {
                url: options
            };
        }

        let urlData: shared.ConnectionUrlOptions | undefined;
        let service = options.service;

        if (typeof options.getSocket === 'function') {
            this.getSocket = options.getSocket;
        }

        if (options.url) {
            urlData = shared.parseConnectionUrl(options.url);
            service = service || urlData.service;
        }

        this.options = shared.assign(
            false, // create new object
            options, // regular options
            urlData, // url options
            (service && wellKnown(service)) as WellKnownService | false | undefined // wellknown options
        ) as SMTPPoolResolvedOptions;

        this.options.maxConnections = this.options.maxConnections || 5;
        this.options.maxMessages = this.options.maxMessages || 100;
        // a default bound, a server that closes every connection before the greeting would otherwise be retried forever
        this.options.maxRequeues = typeof this.options.maxRequeues === 'number' ? this.options.maxRequeues : 5;
        // below the 5 minutes RFC 5321 asks servers to wait at least, the connection is closed by us
        // and not by the server in the middle of handing it a message
        this.options.idleTimeout = typeof this.options.idleTimeout === 'number' ? this.options.idleTimeout : 4 * 60 * 1000;

        this.logger = shared.getLogger(this.options, {
            component: this.options.component || 'smtp-pool'
        });

        this.name = 'SMTP (pool)';
        this.version = packageData.version + '[client:' + packageData.version + ']';

        this._rateLimit = {
            counter: 0,
            timeout: null,
            waiting: [],
            checkpoint: false,
            delta: Number(this.options.rateDelta) || 1000,
            limit: Number(this.options.rateLimit) || 0
        };
        this._closed = false;
        this._queue = [];
        this._connections = [];
        this._connectionCounter = 0;
        this._pending = 0;

        this.idling = true;

        setImmediate(() => {
            if (this.idling) {
                this.emit('idle');
            }
        });
    }

    /**
     * Placeholder function for creating proxy sockets. This method immediatelly returns
     * without a socket
     *
     * @param options Connection options
     * @param callback Callback function to run with the socket keys
     */
    getSocket(options: SMTPPoolOptions, callback: SMTPTransportGetSocketCallback): void {
        // return immediatelly
        setImmediate(() => callback(null, false));
    }

    /**
     * Queues an e-mail to be sent using the selected settings
     *
     * @param mail Mail object
     * @param callback Callback function
     */
    send(mail: MailMessage<SMTPPoolSentMessageInfo>, callback: SMTPPoolSendCallback): boolean {
        if (this._closed) {
            // Mail.sendMail ignores the return value, so without a callback its promise would never settle
            const err: NodemailerError = new Error('Connection pool was closed');
            err.code = errors.ECONNECTION;
            setImmediate(() => callback(err));
            return false;
        }

        // counted until the callback runs, whichever path runs it: delivered, failed, requeued
        // until it gives up, aborted, or drained by close()
        let counted = true;
        let detachSignal: (() => void) | undefined;
        this._pending++;
        const entry: SMTPPoolQueueEntry = {
            mail,
            requeueAttempts: 0,
            callback: (err, info) => {
                if (!counted) {
                    return;
                }
                counted = false;
                this._pending--;
                detachSignal?.();
                entry.resource = undefined;
                callback(err, info);
            }
        };
        this._queue.push(entry);
        const signal = mail.data.signal;
        if (signal) {
            // one listener for the original entry, retained across connection-close retries
            detachSignal = this._watchAbortSignal(entry, signal, () => counted);
            if (signal.aborted) {
                return true;
            }
        }

        if (this.idling && this._queue.length >= this.options.maxConnections) {
            this.idling = false;
        }

        setImmediate(() => this._processMessages());

        return true;
    }

    /**
     * Fails a queued or assigned entry when its signal aborts: removes it from the queue, or
     * closes the connection delivering it, so other deliveries in the pool can continue.
     * Returns a function that removes the listener.
     * @internal
     */
    _watchAbortSignal(entry: SMTPPoolQueueEntry, signal: AbortSignal, isPending: () => boolean): () => void {
        const onAbort = (): void => {
            if (!isPending()) {
                return;
            }
            const index = this._queue.indexOf(entry);
            if (index !== -1) {
                this._queue.splice(index, 1);
            }
            const resource = entry.resource;
            if (resource && resource.queueEntry === entry) {
                // Detach before closing: the close handler must not retry this message.
                resource.queueEntry = false;
                resource.close();
            }
            try {
                entry.callback(errors.createAbortError(signal));
            } finally {
                // Removing a queued entry can make the pool idle again.
                setImmediate(() => this._processMessages());
            }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) {
            setImmediate(onAbort);
        }
        return () => signal.removeEventListener('abort', onAbort);
    }

    /**
     * Closes the pool. Idle connections are closed at once and a connection in the middle of a
     * delivery finishes it first, unless `force` is set: then it is closed too and its message
     * fails. `force` is for a caller that has given up on a delivery, such as one a server is
     * stalling by trickling its replies, which no socket timeout notices.
     *
     * @param options.force - Also close connections that are delivering a message
     */
    close(options?: { force?: boolean }): void {
        let connection: PoolResource | undefined;
        const len = this._connections.length;
        this._closed = true;

        // release connections gated by the rate limiter so they become
        // available and are torn down below instead of leaking with a
        // cleared timer that never fires
        this._clearRateLimit();

        if (!len && !this._queue.length) {
            return;
        }

        // remove all available connections, and with `force` the busy ones too
        const force = !!options?.force;
        for (let i = len - 1; i >= 0; i--) {
            if (this._connections[i] && (force || this._connections[i].available)) {
                connection = this._connections[i];
                connection.close();
                this.logger.info(
                    {
                        tnx: 'connection',
                        cid: connection.id,
                        action: 'removed'
                    },
                    'Connection #%s removed',
                    connection.id
                );
            }
        }

        if (len && !this._connections.length) {
            this.logger.debug(
                {
                    tnx: 'connection'
                },
                'All connections removed'
            );
        }

        if (!this._queue.length) {
            return;
        }

        // make sure that entire queue would be cleaned
        const invokeCallbacks = () => {
            if (!this._queue.length) {
                this.logger.debug(
                    {
                        tnx: 'connection'
                    },
                    'Pending queue entries cleared'
                );
                return;
            }
            const entry = this._queue.shift();
            if (entry && typeof entry.callback === 'function') {
                try {
                    entry.callback(new Error('Connection pool was closed'));
                } catch (E: any) {
                    // the queue is drained without a connection, so there is no cid to log
                    this.logger.error(
                        {
                            err: E,
                            tnx: 'callback'
                        },
                        'Callback error: %s',
                        E.message
                    );
                }
            }
            setImmediate(invokeCallbacks);
        };
        setImmediate(invokeCallbacks);
    }

    /**
     * Check the queue and available connections. If there is a message to be sent and there is
     * an available connection, then use this connection to send the mail
     * @internal
     */
    _processMessages(): void {
        // do nothing if already closed
        if (this._closed) {
            return;
        }

        // do nothing if queue is empty
        if (!this._queue.length) {
            if (!this.idling) {
                // no pending jobs
                this.idling = true;
                this.emit('idle');
            }
            return;
        }

        // find first available connection
        let connection = this._connections.find(c => c.available);

        if (!connection && this._connections.length < this.options.maxConnections) {
            connection = this._createConnection();
        }

        if (!connection) {
            // no more free connection slots available
            this.idling = false;
            return;
        }

        // check if there is free space in the processing queue
        if (!this.idling && this._queue.length < this.options.maxConnections) {
            this.idling = true;
            this.emit('idle');
        }

        const entry = (connection.queueEntry = this._queue.shift() as SMTPPoolQueueEntry);
        entry.resource = connection;
        // only used for logging. A value that is not a string is refused when the message is built
        const messageId = connection.queueEntry.mail.message.getHeader('message-id');
        entry.messageId = typeof messageId === 'string' ? messageId.replace(/[<>\s]/g, '') : '';

        connection.available = false;

        this.logger.debug(
            {
                tnx: 'pool',
                cid: connection.id,
                messageId: entry.messageId,
                action: 'assign'
            },
            'Assigned message <%s> to #%s (%s)',
            entry.messageId,
            connection.id,
            connection.messages + 1
        );

        if (this._rateLimit.limit) {
            this._rateLimit.counter++;
            if (!this._rateLimit.checkpoint) {
                this._rateLimit.checkpoint = Date.now();
            }
        }

        connection.send(entry.mail, (err, info) => {
            // only process callback if current handler is not changed
            if (entry === connection.queueEntry) {
                try {
                    entry.callback(err, info);
                } catch (E: any) {
                    this.logger.error(
                        {
                            err: E,
                            tnx: 'callback',
                            cid: connection.id
                        },
                        'Callback error for #%s: %s',
                        connection.id,
                        E.message
                    );
                }
                connection.queueEntry = false;
            }
        });
    }

    /**
     * Creates a new pool resource
     * @internal
     */
    _createConnection(): PoolResource {
        const connection = new PoolResource(this);

        connection.id = ++this._connectionCounter;

        this.logger.info(
            {
                tnx: 'pool',
                cid: connection.id,
                action: 'conection'
            },
            'Created new pool resource #%s',
            connection.id
        );

        // resource comes available
        connection.on('available', () => {
            this.logger.debug(
                {
                    tnx: 'connection',
                    cid: connection.id,
                    action: 'available'
                },
                'Connection #%s became available',
                connection.id
            );

            if (this._closed) {
                // if already closed run close() that will remove this connections from connections list
                this.close();
            } else {
                // check if there's anything else to send
                this._processMessages();
            }
        });

        // resource is terminated with an error
        connection.once('error', (err: NodemailerError) => {
            if (err.code !== errors.EMAXLIMIT) {
                this.logger.warn(
                    {
                        err,
                        tnx: 'pool',
                        cid: connection.id
                    },
                    'Pool Error for #%s: %s',
                    connection.id,
                    err.message
                );
            } else {
                this.logger.debug(
                    {
                        tnx: 'pool',
                        cid: connection.id,
                        action: 'maxlimit'
                    },
                    'Max messages limit exchausted for #%s',
                    connection.id
                );
            }

            if (connection.queueEntry) {
                try {
                    connection.queueEntry.callback(err);
                } catch (E: any) {
                    this.logger.error(
                        {
                            err: E,
                            tnx: 'callback',
                            cid: connection.id
                        },
                        'Callback error for #%s: %s',
                        connection.id,
                        E.message
                    );
                }
                connection.queueEntry = false;
            }

            // remove the erroneus connection from connections list
            this._removeConnection(connection);

            this._continueProcessing();
        });

        connection.once('close', () => {
            this.logger.info(
                {
                    tnx: 'connection',
                    cid: connection.id,
                    action: 'closed'
                },
                'Connection #%s was closed',
                connection.id
            );

            this._removeConnection(connection);

            if (connection.queueEntry) {
                // If the connection closed when sending, add the message to the queue again
                // if max number of requeues is not reached yet
                // Note that we must wait a bit.. because the callback of the 'error' handler might be called
                // in the next event loop
                setTimeout(() => {
                    let delay = 0;
                    if (connection.queueEntry) {
                        // a closed pool (a forced close ends a delivery on purpose) fails the
                        // message rather than queueing it for a retry that would never run
                        if (!this._closed && this._shouldRequeuOnConnectionClose(connection.queueEntry)) {
                            delay = this._requeueEntryOnConnectionClose(connection);
                        } else {
                            this._failDeliveryOnConnectionClose(connection);
                        }
                    }
                    if (delay) {
                        // back off, a server that keeps dropping connections is not hammered
                        setTimeout(() => this._continueProcessing(), delay);
                    } else {
                        this._continueProcessing();
                    }
                }, 50);
            } else {
                if (!this._closed && this.idling && !this._connections.length) {
                    this.emit('clear');
                }

                this._continueProcessing();
            }
        });

        this._connections.push(connection);

        return connection;
    }

    /** @internal */
    _shouldRequeuOnConnectionClose(queueEntry: SMTPPoolQueueEntry): boolean {
        if (this.options.maxRequeues < 0) {
            return true;
        }

        return queueEntry.requeueAttempts < this.options.maxRequeues;
    }

    /** @internal */
    _failDeliveryOnConnectionClose(connection: PoolResource): void {
        if (connection.queueEntry && connection.queueEntry.callback) {
            try {
                const err: NodemailerError = new Error('Reached maximum number of retries after connection was closed');
                err.code = errors.ECONNECTION;
                connection.queueEntry.callback(err);
            } catch (E: any) {
                this.logger.error(
                    {
                        err: E,
                        tnx: 'callback',
                        messageId: connection.queueEntry.messageId,
                        cid: connection.id
                    },
                    'Callback error for #%s: %s',
                    connection.id,
                    E.message
                );
            }
            connection.queueEntry = false;
        }
    }

    /** @internal */
    _requeueEntryOnConnectionClose(connection: PoolResource): number {
        const delay = Math.min(REQUEUE_BASE_DELAY * 2 ** (connection.queueEntry as SMTPPoolQueueEntry).requeueAttempts, REQUEUE_MAX_DELAY);
        (connection.queueEntry as SMTPPoolQueueEntry).requeueAttempts += 1;
        this.logger.debug(
            {
                tnx: 'pool',
                cid: connection.id,
                messageId: (connection.queueEntry as SMTPPoolQueueEntry).messageId,
                action: 'requeue'
            },
            'Re-queued message <%s> for #%s. Attempt: #%s',
            (connection.queueEntry as SMTPPoolQueueEntry).messageId,
            connection.id,
            (connection.queueEntry as SMTPPoolQueueEntry).requeueAttempts
        );
        (connection.queueEntry as SMTPPoolQueueEntry).resource = undefined;
        this._queue.unshift(connection.queueEntry as SMTPPoolQueueEntry);
        connection.queueEntry = false;
        return delay;
    }

    /**
     * Continue to process message if the pool hasn't closed
     * @internal
     */
    _continueProcessing(): void {
        if (this._closed) {
            this.close();
        } else {
            setTimeout(() => this._processMessages(), 100);
        }
    }

    /**
     * Remove resource from pool
     *
     * @param connection The PoolResource to remove
     * @internal
     */
    _removeConnection(connection: PoolResource): void {
        const index = this._connections.indexOf(connection);

        if (index !== -1) {
            this._connections.splice(index, 1);
        }
    }

    /**
     * Checks if connections have hit current rate limit and if so, queues the availability callback
     *
     * @param callback Callback function to run once rate limiter has been cleared
     * @internal
     */
    _checkRateLimit(callback: () => void): void {
        if (!this._rateLimit.limit) {
            return callback();
        }

        const now = Date.now();

        if (this._rateLimit.counter < this._rateLimit.limit) {
            return callback();
        }

        this._rateLimit.waiting.push(callback);

        if ((this._rateLimit.checkpoint as number) <= now - this._rateLimit.delta) {
            return this._clearRateLimit();
        }

        if (!this._rateLimit.timeout) {
            this._rateLimit.timeout = setTimeout(() => this._clearRateLimit(), this._rateLimit.delta - (now - (this._rateLimit.checkpoint as number)));
            this._rateLimit.checkpoint = now;
        }
    }

    /**
     * Clears current rate limit limitation and runs paused callback
     * @internal
     */
    _clearRateLimit(): void {
        clearTimeout(this._rateLimit.timeout as NodeJS.Timeout);
        this._rateLimit.timeout = null;
        this._rateLimit.counter = 0;
        this._rateLimit.checkpoint = false;

        // resume all paused connections
        while (this._rateLimit.waiting.length) {
            const cb = this._rateLimit.waiting.shift();
            setImmediate(cb as () => void);
        }
    }

    /**
     * Returns true if there are free slots in the queue
     */
    isIdle(): boolean {
        return this.idling;
    }

    /**
     * Counts the messages the pool has not finished with yet: the ones waiting in the queue
     * plus the ones a connection is transmitting right now. isIdle() only tells whether the
     * pool can take another message, it is already true while a message is still being sent,
     * so use this to check that nothing would be lost by closing the pool. A message that is
     * re-queued after its connection dropped is counted until its callback runs, also while it waits to be put back on the queue, and
     * it is no longer counted by the time its callback runs.
     *
     * @returns Number of queued and in-flight messages
     */
    pendingCount(): number {
        return this._pending;
    }

    /**
     * Verifies SMTP configuration
     *
     * @returns Promise that resolves to true if the configuration is usable
     */
    verify(): Promise<true>;
    /**
     * Verifies SMTP configuration
     *
     * @param callback Callback function
     */
    verify(callback: VerifyCallback): void;
    verify(callback?: VerifyCallback): Promise<true> | void {
        let promise: Promise<true> | undefined;

        if (!callback) {
            promise = new Promise((resolve, reject) => {
                callback = shared.callbackPromise(resolve, reject);
            });
        }
        // the error paths hand over the error alone
        const done = callback as ResultCallback<true>;

        const auth = new PoolResource(this).auth;

        // the proxy handshake, if any, counts against connectionTimeout as well

        const connectStartedAt = Date.now();

        this.getSocket(Object.assign({}, this.options, { connectStartedAt }), (err, socketOptions) => {
            if (err) {
                return done(err);
            }

            let options: SMTPPoolOptions = this.options;
            if (socketOptions && socketOptions.connection) {
                this.logger.info(
                    {
                        tnx: 'proxy',
                        remoteAddress: socketOptions.connection.remoteAddress,
                        remotePort: socketOptions.connection.remotePort,
                        destHost: options.host || '',
                        destPort: options.port || '',
                        action: 'connected'
                    },
                    'Using proxied socket from %s:%s to %s:%s',
                    socketOptions.connection.remoteAddress,
                    socketOptions.connection.remotePort,
                    options.host || '',
                    options.port || ''
                );
                options = Object.assign(shared.assign(false, options), socketOptions);
            }

            const connection = new SMTPConnection(options);

            connection._connectStartedAt = connectStartedAt;
            let returned = false;

            connection.once('error', err => {
                if (returned) {
                    return;
                }
                returned = true;
                connection.close();
                return done(err);
            });

            connection.once('end', () => {
                if (returned) {
                    return;
                }
                returned = true;
                return done(new Error('Connection closed'));
            });

            const finalize = () => {
                if (returned) {
                    return;
                }
                returned = true;
                connection.quit();
                return done(null, true);
            };

            connection.connect(err => {
                if (returned) {
                    return;
                }

                if (err) {
                    returned = true;
                    connection.close();
                    return done(err);
                }

                if (auth && (connection.allowsAuth || options.forceAuth)) {
                    connection.login(auth as SMTPConnectionAuth, err => {
                        if (returned) {
                            return;
                        }

                        if (err) {
                            returned = true;
                            connection.close();
                            return done(err);
                        }

                        finalize();
                    });
                } else if (!auth && connection.allowsAuth && options.forceAuth) {
                    const err: NodemailerError = new Error('Authentication info was not provided');
                    err.code = errors.ENOAUTH;

                    returned = true;
                    connection.close();
                    return done(err);
                } else {
                    finalize();
                }
            });
        });

        return promise;
    }
}

/**
 * Type aliases in the layout of @types/nodemailer, so `SMTPPool.Options` style references keep working
 */
declare namespace SMTPPool {
    export type Options = SMTPPoolOptions;
    export type MailOptions = SendMailOptions;
    export type SentMessageInfo = SMTPPoolSentMessageInfo;
}

/** The same aliases as module level exports, for `import * as SMTPPool` and `import SMTPPool = require()` */
export type { SMTPPoolOptions as Options, SendMailOptions as MailOptions, SMTPPoolSentMessageInfo as SentMessageInfo };

export default SMTPPool;
