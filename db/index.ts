type D1RunResult = { meta: { changes?: number | null } };
type D1Statement = {
  bind(...values: Array<string | number | null>): D1Statement;
  run(): Promise<D1RunResult>;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<{ results: T[] }>;
};
type D1Binding = { prepare(sql: string): D1Statement };

export function getD1(): D1Binding {
  const runtime = globalThis as typeof globalThis & { __WORKTRACKER_DB__?: D1Binding };
  if (!runtime.__WORKTRACKER_DB__) {
    throw new Error("Cloudflare D1 binding `DB` is unavailable.");
  }
  return runtime.__WORKTRACKER_DB__;
}
