"use strict";

/**
 * Secret scrubbing for everything that lands in the HuntianAgent tree
 * (huntianAgent.md §memory write protocol, §exports).
 *
 * Same scrubber as the model-output path (`modelSecretRedaction.ts`) — the
 * patterns are deliberately mirrored, unconditional: memory is redacted on
 * WRITE (before persistence), not just before transmission, and there is no
 * reversible-session bypass here.
 *
 * On top of redaction the store enforces a rejection rule: text that STILL
 * contains a secret-looking token after redaction is refused, not stored.
 * `containsSecretLikeToken` is that backstop — it detects shapes the redactor
 * does not rewrite (bare key material, JWTs, cloud key ids).
 */

const REDACTED = "[REDACTED]";

const PRIVATE_KEY_PATTERN = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g;
const BEARER_PATTERN = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const URL_CREDENTIAL_PATTERN = /([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@]+)(@)/gi;
const QUOTED_SECRET_ASSIGNMENT_PATTERN = /(["'])([A-Za-z0-9_.-]*(?:password|passwd|passphrase|pwd|token|secret|api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|credential)[A-Za-z0-9_.-]*)\1\s*([:=])\s*(["'])((?:\\.|(?!\4)[\s\S])*?)\4/gi;
const QUOTED_VALUE_SECRET_ASSIGNMENT_PATTERN = /\b([A-Za-z0-9_.-]*(?:password|passwd|passphrase|pwd|token|secret|api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|credential)[A-Za-z0-9_.-]*)\s*([:=])\s*(["'])((?:\\.|(?!\3)[\s\S])*?)\3/gi;
const SECRET_ASSIGNMENT_PATTERN = /\b([A-Za-z0-9_.-]*(?:password|passwd|passphrase|pwd|token|secret|api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|credential)[A-Za-z0-9_.-]*)\s*([:=])\s*(["']?)([^\s"',;]+)\3/gi;
const SECRET_CLI_FLAG_PATTERN = /(--(?:password|passwd|passphrase|token|secret|api-key|access-key|secret-key|private-key))\s+(?:["']([^"']+)["']|([^\s]+))/gi;
const WELL_KNOWN_TOKEN_PATTERN = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,})\b/g;

/** Shapes that must never be stored even though the redactor cannot rewrite them. */
const RESIDUAL_SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u,                       // unpaired key header
  /\bAKIA[0-9A-Z]{16}\b/u,                                        // AWS access key id
  /\bASIA[0-9A-Z]{16}\b/u,                                        // AWS temporary key id
  /\bssh-(?:rsa|dss|ed25519)\s+[A-Za-z0-9+/=]{40,}/u,             // raw SSH public key blob
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/u, // JWT
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/u,                            // Slack token
  /\bAIza[0-9A-Za-z_-]{35}\b/u,                                   // Google API key
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/u,                              // GitHub token (post-redaction backstop)
  /\bsk-[A-Za-z0-9_-]{20,}\b/u,                                   // OpenAI-style key (backstop)
];

function isSecretKey(key) {
  const normalized = String(key).replace(/[^A-Za-z0-9]/gu, "").toLocaleLowerCase();
  return /(?:password|passwd|passphrase|pwd|token|secret|apikey|accesskey|secretkey|privatekey|credential|credentials)$/u.test(normalized);
}

/** Rewrites likely credentials to `[REDACTED]`, mirroring redactSecretsForModel. */
function redactSecrets(value) {
  if (typeof value !== "string" || !value) return value;
  return value
    .replace(PRIVATE_KEY_PATTERN, REDACTED)
    .replace(BEARER_PATTERN, `$1 ${REDACTED}`)
    .replace(URL_CREDENTIAL_PATTERN, `$1${REDACTED}$3`)
    .replace(QUOTED_SECRET_ASSIGNMENT_PATTERN, `$1$2$1$3$4${REDACTED}$4`)
    .replace(QUOTED_VALUE_SECRET_ASSIGNMENT_PATTERN, `$1$2$3${REDACTED}$3`)
    .replace(SECRET_ASSIGNMENT_PATTERN, `$1$2${REDACTED}`)
    .replace(SECRET_CLI_FLAG_PATTERN, `$1 ${REDACTED}`)
    .replace(WELL_KNOWN_TOKEN_PATTERN, REDACTED);
}

/** True when text still carries raw key material the redactor cannot rewrite. */
function containsSecretLikeToken(value) {
  if (typeof value !== "string" || !value) return false;
  return RESIDUAL_SECRET_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * The store's write-time gate: redact first, then refuse whatever still looks
 * like a secret. Returns `{ text, rejected }` — `rejected` means the caller
 * must NOT persist `text`.
 */
function scrubForStorage(value) {
  const text = redactSecrets(value);
  return { text, rejected: containsSecretLikeToken(text) };
}

/** Recursive object redaction for export bundles and history records. */
function redactValueDeep(value) {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map((entry) => redactValueDeep(entry));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      isSecretKey(key) ? REDACTED : redactValueDeep(entry),
    ]),
  );
}

module.exports = {
  REDACTED,
  isSecretKey,
  redactSecrets,
  containsSecretLikeToken,
  scrubForStorage,
  redactValueDeep,
};
