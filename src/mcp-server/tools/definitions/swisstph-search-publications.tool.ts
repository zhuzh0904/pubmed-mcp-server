/**
 * @fileoverview Institution publication search over OpenAlex: works with at least
 * one author affiliated with the configured institution (`INSTITUTION_ROR_ID`,
 * default Swiss TPH), matching a free-text topic, optionally bounded by year.
 * One OpenAlex request per call. Fields OpenAlex leaves out stay out of the
 * result; nothing is inferred from their absence.
 * @module src/mcp-server/tools/definitions/swisstph-search-publications.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import { startCallDeadline } from '@/services/call-deadline.js';
import { OPENALEX_SERVICE_ERRORS } from '@/services/error-contracts.js';
import { getOpenAlexService } from '@/services/openalex/openalex-service.js';
import type { OpenAlexSearchedWork } from '@/services/openalex/types.js';
import {
  escapeMarkdownInParagraph,
  escapeMarkdownLineStart,
  markdownAutolink,
  markdownCodeSpan,
} from './_text.js';

/** Most works one call returns. */
const MAX_LIMIT = 50;

const WorkSchema = z
  .object({
    openalexId: z.string().describe('OpenAlex work ID, e.g. W4415091769.'),
    title: z.string().optional().describe('Title. Absent when OpenAlex records none.'),
    year: z.number().optional().describe('Publication year. Absent when OpenAlex records none.'),
    doi: z.string().optional().describe('Bare DOI (10.…). Absent when OpenAlex has none.'),
    pmid: z
      .string()
      .optional()
      .describe(
        'PubMed ID. Absent when the work is not indexed in PubMed or OpenAlex lacks the link.',
      ),
    citations: z.number().optional().describe('OpenAlex cited-by count.'),
    oaUrl: z.string().optional().describe('Best open-access URL. Absent when none is known.'),
  })
  .describe('One matching work.');

type Work = z.infer<typeof WorkSchema>;

export const swisstphSearchPublicationsTool = tool('swisstph_search_publications', {
  description: `Search OpenAlex for publications with at least one author affiliated with the configured institution (default Swiss TPH, the Swiss Tropical and Public Health Institute, matched by its ROR ID). Use for questions like "what has Swiss TPH published on X". Results come in relevance order unless \`sort\` asks for most cited or newest. Returns up to ${MAX_LIMIT} works with title, year, DOI, PMID, citation count, and open-access URL where OpenAlex has them; pass PMIDs to pubmed_fetch_articles for abstracts.`,
  annotations: { readOnlyHint: true, openWorldHint: true },

  errors: [...OPENALEX_SERVICE_ERRORS] as const,

  input: z.object({
    query: z
      .string()
      .min(2)
      .describe(
        'Free-text topic, e.g. "malaria vaccine children". Searched in titles, abstracts, and full text.',
      ),
    fromYear: z
      .number()
      .int()
      .min(1900)
      .optional()
      .describe('Earliest publication year to include.'),
    toYear: z.number().int().min(1900).optional().describe('Latest publication year to include.'),
    sort: z
      .enum(['relevance', 'citations', 'newest'])
      .default('relevance')
      .describe('Order: relevance (default), citations (most cited first), or newest first.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_LIMIT)
      .default(10)
      .describe(`Most works to return (1–${MAX_LIMIT}).`),
  }),

  output: z.object({
    totalCount: z.number().describe('Works OpenAlex matched in total, before the limit.'),
    works: z.array(WorkSchema).describe('Matching works, in the requested order.'),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Says when nothing matched (try broader terms or drop the year range) or when more works matched than were returned (raise the limit or narrow the query). Absent otherwise.',
      ),
  },

  async handler(input, ctx) {
    const deadline = startCallDeadline();
    if (
      input.fromYear !== undefined &&
      input.toYear !== undefined &&
      input.fromYear > input.toYear
    ) {
      throw validationError(`fromYear (${input.fromYear}) is after toYear (${input.toYear}).`, {
        fromYear: input.fromYear,
        toYear: input.toYear,
      });
    }
    ctx.log.info('Executing swisstph_search_publications', {
      query: input.query,
      sort: input.sort,
      limit: input.limit,
    });

    const { works, totalCount } = await getOpenAlexService().searchInstitutionWorks(
      {
        search: input.query,
        rorId: getServerConfig().institutionRorId,
        ...(input.fromYear !== undefined && { fromYear: input.fromYear }),
        ...(input.toYear !== undefined && { toYear: input.toYear }),
        sort: input.sort,
        perPage: input.limit,
      },
      ctx.signal,
      deadline,
    );
    const mapped = works.map(toWork);

    if (totalCount === 0) {
      ctx.enrich.notice('No works matched; try broader terms or drop the year range.');
    } else if (totalCount > mapped.length) {
      ctx.enrich.notice(
        `Showing ${mapped.length} of ${totalCount}; raise limit (max ${MAX_LIMIT}) or narrow the query.`,
      );
    }
    return { totalCount, works: mapped };
  },

  format: (result) => {
    const lines = [`**${result.works.length} of ${result.totalCount} works**`];
    for (const w of result.works) {
      const parts = [
        w.title
          ? escapeMarkdownLineStart(escapeMarkdownInParagraph(w.title))
          : '(no title recorded)',
      ];
      if (w.year !== undefined) parts.push(String(w.year));
      if (w.doi) parts.push(`DOI ${markdownCodeSpan(w.doi)}`);
      if (w.pmid) parts.push(`PMID ${w.pmid}`);
      if (w.citations !== undefined) parts.push(`${w.citations} citations`);
      if (w.oaUrl) parts.push(`OA ${markdownAutolink(w.oaUrl)}`);
      parts.push(`OpenAlex ${markdownCodeSpan(w.openalexId)}`);
      lines.push(`- ${parts.join(' · ')}`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/** One OpenAlex record as output: URL prefixes stripped, missing fields left out. */
function toWork(work: OpenAlexSearchedWork): Work {
  const pmid = work.ids?.pmid ? /(\d+)\s*$/.exec(work.ids.pmid)?.[1] : undefined;
  const doi = work.doi?.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '');
  return {
    openalexId: work.id.replace(/^https:\/\/openalex\.org\//, ''),
    ...(work.display_name && { title: work.display_name }),
    ...(typeof work.publication_year === 'number' && { year: work.publication_year }),
    ...(doi && { doi }),
    ...(pmid && { pmid }),
    ...(typeof work.cited_by_count === 'number' && { citations: work.cited_by_count }),
    ...(work.open_access?.oa_url && { oaUrl: work.open_access.oa_url }),
  };
}
