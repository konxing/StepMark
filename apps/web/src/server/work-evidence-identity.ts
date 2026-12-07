/** A natural report has its own durable row ID. An explicit task can link reports of one event. */
export function naturalWorkEpisodeKey(source: { id: string; taskId: string | null }): string {
  return source.taskId ?? `work:${source.id}`;
}
