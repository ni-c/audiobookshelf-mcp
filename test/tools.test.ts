import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { orderedResourceKey, setResourceKey } from 'mcp-approval';

import type { Config } from '../src/config.js';
import { createServer } from '../src/server.js';

const config: Config = {
  url: 'https://abs.example.com',
  apiKey: 'test-key',
  insecureTls: false,
  readOnly: false,
  elicitation: true,
  allowTools: undefined,
  denyTools: undefined,
};

/**
 * One body that satisfies every projection: the shapes read what they know and
 * ignore the rest, so a single mock covers all endpoints.
 */
const GENERIC_BODY = {
  id: 'x',
  mediaType: 'book',
  media: { metadata: { title: 'T' }, chapters: [] },
  libraries: [],
  results: [],
  episodes: [],
  authors: [],
  collections: [],
  playlists: [],
  bookmarks: [],
  libraryItems: [],
  sessions: [],
  items: [],
  books: [],
  total: 0,
};

/** How a client that can show a dialog answers it. */
type ElicitBehaviour = 'accept' | 'decline' | 'cancel';

/**
 * Connects a client to the real server.
 *
 * Without `elicit` the client declares no elicitation capability, which is the
 * case the two-call token exists for and what every other test here drives.
 * With it, the client answers the dialog and `prompts` records what the server
 * put in front of the user.
 */
async function connect(
  overrides: Partial<Config> = {},
  elicit?: ElicitBehaviour
): Promise<Client & { prompts: string[] }> {
  const server = createServer({ ...config, ...overrides });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const prompts: string[] = [];
  const client = new Client(
    { name: 'test', version: '0.0.0' },
    elicit === undefined ? {} : { capabilities: { elicitation: {} } }
  );
  if (elicit !== undefined) {
    client.setRequestHandler('elicitation/create', (request) => {
      const params = request.params as { message?: string };
      prompts.push(params.message ?? '');
      if (elicit === 'cancel') return { action: 'cancel' };
      if (elicit === 'decline') return { action: 'decline' };
      return { action: 'accept', content: { confirm: true } };
    });
  }
  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport),
  ]);
  // Listed once, before any call. A client that has loaded tools/list checks
  // every successful result against the declared output schema, and this suite
  // never did — which is why seventeen answers that fail that check went
  // unnoticed through 294 green tests.
  await client.listTools();
  return Object.assign(client, { prompts });
}

function mockFetch(body: unknown = GENERIC_BODY) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    )
  );
}

type Call = { url: string; method: string; body: unknown };

/**
 * The calls that changed something.
 *
 * A guarded tool may read before it asks — `remove_items_from_playlist` looks
 * up the playlist to find out whether the removal takes its last entry, which
 * Audiobookshelf answers by deleting the playlist. What the tests here mean by
 * "nothing happened without an answer" is that nothing was *written*, so they
 * assert on this rather than on the fetch spy as a whole.
 */
function writesOf(spy: { mock: { calls: unknown[][] } }): Call[] {
  return callsOf(spy).filter((call) => call.method !== 'GET');
}

function callsOf(spy: { mock: { calls: unknown[][] } }): Call[] {
  return spy.mock.calls.map(([url, init]) => {
    const request = (init ?? {}) as RequestInit;
    return {
      url: String(url),
      method: request.method ?? 'GET',
      body:
        typeof request.body === 'string' ? JSON.parse(request.body) : undefined,
    };
  });
}

/** Every read tool with the arguments it needs and the path it must hit. */
const READ_CALLS: [string, Record<string, unknown>, string][] = [
  ['list_libraries', {}, '/api/libraries'],
  ['get_library', { library_id: 'lib_1' }, '/api/libraries/lib_1'],
  ['get_library_stats', { library_id: 'lib_1' }, '/api/libraries/lib_1/stats'],
  [
    'get_library_filter_data',
    { library_id: 'lib_1' },
    '/api/libraries/lib_1/filterdata',
  ],
  ['list_library_items', { library_id: 'lib_1' }, '/api/libraries/lib_1/items'],
  [
    'search_library',
    { library_id: 'lib_1', q: 'dune' },
    '/api/libraries/lib_1/search',
  ],
  [
    'get_personalized_shelves',
    { library_id: 'lib_1' },
    '/api/libraries/lib_1/personalized',
  ],
  ['list_series', { library_id: 'lib_1' }, '/api/libraries/lib_1/series'],
  ['get_series', { series_id: 'ser_1' }, '/api/series/ser_1'],
  ['list_authors', { library_id: 'lib_1' }, '/api/libraries/lib_1/authors'],
  ['get_author', { author_id: 'aut_1' }, '/api/authors/aut_1'],
  ['list_tags', {}, '/api/tags'],
  ['list_genres', {}, '/api/genres'],
  ['get_server_status', {}, '/status'],
  ['get_library_item', { library_item_id: 'li_1' }, '/api/items/li_1'],
  ['get_item_chapters', { library_item_id: 'li_1' }, '/api/items/li_1'],
  [
    'get_podcast_episode',
    { library_item_id: 'li_1', episode_id: 'ep_1' },
    '/api/podcasts/li_1/episode/ep_1',
  ],
  [
    'list_recent_episodes',
    { library_id: 'lib_1' },
    '/api/libraries/lib_1/recent-episodes',
  ],
  ['get_me', {}, '/api/me'],
  ['list_items_in_progress', {}, '/api/me/items-in-progress'],
  ['get_media_progress', { library_item_id: 'li_1' }, '/api/me/progress/li_1'],
  [
    'get_media_progress',
    { library_item_id: 'li_1', episode_id: 'ep_1' },
    '/api/me/progress/li_1/ep_1',
  ],
  ['get_listening_stats', {}, '/api/me/listening-stats'],
  ['get_year_stats', { year: 2026 }, '/api/me/stats/year/2026'],
  ['list_listening_sessions', {}, '/api/me/listening-sessions'],
  // Both read /api/me: Audiobookshelf has no bookmarks endpoint, and the
  // filtering by library item happens in this server. Verified against 2.29.0,
  // where /api/me/bookmarks is a 404 with or without an id after it.
  ['list_bookmarks', {}, '/api/me'],
  ['list_bookmarks', { library_item_id: 'li_1' }, '/api/me'],
  ['list_collections', {}, '/api/collections'],
  [
    'list_collections',
    { library_id: 'lib_1' },
    '/api/libraries/lib_1/collections',
  ],
  ['get_collection', { collection_id: 'col_1' }, '/api/collections/col_1'],
  ['list_playlists', {}, '/api/playlists'],
  ['list_playlists', { library_id: 'lib_1' }, '/api/libraries/lib_1/playlists'],
  ['get_playlist', { playlist_id: 'pl_1' }, '/api/playlists/pl_1'],
];

