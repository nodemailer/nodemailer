import { parseAddressList } from './parser.js';

/**
 * Options for addressparser
 */
export interface AddressParserOptions {
    /** Flatten groups into a single list of mailboxes */
    flatten?: boolean | undefined;
}

/**
 * A single mailbox. Either value may be an empty string when the input did not carry it
 */
export interface MailboxAddress {
    name: string;
    address: string;
    group?: undefined;
}

/**
 * An address group. RFC 5322 does not allow nested groups, so any nesting is flattened
 * into `group`
 */
export interface GroupAddress {
    name: string;
    group: Address[];
    address?: undefined;
}

/**
 * A parsed address entry, either a mailbox or a group
 */
export type Address = MailboxAddress | GroupAddress;

/**
 * Parses structured e-mail addresses from an address field
 *
 * Example:
 *
 *    'Name <address@domain>'
 *
 * will be converted to
 *
 *     [{name: 'Name', address: 'address@domain'}]
 *
 * An entry that is not an address as a whole names no mailbox. It is returned with an empty
 * address and its text as the name, and never as the part of it that looks like an address.
 *
 * @param str Address field
 * @param options Optional options object
 * @return An array of address objects
 */
function addressparser(str: string | null | undefined, options: AddressParserOptions & { flatten: true }): MailboxAddress[];
function addressparser(str?: string | null, options?: AddressParserOptions): Address[];
function addressparser(str?: string | null, options?: AddressParserOptions): Address[] {
    const parsedAddresses = parseAddressList((str || '').toString());

    if (options?.flatten) {
        // groups do not nest, so the members of a group are mailboxes
        return parsedAddresses.flatMap(entry => (entry.group ? (entry.group as MailboxAddress[]) : [entry]));
    }

    return parsedAddresses;
}

/**
 * Type aliases in the layout of @types/nodemailer, so `addressparser.Address` style references keep working
 */
// the namespace member can not refer to the module level type of the same name directly
type AddressEntry = Address;

declare namespace addressparser {
    export type Address = MailboxAddress;
    export type Group = GroupAddress;
    export type AddressOrGroup = AddressEntry;
}

/** The names @types/nodemailer used for the group entry and for the union of both entry types */
export type { GroupAddress as Group, Address as AddressOrGroup };

export default addressparser;
