/**
 * UAS — `uas knowledge` command (IN-011).
 *
 * Operate on the knowledge base (RAG). Subcommands:
 *   uas knowledge search <query>
 *   uas knowledge ingest [dir]
 *   uas knowledge list
 */
import { resolve } from 'node:path';
import { runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';
import { FileSource } from '../../../intelligence/knowledge/index.js';

export const knowledgeCommand: Command = {
  name: 'knowledge',
  description: 'knowledge base (search/ingest/list)',
  usage: 'uas knowledge <search <query> | ingest [dir] | list>',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [sub, ...rest] = args.positionals;
    const { runtime, close } = runtimeFor(ctx);
    try {
      switch (sub) {
        case 'search': {
          const query = rest.join(' ').trim();
          if (query === '') {
            ctx.err('Usage: uas knowledge search <query>');
            return 2;
          }
          const topK = args.flags.get('topK');
          const results = runtime.knowledge.search(query, {
            ...(typeof topK === 'string' && Number.isInteger(Number(topK)) && Number(topK) > 0
              ? { topK: Number(topK) }
              : {}),
          });
          if (results.length === 0) ctx.out('No matches.');
          for (const r of results) {
            ctx.out(`${r.chunk.id}  [${r.score.toFixed(4)}]  ${r.chunk.title}`);
            const excerpt = r.chunk.text.length > 120 ? r.chunk.text.slice(0, 117) + '...' : r.chunk.text;
            ctx.out(`  ${excerpt.replace(/\n/g, ' ')}`);
          }
          return 0;
        }
        case 'ingest': {
          const dir = rest[0] ?? '.';
          const absDir = resolve(ctx.cwd, dir);
          const source = new FileSource({ dir: absDir });
          runtime.knowledge.addSource(source);
          const count = await runtime.knowledge.ingest(source.id);
          ctx.out(`Ingested ${count} chunks from ${source.name} (${absDir})`);
          return 0;
        }
        case 'list': {
          const sources = runtime.knowledge.listSources();
          if (sources.length === 0) ctx.out('No sources ingested.');
          for (const s of sources) {
            ctx.out(`${s.id}  ${s.chunkCount} chunks  ${s.ingestedAt}`);
          }
          return 0;
        }
        default:
          ctx.err('Usage: uas knowledge <search <query> | ingest [dir] | list>');
          return 2;
      }
    } finally {
      if (close) runtime.close();
    }
  },
};