describe('read tools', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it.each(READ_CALLS)(
    '%s hits %s and succeeds',
    async (name, args, expectedPath) => {
      const spy = mockFetch();
      const result = await (
        await connect()
      ).callTool({ name, arguments: args });
      expect(result.isError).toBeFalsy();
      expect(new URL(callsOf(spy)[0]!.url).pathname).toBe(expectedPath);
      expect(callsOf(spy)[0]!.method).toBe('GET');
    }
  );

  it.each(READ_CALLS)(
    '%s also works with detail="full"',
    async (name, args) => {
      mockFetch();
      const result = await (
        await connect()
      ).callTool({ name, arguments: { ...args, detail: 'full' } });
      // Tools without a detail parameter simply ignore the extra argument.
      expect(result.isError).toBeFalsy();
    }
  );

  it('passes paging and sorting through to the items endpoint', async () => {
    const spy = mockFetch();
    await (
      await connect()
    ).callTool({
      name: 'list_library_items',
      arguments: {
        library_id: 'lib_1',
        page: 2,
        limit: 50,
        sort: 'media.metadata.title',
        descending: true,
        collapse_series: true,
      },
    });
    const url = new URL(callsOf(spy)[0]!.url);
    expect(url.searchParams.get('page')).toBe('2');
    expect(url.searchParams.get('limit')).toBe('50');
    expect(url.searchParams.get('sort')).toBe('media.metadata.title');
    expect(url.searchParams.get('desc')).toBe('1');
    expect(url.searchParams.get('collapseseries')).toBe('1');
  });

  it('asks for the author’s items only when requested', async () => {
    const spy = mockFetch();
    await (
      await connect()
    ).callTool({
      name: 'get_author',
      arguments: {
        author_id: 'aut_1',
        include_items: true,
        library_id: 'lib_1',
      },
    });
    const url = new URL(callsOf(spy)[0]!.url);
    expect(url.searchParams.get('include')).toBe('items');
    expect(url.searchParams.get('library')).toBe('lib_1');
  });

  it('shapes the grouped search response', async () => {
    mockFetch({
      book: [
        {
          matchKey: 'title',
          matchText: 'Dune',
          libraryItem: { id: 'li_1', mediaType: 'book', media: {} },
        },
      ],
      series: [{ series: { id: 'ser_1', name: 'Dune' } }],
      authors: [{ id: 'aut_1', name: 'Frank Herbert' }],
    });
    const result = await (
      await connect()
    ).callTool({
      name: 'search_library',
      arguments: { library_id: 'lib_1', q: 'dune' },
    });
    const text = JSON.stringify(result.content);
    expect(text).toContain('li_1');
    expect(text).toContain('ser_1');
    expect(text).toContain('Frank Herbert');
  });
});

