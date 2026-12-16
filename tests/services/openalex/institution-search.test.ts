/**
 * @fileoverview Tests for the OpenAlex institution-affiliation search behind
 * swisstph_search_publications: the request `searchWorks` builds, how its body is
 * parsed, and `searchInstitutionWorks`' retry, deadline, and budget behavior.
 * @module tests/services/openalex/institution-search.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockFetchWithTimeout = vi.fn();

vi.mock('@cyanheads/mcp-ts-core/utils', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@cyanheads/mcp-ts-core/utils');
  return { ...actual, fetchWithTimeout: mockFetchWithTimeout };
});

const { OpenAlexApiClient } = await import('@/services/openalex/api-client.js');
const { OpenAlexService } = await import('@/services/openalex/openalex-service.js');

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** What `fetchWithTimeout` throws on a non-2xx: a status-mapped `McpError`. */
function httpErrorRejection(status: number, code: JsonRpcErrorCode, body = '') {
  return new McpError(code, `Fetch failed for <upstream>. Status: ${status}`, {
    status,
    statusText: '',
    body,
    statusCode: status,
    responseBody: body,
    errorSource: 'FetchHttpError',
  });
}

const SEARCH = {
  search: 'malaria vaccine',
  rorId: '03adhka07',
  sort: 'relevance',
  perPage: 10,
} as const;

const EMPTY_PAGE = { meta: { count: 0 }, results: [] };

/** The query string of the URL the latest request was sent to. */
const sentParams = () => new URL(String(mockFetchWithTimeout.mock.calls.at(-1)?.[0])).searchParams;

describe('OpenAlexApiClient.searchWorks', () => {
  // Braced: a returned value would run as an after-each teardown and call the mock.
  beforeEach(() => {
    mockFetchWithTimeout.mockReset();
  });

  it('filters by institution ROR and year range, selecting only the fields it reads', async () => {
    mockFetchWithTimeout.mockResolvedValue(jsonResponse(EMPTY_PAGE));
    await new OpenAlexApiClient({ timeoutMs: 20000 }).searchWorks({
      ...SEARCH,
      fromYear: 2020,
      toYear: 2024,
    });

    const params = sentParams();
    expect(params.get('filter')).toBe(
      'authorships.institutions.ror:03adhka07,from_publication_date:2020-01-01,to_publication_date:2024-12-31',
    );
    expect(params.get('select')).toBe(
      'id,doi,display_name,publication_year,cited_by_count,ids,open_access',
    );
    expect(params.get('per_page')).toBe('10');
  });

  it('sends no sort for relevance; maps citations and newest', async () => {
    mockFetchWithTimeout.mockImplementation(() => Promise.resolve(jsonResponse(EMPTY_PAGE)));
    const client = new OpenAlexApiClient({ timeoutMs: 20000 });

    await client.searchWorks(SEARCH);
    expect(sentParams().has('sort')).toBe(false);
    await client.searchWorks({ ...SEARCH, sort: 'citations' });
    expect(sentParams().get('sort')).toBe('cited_by_count:desc');
    await client.searchWorks({ ...SEARCH, sort: 'newest' });
    expect(sentParams().get('sort')).toBe('publication_date:desc');
  });

  it('keeps the query out of the filter param', async () => {
    mockFetchWithTimeout.mockResolvedValue(jsonResponse(EMPTY_PAGE));
    await new OpenAlexApiClient({ timeoutMs: 20000 }).searchWorks({
      ...SEARCH,
      search: 'malaria, vaccine:ror|x',
    });

    const params = sentParams();
    expect(params.get('search')).toBe('malaria, vaccine:ror|x');
    expect(params.get('filter')).toBe('authorships.institutions.ror:03adhka07');
  });

  it('sends the configured API key', async () => {
    mockFetchWithTimeout.mockResolvedValue(jsonResponse(EMPTY_PAGE));
    await new OpenAlexApiClient({ timeoutMs: 20000, apiKey: 'k-123' }).searchWorks(SEARCH);
    expect(sentParams().get('api_key')).toBe('k-123');
  });

  it('returns the works and meta.count, keeping null fields absent', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({
        meta: { count: 80 },
        results: [
          {
            id: 'https://openalex.org/W1',
            display_name: 'T',
            publication_year: 2025,
            cited_by_count: 3,
            doi: 'https://doi.org/10.1/x',
            ids: { pmid: 'https://pubmed.ncbi.nlm.nih.gov/123' },
            open_access: { is_oa: true, oa_url: 'https://oa.example/x' },
          },
          { id: 'https://openalex.org/W2', display_name: null, doi: null, open_access: null },
        ],
      }),
    );

    const { works, totalCount } = await new OpenAlexApiClient({ timeoutMs: 20000 }).searchWorks(
      SEARCH,
    );

    expect(totalCount).toBe(80);
    expect(works[0]).toMatchObject({
      id: 'https://openalex.org/W1',
      display_name: 'T',
      publication_year: 2025,
      cited_by_count: 3,
      doi: 'https://doi.org/10.1/x',
      ids: { pmid: 'https://pubmed.ncbi.nlm.nih.gov/123' },
      open_access: { oa_url: 'https://oa.example/x' },
    });
    expect(works[1]?.display_name).toBeUndefined();
    expect(works[1]?.doi).toBeUndefined();
    expect(works[1]?.open_access).toBeUndefined();
  });

  it('falls back to the row count when OpenAlex omits meta', async () => {
    mockFetchWithTimeout.mockResolvedValue(
      jsonResponse({
        results: [{ id: 'https://openalex.org/W1' }, { id: 'https://openalex.org/W2' }],
      }),
    );
    const { totalCount } = await new OpenAlexApiClient({ timeoutMs: 20000 }).searchWorks(SEARCH);
    expect(totalCount).toBe(2);
  });

  it('fails as openalex_invalid_response on a row without an id', async () => {
    mockFetchWithTimeout.mockResolvedValue(jsonResponse({ meta: { count: 1 }, results: [{}] }));
    const err = await new OpenAlexApiClient({ timeoutMs: 20000 })
      .searchWorks(SEARCH)
      .catch((e: unknown) => e);
    expect((err as McpError).data?.reason).toBe('openalex_invalid_response');
  });
});

