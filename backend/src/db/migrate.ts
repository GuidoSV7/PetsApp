import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { resolveMigrationConfig } from './migrate-config.js';

/**
 * Applies the pending SQL migrations from `drizzle/` to `DATABASE_URL`.
 * Runs before the API starts (container CMD, `npm run db:migrate:prod`).
 * Exits 1 on any failure so the app never boots on a stale schema.
 */
async function main(): Promise<void> {
  const { url, ssl, migrationsFolder } = resolveMigrationConfig(
    process.env,
    import.meta.dirname,
  );
  const client = new pg.Client({
    connectionString: url,
    ssl,
    connectionTimeoutMillis: 10_000,
  });
  try {
    await client.connect();
    // Serialize the entire migrator, including the journal read before its
    // transaction. This dedicated session releases the lock on disconnect,
    // even if migration fails. All startup processes must use the same key.
    await client.query(
      "SELECT pg_advisory_lock(hashtextextended('petsapp:drizzle:migrate', 0))",
    );
    await migrate(drizzle(client), { migrationsFolder });
    console.log(`Migrations applied from ${migrationsFolder}`);
  } finally {
    await client.end();
  }
}

try {
  await main();
} catch (error) {
  console.error('Migration failed:', error);
  process.exit(1);
}
