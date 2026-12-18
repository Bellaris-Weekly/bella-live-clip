const REDACTED = '[REDACTED]';

// Match credential names, not generic business fields such as key/keyframe/id.
const secretNames = new Set([
  'cookie',
  'setcookie',
  'authorization',
  'proxyauthorization',
  'password',
  'passwd',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'bearertoken',
  'apikey',
  'secret',
  'clientsecret',
  'apisecret',
  'secretkey',
  'privatekey',
  'accesskeyid',
  'secretaccesskey',
  'signature',
  'sign',
  'authkey',
  'auth',
  'sessdata',
  'bilijct',
  'wrid',
  'wssecret',
  'upsig',
  'hdnts',
  'hdnea',
]);

// Plain diagnostic words that describe state/reason rather than holding a credential value.
const benignValues = new Set([
  'true',
  'false',
  'null',
  'undefined',
  'none',
  'empty',
  'missing',
  'expired',
  'invalid',
  'failed',
  'error',
  'denied',
  'rejected',
  'required',
  'unauthorized',
  'forbidden',
  'present',
  'absent',
  'ok',
  'valid',
  'mismatch',
  'unknown',
  'anonymous',
  'bearer',
  'basic',
  'oauth',
  'oidc',
  'cookie',
  'session',
  'disabled',
  'enabled',
  'timeout',
  'revoked',
  '[redacted]',
  '%5bredacted%5d',
]);

function secretName(name) {
  const normalized = name.toLowerCase().replace(/[-_\s]/g, '');
  return (
    secretNames.has(normalized) ||
    /(?:token|cookie|password|secret|signature|apikey)$/.test(normalized) ||
    /^(?:xamz|xgoog)(?:credential|signature|securitytoken)$/.test(normalized) ||
    /^(?:xapi|xauth)(?:key|token)$/.test(normalized)
  );
}

function unquote(value) {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function isBenignValue(value) {
  const plain = unquote(value).toLowerCase();
  return !plain || benignValues.has(plain);
}

function looksLikeCookieHeader(value) {
  const trimmed = value.trim();
  if (!trimmed || isBenignValue(trimmed)) return false;
  // Cookie header lists start with name=value pairs, or carry a single opaque token.
  return /^[A-Za-z0-9_.-]+\s*=/.test(trimmed) || !/\s/.test(trimmed);
}

function redactUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.username || url.password) {
      url.username = REDACTED;
      url.password = '';
    }
    for (const key of new Set(url.searchParams.keys())) {
      if (secretName(key)) url.searchParams.set(key, REDACTED);
    }
    // Fragments may contain OAuth response parameters.
    if (url.hash.includes('=')) {
      const fragment = new URLSearchParams(url.hash.slice(1));
      for (const key of new Set(fragment.keys())) {
        if (secretName(key)) fragment.set(key, REDACTED);
      }
      url.hash = fragment.toString();
    }
    return url.href;
  } catch {
    return raw;
  }
}

export function redactText(value) {
  return (
    value
      .replace(/https?:\/\/[^\s<>"']+/gi, redactUrl)
      .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, REDACTED)
      .replace(
        /\b((?:proxy-authorization|authorization)\s*([:=]))[ \t]*digest\b[^\r\n]*/gi,
        (_, prefix, sep) => `${prefix}${sep === ':' ? ' ' : ''}${REDACTED}`,
      )
      // Whole cookie header values may contain several semicolon-separated pairs,
      // while prose error sentences like "Cookie: missing for ..." are preserved.
      .replace(/\b((?:set-cookie|cookie)\s*([:=]))[ \t]*([^\r\n]*)/gi, (match, prefix, sep, rest) =>
        looksLikeCookieHeader(rest) ? `${prefix}${sep === ':' ? ' ' : ''}${REDACTED}` : match,
      )
      // Covers recognizable key=value and quoted JSON-like fields embedded in errors.
      .replace(
        /(["']?)([A-Za-z][A-Za-z0-9_-]*)\1\s*([=:])(\s*)(\[REDACTED\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}\]]+)/g,
        (match, quote, key, separator, space, rawValue) =>
          secretName(key) && !isBenignValue(rawValue) ? `${quote}${key}${quote}${separator}${space}${REDACTED}` : match,
      )
  );
}

export function redactContext(value) {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(redactContext);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        typeof item === 'string' && secretName(key) && !isBenignValue(item) ? REDACTED : redactContext(item),
      ]),
    );
  }
  return value;
}
