import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import wellKnown from '../../src/well-known/index.js';
import { services } from '../../src/well-known/services.js';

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
                port: 587,
                requireTLS: true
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

        it('Should use the documented server of each GMX service', () => {
            assert.strictEqual((wellKnown('user@gmx.com') as any).host, 'mail.gmx.com');
            assert.strictEqual((wellKnown('GMX') as any).host, 'mail.gmx.com');
            for (const domain of ['gmx.net', 'gmx.de']) {
                assert.deepStrictEqual(wellKnown('user@' + domain), { description: 'GMX Mail (Germany)', host: 'mail.gmx.net', port: 587, requireTLS: true });
            }
        });

        it('Should use the documented server of Runbox', () => {
            assert.deepStrictEqual(wellKnown('user@runbox.com'), {
                description: 'Runbox (Norwegian email provider)',
                host: 'mail.runbox.com',
                port: 465,
                secure: true
            });
        });

        it('Should not let a service fall back to a connection without TLS', () => {
            for (const [name, service] of Object.entries(services)) {
                // MailDev runs on the local machine
                const encrypted = service.secure || Number(service.port) === 465 || service.requireTLS;
                assert.ok(encrypted || name === 'Maildev', name);
            }
        });

        it('Should find no match', () => {
            assert.strictEqual(wellKnown('zzzzzz'), false);
        });
    });
});
