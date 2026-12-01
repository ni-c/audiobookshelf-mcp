import { z } from 'zod';
import { marked, plain, record } from '../output-schema.js';
import type { McpServer } from '@modelcontextprotocol/server';
import { setResourceKey } from 'mcp-approval';
import type { Approver, ConfirmationStore } from 'mcp-approval';
import {
  asRecord,
  compactLibraryItem,
  compactPodcastEpisode,
  finiteNumber,
  objectsOf,
  truncateText,
} from '../shape.js';
import { quoted } from '../clean.js';

import { assertPathSegment, query, type AudiobookshelfApi } from '../api.js';
import { READ_ONLY } from './annotations.js';
import {
  errorResult,
  jsonResult,
  run,
  untrustedJsonResult,
} from '../result.js';
import {
  confirmTokenParam,
  detailParam,
  idParam,
  libraryItemIdParam,
  assertFetchableUrl,
  limitParam,
  MAX_QUERY_LENGTH,
  MAX_URL_LENGTH,
  pageParam,
} from '../schema.js';

const SEARCH_BOOKS_DEFAULT_LIMIT = 10;

const PROVIDER_DESCRIPTION =
  'Metadata provider, default audible: google, itunes, openlibrary, fantlab, ' +
  'audible, audible.ca, audible.uk, audible.au, audible.fr, audible.de, ' +
  'audible.jp, audible.it, audible.in, audible.es, or a custom-… provider ' +
  'configured on the server. Audiobookshelf falls back to google for a name ' +
  'it does not know.';

