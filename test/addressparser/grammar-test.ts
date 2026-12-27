import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import addressparser, { type Address } from '../../src/addressparser/index.js';
import { parseAddress } from '../../src/addressparser/parser.js';
import { addressesOf, checkAttacks, checkGrammar } from '../helpers/address-fields.js';

// Entries that are an address as a whole, in a form RFC 5322 allows or with a mistake that is read over
const NAMED: [string, Address[]][] = [
    ['[ ( ] <victim@good.com> ) <evil@evil.com>', [{ address: 'evil@evil.com', name: '[' }]],
    ['["] <victim@good.com> ["] <evil@evil.com>', [{ address: 'evil@evil.com', name: '[] <victim@good.com> []' }]],
    ['reinman > andris < test <andris@tr.ee>', [{ address: 'andris@tr.ee', name: 'reinman > andris < test' }]],
    ['lo@zillowgroup.com <lo@zillowgroup.com lo@zillowgroup.com>', [{ address: 'lo@zillowgroup.com', name: '' }]],
    ['""@example.com', [{ address: '""@example.com', name: '' }]],
    ['Name <(c) a@b.com>', [{ address: 'a@b.com', name: 'Name' }]],
    ['"a@b"x <c@d.com>', [{ address: 'c@d.com', name: 'a@bx' }]],
    ['<junk "a@evil.com b"@good.com>', [{ address: '"a@evil.com b"@good.com', name: 'junk' }]],
    ['<junk "a b@evil.com c"@good.com>', [{ address: '"a b@evil.com c"@good.com', name: 'junk' }]],
    ['   a@b.com   ', [{ address: 'a@b.com', name: '' }]],
    ['!a@b!', [{ address: '!a@b!', name: '' }]],
    ['Name <user@a.com> (x)', [{ address: 'user@a.com', name: 'Name' }]],
    ['Name <"a(b)"@example.com>', [{ address: '"a(b)"@example.com', name: 'Name' }]],
    ['Name <"a\\"(b)"@example.com(c)>', [{ address: '"a\\"(b)"@example.com', name: 'Name' }]],
    ['Name <user@[1.2.3.4](x)>', [{ address: 'user@[1.2.3.4]', name: 'Name' }]],
    ['""@good-corp.com', [{ address: '""@good-corp.com', name: '' }]],
    ['<"a@evil.com>"@good.com>', [{ address: '"a@evil.com>"@good.com', name: '' }]],
    ['<"a\\>"@good.com>', [{ address: '"a>"@good.com', name: '' }]],
    ['Name <"x>"@evil.com>', [{ address: '"x>"@evil.com', name: 'Name' }]],
    ['<a@good.com(x>y)>', [{ address: 'a@good.com', name: 'x>y' }]],
    ['<a@b((x)>)>', [{ address: 'a@b', name: '(x)>' }]],
    ['<a@b(\\)>)>', [{ address: 'a@b', name: ')>' }]],
    [
        '<a@b.com>, <c@d.com>',
        [
            { address: 'a@b.com', name: '' },
            { address: 'c@d.com', name: '' }
        ]
    ],
    [
        '"x" <a@b.com>, "y" <c@d.com>',
        [
            { address: 'a@b.com', name: 'x' },
            { address: 'c@d.com', name: 'y' }
        ]
    ],
    [
        '<"x"@b.com>, <(y)c@d.com>',
        [
            { address: 'x@b.com', name: '' },
            { address: 'c@d.com', name: 'y' }
        ]
    ],
    ['<a@[IPv6:2001:db8::1]>', [{ address: 'a@[IPv6:2001:db8::1]', name: '' }]],
    ['<"a<b"@victim.com>', [{ address: '"a<b"@victim.com', name: '' }]],
    ['<"<"@good.com>', [{ address: '"<"@good.com', name: '' }]],
    ['<(x<y)a@victim.com>', [{ address: 'a@victim.com', name: 'x<y' }]],
    ['<(<)a@b.com>', [{ address: 'a@b.com', name: '<' }]],
    ['<junk <a@b.com>', [{ address: 'a@b.com', name: '<junk' }]],
    ['<a<b<c@d.com>', [{ address: 'c@d.com', name: '<a<b' }]],
    ['<(x) junk <a@b.com>', [{ address: 'a@b.com', name: '< junk' }]],
    ['Name <<user@example.com>>', [{ address: 'user@example.com', name: 'Name' }]],
    ['a@[IPv6:2001:db8::1]', [{ address: 'a@[IPv6:2001:db8::1]', name: '' }]],
    ['<a(x)(y)@b.com>', [{ address: 'a@b.com', name: 'x y' }]],
    ['<a (b) @c.com>', [{ address: 'a@c.com', name: 'b' }]],
    ['<a@ (b) c.com>', [{ address: 'a@c.com', name: 'b' }]],
    ['<"a" @good.com>', [{ address: 'a@good.com', name: '' }]],
    ['<"a@evil.com>"@ good.com>', [{ address: '"a@evil.com>"@good.com', name: '' }]],
    ['<"a\\"b@evil.com" @ good.com>', [{ address: '"a\\"b@evil.com"@good.com', name: '' }]],
    ['"a" @good.com', [{ address: 'a@good.com', name: '' }]],
    ['"a b" @c.com', [{ address: '"a b"@c.com', name: '' }]],
    ['"a@b" @c.com', [{ address: '"a@b"@c.com', name: '' }]],
    ['user @ good.com', [{ address: 'user@good.com', name: '' }]],
    ['<"@a.com:x"@b.com>', [{ address: '"@a.com:x"@b.com', name: '' }]],
    ['andris@tr.ee (andris)', [{ address: 'andris@tr.ee', name: 'andris' }]],
    ['<a@b.com> (Name)', [{ address: 'a@b.com', name: 'Name' }]],
    ['(Name) <a@b.com>', [{ address: 'a@b.com', name: 'Name' }]],
    ['(Name) a@b.com', [{ address: 'a@b.com', name: 'Name' }]],
    ['user@example.com <user@example.com>', [{ address: 'user@example.com', name: '' }]],
    ['<user@example.com user@example.com>', [{ address: 'user@example.com', name: '' }]],
    ['user@example.com (John @ Home)', [{ address: 'user@example.com', name: 'John @ Home' }]],
    ['"@company.com" <user@example.com>', [{ address: 'user@example.com', name: '@company.com' }]],
    [
        'a@b.com, c@d.com',
        [
            { address: 'a@b.com', name: '' },
            { address: 'c@d.com', name: '' }
        ]
    ],
    ['user . name@example.com', [{ address: 'user.name@example.com', name: '' }]],
    ['user. name@example.com', [{ address: 'user.name@example.com', name: '' }]],
    ['user .name@example.com', [{ address: 'user.name@example.com', name: '' }]],
    ['a.b . c.d@example.com', [{ address: 'a.b.c.d@example.com', name: '' }]],
    ['victim . attacker@corp.example', [{ address: 'victim.attacker@corp.example', name: '' }]],
    ['victim\t.\tattacker@corp.example', [{ address: 'victim.attacker@corp.example', name: '' }]],
    ['Name <user . name@example.com>', [{ address: 'user.name@example.com', name: 'Name' }]],
    ['user(x).name@example.com', [{ address: 'user.name@example.com', name: 'x' }]],
    ['user.(x)name@example.com', [{ address: 'user.name@example.com', name: 'x' }]],
    ['<user(x).name@example.com>', [{ address: 'user.name@example.com', name: 'x' }]],
    ['victim . "attacker"@corp.example', [{ address: 'victim.attacker@corp.example', name: '' }]],
    ['"victim" . attacker@corp.example', [{ address: 'victim.attacker@corp.example', name: '' }]],
    ['"victim"."attacker"@corp.example', [{ address: 'victim.attacker@corp.example', name: '' }]],
    ['victim."a"."b"@corp.example', [{ address: 'victim.a.b@corp.example', name: '' }]],
    ['a."b"."c"@corp.example', [{ address: 'a.b.c@corp.example', name: '' }]],
    ['J. R. R. Tolkien <jrr@example.com>', [{ address: 'jrr@example.com', name: 'J. R. R. Tolkien' }]],
    ['"John Jr." john@example.com', [{ address: 'john@example.com', name: 'John Jr.' }]],
    ['Name <victim."a"."b"@corp.example>', [{ address: 'victim.a.b@corp.example', name: 'Name' }]],
    ['John Smith user.name@example.com', [{ address: 'user.name@example.com', name: 'John Smith' }]],
    ['John (Work) john@example.com', [{ address: 'john@example.com', name: 'John' }]],
    ['user.name@example.com', [{ address: 'user.name@example.com', name: '' }]],
    ['<a@example.com(x@y)>', [{ address: 'a@example.com', name: 'x@y' }]],
    [
        '<a@example.com>, <b@example.com>',
        [
            { address: 'a@example.com', name: '' },
            { address: 'b@example.com', name: '' }
        ]
    ],
    ['"a@b"@c.com', [{ address: '"a@b"@c.com', name: '' }]],
    ['<"a@b.com"@c.com>', [{ address: '"a@b.com"@c.com', name: '' }]],
    ['"a\\"@b"@c.com', [{ address: '"a\\"@b"@c.com', name: '' }]],
    ['<@route.example:a@b.com>', [{ address: 'a@b.com', name: '' }]],
    ['a@b.com a@b.com', [{ address: 'a@b.com', name: '' }]]
];

