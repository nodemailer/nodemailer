import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

//let http = require('http');
import Cookies from '../../src/fetch/cookies.js';

describe('Cookie Tests', () => {
    let biskviit: Cookies;

    beforeEach(() => {
        biskviit = new Cookies();
    });

    describe('#getPath', () => {
        it('should return root path', () => {
            assert.strictEqual(biskviit.getPath('/'), '/');
            assert.strictEqual(biskviit.getPath(''), '/');
            assert.strictEqual(biskviit.getPath('/index.php'), '/');
        });

        it('should return without file', () => {
            assert.strictEqual(biskviit.getPath('/path/to/file'), '/path/to');
            assert.strictEqual(biskviit.getPath('/path/to/'), '/path/to');
        });
    });

    describe('#isExpired', () => {
        it('should match expired cookie', () => {
            assert.strictEqual(
                biskviit.isExpired({
                    name: 'a',
                    value: 'b',
                    expires: new Date(Date.now() + 10000)
                }),
                false
            );

            assert.strictEqual(
                biskviit.isExpired({
                    name: 'a',
                    value: '',
                    expires: new Date(Date.now() + 10000)
                }),
                true
            );

            assert.strictEqual(
                biskviit.isExpired({
                    name: 'a',
                    value: 'b',
                    expires: new Date(Date.now() - 10000)
                }),
                true
            );
        });

        it('should match a cookie that expires at the current timestamp', () => {
            assert.strictEqual(
                biskviit.isExpired({
                    name: 'a',
                    value: 'b',
                    expires: new Date()
                }),
                true
            );

            assert.strictEqual(biskviit.isExpired(biskviit.parse('theme=plain; Max-Age=soon')), true);
        });
    });

    describe('#compare', () => {
        it('should match similar cookies', () => {
            assert.strictEqual(
                biskviit.compare(
                    {
                        name: 'zzz',
                        path: '/',
                        domain: 'example.com',
                        secure: false,
                        httponly: false
                    },
                    {
                        name: 'zzz',
                        path: '/',
                        domain: 'example.com',
                        secure: false,
                        httponly: false
                    }
                ),
                true
            );

            assert.strictEqual(
                biskviit.compare(
                    {
                        name: 'zzz',
                        path: '/',
                        domain: 'example.com',
                        secure: false,
                        httponly: false
                    },
                    {
                        name: 'yyy',
                        path: '/',
                        domain: 'example.com',
                        secure: false,
                        httponly: false
                    }
                ),
                false
            );

            assert.strictEqual(
                biskviit.compare(
                    {
                        name: 'zzz',
                        path: '/',
                        domain: 'example.com',
                        secure: false,
                        httponly: false
                    },
                    {
                        name: 'zzz',
                        path: '/amp',
                        domain: 'example.com',
                        secure: false,
                        httponly: false
                    }
                ),
                false
            );

            assert.strictEqual(
                biskviit.compare(
                    {
                        name: 'zzz',
                        path: '/',
                        domain: 'example.com',
                        secure: false,
                        httponly: false
                    },
                    {
                        name: 'zzz',
                        path: '/',
                        domain: 'examples.com',
                        secure: false,
                        httponly: false
                    }
                ),
                false
            );

            assert.strictEqual(
                biskviit.compare(
                    {
                        name: 'zzz',
                        path: '/',
                        domain: 'example.com',
                        secure: false,
                        httponly: false
                    },
                    {
                        name: 'zzz',
                        path: '/',
                        domain: 'example.com',
                        secure: true,
                        httponly: true
                    }
                ),
                true
            );
        });
    });

    describe('#add', () => {
        it('should append new cookie', () => {
            assert.strictEqual(biskviit.cookies.length, 0);
            biskviit.add({
                name: 'zzz',
                value: 'abc',
                path: '/',
                expires: new Date(Date.now() + 10000),
                domain: 'example.com',
                secure: false,
                httponly: false
            });
            assert.strictEqual(biskviit.cookies.length, 1);
            assert.strictEqual(biskviit.cookies[0].name, 'zzz');
            assert.strictEqual(biskviit.cookies[0].value, 'abc');
        });

        it('should update existing cookie', () => {
            assert.strictEqual(biskviit.cookies.length, 0);
            biskviit.add({
                name: 'zzz',
                value: 'abc',
                path: '/',
                expires: new Date(Date.now() + 10000),
                domain: 'example.com',
                secure: false,
                httponly: false
            });
            biskviit.add({
                name: 'zzz',
                value: 'def',
                path: '/',
                expires: new Date(Date.now() + 10000),
                domain: 'example.com',
                secure: false,
                httponly: false
            });
            assert.strictEqual(biskviit.cookies.length, 1);
            assert.strictEqual(biskviit.cookies[0].name, 'zzz');
            assert.strictEqual(biskviit.cookies[0].value, 'def');
        });

        it('should ignore a cookie without a name', () => {
            assert.strictEqual(biskviit.add({}), false);
            assert.strictEqual(biskviit.add({ value: 'abc', domain: 'example.com', path: '/' }), false);
            assert.strictEqual(biskviit.cookies.length, 0);
        });

        it('should remove an existing cookie when the update has expired', () => {
            biskviit.add({
                name: 'zzz',
                value: 'abc',
                path: '/',
                expires: new Date(Date.now() + 10000),
                domain: 'example.com',
                secure: false,
                httponly: false
            });
            assert.strictEqual(biskviit.cookies.length, 1);

            // a Set-Cookie with a past expiry date is how a server deletes a cookie
            assert.strictEqual(
                biskviit.add({
                    name: 'zzz',
                    value: 'def',
                    path: '/',
                    expires: new Date(Date.now() - 10000),
                    domain: 'example.com',
                    secure: false,
                    httponly: false
                }),
                false
            );
            assert.strictEqual(biskviit.cookies.length, 0);
        });

        it('should not store a new cookie that has already expired', () => {
            assert.strictEqual(
                biskviit.add({
                    name: 'zzz',
                    value: 'abc',
                    path: '/',
                    expires: new Date(Date.now() - 10000),
                    domain: 'example.com'
                }),
                true
            );
            assert.strictEqual(biskviit.cookies.length, 0);
        });
    });

    describe('#match', () => {
        it('should check if a cookie matches particular domain and path', () => {
            let cookie = {
                name: 'zzz',
                value: 'abc',
                path: '/def/',
                expires: new Date(Date.now() + 10000),
                domain: 'example.com',
                secure: false,
                httponly: false
            };
            assert.strictEqual(biskviit.match(cookie, 'http://example.com/def/'), true);
            assert.strictEqual(biskviit.match(cookie, 'http://example.com/bef/'), false);
        });

        it('should check if a cookie matches particular domain and path', () => {
            let cookie = {
                name: 'zzz',
                value: 'abc',
                path: '/def',
                expires: new Date(Date.now() + 10000),
                domain: 'example.com',
                secure: false,
                httponly: false
            };
            assert.strictEqual(biskviit.match(cookie, 'http://example.com/def/'), true);
            assert.strictEqual(biskviit.match(cookie, 'http://example.com/bef/'), false);
        });

        it('should check if a cookie is secure', () => {
            let cookie = {
                name: 'zzz',
                value: 'abc',
                path: '/def/',
                expires: new Date(Date.now() + 10000),
                domain: 'example.com',
                secure: true,
                httponly: false
            };
            assert.strictEqual(biskviit.match(cookie, 'https://example.com/def/'), true);
            assert.strictEqual(biskviit.match(cookie, 'http://example.com/def/'), false);
        });

        it('should match a cookie on the exact request path (RFC 6265 section 5.1.4)', () => {
            let cookie = {
                name: 'zzz',
                value: 'abc',
                path: '/def',
                expires: new Date(Date.now() + 10000),
                domain: 'example.com',
                secure: false,
                httponly: false
            };
            assert.strictEqual(biskviit.match(cookie, 'http://example.com/def'), true);
            assert.strictEqual(biskviit.match(cookie, 'http://example.com/def/'), true);
            assert.strictEqual(biskviit.match(cookie, 'http://example.com/def/ghi'), true);
            assert.strictEqual(biskviit.match(cookie, 'http://example.com/defghi'), false);
        });

        it('should match a cookie against an url that has no path', () => {
            let cookie = {
                name: 'zzz',
                value: 'abc',
                path: '/',
                expires: new Date(Date.now() + 10000),
                domain: 'example.com',
                secure: false,
                httponly: false
            };
            // an url with no path component parses into a null pathname, which is
            // the root path as far as the cookie path match goes
            assert.strictEqual(biskviit.match(cookie, 'smtp://example.com'), true);
        });
    });

    describe('#parse', () => {
        it('should parse Set-Cookie value', () => {
            assert.deepStrictEqual(biskviit.parse('theme=plain'), {
                name: 'theme',
                value: 'plain'
            });

            assert.deepStrictEqual(biskviit.parse('SSID=Ap4P….GTEq; Domain=foo.com; Path=/; Expires=Wed, 13 Jan 2031 22:23:01 GMT; Secure; HttpOnly'), {
                name: 'SSID',
                value: 'Ap4P….GTEq',
                domain: '.foo.com',
                path: '/',
                httponly: true,
                secure: true,
                expires: new Date('Wed, 13 Jan 2031 22:23:01 GMT')
            });
        });

        it('should ignore invalid expire header', () => {
            assert.deepStrictEqual(biskviit.parse('theme=plain; Expires=Wed, 13 Jan 2031 22:23:01 GMT'), {
                name: 'theme',
                value: 'plain',
                expires: new Date('Wed, 13 Jan 2031 22:23:01 GMT')
            });

            assert.deepStrictEqual(biskviit.parse('theme=plain; Expires=ZZZZZZZZ GMT'), {
                name: 'theme',
                value: 'plain'
            });
        });

        it('should read a two-digit year from 00 to 69 as 20xx (RFC 6265 5.1.1)', () => {
            assert.deepStrictEqual(biskviit.parse('theme=plain; Expires=Thu, 01-Jan-60 00:00:00 GMT').expires, new Date(Date.UTC(2060, 0, 1, 0, 0, 0)));
            assert.deepStrictEqual(biskviit.parse('theme=plain; Expires=Fri, 31-Dec-49 23:59:59 GMT').expires, new Date(Date.UTC(2049, 11, 31, 23, 59, 59)));
            assert.deepStrictEqual(biskviit.parse('theme=plain; Expires=Mon, 01-Jan-00 00:00:00 GMT').expires, new Date(Date.UTC(2000, 0, 1, 0, 0, 0)));
        });

        it('should keep a cookie whose two-digit year is in the future', () => {
            biskviit.set('theme=plain; Expires=Thu, 01-Jan-60 00:00:00 GMT', 'http://example.com/');
            assert.strictEqual(biskviit.get('http://example.com/'), 'theme=plain');
        });

        it('should read a two-digit year from 70 to 99 as 19xx (RFC 6265 5.1.1)', () => {
            assert.deepStrictEqual(biskviit.parse('theme=plain; Expires=Sunday, 06-Nov-94 08:49:37 GMT').expires, new Date(Date.UTC(1994, 10, 6, 8, 49, 37)));
            assert.deepStrictEqual(biskviit.parse('theme=plain; Expires=Thu, 01-Jan-70 00:00:00 GMT').expires, new Date(0));
        });

        it('should parse RFC 1123, RFC 850 and asctime dates as UTC', () => {
            const expected = new Date(Date.UTC(2094, 10, 6, 8, 49, 37));
            assert.deepStrictEqual(biskviit.parse('theme=plain; Expires=Sat, 06 Nov 2094 08:49:37 GMT').expires, expected);
            assert.deepStrictEqual(biskviit.parse('theme=plain; Expires=Saturday, 06-Nov-2094 08:49:37 GMT').expires, expected);
            // asctime carries no zone, a cookie date is UTC regardless of the local time zone
            assert.deepStrictEqual(biskviit.parse('theme=plain; Expires=Sat Nov  6 08:49:37 2094').expires, expected);
        });

        it('should ignore an expires value that is not a valid cookie date', () => {
            for (const value of [
                'not a date',
                'Wed, 13 Jan 2031 GMT', // no time
                'Wed, 32 Jan 2031 22:23:01 GMT', // day out of range
                'Wed, 31 Feb 2031 22:23:01 GMT', // day past the end of the month
                'Wed, 13 Jan 2031 24:00:00 GMT', // hour out of range
                'Wed, 13 Jan 1600 22:23:01 GMT' // year before 1601
            ]) {
                assert.deepStrictEqual(biskviit.parse('theme=plain; Expires=' + value), { name: 'theme', value: 'plain' }, value);
            }
        });

        it('should skip empty parts', () => {
            assert.deepStrictEqual(biskviit.parse('; theme=plain; ; Path=/;'), {
                name: 'theme',
                value: 'plain',
                path: '/'
            });
        });

        it('should read the first part as the name-value pair even if it looks like an attribute', () => {
            assert.deepStrictEqual(biskviit.parse('Path=x; Path=/; Secure'), {
                name: 'Path',
                value: 'x',
                path: '/',
                secure: true
            });
            // a missing name means there is no cookie, the next pair is not promoted to one
            assert.deepStrictEqual(biskviit.parse('=x; theme=plain; Path=/'), {
                path: '/'
            });
        });

        it('should derive the expiry date from max-age', () => {
            let before = Date.now();
            let cookie = biskviit.parse('theme=plain; Max-Age=60');
            let after = Date.now();

            assert.strictEqual(cookie.name, 'theme');
            assert.ok(cookie.expires instanceof Date);
            assert.ok(cookie.expires.getTime() >= before + 60 * 1000);
            assert.ok(cookie.expires.getTime() <= after + 60 * 1000);
        });

        it('should treat an unparseable max-age as an immediate expiry', () => {
            let before = Date.now();
            let cookie = biskviit.parse('theme=plain; Max-Age=soon');

            assert.ok(cookie.expires instanceof Date);
            assert.ok(cookie.expires.getTime() >= before);
            assert.ok(cookie.expires.getTime() <= Date.now());
        });

        it('should treat a non-positive max-age as an immediate expiry', () => {
            // RFC 6265 section 5.2.2: a max-age of zero or less means the cookie is already
            // expired when it is received
            assert.deepStrictEqual(biskviit.parse('theme=plain; Max-Age=0').expires, new Date(0));
            assert.deepStrictEqual(biskviit.parse('theme=plain; Max-Age=-10').expires, new Date(0));
        });

        it('should let a zero max-age override a future expires attribute in either order', () => {
            const expires = new Date('Wed, 21 Oct 2099 07:28:00 GMT');
            assert.deepStrictEqual(biskviit.parse('theme=plain; Max-Age=0; Expires=' + expires.toUTCString()).expires, new Date(0));
            assert.deepStrictEqual(biskviit.parse('theme=plain; Expires=' + expires.toUTCString() + '; Max-Age=0').expires, new Date(0));
        });

        it('should let max-age take precedence over a later expires attribute', () => {
            let before = Date.now();
            let cookie = biskviit.parse('theme=plain; Max-Age=60; Expires=Wed, 21 Oct 2015 07:28:00 GMT');
            let after = Date.now();

            assert.ok(cookie.expires instanceof Date);
            assert.ok(cookie.expires.getTime() >= before + 60 * 1000);
            assert.ok(cookie.expires.getTime() <= after + 60 * 1000);
        });

        it('should let max-age take precedence over an earlier expires attribute', () => {
            let before = Date.now();
            let cookie = biskviit.parse('theme=plain; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Max-Age=60');
            let after = Date.now();

            assert.ok(cookie.expires instanceof Date);
            assert.ok(cookie.expires.getTime() >= before + 60 * 1000);
            assert.ok(cookie.expires.getTime() <= after + 60 * 1000);
        });
    });

    describe('Listing', () => {
        beforeEach(() => {
            biskviit.cookies = [
                {
                    name: 'ssid1',
                    value: 'Ap4P….GTEq1',
                    domain: '.foo.com',
                    path: '/',
                    httponly: true,
                    secure: true,
                    expires: new Date('Wed, 13 Jan 2031 22:23:01 GMT')
                },
                {
                    name: 'ssid2',
                    value: 'Ap4P….GTEq2',
                    domain: '.foo.com',
                    path: '/',
                    httponly: true,
                    secure: true,
                    expires: new Date('Wed, 13 Jan 1900 22:23:01 GMT')
                },
                {
                    name: 'ssid3',
                    value: 'Ap4P….GTEq3',
                    domain: 'foo.com',
                    path: '/',
                    httponly: true,
                    secure: true,
                    expires: new Date('Wed, 13 Jan 2031 22:23:01 GMT')
                },
                {
                    name: 'ssid4',
                    value: 'Ap4P….GTEq4',
                    domain: 'www.foo.com',
                    path: '/',
                    httponly: true,
                    secure: true,
                    expires: new Date('Wed, 13 Jan 2031 22:23:01 GMT')
                },
                {
                    name: 'ssid5',
                    value: 'Ap4P….GTEq5',
                    domain: 'broo.com',
                    path: '/',
                    httponly: true,
                    secure: true,
                    expires: new Date('Wed, 13 Jan 2031 22:23:01 GMT')
                }
            ];
        });

        describe('#list', () => {
            it('should return matching cookies for an URL', () => {
                assert.deepStrictEqual(biskviit.list('https://www.foo.com'), [
                    {
                        name: 'ssid1',
                        value: 'Ap4P….GTEq1',
                        domain: '.foo.com',
                        path: '/',
                        httponly: true,
                        secure: true,
                        expires: new Date('Wed, 13 Jan 2031 22:23:01 GMT')
                    },
                    {
                        name: 'ssid4',
                        value: 'Ap4P….GTEq4',
                        domain: 'www.foo.com',
                        path: '/',
                        httponly: true,
                        secure: true,
                        expires: new Date('Wed, 13 Jan 2031 22:23:01 GMT')
                    }
                ]);
            });
        });

        describe('#get', () => {
            it('should return matching cookies for an URL', () => {
                assert.strictEqual(biskviit.get('https://www.foo.com'), 'ssid1=Ap4P….GTEq1; ssid4=Ap4P….GTEq4');
            });
        });
    });

    describe('#set', () => {
        it('should set cookie', () => {
            // short
            biskviit.set('theme=plain', 'https://foo.com/');
            // long
            biskviit.set('SSID=Ap4P….GTEq; Domain=foo.com; Path=/test; Expires=Wed, 13 Jan 2031 22:23:01 GMT; Secure; HttpOnly', 'https://foo.com/');
            // subdomains
            biskviit.set('SSID=Ap4P….GTEq; Domain=.foo.com; Path=/; Expires=Wed, 13 Jan 2031 22:23:01 GMT; Secure; HttpOnly', 'https://www.foo.com/');
            // invalid cors
            biskviit.set('invalid_1=cors; domain=example.com', 'https://foo.com/');
            biskviit.set('invalid_2=cors; domain=www.foo.com', 'https://foo.com/');
            // invalid date
            biskviit.set('invalid_3=date; Expires=zzzz', 'https://foo.com/');
            // invalid tld
            biskviit.set('invalid_4=cors; domain=com', 'https://foo.com/');
            // should not be added
            biskviit.set('expired_1=date; Expires=1999-01-01 01:01:01 GMT', 'https://foo.com/');

            assert.deepStrictEqual(
                biskviit.cookies.map(cookie => {
                    delete cookie.expires;
                    return cookie;
                }),
                [
                    {
                        name: 'theme',
                        value: 'plain',
                        domain: 'foo.com',
                        path: '/'
                    },
                    {
                        name: 'SSID',
                        value: 'Ap4P….GTEq',
                        domain: '.foo.com',
                        path: '/test',
                        secure: true,
                        httponly: true
                    },
                    {
                        name: 'SSID',
                        value: 'Ap4P….GTEq',
                        domain: '.foo.com',
                        path: '/',
                        secure: true,
                        httponly: true
                    },
                    {
                        name: 'invalid_1',
                        value: 'cors',
                        domain: 'foo.com',
                        path: '/'
                    },
                    {
                        name: 'invalid_2',
                        value: 'cors',
                        domain: 'foo.com',
                        path: '/'
                    },
                    {
                        name: 'invalid_3',
                        value: 'date',
                        domain: 'foo.com',
                        path: '/'
                    },
                    {
                        name: 'invalid_4',
                        value: 'cors',
                        domain: 'foo.com',
                        path: '/'
                    }
                ]
            );
        });

        it('should send a domain cookie to the domain itself and to its subdomains', () => {
            biskviit.set('SSID=Ap4P….GTEq; Domain=foo.com; Path=/; Secure', 'https://www.foo.com/');
            assert.strictEqual(biskviit.get('https://foo.com/'), 'SSID=Ap4P….GTEq');
            assert.strictEqual(biskviit.get('https://www.foo.com/'), 'SSID=Ap4P….GTEq');
            assert.strictEqual(biskviit.get('https://sub.foo.com/'), 'SSID=Ap4P….GTEq');
            assert.strictEqual(biskviit.get('https://barfoo.com/'), '');
            assert.strictEqual(biskviit.get('https://other.com/'), '');
        });

        it('should send a cookie back with the name in the case it was set', () => {
            // cookie names are case-sensitive (RFC 6265 section 4.1.1), only the attribute names are not
            biskviit.set('JSESSIONID=abc; Path=/', 'https://foo.com/');
            biskviit.set('sid=lower; Path=/', 'https://foo.com/');
            biskviit.set('SID=upper; Path=/', 'https://foo.com/');
            assert.strictEqual(biskviit.get('https://foo.com/'), 'JSESSIONID=abc; sid=lower; SID=upper');
        });

        it('should keep a cookie host-only when the Domain attribute is a top level domain', () => {
            biskviit.set('a=1; Domain=com', 'https://evil.com/');
            assert.strictEqual(biskviit.get('https://evil.com/'), 'a=1');
            assert.strictEqual(biskviit.get('https://www.evil.com/'), '');
            assert.strictEqual(biskviit.get('https://victim.com/'), '');

            // a trailing dot is not an embedded dot
            biskviit.set('b=1; Domain=com.', 'https://evil.com./');
            assert.strictEqual(biskviit.get('https://evil.com./'), 'b=1');
            assert.strictEqual(biskviit.get('https://victim.com./'), '');
        });

        it('should keep a cookie host-only when the host is an IP address', () => {
            // '.1.2.3.4' does end with '.2.3.4', so only the IP address check keeps this host-only
            biskviit.set('a=1; Domain=2.3.4', 'http://1.2.3.4/');
            assert.strictEqual(biskviit.get('http://1.2.3.4/'), 'a=1');
            assert.strictEqual(biskviit.cookies[0].domain, '1.2.3.4');

            // an IPv6 host has no dot to match on, this pins the bracket handling between set() and get()
            biskviit.set('b=1; Domain=::1', 'http://[::1]/');
            assert.strictEqual(biskviit.get('http://[::1]/'), 'b=1');
            assert.strictEqual(biskviit.cookies[1].domain, '::1');
        });

        it('should keep a cookie host-only when the Domain attribute is a different site', () => {
            biskviit.set('a=1; Domain=oo.com', 'https://foo.com/');
            biskviit.set('b=1; Domain=www.foo.com', 'https://foo.com/');
            biskviit.set('c=1; Domain=example.com', 'https://foo.com/');
            assert.strictEqual(biskviit.get('https://foo.com/'), 'a=1; b=1; c=1');
            assert.strictEqual(biskviit.get('https://bar.oo.com/'), '');
            assert.strictEqual(biskviit.get('https://www.foo.com/'), '');
            assert.strictEqual(biskviit.get('https://example.com/'), '');
        });

        it('cannot reject a multi-label public suffix without a public suffix list', () => {
            // 'co.uk' is a suffix of 'foo.co.uk' in exactly the way 'foo.com' is a suffix of
            // 'www.foo.com', so this is a known limitation. Flip the expectation if a public
            // suffix list is ever added.
            biskviit.set('a=1; Domain=co.uk', 'https://foo.co.uk/');
            assert.strictEqual(biskviit.cookies[0].domain, '.co.uk');
        });

        it('should use the sessionTimeout option for a cookie without an expiry date', () => {
            let jar = new Cookies({ sessionTimeout: 10 });
            let before = Date.now();

            jar.set('theme=plain', 'https://foo.com/');

            assert.strictEqual(jar.cookies.length, 1);
            let expires = (jar.cookies[0].expires as Date).getTime();
            assert.ok(expires >= before + 10 * 1000);
            assert.ok(expires <= Date.now() + 10 * 1000);
        });

        it('should send a cookie without a Path back to the directory it was set from', () => {
            biskviit.set('a=1', 'https://foo.com/dir/page.html');

            assert.strictEqual(biskviit.get('https://foo.com/dir'), 'a=1');
            assert.strictEqual(biskviit.get('https://foo.com/dir/'), 'a=1');
            assert.strictEqual(biskviit.get('https://foo.com/dir/sub/page.html'), 'a=1');
            assert.strictEqual(biskviit.get('https://foo.com/dirx/page.html'), '');
            assert.strictEqual(biskviit.get('https://foo.com/'), '');
        });

        it('should use the default path for a Path that does not start with a slash', () => {
            biskviit.set('a=1; Path=dir', 'https://foo.com/dir/page.html');
            biskviit.set('b=2; Path=/other; Path=other', 'https://foo.com/dir/page.html');
            assert.strictEqual(biskviit.cookies[0].path, '/dir');
            assert.strictEqual(biskviit.cookies[1].path, '/dir');
            assert.strictEqual(biskviit.get('https://foo.com/dir/next.html'), 'a=1; b=2');
        });

        it('should drop a cookie that is set to an empty value', () => {
            biskviit.set('theme=plain', 'https://foo.com/');
            assert.strictEqual(biskviit.get('https://foo.com/'), 'theme=plain');

            assert.strictEqual(biskviit.set('theme=', 'https://foo.com/'), false);
            assert.strictEqual(biskviit.get('https://foo.com/'), '');
            assert.strictEqual(biskviit.cookies.length, 0);
        });

        it('should delete a cookie when it is updated with a non-positive max-age', () => {
            biskviit.set('theme=plain', 'https://foo.com/');
            assert.strictEqual(biskviit.get('https://foo.com/'), 'theme=plain');

            assert.strictEqual(biskviit.set('theme=plain; Max-Age=0', 'https://foo.com/'), false);
            assert.strictEqual(biskviit.get('https://foo.com/'), '');
            assert.strictEqual(biskviit.cookies.length, 0);
        });

        it('should not store a new cookie with a non-positive max-age', () => {
            assert.strictEqual(biskviit.set('fresh=1; Max-Age=0', 'https://foo.com/'), true);
            assert.strictEqual(biskviit.set('fresh=2; Max-Age=-1', 'https://foo.com/'), true);
            assert.strictEqual(biskviit.cookies.length, 0);
            assert.strictEqual(biskviit.get('https://foo.com/'), '');
        });

        it('should delete a cookie with a zero max-age that also carries a future expires', () => {
            biskviit.set('sid=abc; Path=/', 'https://foo.com/');
            assert.strictEqual(biskviit.get('https://foo.com/'), 'sid=abc');

            assert.strictEqual(biskviit.set('sid=abc; Path=/; Expires=Wed, 21 Oct 2099 07:28:00 GMT; Max-Age=0', 'https://foo.com/'), false);
            assert.strictEqual(biskviit.get('https://foo.com/'), '');
            assert.strictEqual(biskviit.cookies.length, 0);
        });

        it('should delete a cookie when the deleting header leaves out HttpOnly', () => {
            biskviit.set('sid=abc; Path=/; HttpOnly', 'https://foo.com/');
            assert.strictEqual(biskviit.get('https://foo.com/'), 'sid=abc');

            // cookies are identified by name, domain and path (RFC 6265 section 5.3, step 11),
            // the flags of the stored cookie do not have to be repeated to delete it
            biskviit.set('sid=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT', 'https://foo.com/');
            assert.strictEqual(biskviit.get('https://foo.com/'), '');
            assert.strictEqual(biskviit.cookies.length, 0);
        });

        it('should replace a cookie when an update changes its Secure or HttpOnly flags', () => {
            biskviit.set('sid=old; Path=/; Secure', 'https://foo.com/');
            biskviit.set('sid=new; Path=/; HttpOnly', 'https://foo.com/');

            assert.strictEqual(biskviit.cookies.length, 1);
            assert.strictEqual(biskviit.get('https://foo.com/'), 'sid=new');
        });

        it('should not let a non-secure url shadow a Secure cookie by adding or dropping the Domain attribute', () => {
            biskviit.set('sid=old; Domain=foo.com; Path=/; Secure', 'https://foo.com/');
            assert.strictEqual(biskviit.set('sid=evil; Path=/', 'http://foo.com/'), false);
            assert.strictEqual(biskviit.get('https://foo.com/'), 'sid=old');

            biskviit.cookies = [];
            biskviit.set('sid=old; Path=/; Secure', 'https://foo.com/');
            assert.strictEqual(biskviit.set('sid=evil; Domain=foo.com; Path=/', 'http://foo.com/'), false);
            assert.strictEqual(biskviit.cookies.length, 1);
            assert.strictEqual(biskviit.get('https://foo.com/'), 'sid=old');
        });

        it('should not let a non-secure url shadow a Secure cookie from a subdomain or a deeper path', () => {
            biskviit.set('sid=old; Domain=foo.com; Path=/; Secure', 'https://foo.com/');
            assert.strictEqual(biskviit.set('sid=evil; Path=/', 'http://www.foo.com/'), false);
            assert.strictEqual(biskviit.set('sid=evil; Path=/app', 'http://foo.com/'), false);
            assert.strictEqual(biskviit.get('https://www.foo.com/app'), 'sid=old');
        });

        it('should still let a non-secure url set a cookie a Secure one does not cover', () => {
            biskviit.set('sid=old; Path=/app; Secure', 'https://foo.com/app');
            // '/' does not path-match '/app', another name, and another domain are all separate cookies
            assert.strictEqual(biskviit.set('sid=other; Path=/', 'http://foo.com/'), true);
            assert.strictEqual(biskviit.set('lang=en; Path=/app', 'http://foo.com/'), true);
            assert.strictEqual(biskviit.set('sid=other; Path=/app', 'http://bar.com/'), true);
            assert.strictEqual(biskviit.set('sid=other; Path=/application', 'http://foo.com/'), true);
        });

        it('should still let a secure url keep a host-only and a Domain cookie of the same name', () => {
            biskviit.set('sid=host; Path=/; Secure', 'https://foo.com/');
            biskviit.set('sid=domain; Domain=foo.com; Path=/; Secure', 'https://foo.com/');
            assert.strictEqual(biskviit.cookies.length, 2);
            assert.strictEqual(biskviit.get('https://www.foo.com/'), 'sid=domain');
        });

        it('should not let a non-secure url overwrite a Secure cookie', () => {
            biskviit.set('sid=old; Path=/; Secure', 'https://foo.com/');

            assert.strictEqual(biskviit.set('sid=new; Path=/', 'http://foo.com/'), false);
            assert.strictEqual(biskviit.set('sid=; Path=/; Max-Age=0', 'http://foo.com/'), false);
            assert.strictEqual(biskviit.set('sid=evil; Path=/; Secure', 'http://foo.com/'), false);
            assert.strictEqual(biskviit.get('https://foo.com/'), 'sid=old');
        });
    });
});
