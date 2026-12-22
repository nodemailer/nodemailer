import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import wellKnown from '../../src/well-known/index.js';

describe('Well-Known Services Tests', () => {
    describe('#wellKnown', () => {
        it('Should find by key', () => {
            assert.deepStrictEqual(wellKnown('Gmail'), {
                description: 'Gmail',
                host: 'smtp.gmail.com',
                port: 465,
                secure: true
            });
        });

        it('Should find by alias', () => {
            assert.deepStrictEqual(wellKnown('Google Mail'), {
                description: 'Gmail',
                host: 'smtp.gmail.com',
                port: 465,
                secure: true
            });
        });

        it('Should find by domain', () => {
            assert.deepStrictEqual(wellKnown('GoogleMail.com'), {
                description: 'Gmail',
                host: 'smtp.gmail.com',
                port: 465,
                secure: true
            });
        });

        it('Should find iCloud by its primary domain', () => {
            assert.deepStrictEqual(wellKnown('test@icloud.com'), {
                description: 'iCloud Mail',
                host: 'smtp.mail.me.com',
                port: 587
            });
        });

        it('Should find FastMail by its primary domain', () => {
            assert.deepStrictEqual(wellKnown('test@fastmail.com'), {
                description: 'FastMail',
                host: 'smtp.fastmail.com',
                port: 465,
                secure: true
            });
        });

        it('Should find BOL by its domain', () => {
            assert.deepStrictEqual(wellKnown('test@bol.com.br'), {
                description: 'BOL Mail (Brazilian provider)',
                host: 'smtps.bol.com.br',
                port: 587,
                requireTLS: true
            });
        });

        it('Should find GMX.com by its domain', () => {
            assert.deepStrictEqual(wellKnown('test@gmx.com'), {
                description: 'GMX Mail',
                host: 'mail.gmx.com',
                port: 587
            });
        });

        it('Should find GMX Germany by its gmx.net and gmx.de domains', () => {
            const expected = {
                description: 'GMX Mail (Germany)',
                host: 'mail.gmx.net',
                port: 587
            };
            assert.deepStrictEqual(wellKnown('test@gmx.net'), expected);
            assert.deepStrictEqual(wellKnown('test@gmx.de'), expected);
        });

        it('Should find no match', () => {
            assert.strictEqual(wellKnown('zzzzzz'), false);
        });
    });
});
