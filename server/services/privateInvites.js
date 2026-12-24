// Private signup links for businesses that pay outside PayPal (for example a
// Fygaro recurring invoice). The Platform Owner sets PRIVATE_SIGNUP_INVITES on
// the server as "token=email,token=email". The token travels in the link
// (/onboarding?invite=token); the email is the only address that link can
// create an account for. Kept in the environment so customer emails never
// reach the public repository.
const crypto = require('crypto');

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{24,128}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseInvites(env = process.env) {
    const invites = [];
    for (const entry of String(env.PRIVATE_SIGNUP_INVITES || '').split(',')) {
        const at = entry.indexOf('=');
        if (at < 1) continue;
        const token = entry.slice(0, at).trim();
        const email = entry.slice(at + 1).trim().toLowerCase();
        if (TOKEN_PATTERN.test(token) && EMAIL_PATTERN.test(email)) invites.push({ token, email });
    }
    return invites;
}

function findInvite(token, env = process.env) {
    const given = Buffer.from(String(token || ''));
    if (!TOKEN_PATTERN.test(String(token || ''))) return null;
    let match = null;
    for (const invite of parseInvites(env)) {
        const expected = Buffer.from(invite.token);
        if (expected.length === given.length && crypto.timingSafeEqual(expected, given)) match = invite;
    }
    return match;
}

module.exports = { parseInvites, findInvite };
