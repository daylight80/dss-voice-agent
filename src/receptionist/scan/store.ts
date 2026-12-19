import type pg from "pg";
import type { KeptFact } from "./rules.js";

export async function saveScanFacts(db: pg.Pool | pg.PoolClient, scanId: string, clientId: string, facts: KeptFact[]): Promise<void> {
  for (const fact of facts) {
    await db.query(
      `insert into scan_facts (scan_run_id, client_id, field, value, source_url, evidence, confidence, flag)
       values ($1, $2, $3, $4::jsonb, $5, $6, $7, $8)`,
      [
        scanId,
        clientId,
        fact.field,
        JSON.stringify(fact.value),
        fact.sourceUrl,
        fact.evidence.slice(0, 300),
        fact.confidence,
        fact.flag ?? null,
      ],
    );
  }
}
