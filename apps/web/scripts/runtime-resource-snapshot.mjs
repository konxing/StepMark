import {getHeapStatistics} from "node:v8";

/** Numeric process diagnostics only. No heap dump, request contents or environment. */
export function runtimeResourceSnapshot() {
  const {rss, heapTotal, heapUsed, external, arrayBuffers} = process.memoryUsage();
  const heap = getHeapStatistics();
  const activeResources = Object.create(null);
  for (const type of process.getActiveResourcesInfo()) {
    activeResources[type] = (activeResources[type] ?? 0) + 1;
  }
  return {
    rss, heapTotal, heapUsed, external, arrayBuffers,
    v8: {
      heapSizeLimit: heap.heap_size_limit,
      usedHeapSize: heap.used_heap_size,
      nativeContexts: heap.number_of_native_contexts,
      detachedContexts: heap.number_of_detached_contexts
    },
    activeResources
  };
}