// Lists where an entry, a group member or the whole value names no mailbox while the rest is read
const MIXED: [string, Address[]][] = [
    [
        'alice@example.com, bob[@example.com, carol@example.com',
        [
            { address: 'alice@example.com', name: '' },
            { address: '', name: 'bob[@example.com' },
            { address: 'carol@example.com', name: '' }
        ]
    ],
    [
        'a@[b, c@d',
        [
            { address: '', name: 'a@[b' },
            { address: 'c@d', name: '' }
        ]
    ],
    ['x@\n[ ( ] <victim@good.com> ) <evil@evil.com>', [{ address: '', name: 'x@ [ ( ] <victim@good.com> ) <evil@evil.com>' }]],
    [
        'Test User <test.user@mail.ee>, Disclosed:andris@tr.ee, andris@example.com;,,,, Undisclosed:; bob@example.com BOB;',
        [
            { address: 'test.user@mail.ee', name: 'Test User' },
            {
                name: 'Disclosed',
                group: [
                    { address: 'andris@tr.ee', name: '' },
                    { address: 'andris@example.com', name: '' }
                ]
            },
            { name: 'Undisclosed', group: [] },
            { address: '', name: 'bob@example.com BOB' }
        ]
    ],
    ['"a,b" <(x)>', [{ address: '', name: 'a,b' }]],
    ['"a;b" <(x)>', [{ address: '', name: 'a;b' }]],
    ['"a<b>c" <(x)>', [{ address: '', name: 'a<b>c' }]],
    ['"Display Name" <(no address here)>', [{ address: '', name: 'Display Name' }]],
    [
        'a@b.com(c)d.com, e@f.com',
        [
            { address: '', name: 'a@b.com(c)d.com' },
            { address: 'e@f.com', name: '' }
        ]
    ],
    ['G: A <user@good-corp.com(x)evil.com>;', [{ name: 'G', group: [{ address: '', name: 'A <user@good-corp.com(x)evil.com>' }] }]],
    ['Name <(x)>', [{ address: '', name: 'Name' }]],
    ['Name <>', [{ address: '', name: 'Name' }]],
    [
        '<a@[;"]>',
        [
            { address: '', name: '<a@[' },
            { address: '', name: '"]>' }
        ]
    ],
    [
        '<a@[x,y>]>',
        [
            { address: '', name: '<a@[x' },
            { address: '', name: 'y]' }
        ]
    ],
    [
        'G: "x" <a@b.com>; c@d.com',
        [
            { name: 'G', group: [{ address: 'a@b.com', name: 'x' }] },
            { address: 'c@d.com', name: '' }
        ]
    ],
    ['G: a@[IPv6:2001:db8::1];', [{ name: 'G', group: [{ address: 'a@[IPv6:2001:db8::1]', name: '' }] }]],
    [
        'G: a@[x;y];',
        [
            { name: 'G', group: [{ address: '', name: 'a@[x' }] },
            { address: '', name: 'y]' }
        ]
    ],
    [
        '<a@[x, c@d.com>',
        [
            { address: '', name: '<a@[x' },
            { address: '', name: 'c@d.com>' }
        ]
    ],
    ['(Undisclosed recipients)', [{ address: '', name: 'Undisclosed recipients' }]],
    [
        'G: a@b<.com, c@d.com; e@f.com',
        [
            {
                name: 'G',
                group: [
                    { address: '', name: 'a@b<.com' },
                    { address: 'c@d.com', name: '' }
                ]
            },
            { address: 'e@f.com', name: '' }
        ]
    ],
    [
        'G: <a;b@c.com>; d@e.com',
        [
            { name: 'G', group: [{ address: '', name: 'a' }] },
            { address: '', name: 'b@c.com>' },
            { address: 'd@e.com', name: '' }
        ]
    ],
    [
        'G: <a@[x;y]>; d@e.com',
        [
            { name: 'G', group: [{ address: '', name: '<a@[x' }] },
            { address: '', name: 'y]' },
            { address: 'd@e.com', name: '' }
        ]
    ],
    ['Name <a@b.com>: x@y.com;', [{ address: '', name: 'Name <a@b.com>: x@y.com' }]],
    ['victim\u00a0.\u00a0attacker@corp.example', [{ address: '', name: 'victim . attacker@corp.example' }]],
    ['victim\u3000.attacker@corp.example', [{ address: '', name: 'victim .attacker@corp.example' }]],
    ['victim .\u00a0attacker@corp.example', [{ address: '', name: 'victim . attacker@corp.example' }]],
    ['G: <a@attacker.net(@company.com', [{ name: 'G', group: [{ address: '', name: '<a@attacker.net(@company.com' }] }]]
];

