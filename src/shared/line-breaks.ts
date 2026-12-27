import { Transform, type TransformCallback } from 'node:stream';
import { skipAbove } from './skip-above.js';

const CR = 0x0d;
const LF = 0x0a;

/**
 * Options for the line break stream
 */
export interface LineBreaksOptions {
    /** Turn a bare LF into CRLF as well, by default these are kept as is */
    lf?: boolean | undefined;
}

/**
 * Turns every bare CR into CRLF, and with the `lf` option every bare LF too. Bytes are only
 * ever inserted next to an existing line break, so the output is the same however the input is
 * split into chunks
 */
export default class LineBreaks extends Transform {
    /** @internal */
    _lf: boolean;
    /** Last byte of the previous chunk was a CR @internal */
    _afterCr: boolean;

    constructor(options?: LineBreaksOptions) {
        super();
        this._lf = !!(options && options.lf);
        this._afterCr = false;
    }

    /**
     * Tells whether a line break byte is missing between two bytes
     * @internal
     */
    _isBare(afterCr: boolean, byte: number): boolean {
        return byte === LF ? this._lf && !afterCr : afterCr;
    }

    /** @internal */
    override _transform(chunk: Buffer, encoding: BufferEncoding, done: TransformCallback): void {
        let missing = 0;
        let afterCr = this._afterCr;
        for (let i = 0; i < chunk.length; i++) {
            const byte = chunk[i];
            missing += this._isBare(afterCr, byte) ? 1 : 0;
            afterCr = byte === CR;
            if (byte > CR) {
                // nothing is missing until the next line break
                i = skipAbove(chunk, i + 1, CR) - 1;
            }
        }

        if (!missing) {
            this._afterCr = afterCr;
            return done(null, chunk);
        }

        const output = Buffer.allocUnsafe(chunk.length + missing);
        let pos = 0;
        afterCr = this._afterCr;
        for (let i = 0; i < chunk.length; i++) {
            const byte = chunk[i];
            if (this._isBare(afterCr, byte)) {
                output[pos++] = byte === LF ? CR : LF;
            }
            output[pos++] = byte;
            afterCr = byte === CR;
        }
        this._afterCr = afterCr;
        done(null, output);
    }

    /** @internal */
    override _flush(done: TransformCallback): void {
        done(null, this._afterCr ? Buffer.from([LF]) : undefined);
    }
}
