import * as shared from '../shared/index.js';
import * as mimeFuncs from '../mime-funcs/index.js';
import crypto from 'node:crypto';
import * as errors from '../errors.js';
import type { NodemailerError } from '../errors.js';
import type { MessageParserHeaderLine } from './message-parser.js';

/**
 * Error for a hashAlgo value the crypto module does not know
 */
function unsupportedHashAlgoError(hashAlgo: string): NodemailerError {
    const err: NodemailerError = new Error('Unsupported DKIM hash algorithm "' + hashAlgo + '"');
    err.code = errors.ECONFIG;
    return err;
}

/**
 * Private key accepted by crypto.Sign#sign: a PEM string, a Buffer, a KeyObject or an
 * object with the key and its passphrase
 */
export type DKIMPrivateKey = crypto.KeyLike | crypto.SignKeyObjectInput | crypto.SignPrivateKeyInput;

/**
 * Options for the DKIM signature header generator
 */
export interface DKIMKey {
    /** Domain name to be signed for */
    domainName?: string | undefined;
    /** DKIM key selector to use */
    keySelector?: string | undefined;
    /** DKIM private key to use */
    privateKey?: DKIMPrivateKey | undefined;
}

export interface DKIMSignOptions extends DKIMKey {
    /**
     * Colon separated list of header field names to sign, defaults to the RFC4871 list. A name
     * listed more than once is over-signed: it appears in h= as many times as it is listed or as
     * the message has that field, whichever is more ('From:From'), so the signature breaks when
     * another such field is added in transit
     */
    headerFieldNames?: string | undefined;
    /** Colon separated list of header field names to leave out of the signature */
    skipFields?: string | undefined;
}

/**
 * Canonicalized headers and the list of field names that went into them
 */
export interface DKIMRelaxedHeaders {
    /** Relaxed header lines, each terminated with CRLF, one character per byte ('binary' encoding) */
    headers: string;
    /** Colon separated list of the field names that were included */
    fieldNames: string;
}

/**
 * Returns DKIM signature header line
 *
 * @param headers Parsed headers object from MessageParser
 * @param hashAlgo Hash algorithm the body hash was calculated with, for example "sha256"
 * @param bodyHash Base64 encoded hash of the message
 * @param options DKIM options
 * @param options.domainName Domain name to be signed for
 * @param options.keySelector DKIM key selector to use
 * @param options.privateKey DKIM private key to use
 * @return Complete header line
 */

function sign(headers: MessageParserHeaderLine[], hashAlgo: string, bodyHash: string, options?: DKIMSignOptions): string | false {
    options = options || {};

    // all listed fields from RFC4871 #5.5, plus List-Unsubscribe-Post: RFC 8058 only allows
    // one-click unsubscribe when the signature covers it next to List-Unsubscribe
    const defaultFieldNames =
        'From:Sender:Reply-To:Subject:Date:Message-ID:To:' +
        'Cc:MIME-Version:Content-Type:Content-Transfer-Encoding:Content-ID:' +
        'Content-Description:Resent-Date:Resent-From:Resent-Sender:' +
        'Resent-To:Resent-Cc:Resent-Message-ID:In-Reply-To:References:' +
        'List-Id:List-Help:List-Unsubscribe:List-Unsubscribe-Post:List-Subscribe:List-Post:' +
        'List-Owner:List-Archive:OTP-Token';

    const fieldNames = options.headerFieldNames || defaultFieldNames;

    const canonicalizedHeaderData = relaxedHeaders(headers, fieldNames, options.skipFields);
    const dkimHeader = generateDKIMHeader(options.domainName, options.keySelector, canonicalizedHeaderData.fieldNames, hashAlgo, bodyHash);

    canonicalizedHeaderData.headers += 'dkim-signature:' + relaxedHeaderLine(dkimHeader);

    let signer: crypto.Sign;
    try {
        signer = crypto.createSign(('rsa-' + hashAlgo).toUpperCase());
    } catch (_E) {
        throw unsupportedHashAlgoError(hashAlgo);
    }
    // the header lines are 'binary' strings, so this reproduces the original header bytes
    signer.update(canonicalizedHeaderData.headers, 'latin1');
    let signature: string;
    try {
        signature = signer.sign(options.privateKey as DKIMPrivateKey, 'base64');
    } catch (_E) {
        return false;
    }

    return dkimHeader + signature.replace(/(^.{73}|.{75}(?!\r?\n|\r))/g, '$&\r\n ').trim();
}

