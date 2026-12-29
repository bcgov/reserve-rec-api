'use strict';

const opensearch = require('/opt/opensearch');
const { handler } = require('../../src/handlers/search/POST/admin');

const hit = (id, source, score = 1) => ({ _id: id, _score: score, _source: source });
const respondWith = (hits) => jest.spyOn(opensearch.client, 'search').mockResolvedValue({ body: { hits: { total: { value: hits.length }, hits } } });
const post = (body) => ({ httpMethod: 'POST', body: JSON.stringify(body), headers: {} });
// The search itself is always the last request; a text search looks up matching parks first.
const sentRequest = () => opensearch.client.search.mock.calls.at(-1)[0];
const sentBody = () => sentRequest().body;

const visible = hit('a', { displayName: 'Golden Ears', adminNotes: 'secret', isVisible: true }, 5);
const hidden = hit('b', { displayName: 'Draft Park', isVisible: false }, 4);
const noFlag = hit('c', { displayName: 'Garibaldi' }, 3);

describe('POST /search (public)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('answers CORS preflight', async () => {
    const res = await handler({ httpMethod: 'OPTIONS' }, {});
    expect(res.statusCode).toBe(200);
  });

  it('drops hidden documents and strips adminNotes from search hits', async () => {
    respondWith([visible, hidden, noFlag]);
    const res = await handler(post({ text: 'park' }), {});
    const data = JSON.parse(res.body).data;
    expect(res.statusCode).toBe(200);
    expect(data.hits.map((h) => h._id)).toEqual(['a', 'c']);
    expect(data.hits[0]._source).toEqual({ displayName: 'Golden Ears', isVisible: true });
  });

  it('uses a query_string match by default and a fuzzy match when asked', async () => {
    respondWith([]);
    await handler(post({ text: 'golden' }), {});
    expect(JSON.stringify(sentBody().query)).toContain('"query_string"');
    expect(JSON.stringify(sentBody().query)).not.toContain('"fuzziness"');

    jest.restoreAllMocks();
    respondWith([]);
    await handler(post({ text: 'goldn', fuzzy: true, fuzziness: 2 }), {});
    const q = JSON.stringify(sentBody().query);
    expect(q).toContain('"searchTerms"');
    expect(q).toContain('"fuzziness":2');
    expect(q).not.toContain('"query_string"');
  });

  it('turns keyable body fields into term filters and ignores control fields', async () => {
    respondWith([]);
    await handler(post({ schema: 'collection', size: 5, sortOrder: 'desc' }), {});
    const q = JSON.stringify(sentBody().query);
    expect(q).toContain('"schema"');
    expect(q).toContain('collection');
    expect(q).not.toContain('sortOrder');
    expect(opensearch.client.search.mock.calls[0][0].size).toBe(5);
  });

  it('returns sanitized suggestions with display text and score', async () => {
    respondWith([visible, hidden]);
    const res = await handler(post({ suggest: true, text: 'gold' }), {});
    expect(JSON.parse(res.body).data).toEqual([
      { text: 'Golden Ears', score: 5, _source: { displayName: 'Golden Ears', isVisible: true } },
    ]);
  });

  it('builds one prefix and one fuzzy clause per word with descending boosts', async () => {
    respondWith([]);
    await handler(post({ suggest: true, text: 'golden ears park lake', suggestField: 'name.suggest', filters: { schema: 'collection' } }), {});
    const { bool } = sentBody().query;
    const prefixBoosts = bool.should.filter((c) => c.match_phrase_prefix).map((c) => c.match_phrase_prefix.name.boost);
    const fuzzyBoosts = bool.should.filter((c) => c.match).map((c) => c.match.name.boost);
    expect(prefixBoosts).toEqual([3, 2, 1.5, 1]);
    expect(fuzzyBoosts).toEqual([1.5, 1, 0.75, 0.5]);
    expect(bool.minimum_should_match).toBe(1);
    expect(JSON.stringify(bool)).toContain('collection');
  });

  it('a single-word suggestion gets a boosted prefix and a fuzzy clause on searchTerms', async () => {
    respondWith([]);
    await handler(post({ suggest: true, text: 'gold', suggestSize: 3 }), {});
    const { bool } = sentBody().query;
    expect(bool.should).toEqual([
      { match_phrase_prefix: { searchTerms: { query: 'gold', max_expansions: 50, boost: 3 } } },
      { match: { searchTerms: { query: 'gold', fuzziness: 'AUTO', prefix_length: 1, max_expansions: 50, boost: 1 } } },
    ]);
    expect(opensearch.client.search.mock.calls[0][0].size).toBe(3);
  });

  describe('when the text names a park', () => {
    const park = (id, source = {}) => hit(`collection#${id}`, { collectionId: id, ...source });
    const respondWithParks = (parks) => jest.spyOn(opensearch.client, 'search')
      .mockResolvedValueOnce({ body: { hits: { hits: parks } } })
      .mockResolvedValue({ body: { hits: { total: { value: 0 }, hits: [] } } });

    it('also asks for everything in that park, without a 10 result cut-off', async () => {
      respondWithParks([park('bcparks_15')]);
      await handler(post({ text: 'Mount Seymour' }), {});
      const { bool } = sentBody().query;
      expect(bool.should).toEqual([
        { bool: { must: [{ query_string: { query: 'Mount Seymour' } }] } },
        { terms: { collectionId: ['bcparks_15'], boost: 10 } },
      ]);
      expect(bool.must).toBeUndefined();
      expect(bool.minimum_should_match).toBe(1);
      expect(sentRequest().size).toBe(100);
    });

    it('looks up parks only, and needs every word to match the name', async () => {
      respondWithParks([]);
      await handler(post({ text: 'Mount Seymour' }), {});
      const lookup = opensearch.client.search.mock.calls[0][0];
      expect(lookup.body.query.bool).toEqual({
        must: [{ match: { displayName: { query: 'Mount Seymour', operator: 'and' } } }],
        filter: [{ term: { schema: 'collection' } }],
      });
      // isVisible has to be fetched for hidden parks to be skipped
      expect(lookup._source).toEqual(['collectionId', 'isVisible']);
    });

    it('keeps the filters and the requested size', async () => {
      respondWithParks([park('bcparks_15')]);
      await handler(post({ text: 'Mount Seymour', schema: 'facility', size: 5 }), {});
      expect(sentBody().query.bool.filter).toEqual([{ terms: { schema: ['facility'] } }]);
      expect(sentRequest().size).toBe(5);
    });

    it('does not expand a hidden park', async () => {
      respondWithParks([park('bcparks_99', { isVisible: false })]);
      await handler(post({ text: 'Draft Park' }), {});
      expect(sentBody().query.bool.should).toBeUndefined();
      expect(sentRequest().size).toBe(10);
    });

    it('expands up to 5 parks', async () => {
      respondWithParks([1, 2, 3, 4, 5].map((n) => park(`bcparks_${n}`)));
      await handler(post({ text: 'Garibaldi' }), {});
      expect(sentBody().query.bool.should[1].terms.collectionId).toHaveLength(5);
    });

    it('does not expand a common word that matches many parks', async () => {
      respondWithParks([1, 2, 3, 4, 5, 6].map((n) => park(`bcparks_${n}`)));
      await handler(post({ text: 'park' }), {});
      expect(sentBody().query.bool.should).toBeUndefined();
      expect(sentBody().query.bool.must).toEqual([{ query_string: { query: 'park' } }]);
      expect(sentRequest().size).toBe(10);
    });

    it('still searches when the park lookup fails', async () => {
      jest.spyOn(opensearch.client, 'search')
        .mockRejectedValueOnce(new Error('lookup down'))
        .mockResolvedValue({ body: { hits: { total: { value: 1 }, hits: [visible] } } });
      const res = await handler(post({ text: 'Golden Ears' }), {});
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).data.hits).toHaveLength(1);
      expect(sentBody().query.bool.should).toBeUndefined();
      expect(sentRequest().size).toBe(10);
    });

    it('skips the park lookup when there is no text', async () => {
      respondWithParks([]);
      await handler(post({ schema: 'facility' }), {});
      expect(opensearch.client.search).toHaveBeenCalledTimes(1);
    });
  });

  it('returns 400 when OpenSearch fails', async () => {
    jest.spyOn(opensearch.client, 'search').mockRejectedValue(new Error('cluster down'));
    const res = await handler(post({ text: 'x' }), {});
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).data).toEqual([]);
  });
});
