/**
 * Apply migrations/*.sql in filename order, one transaction per file, and
 * record each in schema_migrations. An advisory lock stops two instances
 * racing during a deploy.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "./pool.js";

/** Same depth from src/ and from dist/. */
export const MIGRATIONS_DIR = fileURLToPath(new URL("../../../migrations/", import.meta.url));

const LOCK_ID = 4_020_811;

export async function migrate(pool: Pool, dir: string = MIGRATIONS_DIR): Promise<string[]> {
  const files = (await fs.readdir(dir)).filter((name) => name.endsWith(".sql")).sort();
  if (!files.length) throw new Error("No migration files found");

  const client = await pool.connect();
  try {
    await client.query("select pg_advisory_lock($1)", [LOCK_ID]);
    try {
      await client.query(
        "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())",
      );
      const done = await client.query<{ name: string }>("select name from schema_migrations");
      const applied = new Set(done.rows.map((row) => row.name));
      const ran: string[] = [];
      for (const name of files) {
        if (applied.has(name)) continue;
        const sql = await fs.readFile(path.join(dir, name), "utf8");
        await client.query("begin");
        try {
          await client.query(sql);
          await client.query("insert into schema_migrations (name) values ($1)", [name]);
          await client.query("commit");
        } catch (err) {
          await client.query("rollback").catch(() => undefined);
          throw new Error(`Migration ${name} failed: ${(err as Error).message}`);
        }
        ran.push(name);
      }
      return ran;
    } finally {
      await client.query("select pg_advisory_unlock($1)", [LOCK_ID]).catch(() => undefined);
    }
  } finally {
    client.release();
  }
}
