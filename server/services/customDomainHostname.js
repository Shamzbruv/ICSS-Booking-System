/**
 * Hostname input rules for the Custom Domain add-on.
 *
 * Accepts only a bare hostname such as "www.mybusiness.com" or "book.mybusiness.com.jm".
 * Rejects URLs, paths, ports, IP addresses, wildcards, internal names, the platform's own
 * domains and root ("apex") domains, which are not supported in phase 1.
 */
const { domainToASCII, domainToUnicode } = require('node:url');
const { parse } = require('tldts');
const { platformHosts, platformDomains } = require('./customDomainConfig');

const RESERVED_TLDS = new Set(['local', 'localhost', 'internal', 'intranet', 'lan', 'home', 'corp', 'test', 'example', 'invalid', 'onion', 'arpa', 'localdomain']);
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

class HostnameError extends Error {
    constructor(message, code) { super(message); this.status = 400; this.code = code; }
}

function normalizeHostname(input, env = process.env) {
    let value = String(input ?? '').trim().toLowerCase();
    if (!value) throw new HostnameError('Enter the address you want to use, for example www.mybusiness.com.', 'empty');
    if (value.length > 300) throw new HostnameError('That address is too long.', 'too_long');
    if (/^[a-z][a-z0-9+.-]*:\/\//.test(value) || /[/?#\\]/.test(value)) {
        throw new HostnameError('Enter only the address, without https:// or anything after it. Example: www.mybusiness.com', 'not_hostname');
    }
    if (/[\s@:]/.test(value)) throw new HostnameError('Enter only the address, without spaces, ports or email signs.', 'not_hostname');
    if (value.includes('*')) throw new HostnameError('Wildcard addresses are not supported.', 'wildcard');
    value = value.replace(/\.$/, '');

    const ascii = domainToASCII(value);
    if (!ascii) throw new HostnameError('That is not a valid web address.', 'invalid');
    if (ascii.length > 253) throw new HostnameError('That address is too long.', 'too_long');
    const labels = ascii.split('.');
    if (labels.length < 2 || labels.some(label => !LABEL.test(label))) throw new HostnameError('That is not a valid web address.', 'invalid');
    const tld = labels[labels.length - 1];
    if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(tld)) throw new HostnameError('That address does not end in a real domain ending such as .com or .com.jm.', 'invalid_tld');
    if (RESERVED_TLDS.has(tld)) throw new HostnameError('Internal or test addresses cannot be connected.', 'reserved');

    const parsed = parse(ascii, { allowPrivateDomains: true });
    if (parsed.isIp) throw new HostnameError('IP addresses cannot be connected. Use a name like www.mybusiness.com.', 'ip');
    if (parsed.isPrivate) throw new HostnameError('Addresses on shared hosting domains cannot be connected. Use a domain your business owns.', 'shared_suffix');
    if (!parsed.isIcann || !parsed.domain) throw new HostnameError('That domain ending is not recognised.', 'unknown_suffix');

    const platform = platformHosts(env);
    const ownDomains = platformDomains(env);
    if (platform.has(ascii) || ownDomains.has(parsed.domain) || [...platform].some(host => ascii.endsWith('.' + host))) {
        throw new HostnameError('ICSS Bookings addresses cannot be connected as a custom domain.', 'platform');
    }
    if (!parsed.subdomain) {
        throw new HostnameError(`Root domains like ${domainToUnicode(ascii)} are not supported yet. Use www.${domainToUnicode(ascii)} or book.${domainToUnicode(ascii)}, and set your domain company to forward ${domainToUnicode(ascii)} to it.`, 'apex');
    }
    return {
        hostname: ascii,
        displayHostname: domainToUnicode(ascii) || ascii,
        registrableDomain: parsed.domain,
        subdomain: parsed.subdomain,
    };
}

// Only the preview step can expand a root domain. Connect and checkout
// still require the exact address the business reviewed.
function previewHostname(input, prefix) {
    try { return normalizeHostname(input); }
    catch (err) {
        if (err.code !== 'apex' || !['www', 'book'].includes(prefix)) throw err;
        return normalizeHostname(prefix + '.' + input.trim());
    }
}

module.exports = { previewHostname, normalizeHostname, HostnameError };
