import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { publicDbError } from "./pool.js";

const LOCK_KEY = 714202614;

export function defaultMigrationsDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../migrations");
}

/**
 * Apply migrations/*.sql in filename order. Each file runs in its own
 * transaction and is recorded in schema_migrations. An advisory lock stops
 * two instances applying the same file. A failed file is rolled back; earlier
 * files stay applied.
 */
export async function migrate(pool: pg.Pool, directory = defaultMigrationsDir()): Promise<string[]> {
  const files = (await fs.readdir(directory))
    .filter((name) => name.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));

  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query("select pg_advisory_lock($1)", [LOCK_KEY]);
    await client.query(`
      create table if not exists schema_migrations (
        name text primary key,
        applied_at timestamptz not null default now()
      )
    `);

    for (const name of files) {
      const existing = await client.query("select 1 from schema_migrations where name = $1", [name]);
      if ((existing.rowCount ?? 0) > 0) continue;

      const sql = await fs.readFile(path.join(directory, name), "utf8");
      await client.query("begin");
      try {
        await client.query(sql);
        await client.query("insert into schema_migrations (name) values ($1)", [name]);
        await enableRls(client);
        await client.query("commit");
        applied.push(name);
      } catch (err) {
        try {
          await client.query("rollback");
        } catch {
          // Already rolled back.
        }
        throw err;
      }
    }
    return applied;
  } finally {
    try {
      await client.query("select pg_advisory_unlock($1)", [LOCK_KEY]);
    } catch {
      // The session ending releases the lock.
    }
    client.release();
  }
}

/**
 * Run migrations before the process accepts traffic. On failure, exit
 * non-zero so Render keeps the previous deploy.
 */
export async function runStartupMigrations(
  pool: pg.Pool,
  options?: { directory?: string; exit?: (code: number) => void },
): Promise<boolean> {
  try {
    await migrate(pool, options?.directory);
    return true;
  } catch (err) {
    console.error("[migrate] failed", publicDbError(err));
    (options?.exit ?? process.exit)(1);
    return false;
  }
}

async function enableRls(client: pg.PoolClient): Promise<void> {
  await client.query(`
    do $$
    declare
      table_name text;
      schema_name text := current_schema();
    begin
      for table_name in
        select tablename from pg_tables where schemaname = schema_name
      loop
        execute format('alter table %I.%I enable row level security', schema_name, table_name);
        execute format('revoke all on table %I.%I from public', schema_name, table_name);
      end loop;
      if exists (select 1 from pg_roles where rolname = 'anon') then
        execute format('revoke all on all tables in schema %I from anon', schema_name);
      end if;
      if exists (select 1 from pg_roles where rolname = 'authenticated') then
        execute format('revoke all on all tables in schema %I from authenticated', schema_name);
      end if;
    end $$;
  `);
}
