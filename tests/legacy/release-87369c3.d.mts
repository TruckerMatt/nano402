import type { Hono, MiddlewareHandler } from "hono";

export const nano402: (config: Record<string, unknown>) => MiddlewareHandler;
export const createNano402SessionRoutes: (config: Record<string, unknown>) => Hono;
export const Nano402Ledger: new (state: DurableObjectState) => {
  fetch(request: Request): Promise<Response>;
  alarm(): Promise<void>;
};
export const createDurableObjectLedgerClient: (namespace: DurableObjectNamespace) => unknown;
