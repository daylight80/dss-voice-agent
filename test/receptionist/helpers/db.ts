/** A throwaway schema in the Postgres named by TEST_DATABASE_URL. */
import crypto from "node:crypto";
import { createPool, type Pool } from "../../../src/receptionist/db/pool.js";

const url = process.env.TEST_DATABASE_URL?.trim();

export const skip: string | false = url ? false : "TEST_DATABASE_URL is not set, so database tests are skipped";

export async function inFreshSchema(fn: (pool: Pool, schema: string) => Promise<void>): Promise<void> {
  const schema = `t_${crypto.randomBytes(6).toString("hex")}`;
  const admin = createPool(url!);
  await admin.query(`create schema ${schema}`);
  const pool = createPool(url!, { options: `-c search_path=${schema}` });
  try {
    await fn(pool, schema);
  } finally {
    await pool.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  }
}