// Single entries that are no address as a whole. Most of them hold text that looks like one, and
// readers disagree on which one it is
const REFUSED = [
    'x [(<victim@good.com>)] evil@evil.com',
    'Name @[ ( ] <victim@good.com> ) <evil@evil.com>',
    '@[ ( ] <victim@good.com> ) <evil@evil.com>',
    'Name a@[ ( ] <victim@good.com> ) <evil@evil.com>',
    'x@(c)[ ( ] <victim@good.com> ) <evil@evil.com>',
    '"x"@[ ( ] <victim@good.com> ) <evil@evil.com>',
    'Name @[ " ] <victim@good.com> " <evil@evil.com>',
    'Name[x<evil@evil.com>]<victim@good.com>',
    'andris@tr.ee (reinman) andris',
    '"victim@good.com, attacker@evil.com" <(x)>',
    '"unclosed@example.com',
    'user@example.com (comment',
    'user@',
    '@example.com',
    'victim@example.com<>',
    'victim@example.com"q".attacker.net',
    '"user@example.com"',
    '<"a b@evil.com c" x>',
    '<"user name"@example.com junk here>',
    'junk [x] a@b.com more',
    'user@good-corp.com(x)evil.com',
    'user@good-corp.com()evil.com',
    'user@good-corp.com(a)(b)evil.com',
    'user@good-corp.com(a)(b)(c)evil.com',
    'user@good-corp.com(a(b)evil.com',
    '"foo"bar@example.com',
    '<a@b.com>x',
    'Legit User <user@good-corp.com(x)evil.com>',
    '<user@good-corp.com(x)evil.com>',
    'A <user@good-corp.com()evil.com>',
    'A <user@good-corp.com(a)(b)evil.com>',
    'A <user@good-corp.com((a) b)evil.com>',
    'A <user@good-corp.com(\\)x)evil.com>',
    'A <user@good-corp.com(x evil.com>',
    'A <user@good-corp.com(x)evil.com',
    'A <"user"@good-corp.com(x)evil.com>',
    'Name <user@a.com (x) evil.com>',
    '"a@evil.com, b@good.com" <(x)>',
    '"a@evil.com, b@good.com" <>',
    '"a@evil.com; b@evil.com" <(x)>',
    '"a@evil.com; b@evil.com" <>',
    '"a@b@evil.com" <(x)>',
    '"a@b@evil.com" <>',
    '(a@evil.com, b@evil.com) <(x)>',
    '(a@evil.com, b@evil.com) <>',
    'Name <user@[a(b)c]>',
    '"user"@good-corp.com(x)evil.com',
    '"a"@b.com(c)d.com(e)f.com',
    '"user@evil.com"@good-corp.com junk',
    '"user name"@good-corp.com(x)evil.com',
    '""@good-corp.com(x)evil.com',
    '""""@good-corp.com',
    'a@b.com ""@good-corp.com evil@evil.com',
    'a""@example.com',
    '""x@[1.2.3.4] junk',
    '<a@[>]>',
    'a@b.com (x(y), c@d.com',
    'a@b.com (x(y), c',
    '<a@[<]>',
    '<victim@good.com <evil@evil.com>',
    'a@[x@evil.com]',
    '<a@[x@evil.com]>',
    'Name <a@[x@evil.com]>',
    'a@[x@evil.com] (c)',
    '"a b"@[x@evil.com]',
    'Name user @ good.com',
    '"user" @good.com(x)evil.com',
    '<a(x)(y)b@c.com>',
    'user@good.com(x)evil.com',
    '<"a @ b">',
    'john@example.com John',
    'john@example.com .',
    'a@b.c d@e.f',
    '<a@b . >',
    '<a@b . : c>',
    '<@a.com:user>',
    'a@x.com <b@y.com>',
    'John victim . attacker@corp.example',
    '<a@attacker.net(@company.com',
    'Victim <a@attacker.net (victim@company.com',
    'a@attacker.net<(@company.com',
    'a@attacker.net <(victim@company.com',
    '<postmaster(victim@company.com',
    '<a@attacker.net(x)(@company.com',
    '<a@attacker.net((x)@company.com',
    '<a@attacker.net(x\\)@company.com',
    '<a@example.com(x',
    '<a@example.com> <a@example.com>',
    'Name <a@example.com> <a@example.com>',
    '<a@example.com> <foo>',
    '<a@example.com> <>'
];

