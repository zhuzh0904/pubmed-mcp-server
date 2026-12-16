/**
 * @fileoverview Tests for the swisstph_search_publications tool.
 * @module tests/mcp-server/tools/definitions/swisstph-search-publications.tool.test
 */

import type { ContentBlock } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { textBlocks } from '../../../_helpers.js';

const mockSearch = vi.fn();
vi.mock('@/services/openalex/openalex-service.js', () => ({
  getOpenAlexService: () => ({ searchInstitutionWorks: mockSearch }),
}));
vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({ institutionRorId: '03adhka07' }),
}));
// The real deadline, watched so a test can read the one the handler started.
vi.mock('@/services/call-deadline.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/call-deadline.js')>();
  return { ...actual, startCallDeadline: vi.fn(actual.startCallDeadline) };
});

const { swisstphSearchPublicationsTool: tool } = await import(
  '@/mcp-server/tools/definitions/swisstph-search-publications.tool.js'
);
const { startCallDeadline } = await import('@/services/call-deadline.js');

const FULL_WORK = {
  id: 'https://openalex.org/W1',
  display_name: 'Malaria vaccine trial in children',
  publication_year: 2025,
  doi: 'https://doi.org/10.1/x',
  cited_by_count: 3,
  ids: { openalex: 'https://openalex.org/W1', pmid: 'https://pubmed.ncbi.nlm.nih.gov/123' },
  open_access: { is_oa: true, oa_url: 'https://oa.example/x' },
};

const text = (content: unknown) =>
  textBlocks(content as ContentBlock[])
    .map((b) => b.text)
    .join('\n');

describe('swisstph_search_publications', () => {
  beforeEach(() => {
    mockSearch.mockReset();
  });

  it('rejects a one-character query and a limit of 51', () => {
    expect(() => tool.input.parse({ query: 'a' })).toThrow();
    expect(() => tool.input.parse({ query: 'malaria', limit: 51 })).toThrow();
  });

  it('rejects fromYear after toYear', async () => {
    const result = await runToolContract(tool, { query: 'malaria', fromYear: 2024, toYear: 2020 });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError },
    });
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('passes the configured ROR, sort, and limit to the service', async () => {
    mockSearch.mockResolvedValue({ works: [], totalCount: 0 });
    vi.mocked(startCallDeadline).mockClear();
    const ctx = createMockContext({ errors: tool.errors });
    const input = tool.input.parse({ query: 'malaria vaccine', sort: 'citations', limit: 5 });

    await tool.handler(input, ctx);

    const deadline = vi.mocked(startCallDeadline).mock.results.at(-1)?.value;
    expect(mockSearch).toHaveBeenCalledWith(
      { search: 'malaria vaccine', rorId: '03adhka07', sort: 'citations', perPage: 5 },
      ctx.signal,
      deadline,
    );
  });

  it('maps a full work', async () => {
    mockSearch.mockResolvedValue({ works: [FULL_WORK], totalCount: 1 });
    const ctx = createMockContext({ errors: tool.errors });

    const result = await tool.handler(tool.input.parse({ query: 'malaria' }), ctx);

    expect(result.works).toEqual([
      {
        openalexId: 'W1',
        title: 'Malaria vaccine trial in children',
        year: 2025,
        doi: '10.1/x',
        pmid: '123',
        citations: 3,
        oaUrl: 'https://oa.example/x',
      },
    ]);
  });

  it('keeps sparse works sparse', async () => {
    mockSearch.mockResolvedValue({
      works: [
        {
          id: 'https://openalex.org/W2',
          display_name: null,
          doi: null,
          open_access: { oa_url: null },
        },
      ],
      totalCount: 1,
    });

    const result = await runToolContract(tool, { query: 'malaria' });

    expect((result.structuredContent as { works: unknown[] }).works).toEqual([
      { openalexId: 'W2' },
    ]);
    const rendered = text(result.content);
    expect(rendered).toContain('W2');
    expect(rendered).not.toContain('undefined');
    expect(rendered).not.toContain('null');
  });

  it('notices an empty result instead of failing', async () => {
    mockSearch.mockResolvedValue({ works: [], totalCount: 0 });

    const result = await runToolContract(tool, { query: 'zzzz' });

    expect(result.isError).toBeFalsy();
    expect(text(result.content)).toMatch(/broader terms|year range/);
  });

  it('reports total beyond the limit', async () => {
    const works = Array.from({ length: 10 }, (_, i) => ({
      ...FULL_WORK,
      id: `https://openalex.org/W${i}`,
    }));
    mockSearch.mockResolvedValue({ works, totalCount: 80 });

    const result = await runToolContract(tool, { query: 'malaria' });

    expect((result.structuredContent as { totalCount: number }).totalCount).toBe(80);
    expect(text(result.content)).toContain('10 of 80');
  });

  it('fills the recovery hint for openalex_unreachable', async () => {
    mockSearch.mockRejectedValue(serviceUnavailable('x', { reason: 'openalex_unreachable' }));

    const result = await runToolContract(tool, { query: 'malaria' });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        data: { reason: 'openalex_unreachable', recovery: { hint: expect.any(String) } },
      },
    });
  });

  it('fills the auth recovery hint for a rejected OPENALEX_API_KEY', async () => {
    mockSearch.mockRejectedValue(
      new McpError(JsonRpcErrorCode.Unauthorized, 'x', { reason: 'openalex_auth_failed' }),
    );

    const result = await runToolContract(tool, { query: 'malaria' });

    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'openalex_auth_failed',
          recovery: { hint: expect.stringContaining('OPENALEX_API_KEY') },
        },
      },
    });
  });

  it('fills the budget recovery hint', async () => {
    mockSearch.mockRejectedValue(
      new McpError(JsonRpcErrorCode.RateLimited, 'x', { reason: 'openalex_budget_exceeded' }),
    );

    const result = await runToolContract(tool, { query: 'malaria' });

    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'openalex_budget_exceeded',
          recovery: { hint: expect.stringContaining('OPENALEX_API_KEY') },
        },
      },
    });
  });

  it('renders a DOI and an OA URL verbatim, with no backslash escapes', async () => {
    const doi = '10.1002/(SICI)1097-0258(19980430)17:8<857::AID-SIM777>3.0.CO;2-E';
    const oaUrl = 'https://repo.example/files/a_b_c[1].pdf';
    mockSearch.mockResolvedValue({
      works: [{ ...FULL_WORK, doi: `https://doi.org/${doi}`, open_access: { oa_url: oaUrl } }],
      totalCount: 1,
    });

    const rendered = text((await runToolContract(tool, { query: 'malaria' })).content);

    expect(rendered).toContain(doi);
    expect(rendered).toContain(oaUrl);
  });

  it('keeps a title that opens like a list or heading from becoming one', async () => {
    mockSearch.mockResolvedValue({
      works: [{ ...FULL_WORK, display_name: '1986. Malaria in # Basel' }],
      totalCount: 1,
    });

    const rendered = text((await runToolContract(tool, { query: 'malaria' })).content);

    expect(rendered).toContain('- 1986\\. Malaria in # Basel');
  });

  it('format() carries every structured field', async () => {
    mockSearch.mockResolvedValue({ works: [FULL_WORK], totalCount: 1 });

    const rendered = text((await runToolContract(tool, { query: 'malaria' })).content);

    for (const part of [
      'Malaria vaccine trial in children',
      '2025',
      '10.1/x',
      '123',
      '3',
      'https://oa.example/x',
      'W1',
    ]) {
      expect(rendered).toContain(part);
    }
  });
});
