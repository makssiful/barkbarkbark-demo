// Giphy search proxy (Phase 6). The API key never leaves the server; clients
// receive only Giphy CDN media URLs, which the BROWSER loads directly
// (Giphy ToS — never proxy or cache media bytes through this server).
// Docs: https://developers.giphy.com/docs/api/endpoint/

const SEARCH_URL = 'https://api.giphy.com/v1/gifs/search';
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 min — respects the 100 calls/hr beta budget
const CACHE_MAX = 50;

// key: lowercased query -> { at, results }. Map insertion order is used to
// evict the oldest entry once the cache is full.
const cache = new Map();

// Thrown for any Giphy-side failure (network, 429, 5xx, bad JSON) so the
// route can map it to a single 502.
export class GiphyUpstreamError extends Error {}

export async function searchGifs(query) {
  const key = query.toLowerCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.results;

  const url = new URL(SEARCH_URL);
  url.search = new URLSearchParams({
    api_key: process.env.GIPHY_API_KEY,
    q: query,
    limit: '25',
    rating: 'g',
    lang: 'en',
    bundle: 'messaging_non_clips',
  }).toString();

  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  } catch (err) {
    throw new GiphyUpstreamError(err.message);
  }
  if (!res.ok) throw new GiphyUpstreamError(`giphy responded ${res.status}`);

  let json;
  try {
    json = await res.json();
  } catch {
    throw new GiphyUpstreamError('invalid giphy response');
  }

  // Strip each result to the two URLs the client needs; drop entries that
  // are missing either (e.g. an image variant Giphy couldn't transcode).
  // NOTE: with bundle=messaging_non_clips Giphy returns only original +
  // fixed_height/fixed_width variants — downsized_large is NOT included, so
  // the send URL is fixed_width (480px, right size for a chat message).
  const results = (Array.isArray(json.data) ? json.data : [])
    .map((gif) => ({
      id: gif.id,
      previewUrl: gif.images?.fixed_height?.webp ?? gif.images?.fixed_height?.url ?? null,
      fullUrl: gif.images?.fixed_width?.url ?? gif.images?.original?.url ?? null,
    }))
    .filter((gif) => gif.id && gif.previewUrl && gif.fullUrl);

  // delete+set refreshes insertion order; evict oldest when full.
  cache.delete(key);
  cache.set(key, { at: Date.now(), results });
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  return results;
}