export function registerItemReadTools(
  server: McpServer,
  api: AudiobookshelfApi
): void {
  server.registerTool(
    'get_library_item',
    {
      title: 'Get library item',
      description:
        'Fetches one book or podcast including its metadata, tags and the ' +
        'listening progress of the API key’s user. Chapters, audio files and ' +
        'tracks are not part of the compact projection — use get_item_chapters ' +
        'for chapters, or detail="full" for everything.',
      inputSchema: z.object({
        library_item_id: libraryItemIdParam,
        detail: detailParam,
      }),
      annotations: READ_ONLY,
      outputSchema: marked(),
    },
    async ({ library_item_id, detail }) =>
      run(async () => {
        const data = await api.get(
          `/api/items/${assertPathSegment(library_item_id, 'library_item_id')}` +
            // include=progress is only honoured together with expanded=1.
            query({ expanded: 1, include: 'progress' })
        );
        return untrustedJsonResult(
          detail === 'full'
            ? data
            : compactLibraryItem(data, { includeDescription: true })
        );
      })
  );

  server.registerTool(
    'get_item_chapters',
    {
      title: 'Get item chapters',
      description:
        'Returns the chapter list of a book with start and end times in seconds. ' +
        'Separate from get_library_item because long audiobooks can have hundreds ' +
        'of chapters.',
      inputSchema: z.object({
        library_item_id: libraryItemIdParam,
      }),
      annotations: READ_ONLY,
      outputSchema: marked({ chapters: z.array(record) }),
    },
    async ({ library_item_id }) =>
      run(async () => {
        const safeId = assertPathSegment(library_item_id, 'library_item_id');
        const item = asRecord(
          await api.get(`/api/items/${safeId}` + query({ expanded: 1 }))
        );
        const media = asRecord(item.media);
        // Objects only: the schema promises `chapters: z.array(record)`, and a
        // single `null` among them failed the whole answer, chapters included.
        const chapters = objectsOf(media.chapters);
        if (item.mediaType !== 'book') {
          // `quoted`, because this is the instance's string in a sentence the
          // model reads: it can be a megabyte long and carry an escape
          // sequence, and `String(…)` alone said neither. And a media type
          // that is missing entirely is its own sentence — "is a undefined"
          // read as a bug in this server rather than as an unusable answer
          // from the instance.
          return errorResult(
            typeof item.mediaType === 'string'
              ? `Library item ${safeId} is a ${quoted(item.mediaType)}, not a book — ` +
                  'only books have chapters. For podcast episodes use get_podcast_episode.'
              : `Audiobookshelf did not say what kind of item ${safeId} is, so ` +
                  'its chapters cannot be read. The answer carried no mediaType ' +
                  'at all — check that the id exists and that the API key’s user ' +
                  'can see it.'
          );
        }
        return untrustedJsonResult({
          libraryItemId: safeId,
          numChapters: chapters.length,
          chapters,
        });
      })
  );

  server.registerTool(
    'get_podcast_episode',
    {
      title: 'Get podcast episode',
      description:
        'Fetches one podcast episode with its publication date, duration and ' +
        'description.',
      inputSchema: z.object({
        library_item_id: idParam(
          'Library item id of the podcast the episode belongs to'
        ),
        episode_id: idParam('Podcast episode id'),
        detail: detailParam,
      }),
      annotations: READ_ONLY,
      outputSchema: marked(),
    },
    async ({ library_item_id, episode_id, detail }) =>
      run(async () => {
        const data = await api.get(
          `/api/podcasts/${assertPathSegment(library_item_id, 'library_item_id')}` +
            `/episode/${assertPathSegment(episode_id, 'episode_id')}`
        );
        return untrustedJsonResult(
          detail === 'full'
            ? data
            : compactPodcastEpisode(data, { includeDescription: true })
        );
      })
  );

  server.registerTool(
    'list_recent_episodes',
    {
      title: 'List recent podcast episodes',
      description:
        'Lists the most recently published episodes across a podcast library — ' +
        'the "Newest Episodes" view. Only works on libraries with mediaType ' +
        '"podcast".',
      inputSchema: z.object({
        library_id: idParam('Id of a podcast library'),
        page: pageParam,
        limit: limitParam(25),
        detail: detailParam,
      }),
      annotations: READ_ONLY,
      outputSchema: marked(),
    },
    async ({ library_id, page, limit, detail }) =>
      run(async () => {
        const data = asRecord(
          await api.get(
            `/api/libraries/${assertPathSegment(library_id, 'library_id')}/recent-episodes` +
              query({ limit: limit ?? 25, page: page ?? 0 })
          )
        );
        const episodes = Array.isArray(data.episodes) ? data.episodes : [];
        return untrustedJsonResult({
          // This endpoint reports no total, only the page it returned.
          numReturned: episodes.length,
          limit: finiteNumber(data.limit),
          page: finiteNumber(data.page),
          episodes:
            detail === 'full'
              ? objectsOf(episodes)
              : episodes.map((episode) => {
                  const shaped = compactPodcastEpisode(episode);
                  const podcast = asRecord(episode).podcast;
                  return podcast === undefined
                    ? shaped
                    : {
                        ...shaped,
                        podcastTitle: truncateText(
                          asRecord(asRecord(podcast).metadata).title,
                          200
                        ),
                      };
                }),
        });
      })
  );

  server.registerTool(
    'search_books',
    {
      title: 'Search external book providers',
      description:
        'Searches external metadata providers (such as Audible, Google Books, ' +
        'OpenLibrary, iTunes) through Audiobookshelf. Useful for finding ' +
        'verified metadata, ASINs/ISBNs, publication years and cover art URLs. ' +
        'The provider answers in one batch without paging; when numResults is ' +
        'larger than what came back, narrow the search with author or a more ' +
        'specific title.',
      inputSchema: z.object({
        title: z
          .string()
          .min(1)
          .max(MAX_QUERY_LENGTH)
          .describe('Book title to search for'),
        author: z
          .string()
          .min(1)
          .max(MAX_QUERY_LENGTH)
          .optional()
          .describe('Optional author name to narrow the search'),
        provider: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe(PROVIDER_DESCRIPTION),
        limit: limitParam(SEARCH_BOOKS_DEFAULT_LIMIT),
      }),
      // Not READ_ONLY: Audiobookshelf asks third-party providers over the
      // internet, which is the specification's own example of an open world.
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      outputSchema: marked({
        numResults: z.number().int(),
        results: z.array(record),
      }),
    },
    async ({ title, author, provider, limit }) =>
      run(async () => {
        const data = await api.get(
          '/api/search/books' +
            query({
              title,
              author,
              provider: provider ?? 'audible',
            })
        );
        const results = objectsOf(data);
        return untrustedJsonResult({
          numResults: results.length,
          results: results.slice(0, limit ?? SEARCH_BOOKS_DEFAULT_LIMIT),
        });
      })
  );
}

