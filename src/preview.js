// Link unfurling (Phase 5). Wraps link-preview-js v5 getLinkPreview().
// Docs: https://github.com/OP-Engineering/link-preview-js/blob/main/README.md
// unfurlBody() is exported and self-contained so Phase 6 (GIF messages) can
// reuse or bypass it for bodies that are Giphy media URLs.
import { getLinkPreview } from 'link-preview-js';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

// http(s) URLs anywhere in the text: bare URL alone, or surrounded by prose.
const URL_RE = /https?:\/\/[^\s<>"']+/gi;

// ---- SSRF guard (Issue #8) ----
// Members can post arbitrary URLs; without a blocklist the unfurl fetch could
// hit loopback (this app itself), LAN hosts, or the link-local cloud metadata
// endpoint (169.254.169.254). After DNS resolves, reject any private/reserved
// target by throwing — getLinkPreview rejects and the URL is skipped.
// link-preview-js pins the fetch to the address we return AND re-runs
// resolveDNSHost on every redirect hop (build/node.js), so DNS-rebinding and
// redirect-to-internal are covered too.

// Blocked IPv4 ranges: [CIDR base, prefix length].
const V4_BLOCKED = [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8], // RFC1918 private
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local (cloud metadata lives here)
  ['172.16.0.0', 12], // RFC1918 private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.168.0.0', 16], // RFC1918 private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved
];

function v4ToInt(ip) {
  return ip.split('.').reduce((acc, octet) => (acc << 8) | Number(octet), 0);
}

// Precompute [maskedBase, mask] pairs once (int32 arithmetic throughout).
const V4_BLOCKED_INT = V4_BLOCKED.map(([base, prefix]) => {
  const mask = prefix === 0 ? 0 : (-1 << (32 - prefix)) | 0;
  return [v4ToInt(base) & mask, mask];
});

function isBlockedV4(ip) {
  const n = v4ToInt(ip);
  return V4_BLOCKED_INT.some(([maskedBase, mask]) => (n & mask) === maskedBase);
}

// Expand an IPv6 address to 8 numeric groups (handles '::' compression and an
// embedded dotted-quad tail like ::ffff:127.0.0.1).
function v6Groups(ip) {
  let addr = ip.toLowerCase();
  const v4Tail = addr.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Tail) {
    const n = v4ToInt(v4Tail[1]) >>> 0;
    addr =
      addr.slice(0, -v4Tail[1].length) +
      ((n >>> 16) & 0xffff).toString(16) +
      ':' +
      (n & 0xffff).toString(16);
  }
  const [head, tail] = addr.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail === undefined ? [] : tail ? tail.split(':') : [];
  const missing = 8 - headGroups.length - tailGroups.length;
  if (missing < 0) return null; // malformed
  const groups = [...headGroups, ...Array(missing).fill('0'), ...tailGroups];
  return groups.map((g) => parseInt(g || '0', 16));
}

function isBlockedV6(ip) {
  const g = v6Groups(ip);
  if (!g) return true; // unparsable -> refuse
  if (g.every((x) => x === 0)) return true; // :: unspecified
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1 loopback
  // IPv4-mapped (::ffff:a.b.c.d): re-check the embedded v4 address.
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return isBlockedV4(
      `${(g[6] >> 8) & 255}.${g[6] & 255}.${(g[7] >> 8) & 255}.${g[7] & 255}`
    );
  }
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local (LAN)
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

// True when an IP must not be fetched by the unfurler. Exported for tests.
export function isBlockedAddress(address) {
  const family = isIP(address);
  if (family === 4) return isBlockedV4(address);
  if (family === 6) return isBlockedV6(address);
  return true; // not an IP -> refuse (defense in depth)
}

// link-preview-js options: 4s timeout, SSRF guard via DNS resolution, and a
// plain user-agent so sites don't 403 a default bot string.
// v5 contract (build/node.d.ts): resolveDNSHost(url: string) => Promise<string>
// returning the RESOLVED IP (or a trusted URL verbatim); the fetch is then
// pinned to that address (HTTPS keeps SNI/Host for the cert). A boolean or a
// check function breaks — TypeError or 'addressOrUrl.trim is not a function'.
const PREVIEW_OPTIONS = {
  timeout: 4000,
  resolveDNSHost: async (url) => {
    let hostname = new URL(url).hostname;
    // WHATWG URL keeps IPv6 literals bracketed: "[::1]" -> "::1".
    if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1);
    // Literal IPs skip DNS; for names, lookup() canonicalizes even obfuscated
    // v4 forms (decimal/hex) to dotted-quad, so the range check always sees
    // the real target.
    const address = isIP(hostname) ? hostname : (await lookup(hostname)).address;
    if (isBlockedAddress(address)) {
      throw new Error(`unfurl blocked: ${hostname} is private/reserved (${address})`);
    }
    return address; // throw on NXDOMAIN/blocked -> getLinkPreview rejects -> skipped
  },
  headers: { 'user-agent': 'barkbarkbark/0.1' },
};

// First `max` unique http(s) URLs in body order, trailing sentence
// punctuation stripped ("check https://a.com/b." -> "https://a.com/b").
export function extractUrls(body, max = 2) {
  if (typeof body !== 'string') return [];
  const urls = [];
  for (const raw of body.match(URL_RE) ?? []) {
    const url = raw.replace(/[.,!?;:'")\]]+$/, '');
    if (!urls.includes(url)) urls.push(url);
    if (urls.length >= max) break;
  }
  return urls;
}

// Unfurl the first URLs in a message body (up to 2). Returns a JSON string
// for messages.preview_json, or null when there is nothing to show. Every
// failure path is swallowed — unfurling must never fail the message.
export async function unfurlBody(body) {
  for (const url of extractUrls(body, 2)) {
    try {
      const preview = await getLinkPreview(url, PREVIEW_OPTIONS);
      // v5 mediaType vocabulary: website|article|image|video|audio|application
      // (derived from og:type). The client renders html|image|video cards.
      // Treat every non-media og:type (website, article, product, profile, …)
      // as 'html' — a normal web page whose card we can show with its image.
      const KNOWN_MEDIA = new Set(['image', 'video', 'audio', 'application']);
      const mediaType = KNOWN_MEDIA.has(preview.mediaType) ? preview.mediaType : 'html';
      // Keep only the fields the client renders; drop videos, favicons, etc.
      return JSON.stringify({
        url: preview.url ?? url,
        title: preview.title ?? null,
        description: preview.description ?? null,
        image: preview.images?.[0] ?? null,
        siteName: preview.siteName ?? null,
        mediaType,
      });
    } catch {
      // Dead URL, timeout, DNS block — try the next URL.
    }
  }
  return null;
}
