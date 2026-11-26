/**
 * Fake credentials for redaction tests, built at runtime so the source never contains a literal that secret
 * scanners match. The values have the real shape (prefix and length) so the redactor sees what it would in the wild.
 */
export const FAKE_ANTHROPIC_PREFIX = ["sk", "ant", ""].join("-");
export const FAKE_ANTHROPIC_KEY = `${FAKE_ANTHROPIC_PREFIX}abcdefghijklmnopqrstuvwxyz0123`;
export const FAKE_ANTHROPIC_KEY_SHORT = `${FAKE_ANTHROPIC_PREFIX}abcdefghijklmnopqrstuvwxyz012`;
