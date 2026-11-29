import { readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const STATIC_DIR = resolve(process.cwd(), "static");
const MIGRATION_SQL = readFileSync(resolve(process.cwd(), "migrations/0001_init.sql"), "utf8");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

class SqlitePreparedStatement {
  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
    private readonly params: unknown[] = [],
  ) {}

  bind(...values: unknown[]) {
    return new SqlitePreparedStatement(this.db, this.sql, values);
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const stmt = this.db.prepare(this.sql);
    const row = stmt.get(...(this.params as Array<string | number | null | Uint8Array>)) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    if (colName) return (row[colName] as T) ?? null;
    return { ...row } as T;
  }

  async all<T = Record<string, unknown>>() {
    const stmt = this.db.prepare(this.sql);
    const rows = stmt.all(...(this.params as Array<string | number | null | Uint8Array>)) as Array<
      Record<string, unknown>
    >;
    return {
      success: true,
      meta: {},
      results: rows.map((r) => ({ ...r }) as T),
    };
  }

  async run() {
    const stmt = this.db.prepare(this.sql);
    const info = stmt.run(...(this.params as Array<string | number | null | Uint8Array>));
    return {
      success: true,
      meta: { changes: Number(info.changes ?? 0) },
      results: [],
    };
  }

  async raw() {
    const res = await this.all();
    return res.results.map((r) => Object.values(r as Record<string, unknown>));
  }
}

export function createTestD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(MIGRATION_SQL);

  const d1 = {
    prepare(sql: string) {
      return new SqlitePreparedStatement(sqlite, sql);
    },
    async batch(statements: SqlitePreparedStatement[]) {
      const out = [];
      for (const s of statements) {
        out.push(await s.run());
      }
      return out;
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 0, duration: 0 };
    },
    async dump() {
      return new ArrayBuffer(0);
    },
  };

  return d1 as unknown as D1Database;
}

export function createTestAssets(): Fetcher {
  return {
    async fetch(input: RequestInfo | URL) {
      const req = input instanceof Request ? input : new Request(input);
      const url = new URL(req.url);
      let rel = url.pathname.replace(/^\/+/, "");
      if (!rel) rel = "index.html";
      const filePath = resolve(STATIC_DIR, rel);
      if (!filePath.startsWith(STATIC_DIR + "/") && filePath !== STATIC_DIR) {
        return new Response("Not found", { status: 404 });
      }
      try {
        const body = readFileSync(filePath);
        const ct = MIME[extname(filePath).toLowerCase()] ?? "application/octet-stream";
        return new Response(body, {
          status: 200,
          headers: { "content-type": ct },
        });
      } catch {
        return new Response("Not found", { status: 404 });
      }
    },
  } as unknown as Fetcher;
}

export function createTestEnv(overrides: { ADMIN_TOKEN?: string; DB?: D1Database } = {}) {
  const DB = overrides.DB ?? createTestD1();
  const ASSETS = createTestAssets();
  const waitUntilPromises: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      waitUntilPromises.push(Promise.resolve(p));
    },
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;

  const env = {
    DB,
    ASSETS,
    ADMIN_TOKEN: overrides.ADMIN_TOKEN ?? "test-admin-secret-token",
  } as unknown as Env & { ADMIN_TOKEN?: string };

  return {
    env,
    ctx,
    async flushWaitUntil() {
      await Promise.allSettled(waitUntilPromises);
      waitUntilPromises.length = 0;
    },
  };
}
