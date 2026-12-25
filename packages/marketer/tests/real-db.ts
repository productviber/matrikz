/**
 * A real, empty, in-memory D1 with every migration applied.
 *
 * The mock D1 in helpers.ts matches SQL by regex and cannot tell whether a
 * query is valid or filters the right rows. Use this where that matters.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy, unstable_splitSqlQuery } from 'wrangler';
import { createMockEnv, type MockEnv } from './helpers';

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

export interface RealDb {
  DB: D1Database;
  /** A mock env whose DB is the real one. KV is fresh on every call. */
  env(overrides?: Partial<MockEnv>): any;
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]>;
  run(sql: string, ...params: unknown[]): Promise<void>;
  dispose(): Promise<void>;
}

export async function createRealDb(): Promise<RealDb> {
  const proxy = await getPlatformProxy<{ DB: D1Database }>({
    configPath: path('./fixtures/d1/wrangler.toml'),
    persist: false,
  });
  const { DB } = proxy.env;

  const dir = path('../migrations/');
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.sql')).sort()) {
    const statements = unstable_splitSqlQuery(readFileSync(`${dir}${file}`, 'utf8'));
    await DB.batch(statements.map((sql) => DB.prepare(sql)));
  }

  return {
    DB,
    env: (overrides = {}) => createMockEnv({ ENVIRONMENT: 'production', ...overrides, DB: DB as any }),
    async all<T>(sql: string, ...params: unknown[]) {
      return (await DB.prepare(sql).bind(...params).all<T>()).results;
    },
    async run(sql, ...params) {
      await DB.prepare(sql).bind(...params).run();
    },
    dispose: () => proxy.dispose(),
  };
}