describe('write tools', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('creates a collection with its books', async () => {
    const spy = mockFetch();
    const result = await (
      await connect()
    ).callTool({
      name: 'create_collection',
      arguments: {
        library_id: 'lib_1',
        name: 'Favourites',
        description: 'The good ones',
        library_item_ids: ['li_1', 'li_2'],
      },
    });
    expect(result.isError).toBeFalsy();
    expect(callsOf(spy)[0]).toMatchObject({
      method: 'POST',
      body: {
        libraryId: 'lib_1',
        name: 'Favourites',
        description: 'The good ones',
        books: ['li_1', 'li_2'],
      },
    });
  });

  it('updates and reorders a collection, after asking', async () => {
    const spy = mockFetch();
    const client = await connect({}, 'accept');
    await client.callTool({
      name: 'update_collection',
      arguments: {
        collection_id: 'col_1',
        name: 'Renamed',
        library_item_ids: ['li_2', 'li_1'],
      },
    });
    expect(client.prompts).toHaveLength(1);
    expect(callsOf(spy)[0]).toMatchObject({
      method: 'PATCH',
      body: { name: 'Renamed', books: ['li_2', 'li_1'] },
    });
  });

  it.each([
    [
      'update_collection',
      { collection_id: 'col_1', name: 'Renamed' },
      { collection_id: 'col_1', library_item_ids: ['li_1'] },
    ],
    [
      'update_playlist',
      { playlist_id: 'pl_1', description: 'New' },
      { playlist_id: 'pl_1', items: [{ library_item_id: 'li_1' }] },
    ],
  ] as [string, Record<string, unknown>, Record<string, unknown>][])(
    '%s asks only for the half that replaces a curated order',
    async (name, rename, reorder) => {
      // The gate tests all iterate over the tools that are *known* to ask;
      // nobody asked it the other way round, which is how a tool named as an
      // update stayed ungated while its `library_item_ids` / `items` argument
      // replaced an order that cannot be reconstructed — the very consequence
      // `remove_books_from_collection` cites for asking. Renaming stays free:
      // it is recoverable by typing the old text back.
      //
      // What this does NOT claim, because it is not true of 2.29.0: that the
      // argument changes membership. It sorts what is already there.
      const spy = mockFetch();
      const client = await connect({}, 'accept');

      await client.callTool({ name, arguments: rename });
      expect(client.prompts, 'a rename must not ask').toHaveLength(0);
      expect(spy).toHaveBeenCalledTimes(1);

      await client.callTool({ name, arguments: reorder });
      expect(client.prompts, 'a reorder must ask').toHaveLength(1);
      expect(client.prompts[0]).toMatch(/cannot be reconstructed from here/);
      expect(client.prompts[0]).toMatch(/Nothing leaves the/);
    }
  );

  it('keys a tuple by position, where a set would not', () => {
    // `setResourceKey` sorts its parts, so [A, B] and [B, A] share a key;
    // `orderedResourceKey` binds each part to its index. The three tools
    // below key a tuple and rely on the second.
    expect(setResourceKey('op', ['a', 'b'])).toBe(
      setResourceKey('op', ['b', 'a'])
    );
    expect(orderedResourceKey('op', ['a', 'b'])).not.toBe(
      orderedResourceKey('op', ['b', 'a'])
    );
    expect(orderedResourceKey('op', ['a', 'b'])).toBe(
      orderedResourceKey('op', ['a', 'b'])
    );
  });

  it.each([
    [
      'update_collection',
      { collection_id: 'col_1', library_item_ids: ['li_1', 'li_2'] },
      { collection_id: 'col_1', library_item_ids: ['li_2', 'li_1'] },
    ],
    [
      'update_playlist',
      {
        playlist_id: 'pl_1',
        items: [{ library_item_id: 'li_1' }, { library_item_id: 'li_2' }],
      },
      {
        playlist_id: 'pl_1',
        items: [{ library_item_id: 'li_2' }, { library_item_id: 'li_1' }],
      },
    ],
    [
      // The pair (item, seconds), swapped: a set key would sort both to
      // ["120", "90"] and hand the second call the first call's token.
      'delete_bookmark',
      { library_item_id: '90', time: 120 },
      { library_item_id: '120', time: 90 },
    ],
  ] as [string, Record<string, unknown>, Record<string, unknown>][])(
    '%s binds its token to the order, not just to the set',
    async (name, args, reordered) => {
      // `setResourceKey` sorts its target list before fingerprinting, so a
      // bare list would give [A, B] and [B, A] the same key — and for the
      // reorders the order is precisely what the tool changes. The key comes
      // from `orderedResourceKey`, which binds each part to its position.
      const spy = mockFetch();
      const client = await connect();

      const first = await client.callTool({ name, arguments: args });
      expect(writesOf(spy)).toHaveLength(0);
      const token = /confirm_token="([a-f0-9]+)"/.exec(firstText(first))?.[1];
      expect(token).toBeDefined();

      const wrong = await client.callTool({
        name,
        arguments: { ...reordered, confirm_token: token },
      });
      expect(wrong.isError).toBe(true);
      expect(firstText(wrong)).toContain('issued for different arguments');
      expect(writesOf(spy)).toHaveLength(0);

      const second = await client.callTool({
        name,
        arguments: { ...args, confirm_token: token },
      });
      expect(second.isError).toBeFalsy();
      expect(writesOf(spy)).toHaveLength(1);
    }
  );

  it('refuses an update without any field', async () => {
    const spy = mockFetch();
    for (const [name, args] of [
      ['update_collection', { collection_id: 'col_1' }],
      ['update_playlist', { playlist_id: 'pl_1' }],
    ] as [string, Record<string, unknown>][]) {
      const result = await (
        await connect()
      ).callTool({ name, arguments: args });
      expect(result.isError).toBe(true);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it.each([
    [
      'add_books_to_collection',
      { collection_id: 'col_1', library_item_ids: ['li_1'] },
      '/api/collections/col_1/batch/add',
      { books: ['li_1'] },
    ],
    [
      'add_items_to_playlist',
      { playlist_id: 'pl_1', items: [{ library_item_id: 'li_1' }] },
      '/api/playlists/pl_1/batch/add',
      { items: [{ libraryItemId: 'li_1' }] },
    ],
  ] as [string, Record<string, unknown>, string, unknown][])(
    '%s posts to %s',
    async (name, args, path, body) => {
      const spy = mockFetch();
      const result = await (
        await connect()
      ).callTool({ name, arguments: args });
      expect(result.isError).toBeFalsy();
      const call = callsOf(spy)[0]!;
      expect(new URL(call.url).pathname).toBe(path);
      expect(call.method).toBe('POST');
      expect(call.body).toEqual(body);
    }
  );

  it('creates a playlist, empty or with podcast episodes', async () => {
    const spy = mockFetch();
    const client = await connect();

    await client.callTool({
      name: 'create_playlist',
      arguments: { library_id: 'lib_1', name: 'Empty' },
    });
    expect(callsOf(spy)[0]!.body).toEqual({
      libraryId: 'lib_1',
      name: 'Empty',
      items: [],
    });

    await client.callTool({
      name: 'create_playlist',
      arguments: {
        library_id: 'lib_1',
        name: 'Podcast',
        items: [{ library_item_id: 'li_1', episode_id: 'ep_1' }],
      },
    });
    expect(callsOf(spy)[1]!.body).toMatchObject({
      items: [{ libraryItemId: 'li_1', episodeId: 'ep_1' }],
    });
  });

  it('updates a playlist', async () => {
    const spy = mockFetch();
    await (
      await connect()
    ).callTool({
      name: 'update_playlist',
      arguments: { playlist_id: 'pl_1', description: 'New' },
    });
    expect(callsOf(spy)[0]).toMatchObject({
      method: 'PATCH',
      body: { description: 'New' },
    });
  });

  it.each([
    [
      'remove_books_from_collection',
      { collection_id: 'col_1', library_item_ids: ['li_1'] },
      '/api/collections/col_1/batch/remove',
      { books: ['li_1'] },
    ],
    [
      'remove_items_from_playlist',
      { playlist_id: 'pl_1', items: [{ library_item_id: 'li_1' }] },
      '/api/playlists/pl_1/batch/remove',
      { items: [{ libraryItemId: 'li_1' }] },
    ],
  ] as [string, Record<string, unknown>, string, unknown][])(
    '%s posts to %s, but only once a person has agreed',
    async (name, args, path, body) => {
      // Both take something out of a list somebody curated, and both used to
      // go through unannounced while carrying destructiveHint: true.
      const spy = mockFetch();
      const client = await connect({}, 'accept');
      const result = await client.callTool({ name, arguments: args });

      expect(client.prompts).toHaveLength(1);
      expect(result.isError).toBeFalsy();
      const writes = writesOf(spy);
      expect(writes).toHaveLength(1);
      const call = writes[0]!;
      expect(new URL(call.url).pathname).toBe(path);
      expect(call.method).toBe('POST');
      expect(call.body).toEqual(body);
    }
  );

  it.each([
    [
      'remove_books_from_collection',
      { collection_id: 'col_1', library_item_ids: ['li_1'] },
    ],
    [
      'remove_items_from_playlist',
      { playlist_id: 'pl_1', items: [{ library_item_id: 'li_1' }] },
    ],
    ['delete_bookmark', { library_item_id: 'li_1', time: 90 }],
    ['delete_collection', { collection_id: 'col_1' }],
    ['delete_playlist', { playlist_id: 'pl_1' }],
    ['delete_media_progress', { media_progress_id: 'mp_1' }],
    ['delete_library_item', { library_item_id: 'li_1' }],
    [
      'update_collection',
      { collection_id: 'col_1', library_item_ids: ['li_1'] },
    ],
    [
      'update_playlist',
      { playlist_id: 'pl_1', items: [{ library_item_id: 'li_1' }] },
    ],
  ] as [string, Record<string, unknown>][])(
    '%s removes nothing when the person declines',
    async (name, args) => {
      const spy = mockFetch();
      const client = await connect({}, 'decline');
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBe(true);
      expect(writesOf(spy)).toHaveLength(0);
    }
  );

  it.each([
    [
      'remove_books_from_collection',
      { collection_id: 'col_1', library_item_ids: ['li_1'] },
      { collection_id: 'col_1', library_item_ids: ['li_1', 'li_2'] },
    ],
    [
      'remove_items_from_playlist',
      { playlist_id: 'pl_1', items: [{ library_item_id: 'li_1' }] },
      {
        playlist_id: 'pl_1',
        items: [{ library_item_id: 'li_1' }, { library_item_id: 'li_2' }],
      },
    ],
    [
      'delete_bookmark',
      { library_item_id: 'li_1', time: 90 },
      { library_item_id: 'li_1', time: 120 },
    ],
  ] as [string, Record<string, unknown>, Record<string, unknown>][])(
    '%s falls back to a token, bound to the exact targets',
    async (name, args, widened) => {
      // No elicitation capability: this is the path a stateless gateway takes.
      const spy = mockFetch();
      const client = await connect();

      const first = await client.callTool({ name, arguments: args });
      expect(writesOf(spy)).toHaveLength(0);
      const token = /confirm_token="([a-f0-9]+)"/.exec(firstText(first))?.[1];
      expect(token).toBeDefined();

      // The same token against a wider set is refused with the reason, not
      // answered with a fresh prompt: the key names the exact targets.
      const wrong = await client.callTool({
        name,
        arguments: { ...widened, confirm_token: token },
      });
      expect(wrong.isError).toBe(true);
      expect(firstText(wrong)).toContain('issued for different arguments');
      expect(writesOf(spy)).toHaveLength(0);

      const second = await client.callTool({
        name,
        arguments: { ...args, confirm_token: token },
      });
      expect(second.isError).toBeFalsy();
      expect(writesOf(spy)).toHaveLength(1);
    }
  );

  it('keeps a user-chosen name out of the sentence it asks with', async () => {
    // Collection and playlist names are content somebody typed, and the prompt
    // is read by a model as well as by a person — so the prompts name ids and
    // counts only.
    const client = await connect({}, 'decline');
    await client.callTool({
      name: 'remove_books_from_collection',
      arguments: { collection_id: 'col_1', library_item_ids: ['li_1', 'li_2'] },
    });
    expect(client.prompts[0]).toContain(
      'remove 2 book(s) from collection col_1'
    );
  });

  it('manages bookmarks', async () => {
    const spy = mockFetch();
    const client = await connect({}, 'accept');

    await client.callTool({
      name: 'create_bookmark',
      arguments: { library_item_id: 'li_1', time: 90, title: 'Cliffhanger' },
    });
    expect(callsOf(spy)[0]).toMatchObject({
      method: 'POST',
      body: { time: 90, title: 'Cliffhanger' },
    });
    expect(new URL(callsOf(spy)[0]!.url).pathname).toBe(
      '/api/me/item/li_1/bookmark'
    );

    await client.callTool({
      name: 'update_bookmark',
      arguments: { library_item_id: 'li_1', time: 90, title: 'Renamed' },
    });
    expect(callsOf(spy)[1]!.method).toBe('PATCH');

    await client.callTool({
      name: 'delete_bookmark',
      arguments: { library_item_id: 'li_1', time: 90.5 },
    });
    expect(callsOf(spy)[2]!.method).toBe('DELETE');
    expect(new URL(callsOf(spy)[2]!.url).pathname).toBe(
      '/api/me/item/li_1/bookmark/90.5'
    );
  });

  it.each([
    ['delete_collection', 'collection_id', 'col_1', '/api/collections/col_1'],
    ['delete_playlist', 'playlist_id', 'pl_1', '/api/playlists/pl_1'],
    [
      'delete_media_progress',
      'media_progress_id',
      'mp_1',
      '/api/me/progress/mp_1',
    ],
    ['delete_library_item', 'library_item_id', 'li_1', '/api/items/li_1'],
  ])(
    '%s deletes only after the confirmation token is presented',
    async (name, idParam, id, path) => {
      const spy = mockFetch();
      const client = await connect();

      const first = await client.callTool({
        name,
        arguments: { [idParam]: id },
      });
      expect(spy).not.toHaveBeenCalled();
      const prompt = (
        JSON.parse(JSON.stringify(first.content)) as { text: string }[]
      )[0]!.text;
      const token = /confirm_token="([a-f0-9]+)"/.exec(prompt)?.[1];
      expect(token).toBeDefined();

      const second = await client.callTool({
        name,
        arguments: { [idParam]: id, confirm_token: token },
      });
      expect(second.isError).toBeFalsy();
      const call = callsOf(spy)[0]!;
      expect(call.method).toBe('DELETE');
      expect(new URL(call.url).pathname).toBe(path);

      // The token is single-use: replaying it must not delete again, and the
      // refusal now says why rather than handing out a fresh prompt.
      const replay = await client.callTool({
        name,
        arguments: { [idParam]: id, confirm_token: token },
      });
      expect(replay.isError).toBe(true);
      expect(firstText(replay)).toContain('invalid, expired');
      expect(spy).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    ['delete_collection', 'collection_id', 'col_1', '/api/collections/col_1'],
    ['delete_playlist', 'playlist_id', 'pl_1', '/api/playlists/pl_1'],
    [
      'delete_media_progress',
      'media_progress_id',
      'mp_1',
      '/api/me/progress/mp_1',
    ],
  ])(
    '%s asks the user, and deletes once they accept',
    async (name, idParam, id, path) => {
      // The point of the approval path: a client that can put a question in front
      // of a person gets asked, instead of a token that only proves the same call
      // was made twice.
      const spy = mockFetch();
      const client = await connect({}, 'accept');
      const result = await client.callTool({
        name,
        arguments: { [idParam]: id },
      });
      expect(client.prompts).toHaveLength(1);
      expect(result.isError).toBeFalsy();
      expect(new URL(callsOf(spy)[0]!.url).pathname).toBe(path);
    }
  );

  it('deletes nothing when the user declines', async () => {
    const spy = mockFetch();
    const client = await connect({}, 'decline');
    const result = await client.callTool({
      name: 'delete_collection',
      arguments: { collection_id: 'col_1' },
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain('declined');
    expect(spy).not.toHaveBeenCalled();
  });

  it('deletes nothing when the user closes the dialog', async () => {
    // Cancel is not a yes: for an irreversible delete the only safe reading of
    // "no answer" is no.
    const spy = mockFetch();
    const client = await connect({}, 'cancel');
    const result = await client.callTool({
      name: 'delete_collection',
      arguments: { collection_id: 'col_1' },
    });
    expect(result.isError).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });

  it('offers no token to a client it can ask properly', async () => {
    // The control that makes the cases above mean something: the token path is
    // unchanged, so a server that silently never asked would pass all of them.
    mockFetch();
    const client = await connect({}, 'decline');
    const result = await client.callTool({
      name: 'delete_collection',
      arguments: { collection_id: 'col_1' },
    });
    expect(firstText(result)).not.toContain('confirm_token');
  });
});

/** Text of the first content block of a tool result. */
function firstText(result: unknown): string {
  const content = (result as { content?: { text?: string }[] }).content ?? [];
  return content[0]?.text ?? '';
}

/**
 * The payload of a result, minus the two marker fields — and a check that the
 * text block says the same thing.
 *
 * The specification's rule is that `content` and `structuredContent` are the
 * same information in two presentations, and nothing enforces it. Every
 * assertion in this suite goes through here, so every one of them also asserts
 * the two agree.
 */
function payload(result: unknown): Record<string, unknown> {
  const text = firstText(result);
  const structured = (result as { structuredContent?: Record<string, unknown> })
    .structuredContent;
  if (structured === undefined) {
    throw new Error(
      `no structuredContent — the tool answered: ${text.slice(0, 300)}`
    );
  }
  const start = text.indexOf('{');
  const fromText = JSON.parse(text.slice(start === -1 ? 0 : start)) as Record<
    string,
    unknown
  >;
  expect(structured, 'structuredContent vs. text').toEqual(fromText);
  const { untrusted: _untrusted, source: _source, ...rest } = fromText;
  return rest;
}

describe('projections in the read tools', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('answers the same in both channels when upstream sends __proto__', async () => {
    // Written as JSON text: an object literal would set a prototype instead.
    const body = JSON.parse(
      '[{"id": "recent-series", "label": "Recent Series", "type": "series", "__proto__": {"polluted": true},' +
        ' "entities": [{"id": "ser_1", "name": "Ozean", "__proto__": {"polluted": true}, "extra": {"__proto__": null, "k": 1}}]}]'
    ) as unknown;
    mockFetch(body);
    const result = await (
      await connect()
    ).callTool({
      name: 'get_personalized_shelves',
      arguments: { library_id: 'lib_1' },
    });

    const text = firstText(result);
    expect(text).not.toContain('__proto__');
    expect(
      JSON.stringify(
        (result as { structuredContent?: unknown }).structuredContent
      )
    ).not.toContain('__proto__');
    // payload() asserts that structuredContent equals the parsed text.
    const shelves = (
      payload(result) as {
        items: { entities: Record<string, unknown>[] }[];
      }
    ).items;
    expect(shelves[0]!.entities[0]).toEqual({
      id: 'ser_1',
      name: 'Ozean',
      extra: { k: 1 },
    });
  });

  it('shapes the personalized shelves and passes non-media entities through', async () => {
    mockFetch([
      {
        id: 'continue-listening',
        label: 'Continue Listening',
        type: 'book',
        entities: [
          {
            id: 'li_1',
            mediaType: 'book',
            media: {
              metadata: { title: 'Der Schwarm' },
              audioFiles: [{ metadata: { filename: 'part1.m4b' } }],
            },
          },
        ],
      },
      {
        id: 'recent-series',
        label: 'Recent Series',
        type: 'series',
        entities: [{ id: 'ser_1', name: 'Ozean' }],
      },
    ]);
    const result = await (
      await connect()
    ).callTool({
      name: 'get_personalized_shelves',
      arguments: { library_id: 'lib_1' },
    });

    // Wrapped in `{items}`: a bare array as the root of an output schema is
    // served to a 2025-era client rewritten as `{result: …}`.
    const shelves = (
      payload(result) as {
        items: { type: string; entities: Record<string, unknown>[] }[];
      }
    ).items;
    expect(shelves).toHaveLength(2);
    // A book shelf is projected...
    expect(shelves[0]!.entities[0]).toEqual({
      id: 'li_1',
      mediaType: 'book',
      title: 'Der Schwarm',
    });
    // ...a series shelf is handed through as-is.
    expect(shelves[1]!.entities[0]).toEqual({ id: 'ser_1', name: 'Ozean' });
    expect(firstText(result)).not.toContain('part1.m4b');
  });

  it('projects the series and author lists', async () => {
    mockFetch({
      total: 1,
      page: 0,
      limit: 25,
      series: [{ id: 'ser_1', name: 'Ozean', libraryItemIds: ['a', 'b'] }],
    });
    const seriesResult = await (
      await connect()
    ).callTool({ name: 'list_series', arguments: { library_id: 'lib_1' } });
    expect(payload(seriesResult).results).toEqual([
      { id: 'ser_1', name: 'Ozean', numBooks: 2 },
    ]);

    vi.restoreAllMocks();
    mockFetch({
      authors: [
        {
          id: 'aut_1',
          name: 'Frank Schätzing',
          numBooks: 9,
          description: 'Bio',
        },
      ],
    });
    const authorResult = await (
      await connect()
    ).callTool({ name: 'list_authors', arguments: { library_id: 'lib_1' } });
    expect(payload(authorResult)).toMatchObject({
      numAuthors: 1,
      authors: [{ id: 'aut_1', name: 'Frank Schätzing', numBooks: 9 }],
    });
    // A biography runs to hundreds of words — not in a list.
    expect(firstText(authorResult)).not.toContain('Bio');
  });

  it('projects the items-in-progress list', async () => {
    mockFetch({
      libraryItems: [
        {
          id: 'li_1',
          mediaType: 'book',
          media: {
            metadata: { title: 'Der Schwarm' },
            audioFiles: [{ metadata: { filename: 'part1.m4b' } }],
          },
          progressLastUpdate: 1_700_000_000_000,
        },
      ],
    });
    const result = await (
      await connect()
    ).callTool({ name: 'list_items_in_progress', arguments: {} });
    expect(payload(result)).toEqual({
      numReturned: 1,
      libraryItems: [
        {
          id: 'li_1',
          mediaType: 'book',
          title: 'Der Schwarm',
          progressLastUpdate: 1_700_000_000_000,
        },
      ],
    });
  });

  it('names the podcast a recent episode belongs to', async () => {
    mockFetch({
      limit: 25,
      page: 0,
      episodes: [
        {
          id: 'ep_1',
          title: 'Folge 1',
          duration: 2400,
          podcast: { metadata: { title: 'Lage der Nation' } },
        },
        { id: 'ep_2', title: 'Folge 2' },
      ],
    });
    const result = await (
      await connect()
    ).callTool({
      name: 'list_recent_episodes',
      arguments: { library_id: 'lib_1' },
    });
    const body = payload(result) as { episodes: Record<string, unknown>[] };
    expect(body.episodes[0]).toMatchObject({
      id: 'ep_1',
      title: 'Folge 1',
      durationSeconds: 2400,
      podcastTitle: 'Lage der Nation',
    });
    // Without an embedded podcast there is simply no title to add.
    expect(body.episodes[1]).not.toHaveProperty('podcastTitle');
  });

  it('shapes podcast hits in the grouped search response', async () => {
    mockFetch({
      podcast: [
        {
          matchKey: 'title',
          matchText: 'Lage',
          libraryItem: {
            id: 'li_pod',
            mediaType: 'podcast',
            media: { metadata: { title: 'Lage der Nation' } },
          },
        },
      ],
    });
    const result = await (
      await connect()
    ).callTool({
      name: 'search_library',
      arguments: { library_id: 'lib_1', q: 'lage' },
    });
    const body = payload(result) as { podcast: Record<string, unknown>[] };
    expect(body.podcast[0]).toEqual({
      matchKey: 'title',
      matchText: 'Lage',
      libraryItem: {
        id: 'li_pod',
        mediaType: 'podcast',
        title: 'Lage der Nation',
      },
    });
  });
});

describe('write tool edge cases', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('reads the progress back so the model sees what was stored', async () => {
    const spy = mockFetch({ id: 'mp_1', progress: 0.5, currentTime: 120 });
    const result = await (
      await connect()
    ).callTool({
      name: 'set_media_progress',
      arguments: { library_item_id: 'li_1', current_time: 120 },
    });

    const calls = callsOf(spy);
    expect(calls.map((c) => c.method)).toEqual(['PATCH', 'GET']);
    expect(payload(result)).toMatchObject({ updated: true });
    expect(firstText(result)).toContain('"currentTime": 120');
  });

  it('refuses a bookmark position that is not a finite number', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const result = await (
      await connect()
    ).callTool({
      name: 'delete_bookmark',
      arguments: { library_item_id: 'li_1', time: Number.POSITIVE_INFINITY },
    });
    expect(result.isError).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });

  it('says so when removing the last entry deleted the playlist', async () => {
    mockFetch({ id: 'pl_1', name: 'Roadtrip', items: [] });
    const result = await (
      await connect({}, 'accept')
    ).callTool({
      name: 'remove_items_from_playlist',
      arguments: { playlist_id: 'pl_1', items: [{ library_item_id: 'li_1' }] },
    });
    expect(firstText(result)).toMatch(/deleted by Audiobookshelf/);
    expect(firstText(result)).toMatch(/cannot be restored/i);
  });

  it('sends the optional description only when it was given', async () => {
    const spy = mockFetch({ id: 'col_1', name: 'X', books: [] });
    const client = await connect();
    await client.callTool({
      name: 'create_collection',
      arguments: {
        library_id: 'lib_1',
        name: 'X',
        library_item_ids: ['li_1'],
        description: 'Because',
      },
    });
    await client.callTool({
      name: 'create_playlist',
      arguments: { library_id: 'lib_1', name: 'Y' },
    });

    const [collection, playlist] = callsOf(spy);
    expect(collection!.body).toEqual({
      libraryId: 'lib_1',
      name: 'X',
      description: 'Because',
      books: ['li_1'],
    });
    // No description passed, and an omitted item list becomes an empty one.
    expect(playlist!.body).toEqual({
      libraryId: 'lib_1',
      name: 'Y',
      items: [],
    });
  });
});

describe('list_bookmarks', () => {
  // Audiobookshelf has no bookmarks endpoint: `/api/me/bookmarks` is a 404
  // with or without an item id after it, verified against 2.29.0. Bookmarks
  // are a field on the account, so the filtering happens here — which means it
  // has to be tested here too.
  const ME = {
    id: 'u_1',
    username: 'reader',
    bookmarks: [
      { libraryItemId: 'li_1', title: 'First', time: 12 },
      { libraryItemId: 'li_2', title: 'Second', time: 34 },
      { libraryItemId: 'li_1', title: 'Third', time: 56 },
    ],
  };

  it('returns every bookmark of the account when no item is given', async () => {
    mockFetch(ME);
    const client = await connect();
    const result = payload(
      await client.callTool({ name: 'list_bookmarks', arguments: {} })
    ) as { numBookmarks: number };
    expect(result.numBookmarks).toBe(3);
  });

  it('filters by library item, without asking the server to', async () => {
    const spy = mockFetch(ME);
    const client = await connect();
    const result = payload(
      await client.callTool({
        name: 'list_bookmarks',
        arguments: { library_item_id: 'li_1' },
      })
    ) as { numBookmarks: number; bookmarks: { title: string }[] };

    expect(result.numBookmarks).toBe(2);
    expect(result.bookmarks.map((b) => b.title)).toEqual(['First', 'Third']);
    // The request that fetched the bookmarks is /api/me, and it does not
    // carry the item id — the per-item route it would otherwise use does not
    // exist upstream.
    const bookmarkCall = callsOf(spy).at(-1)!;
    expect(bookmarkCall.url).toContain('/api/me');
    expect(bookmarkCall.url).not.toContain('li_1');
  });
});

describe('library and item management tools', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('searches external book providers', async () => {
    const spy = mockFetch([{ title: 'Dune', author: 'Frank Herbert' }]);
    const result = payload(
      await (
        await connect()
      ).callTool({
        name: 'search_books',
        arguments: {
          title: 'Dune',
          author: 'Frank Herbert',
          provider: 'google',
        },
      })
    ) as { numResults: number; results: { title: string }[] };
    expect(result.numResults).toBe(1);
    expect(result.results[0]!.title).toBe('Dune');
    const url = new URL(callsOf(spy)[0]!.url);
    expect(url.pathname).toBe('/api/search/books');
    expect(url.searchParams.get('title')).toBe('Dune');
    expect(url.searchParams.get('author')).toBe('Frank Herbert');
    expect(url.searchParams.get('provider')).toBe('google');
  });

  it('triggers a library scan', async () => {
    const spy = mockFetch('OK');
    const result = await (
      await connect()
    ).callTool({
      name: 'scan_library',
      arguments: { library_id: 'lib_1', force: true },
    });
    expect(result.isError).toBeFalsy();
    const call = callsOf(spy)[0]!;
    expect(call.method).toBe('POST');
    expect(new URL(call.url).pathname).toBe('/api/libraries/lib_1/scan');
    expect(new URL(call.url).searchParams.get('force')).toBe('1');
  });

  it('scans without a force parameter unless asked to', async () => {
    const spy = mockFetch('OK');
    const result = await (
      await connect()
    ).callTool({
      name: 'scan_library',
      arguments: { library_id: 'lib_1' },
    });
    expect(payload(result)).toEqual({
      libraryId: 'lib_1',
      status: 'scan_started',
    });
    expect(new URL(callsOf(spy)[0]!.url).search).toBe('');
  });

  it('searches audible by default and caps the results', async () => {
    const spy = mockFetch(
      Array.from({ length: 25 }, (_, i) => ({ title: `Dune ${i}` }))
    );
    const result = payload(
      await (
        await connect()
      ).callTool({ name: 'search_books', arguments: { title: 'Dune' } })
    ) as { numResults: number; results: unknown[] };
    expect(result.numResults).toBe(25);
    expect(result.results).toHaveLength(10);
    const url = new URL(callsOf(spy)[0]!.url);
    expect(url.searchParams.get('provider')).toBe('audible');
    expect(url.searchParams.has('author')).toBe(false);
  });

  it('answers a search that returned no list with no results', async () => {
    mockFetch({ results: 'not a list' });
    const result = payload(
      await (
        await connect()
      ).callTool({
        name: 'search_books',
        arguments: { title: 'Dune', limit: 3 },
      })
    ) as { numResults: number; results: unknown[] };
    expect(result).toMatchObject({ numResults: 0, results: [] });
  });

  it.each([
    ['scan_library', { library_id: '../users' }],
    ['update_item_media', { library_item_id: '../li_1', title: 'T' }],
    [
      'update_item_cover',
      { library_item_id: 'li_1/..', url: 'https://example.com/c.jpg' },
    ],
    ['match_library_item', { library_item_id: '..' }],
    ['delete_library_item', { library_item_id: 'a%2fb' }],
  ] as [string, Record<string, unknown>][])(
    '%s refuses an id that is not a single path segment',
    async (name, args) => {
      const spy = mockFetch();
      const result = await (
        await connect()
      ).callTool({ name, arguments: args });
      expect(result.isError).toBe(true);
      expect(firstText(result)).toContain('invalid');
      expect(spy).not.toHaveBeenCalled();
    }
  );

  it('updates item media metadata and tags', async () => {
    const spy = mockFetch({
      updated: true,
      libraryItem: {
        id: 'li_1',
        mediaType: 'book',
        media: { metadata: { title: 'Dune' } },
      },
    });
    const result = await (
      await connect()
    ).callTool({
      name: 'update_item_media',
      arguments: {
        library_item_id: 'li_1',
        title: 'Dune',
        authors: ['Frank Herbert'],
        series: [{ name: 'Dune', sequence: '1' }],
        published_year: '1965',
        tags: ['sci-fi'],
      },
    });
    expect(result.isError).toBeFalsy();
    expect(callsOf(spy)[0]).toMatchObject({
      method: 'PATCH',
      body: {
        metadata: {
          title: 'Dune',
          authors: [{ name: 'Frank Herbert' }],
          series: [{ name: 'Dune', sequence: '1' }],
          publishedYear: '1965',
        },
        tags: ['sci-fi'],
      },
    });
  });

  it('rejects empty update_item_media calls', async () => {
    const spy = mockFetch();
    const result = await (
      await connect()
    ).callTool({
      name: 'update_item_media',
      arguments: { library_item_id: 'li_1' },
    });
    expect(result.isError).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });

  it('assigns a cover from a routable URL and keeps the server path out', async () => {
    const spy = mockFetch({
      success: true,
      cover: '/metadata/items/li_1/cover.jpg',
    });
    const result = await (
      await connect()
    ).callTool({
      name: 'update_item_cover',
      arguments: {
        library_item_id: 'li_1',
        url: 'http://192.168.1.50/covers/dune.jpg',
      },
    });
    expect(result.isError).toBeFalsy();
    expect(payload(result)).toEqual({ library_item_id: 'li_1', updated: true });
    expect(firstText(result)).not.toContain('/metadata/');
    expect(callsOf(spy)[0]).toMatchObject({
      method: 'POST',
      body: { url: 'http://192.168.1.50/covers/dune.jpg' },
    });
    expect(new URL(callsOf(spy)[0]!.url).pathname).toBe(
      '/api/items/li_1/cover'
    );
  });

  it.each([
    'http://127.0.0.1:13378/api/me',
    'http://localhost/',
    'http://localhost./',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
  ])(
    'refuses the internal cover URL %s without asking Audiobookshelf',
    async (url) => {
      const spy = mockFetch();
      const result = await (
        await connect()
      ).callTool({
        name: 'update_item_cover',
        arguments: { library_item_id: 'li_1', url },
      });
      expect(result.isError).toBe(true);
      expect(firstText(result)).toMatch(/loopback|link-local/);
      expect(spy).not.toHaveBeenCalled();
    }
  );

  it.each([
    'file:///etc/passwd',
    'ftp://example.com/cover.jpg',
    'javascript:alert(1)',
    'http://exa mple.com/cover.jpg',
    'not a url',
  ])('refuses the cover URL %s by its scheme or shape', async (url) => {
    const spy = mockFetch();
    const result = await (
      await connect()
    ).callTool({
      name: 'update_item_cover',
      arguments: { library_item_id: 'li_1', url },
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toMatch(/only http|not a valid URL/);
    expect(spy).not.toHaveBeenCalled();
  });

  it('sends the parsed cover URL, not the string a fetcher would read differently', async () => {
    const spy = mockFetch({ success: true });
    await (
      await connect()
    ).callTool({
      name: 'update_item_cover',
      arguments: {
        library_item_id: 'li_1',
        url: 'http://192.168.1.50\\@127.0.0.1/cover.jpg',
      },
    });
    const sent = (callsOf(spy)[0]!.body as { url: string }).url;
    expect(sent).toBe('http://192.168.1.50/@127.0.0.1/cover.jpg');
  });

  it('matches a library item and answers with a compact item', async () => {
    const spy = mockFetch({
      updated: true,
      libraryItem: {
        id: 'li_1',
        mediaType: 'book',
        media: {
          metadata: {
            title: 'Dune',
            authors: [{ id: 'a', name: 'Frank Herbert' }],
          },
          chapters: [{ id: 0, start: 0, end: 10, title: 'One' }],
          audioFiles: [
            { ino: '1', metadata: { path: '/audiobooks/dune.m4b' } },
          ],
        },
      },
    });
    const result = await (
      await connect()
    ).callTool({
      name: 'match_library_item',
      arguments: {
        library_item_id: 'li_1',
        provider: 'google',
        title: 'Dune',
        override_cover: true,
        override_details: false,
      },
    });
    expect(result.isError).toBeFalsy();
    expect(payload(result)).toMatchObject({
      updated: true,
      id: 'li_1',
      title: 'Dune',
      authors: ['Frank Herbert'],
    });
    expect(firstText(result)).not.toContain('audioFiles');
    expect(callsOf(spy)[0]).toMatchObject({
      method: 'POST',
      body: {
        provider: 'google',
        title: 'Dune',
        overrideCover: true,
        overrideDetails: false,
      },
    });
  });

  it('leaves both override flags out when neither is given', async () => {
    const spy = mockFetch({ updated: false, libraryItem: { id: 'li_1' } });
    await (
      await connect()
    ).callTool({
      name: 'match_library_item',
      arguments: { library_item_id: 'li_1' },
    });
    // Sending either flag replaces the server's "prefer matched metadata"
    // setting for the call, so absence has to stay absence.
    expect(callsOf(spy)[0]!.body).toEqual({ provider: 'audible' });
  });

  it('reports no match as an error rather than a changed item', async () => {
    mockFetch({ warning: 'No audible match found' });
    const result = await (
      await connect()
    ).callTool({
      name: 'match_library_item',
      arguments: { library_item_id: 'li_1' },
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain('changed nothing');
  });

  it('deletes a library item only after approval', async () => {
    const spy = mockFetch('OK');
    const declined = await (
      await connect({}, 'decline')
    ).callTool({
      name: 'delete_library_item',
      arguments: { library_item_id: 'li_1' },
    });
    expect(declined.isError).toBe(true);
    expect(spy).not.toHaveBeenCalled();

    const accepted = await (
      await connect({}, 'accept')
    ).callTool({
      name: 'delete_library_item',
      arguments: { library_item_id: 'li_1' },
    });
    expect(accepted.isError).toBeFalsy();
    expect(callsOf(spy)[0]!.method).toBe('DELETE');
    expect(new URL(callsOf(spy)[0]!.url).pathname).toBe('/api/items/li_1');
  });
});
