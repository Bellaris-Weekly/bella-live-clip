// Keep in sync with the media-domain @connect declarations in src/header.txt.
export const MEDIA_DOMAINS = ['bilivideo.com', 'bilivideo.cn', 'acgvideo.com', 'hdslb.com'];

export function matchesDomains(hostname, domains) {
  return domains.some(domain => hostname === domain || hostname.endsWith(`.${domain}`));
}

export function parseSafeUrl(value, base) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const url = new URL(value, base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return null;
    return url;
  } catch {
    return null;
  }
}

export function normalizeMediaUrl(value) {
  const url = parseSafeUrl(value);
  if (!url || !matchesDomains(url.hostname, MEDIA_DOMAINS)) return null;
  // Preserve the complete signed path/query; only upgrade the transport protocol.
  return String(value).replace(/^http:/i, 'https:');
}

export function isHttpsMediaUrl(value) {
  const url = parseSafeUrl(value);
  return Boolean(url && url.protocol === 'https:' && matchesDomains(url.hostname, MEDIA_DOMAINS));
}

export function normalizeHdslbImageUrl(value, {base, httpsOnly = false} = {}) {
  if (typeof value !== 'string' || !value) return null;
  const input = !base && value.startsWith('//') ? `https:${value}` : value;
  const url = parseSafeUrl(input, base);
  if (!url || (httpsOnly && url.protocol !== 'https:') || !matchesDomains(url.hostname, ['hdslb.com'])) return null;
  url.protocol = 'https:';
  return url.href;
}

export function isUploadNodeUrl(value) {
  const url = parseSafeUrl(value);
  return Boolean(url && url.protocol === 'https:' && url.hostname.endsWith('.bilivideo.com'));
}
