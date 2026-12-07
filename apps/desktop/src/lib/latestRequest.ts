/**
 * Monotonic request guard for async UI reads.
 *
 * Ensures a slow response for an earlier request — or for a Thread/selection
 * that the user already left — is discarded instead of overwriting newer state.
 * Pure TypeScript so `node --test` covers the scope/order logic directly.
 */
export interface LatestRequestGuard<TScope> {
  /** Starts a new request under `scope` and returns its liveness predicate. */
  begin(scope: TScope): () => boolean;
  /** Invalidates every in-flight request (e.g. on Thread switch or Back). */
  invalidate(): void;
}

export function createLatestRequestGuard<TScope>(
  currentScope: () => TScope,
): LatestRequestGuard<TScope> {
  let latestId = 0;
  return {
    begin(scope: TScope): () => boolean {
      latestId += 1;
      const requestId = latestId;
      return () => latestId === requestId && currentScope() === scope;
    },
    invalidate(): void {
      latestId += 1;
    },
  };
}