sign.relaxedHeaders = relaxedHeaders;
sign.unsupportedHashAlgoError = unsupportedHashAlgoError;

export default sign;

function generateDKIMHeader(domainName: string | undefined, keySelector: string | undefined, fieldNames: string, hashAlgo: string, bodyHash: string): string {
    // the caller supplied tag values are interpolated straight into the tag list, and none of
    // them has any way to carry a control char, DEL, or one of the delimiters that would close
    // the value and open a tag of its own
    const cleanTagValue = (value: string | undefined) => (value || '').toString().replace(/[\x00-\x1f\x7f;=]/g, '');

    const dkim = [
        'v=1',
        'a=rsa-' + hashAlgo,
        'c=relaxed/relaxed',
        'd=' + shared.normalizeDomain(cleanTagValue(domainName), false),
        'q=dns/txt',
        's=' + cleanTagValue(keySelector),
        'bh=' + bodyHash
    ].join('; ');

    return mimeFuncs.foldLines('DKIM-Signature: ' + dkim, 76) + ';\r\n ' + foldFieldNames(cleanTagValue(fieldNames)) + ';\r\n b=';
}

/**
 * Builds the h= tag. The list has no whitespace to fold at, but RFC 6376 section 3.5 allows
 * folding whitespace around its colons
 */
function foldFieldNames(fieldNames: string): string {
    const lines: string[] = [];
    let line = 'h=';
    // every name but the last one keeps the colon after it
    fieldNames.split(/(?<=:)/).forEach((entry, i) => {
        // the line starts with a space, and the last one ends with a semicolon
        if (i && line.length + entry.length > 74) {
            lines.push(line);
            line = '';
        }
        line += entry;
    });
    return lines.concat(line).join('\r\n ');
}

// A field name that can be listed in h= although the message has no such field: RFC 5322 ftext
// without the tag list delimiters
const OVERSIGN_FIELD_NAME = /^[\x21-\x39\x3c\x3e-\x7e]+$/;

function relaxedHeaders(headers: MessageParserHeaderLine[], fieldNames?: string, skipFields?: string): DKIMRelaxedHeaders {
    // how many times each field name is listed
    const includedFields = new Map<string, number>();
    const skip = new Set<string>();

    (skipFields || '')
        .toLowerCase()
        .split(':')
        .forEach(field => {
            skip.add(field.trim());
        });

    (fieldNames || '')
        .toLowerCase()
        .split(':')
        .map(field => field.trim())
        .filter(field => !skip.has(field))
        .forEach(field => {
            includedFields.set(field, (includedFields.get(field) || 0) + 1);
        });

    // a verifier takes the fields of a repeated name from bottom to top
    const bottomUp = headers.slice().reverse();
    const headersList: string[] = [];
    const fields: string[] = [];
    includedFields.forEach((listed, field) => {
        const present = bottomUp.filter(header => header.key === field);
        // a name listed once covers only the last field of that name
        const lines = listed > 1 ? present : present.slice(0, 1);
        lines.forEach(header => {
            fields.push(field);
            headersList.push(field + ':' + relaxedHeaderLine(header.line));
        });
        // over-signing (RFC 6376 sections 5.4.2 and 8.15), these add nothing to the hashed data
        if (listed > 1 && OVERSIGN_FIELD_NAME.test(field)) {
            for (let i = lines.length; i < listed; i++) {
                fields.push(field);
            }
        }
    });

    return {
        headers: headersList.join('\r\n') + '\r\n',
        fieldNames: fields.join(':')
    };
}

/**
 * Relaxed canonicalization of a header field value (RFC 6376 section 3.4.2): unfold, turn
 * every run of SP and HTAB into a single SP and drop the whitespace next to the colon and
 * at the end. Only SP and HTAB count as whitespace, so bytes that decode to other space
 * characters, such as a non-breaking space in a UTF-8 header, stay as they are
 */
function relaxedHeaderLine(line: string): string {
    return line
        .substr(line.indexOf(':') + 1)
        .replace(/\r?\n/g, '')
        .replace(/[ \t]+/g, ' ')
        .replace(/^ | $/g, '');
}