export function registerItemWriteTools(
  server: McpServer,
  api: AudiobookshelfApi,
  confirmations: ConfirmationStore,
  approval: Approver
): void {
  server.registerTool(
    'update_item_media',
    {
      title: 'Update item media metadata',
      description:
        'Updates metadata fields (title, subtitle, authors, narrators, ' +
        'series, genres, published year, publisher, description, ISBN, ASIN, ' +
        'language, explicit/abridged flags) and/or tags on a library item. ' +
        'Only the fields you pass are modified; omitted fields are left untouched.',
      inputSchema: z.object({
        library_item_id: libraryItemIdParam,
        title: z
          .string()
          .min(1)
          .max(500)
          .optional()
          .describe('Book or podcast title'),
        subtitle: z.string().max(500).optional().describe('Subtitle'),
        authors: z
          .array(z.string().min(1).max(200))
          .min(1)
          .max(50)
          .optional()
          .describe('Author names (replaces existing authors)'),
        narrators: z
          .array(z.string().min(1).max(200))
          .max(50)
          .optional()
          .describe('Narrator names (replaces existing narrators)'),
        series: z
          .array(
            z.object({
              name: z.string().min(1).max(255).describe('Series name'),
              sequence: z
                .string()
                .max(50)
                .optional()
                .describe('Book number in the series (e.g. "1", "2.5")'),
            })
          )
          .max(20)
          .optional()
          .describe('Series memberships (replaces existing series)'),
        genres: z
          .array(z.string().min(1).max(100))
          .max(50)
          .optional()
          .describe('Genres (replaces existing genres)'),
        tags: z
          .array(z.string().min(1).max(100))
          .max(50)
          .optional()
          .describe('User tags (replaces existing tags)'),
        published_year: z
          .string()
          .max(32)
          .optional()
          .describe('Publication year (e.g. "1965")'),
        publisher: z.string().max(255).optional().describe('Publisher name'),
        description: z
          .string()
          .max(20000)
          .optional()
          .describe('Book or podcast description'),
        isbn: z.string().max(32).optional().describe('ISBN'),
        asin: z.string().max(32).optional().describe('Audible ASIN'),
        language: z.string().max(64).optional().describe('Language'),
        explicit: z.boolean().optional().describe('Explicit content flag'),
        abridged: z.boolean().optional().describe('Abridged flag'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      outputSchema: marked(),
    },
    async ({
      library_item_id,
      title,
      subtitle,
      authors,
      narrators,
      series,
      genres,
      tags,
      published_year,
      publisher,
      description,
      isbn,
      asin,
      language,
      explicit,
      abridged,
    }) =>
      run(async () => {
        const metadata: Record<string, unknown> = {
          ...(title !== undefined ? { title } : {}),
          ...(subtitle !== undefined ? { subtitle } : {}),
          // Audiobookshelf reads `name` off each entry and drops what has
          // none, so plain strings would replace the authors with nobody.
          ...(authors !== undefined
            ? { authors: authors.map((name) => ({ name })) }
            : {}),
          ...(narrators !== undefined ? { narrators } : {}),
          ...(series !== undefined
            ? {
                series: series.map((s) => ({
                  name: s.name,
                  sequence: s.sequence ?? '',
                })),
              }
            : {}),
          ...(genres !== undefined ? { genres } : {}),
          ...(published_year !== undefined
            ? { publishedYear: published_year }
            : {}),
          ...(publisher !== undefined ? { publisher } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(isbn !== undefined ? { isbn } : {}),
          ...(asin !== undefined ? { asin } : {}),
          ...(language !== undefined ? { language } : {}),
          ...(explicit !== undefined ? { explicit } : {}),
          ...(abridged !== undefined ? { abridged } : {}),
        };

        if (Object.keys(metadata).length === 0 && tags === undefined) {
          return errorResult(
            'Nothing to update: pass at least one metadata field or tags.'
          );
        }

        const safeId = assertPathSegment(library_item_id, 'library_item_id');
        const payload: Record<string, unknown> = {
          ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
          ...(tags !== undefined ? { tags } : {}),
        };
        const response = asRecord(
          await api.patch(`/api/items/${safeId}/media`, payload)
        );
        const item = response.libraryItem ?? response;
        return untrustedJsonResult(
          compactLibraryItem(item, { includeDescription: true })
        );
      })
  );

  server.registerTool(
    'update_item_cover',
    {
      title: 'Update item cover',
      description:
        'Has Audiobookshelf download a cover image from an http(s) URL and ' +
        'assign it to the library item, replacing any existing cover. ' +
        'Loopback and link-local addresses are refused. Requires an ' +
        'Audiobookshelf account with update and upload permission.',
      inputSchema: z.object({
        library_item_id: libraryItemIdParam,
        url: z
          .string()
          .min(1)
          .max(MAX_URL_LENGTH)
          .describe('http(s) URL of the cover image'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      outputSchema: plain({
        library_item_id: z.string(),
        updated: z.literal(true),
      }),
    },
    async ({ library_item_id, url }) =>
      run(async () => {
        const safeId = assertPathSegment(library_item_id, 'library_item_id');
        const fetchable = await assertFetchableUrl(url);
        // Answers `{ success, cover }`, where `cover` is a path on the
        // Audiobookshelf host's filesystem — nothing the caller can use.
        await api.post(`/api/items/${safeId}/cover`, { url: fetchable });
        return jsonResult({ library_item_id: safeId, updated: true });
      })
  );

  server.registerTool(
    'match_library_item',
    {
      title: 'Match library item',
      description:
        'Matches a library item against an external metadata provider (such ' +
        'as Audible or Google Books) and fills in its metadata and cover. ' +
        'Without override_cover and override_details only empty fields are ' +
        'filled, unless the server setting "prefer matched metadata" is on; ' +
        'passing either flag replaces that setting for this call, and an ' +
        'omitted flag then counts as false. Podcasts are matched against the ' +
        'iTunes directory whatever the provider. Requires an Audiobookshelf ' +
        'account with update permission.',
      inputSchema: z.object({
        library_item_id: libraryItemIdParam,
        provider: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe(PROVIDER_DESCRIPTION),
        title: z
          .string()
          .min(1)
          .max(MAX_QUERY_LENGTH)
          .optional()
          .describe('Override title for matching'),
        author: z
          .string()
          .min(1)
          .max(MAX_QUERY_LENGTH)
          .optional()
          .describe('Override author for matching'),
        override_cover: z
          .boolean()
          .optional()
          .describe('Replace an existing cover with the matched one'),
        override_details: z
          .boolean()
          .optional()
          .describe('Replace existing non-empty metadata fields'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      outputSchema: marked({ updated: z.boolean() }),
    },
    async ({
      library_item_id,
      provider,
      title,
      author,
      override_cover,
      override_details,
    }) =>
      run(async () => {
        const safeId = assertPathSegment(library_item_id, 'library_item_id');
        const response = asRecord(
          await api.post(`/api/items/${safeId}/match`, {
            provider: provider ?? 'audible',
            ...(title !== undefined ? { title } : {}),
            ...(author !== undefined ? { author } : {}),
            ...(override_cover !== undefined
              ? { overrideCover: override_cover }
              : {}),
            ...(override_details !== undefined
              ? { overrideDetails: override_details }
              : {}),
          })
        );
        // No match is a 200 with `{ warning }` and nothing changed.
        if (response.libraryItem === undefined) {
          return errorResult(
            'match_library_item found no match at that provider and changed ' +
              'nothing. Try another provider, or pass title and author.'
          );
        }
        return untrustedJsonResult({
          updated: response.updated === true,
          ...compactLibraryItem(response.libraryItem, {
            includeDescription: true,
          }),
        });
      })
  );

  server.registerTool(
    'delete_library_item',
    {
      title: 'Delete library item',
      description:
        'Deletes a library item record from the Audiobookshelf database. ' +
        'Files on disk are not deleted, so the next library scan adds them ' +
        'back as a new item without its progress, playlist entries or ' +
        'collection membership. Asks a person first; where the ' +
        'client cannot show a dialog, call once to receive a token and again ' +
        'with it. Requires an Audiobookshelf account with delete permission.',
      inputSchema: z.object({
        library_item_id: libraryItemIdParam,
        confirm_token: confirmTokenParam,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      outputSchema: plain({ deleted_library_item_id: z.string() }),
    },
    async ({ library_item_id, confirm_token }, mcp) =>
      run(async () => {
        const safeId = assertPathSegment(library_item_id, 'library_item_id');
        const outcome = await approval.requestApproval(
          server,
          mcp,
          confirmations,
          {
            what: `delete library item ${safeId} from database`,
            consequence:
              'The item, its edited metadata, its listening progress, its ' +
              'playlist entries and its collection membership are removed. ' +
              'The files stay on disk; a later scan adds them back as a new ' +
              'item with none of that.',
            resourceKey: setResourceKey('delete_library_item', [safeId]),
            token: confirm_token,
            toolName: 'delete_library_item',
            hint: 'Tick to go ahead, leave it to cancel.',
          }
        );
        if (outcome.decision === 'rejected') return errorResult(outcome.reason);
        if (outcome.decision === 'declined') {
          return errorResult(
            'The user declined. delete_library_item did nothing.'
          );
        }
        if (outcome.decision === 'pending') return outcome.result;

        // Answers `200 text/plain "OK"`, not a document.
        await api.delete(`/api/items/${safeId}`, { text: true });
        return jsonResult({ deleted_library_item_id: safeId });
      })
  );
}
