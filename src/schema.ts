import { z } from 'zod';
import { firstInternalAddress } from 'mcp-internal-hosts';

import { DETAIL_DESCRIPTION, DETAIL_LEVELS } from './shape.js';

/** Upper bound for every paginated tool, so one call cannot flood the context. */
export const MAX_LIMIT = 100;

/**
 * Longest identifier this server will pass on.
 *
 * Audiobookshelf ids are UUIDs on current servers and prefixed slugs on older
 * ones, so 128 is generous by a factor of three. The point is that there is a
 * number at all: an id goes into a URL path, into a confirmation sentence and
 * into an error message, and `z.string().min(1)` let a caller put a megabyte
 * into all three.
 */
export const MAX_ID_LENGTH = 128;

/** Longest free-text argument: a search query, a sort key, a filter value. */
export const MAX_QUERY_LENGTH = 500;
export const MAX_SORT_LENGTH = 100;
export const MAX_FILTER_VALUE_LENGTH = 1000;

/**
 * Highest page number and playback position accepted.
 *
 * `page` multiplies with `limit` into a sentence the tool writes back, and
 * `time` goes into a URL path — `String(1e21)` is `"1e+21"`, which is neither
 * a position nor something the API can answer for.
 */
export const MAX_PAGE = 1_000_000;
export const MAX_TIME_SECONDS = 1_000_000_000;

/** An identifier argument: bounded, and described where it comes from. */
export function idParam(description: string) {
  return z.string().min(1).max(MAX_ID_LENGTH).describe(description);
}

export const detailParam = z
  .enum(DETAIL_LEVELS)
  .optional()
  .describe(DETAIL_DESCRIPTION);

export const libraryIdParam = idParam(
  'Library id, as returned by list_libraries'
);

export const libraryItemIdParam = idParam(
  'Library item id, as returned by list_library_items or search_library'
);

export const pageParam = z
  .number()
  .int()
  .min(0)
  .max(MAX_PAGE)
  .optional()
  .describe('0-based page number, default 0');

export function limitParam(defaultLimit: number) {
  return z
    .number()
    .int()
    .min(1)
    .max(MAX_LIMIT)
    .optional()
    .describe(
      `Number of entries to return, default ${defaultLimit}, max ${MAX_LIMIT}`
    );
}

export const confirmTokenParam = z
  .string()
  .max(MAX_ID_LENGTH)
  .optional()
  .describe('Token from the first call of this tool');

/** Longest URL accepted for Audiobookshelf to fetch. */
export const MAX_URL_LENGTH = 2000;

/**
 * Validates a URL Audiobookshelf will be asked to download, and returns the
 * form that should be sent.
 *
 * `update_item_cover` hands the URL to Audiobookshelf, which fetches it from
 * its own network. The model choosing it reads titles and descriptions that
 * are untrusted, so a URL pointing at Audiobookshelf's loopback or at the
 * link-local range (the cloud metadata service) is refused here. Private LAN
 * addresses stay allowed: self-hosted setups serve covers from them.
 * Audiobookshelf has an SSRF filter of its own, but an operator can switch it
 * off (`DISABLE_SSRF_REQUEST_FILTER`, `SSRF_REQUEST_FILTER_WHITELIST`,
 * `EXP_PROXY_SUPPORT`), and it does not know which caller is a model.
 *
 * The returned string is the parsed URL, not the input: the host of
 * `http://ok.example.com\@127.0.0.1/` is `ok.example.com` to a URL parser and
 * `127.0.0.1` to a fetcher that splits at the `@`. Checking one and sending the
 * other would check nothing.
 */
export async function assertFetchableUrl(value: string): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new Error(`not a valid URL: ${value.slice(0, 200)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `refusing ${parsed.protocol} — only http:// and https:// URLs can be ` +
        'downloaded. Audiobookshelf fetches the URL itself.'
    );
  }

  const internal = await firstInternalAddress(parsed.hostname);
  if (internal !== null) {
    const where =
      internal.address === parsed.hostname.toLowerCase()
        ? internal.address
        : `${parsed.hostname} (${internal.address})`;
    throw new Error(
      `refusing to point Audiobookshelf at ${where}: that is a ${internal.kind} ` +
        'address. Audiobookshelf downloads the URL itself, so loopback and ' +
        'link-local addresses — the server itself and its cloud metadata ' +
        'service — are not valid cover sources. Use a routable URL.'
    );
  }
  return parsed.toString();
}
