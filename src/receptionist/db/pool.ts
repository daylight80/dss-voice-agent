import pg from "pg";

const LOCAL_HOSTS = new Set(["", "localhost", "127.0.0.1", "::1"]);

export type Sql = pg.Pool | pg.PoolClient;

/**
 * TLS for any host that is not local, always verified. Supabase signs with its
 * own authority, so production adds that certificate with NODE_EXTRA_CA_CERTS
 * (see docs/runbook.md, Supabase). A local test database, or a
 * Unix socket, does not use TLS.
 *
 * Session mode is the supported pooler. node-postgres sends parameters with
 * the extended query protocol, which Supabase's transaction-mode pooler
 * rejects. Set DATABASE_URL to the session-mode pooler (port 5432).
 */
export function databaseSsl(connectionString: string): false | { rejectUnauthorized: true } {
  const override = process.env.DATABASE_SSL?.trim().toLowerCase() ?? "";
  if (override === "disable") return false;
  if (override === "require") return { rejectUnauthorized: true };
  const host = connectionHost(connectionString);
  if (LOCAL_HOSTS.has(host.name) || host.socket) return false;
  return { rejectUnauthorized: true };
}

export function assertPoolerMode(): void {
  const mode = process.env.DATABASE_POOLER_MODE?.trim().toLowerCase() || "session";
  if (mode === "session") return;
  if (mode === "transaction") {
    throw new Error(
      "DATABASE_POOLER_MODE=transaction is not supported: pg uses prepared statements. Use the Supabase session-mode pooler (port 5432).",
    );
  }
  throw new Error("DATABASE_POOLER_MODE must be session");
}

export function createPool(
  connectionString: string,
  overrides?: { searchPath?: string; max?: number },
): pg.Pool {
  assertPoolerMode();
  const ssl = databaseSsl(connectionString);
  const searchPath = overrides?.searchPath;
  if (searchPath && !/^[a-z_][a-z0-9_]*$/.test(searchPath)) {
    throw new Error("Invalid database search path");
  }
  return new pg.Pool({
    connectionString: ssl ? withoutSslMode(connectionString) : connectionString,
    ssl,
    max: overrides?.max ?? poolMax(),
    application_name: "dss-voice-agent",
    connectionTimeoutMillis: 10_000,
    ...(searchPath ? { options: `-c search_path=${searchPath},public` } : {}),
  });
}

export async function withTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const result = await fn(client);
    await client.query("commit");
    return result;
  } catch (err) {
    try {
      await client.query("rollback");
    } catch {
      // The connection may already be aborted.
    }
    throw err;
  } finally {
    client.release();
  }
}

/** Strip connection strings from a database error before it is logged. */
export function publicDbError(err: unknown): string {
  const message = err instanceof Error ? err.message : "database error";
  return message.replace(/postgres(?:ql)?:\/\/\S+/gi, "[redacted-url]").slice(0, 500);
}

function poolMax(): number {
  const raw = process.env.DATABASE_POOL_MAX?.trim() ?? "";
  if (!raw) return 5;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 5;
  return Math.max(1, Math.min(20, Math.floor(parsed)));
}

function connectionHost(connectionString: string): { name: string; socket: boolean } {
  const socket = /[?&]host=(\/[^&\s]*)/.exec(connectionString);
  if (socket) return { name: "", socket: true };
  try {
    const url = new URL(connectionString);
    return { name: url.hostname, socket: false };
  } catch {
    if (/@\//.test(connectionString)) return { name: "localhost", socket: true };
    return { name: "unknown", socket: false };
  }
}

function withoutSslMode(connectionString: string): string {
  try {
    const url = new URL(connectionString);
    url.searchParams.delete("sslmode");
    return url.toString();
  } catch {
    return connectionString;
  }
}
