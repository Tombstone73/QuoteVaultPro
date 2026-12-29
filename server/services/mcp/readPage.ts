import { z } from 'zod';

const paging = z.object({
  offset: z.number().int().nonnegative().safe().default(0),
  limit: z.number().int().min(1).max(25).default(25),
});

export function mcpPage(input: z.AnyZodObject, project: (data: unknown) => readonly unknown[]) {
  return {
    input: input.extend(paging.shape),
    nativeInput({ offset: _offset, limit: _limit, ...filters }: Record<string, unknown>) {
      return filters;
    },
    project(data: unknown, args: Record<string, unknown>) {
      const { offset, limit } = paging.parse(args);
      const rows = project(data);
      const items = rows.slice(offset, offset + limit);
      const end = offset + items.length;
      return { items, total: rows.length, nextOffset: end < rows.length ? end : null };
    },
  };
}