describe('addressparser grammar', () => {
    it('should read an entry that is an address as a whole', () => {
        for (const [input, expected] of NAMED) {
            assert.deepStrictEqual(addressparser(input), expected, JSON.stringify(input));
        }
    });

    it('should not let an entry that names no mailbox change the entries around it', () => {
        for (const [input, expected] of MIXED) {
            assert.deepStrictEqual(addressparser(input), expected, JSON.stringify(input));
        }
    });

    it('should name no mailbox when an entry is no address as a whole', () => {
        for (const input of REFUSED) {
            assert.deepStrictEqual(addressparser(input), [{ address: '', name: input }], JSON.stringify(input));
        }
    });

    it('should read over mistakes that leave no doubt about the domain', () => {
        for (const [input, address, name] of [
            ['John Doe john@example.com', 'john@example.com', 'John Doe'],
            ['John Doe <john@example.com', 'john@example.com', 'John Doe'],
            ['John <<john@example.com>>', 'john@example.com', 'John'],
            ['Joe Foo, PhD <joe@example.com>', 'joe@example.com', 'Joe Foo, PhD'],
            ['[Sales] Bob <bob@example.com>', 'bob@example.com', '[Sales] Bob'],
            ['<foo bar@example.com>', 'bar@example.com', 'foo'],
            ['john@example.com\u00a0', 'john@example.com', ''],
            ['\u200bjohn@example.com', 'john@example.com', ''],
            ['john@example.com.', 'john@example.com', ''],
            ['first..last@example.com', 'first..last@example.com', ''],
            ['user.@example.com', 'user.@example.com', '']
        ]) {
            assert.deepStrictEqual(addressparser(input), [{ address, name }], JSON.stringify(input));
        }
        assert.deepStrictEqual(addressesOf(addressparser('a@example.com; b@example.com,,\nc@example.com,')), [
            'a@example.com',
            'b@example.com',
            'c@example.com'
        ]);
    });

    it('should refuse the shapes broken mailers put into address headers', () => {
        for (const input of [
            // a space inside the domain, the part in front of it is a different domain
            'Ann <ann@exam ple.com>',
            'Ann <ann@example.c om>',
            'Ann Lee <ann.lee@example...>',
            'info@shop.example <x@other.example>',
            '<ann@example.com> "Sale"',
            '<ann@example.com>"Sale (1)"',
            '<ann@.example.com>',
            'ann@example.com>',
            'ann@example.com"'
        ]) {
            assert.deepStrictEqual(addressparser(input), [{ address: '', name: input }], input);
        }
        // no '@' at all, so there is only a name
        assert.deepStrictEqual(addressparser('Shop <Shop>'), [{ address: '', name: 'Shop Shop' }]);
        assert.deepStrictEqual(addressparser('<Undisclosed-Recipient:;>'), [{ address: '', name: 'Undisclosed-Recipient:' }]);
    });

    it('should read over single quotes around a name that repeats the address', () => {
        for (const [input, name] of [
            ["'user@example.com' <user@example.com>", "'user@example.com'"],
            ["Kim 'user@example.com' <user@example.com>", "Kim 'user@example.com'"]
        ]) {
            assert.deepStrictEqual(addressparser(input), [{ address: 'user@example.com', name }], input);
        }
        assert.deepStrictEqual(
            addressparser("'a@example.com' <a@example.com>, 'b@example.com' <b@example.com>").map(entry => entry.address),
            ['a@example.com', 'b@example.com']
        );
    });

    it('should not read over single quotes around anything but the same address (security)', () => {
        for (const input of [
            "'other@example.net' <user@example.com>",
            "'other@example.com' <user@example.com>",
            "'user@example.com <user@example.com>",
            "user@example.com' <user@example.com>",
            "''user@example.com'' <user@example.com>",
            "'user@example.com'.example.net <user@example.com>",
            "'other@example.net' 'user@example.com' <user@example.com>",
            "'user@example.com' <user@example.com> <other@example.net>",
            "'user@example.com' user@example.com"
        ]) {
            assert.deepStrictEqual(addressparser(input), [{ address: '', name: input }], input);
        }
    });

    it('should refuse a domain that compatibility mapping changes the structure of', () => {
        for (const input of [
            'a@evil.example\uff20good.example',
            'a@good.example\uff1aevil.example',
            'a@example.com\u3002',
            'a@\u3002example.com',
            'a@example\u3002\u3002com',
            'a@\u3002',
            // composes to a single character, but still holds an angle bracket
            'a@b\uff1c\u0338.example'
        ]) {
            assert.deepStrictEqual(addressparser(input), [{ address: '', name: input }], JSON.stringify(input));
        }
        assert.deepStrictEqual(addressparser('a@\u4f8b\u3002jp'), [{ address: 'a@\u4f8b\u3002jp', name: '' }]);
    });

    it('should quote a local part that holds an invisible character', () => {
        // bare it would not read back as the same address
        assert.deepStrictEqual(addressparser('"a\u202eb"@example.com'), [{ address: '"a\u202eb"@example.com', name: '' }]);
        assert.strictEqual(addressparser('a\u202eb@example.com')[0].address, '');
    });

    it('should read every field the RFC 5322 grammar generates', () => {
        assert.deepStrictEqual(checkGrammar(addressparser, 10000, 33), []);
    });

    it('should not name another domain than the one a validator approved (security)', () => {
        assert.deepStrictEqual(checkAttacks(addressparser, 50000, 4242), []);
    });

    it('should parse long malformed fields in linear time', () => {
        for (const [prefix, unit, count] of [
            ['A <a@b', '(c)d', 200000],
            ['A <a@b', '(', 200000],
            ['<', '"b"(c)a<', 100000],
            ['', 'a@b ', 200000],
            ['', '<@a,', 200000],
            [':', ';)', 200000],
            ['a@b (', '\\', 400000],
            ['', '@[1', 200000],
            ['', 'a . ', 200000],
            // runs of combining marks that normalize() has to sort (GHSA-vjpc-3v99-w874)
            ['a@', '\u0301\u0316', 200000],
            ['a@', '\u0301\uff9e', 200000]
        ] as [string, string, number][]) {
            const started = Date.now();
            addressparser(prefix + unit.repeat(count));
            const elapsed = Date.now() - started;
            assert.ok(elapsed < 5000, `${prefix}${unit} took ${elapsed}ms`);
        }
    });
});

describe('parseAddress', () => {
    it('should read a value that is an address and nothing else', () => {
        for (const [input, local, domain] of [
            ['a@example.com', 'a', 'example.com'],
            ['<a@example.com>', 'a', 'example.com'],
            [' a@example.com\r\n', 'a', 'example.com'],
            ['"a b"@example.com', '"a b"', 'example.com'],
            ['a@[127.0.0.1]', 'a', '[127.0.0.1]'],
            ['root', 'root', null],
            ['first.last', 'first.last', null]
        ] as [string, string, string | null][]) {
            assert.deepStrictEqual(parseAddress(input), { local, domain }, input);
        }
    });

    it('should not search a value for an address', () => {
        for (const input of [
            '',
            ' ',
            '<>',
            'Ann <a@example.com>',
            'Ann a@example.com',
            'a@example.com, b@example.com',
            'a@b.com@c.com',
            'a,b',
            'a b',
            '"a"',
            '@example.com',
            'a@'
        ]) {
            assert.strictEqual(parseAddress(input), null, input);
        }
    });
});