describe('OpenAlexService.searchInstitutionWorks', () => {
  beforeEach(() => {
    mockFetchWithTimeout.mockReset();
  });

  const retryingService = () =>
    new OpenAlexService(new OpenAlexApiClient({ timeoutMs: 20000 }), 3, 45_000);

  it('retries a transient failure, then returns the page', async () => {
    mockFetchWithTimeout
      .mockImplementationOnce(() =>
        Promise.reject(httpErrorRejection(503, JsonRpcErrorCode.ServiceUnavailable, 'down')),
      )
      .mockImplementationOnce(() =>
        Promise.resolve(
          jsonResponse({ meta: { count: 1 }, results: [{ id: 'https://openalex.org/W1' }] }),
        ),
      );

    const result = await retryingService().searchInstitutionWorks(SEARCH);

    expect(result.totalCount).toBe(1);
    expect(result.works.map((w) => w.id)).toEqual(['https://openalex.org/W1']);
    expect(mockFetchWithTimeout).toHaveBeenCalledTimes(2);
  });

  it('fails fast as openalex_budget_exceeded on a spent daily budget', async () => {
    mockFetchWithTimeout.mockImplementation(() =>
      Promise.reject(
        httpErrorRejection(
          429,
          JsonRpcErrorCode.RateLimited,
          JSON.stringify({ error: 'Rate limit exceeded', reason: 'daily_budget' }),
        ),
      ),
    );

    const err = await retryingService()
      .searchInstitutionWorks(SEARCH)
      .catch((e: unknown) => e);

    expect((err as McpError).data?.reason).toBe('openalex_budget_exceeded');
    expect(mockFetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it('fails as openalex_deadline_exceeded on a spent deadline, sending nothing', async () => {
    const err = await retryingService()
      .searchInstitutionWorks(SEARCH, undefined, { expiresAt: Date.now() - 1, totalMs: 1000 })
      .catch((e: unknown) => e);

    expect((err as McpError).data?.reason).toBe('openalex_deadline_exceeded');
    expect(mockFetchWithTimeout).not.toHaveBeenCalled();
  });
});
