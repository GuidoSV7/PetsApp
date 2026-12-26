import { execFile } from 'node:child_process';
import {
  copyFile,
  cp,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import {
  allocateFixture,
  databaseUrl,
  readTestUrl,
  startTestRun,
} from '../testing/postgres-lifecycle.js';

const exec = promisify(execFile);

it('serializes two startup processes before journal reads and releases the session on failure', async () => {
  const url = readTestUrl();
  const root = join(import.meta.dirname, '../..');
  const dir = await mkdtemp(join(tmpdir(), 'petsapp-startup-'));
  const migrations = join(dir, 'drizzle');
  const journal = join(migrations, 'meta/_journal.json');
  try {
    // Compile the actual container entry without requiring a previous build.
    await copyFile(join(root, 'package.json'), join(dir, 'package.json'));
    await symlink(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir');
    await exec(process.execPath, [
      join(root, 'node_modules/typescript/bin/tsc'),
      '-p',
      join(root, 'tsconfig.build.json'),
      '--incremental',
      'false',
      '--outDir',
      join(dir, 'dist'),
    ]);
    await cp(join(root, 'drizzle'), migrations, { recursive: true });
    const meta = JSON.parse(await readFile(journal, 'utf8'));
    const through = (count: number) =>
      writeFile(
        journal,
        JSON.stringify({ ...meta, entries: meta.entries.slice(0, count) }),
      );
    await through(6);
    const run = await startTestRun(url, undefined, migrations);
    try {
      const fixture = await allocateFixture(url, run.context);
      try {
        const pool = fixture.client;
        const name = (
          await pool.query<{ name: string }>(
            'select current_database() as name',
          )
        ).rows[0].name;
        const start = () =>
          exec(process.execPath, ['dist/db/migrate.js'], {
            cwd: dir,
            timeout: 20000,
            env: { NODE_ENV: 'test', DATABASE_URL: databaseUrl(url, name) },
          });
        const entries = async () =>
          (
            await pool.query(
              'select * from drizzle.__drizzle_migrations order by id',
            )
          ).rows;
        const before = await entries();
        expect(before).toHaveLength(6);
        await through(7);
        // A genuine DDL error must stop boot, without recording the migration.
        await pool.query('alter table users add column token_version integer');
        await expect(start()).rejects.toMatchObject({
          code: 1,
          stdout: '',
          stderr: expect.stringMatching(/Migration failed:[\s\S]*42701/),
        });
        expect(await entries()).toEqual(before);
        await pool.query('alter table users drop column token_version');

        // Hold the first ALTER until both processes are blocked. The second must
        // wait before reading the journal, not race the first ALTER on users.
        const barrier = await pool.connect();
        try {
          await barrier.query('begin');
          await barrier.query('lock users in access share mode');
          const launches = Promise.allSettled([start(), start()]);
          try {
            await expect
              .poll(
                async () =>
                  (
                    await pool.query(
                      `select count(distinct pid)::int as waiting from pg_locks where database = (select oid from pg_database where datname = current_database()) and not granted`,
                    )
                  ).rows[0].waiting,
                { timeout: 10000 },
              )
              .toBe(2);
          } finally {
            await barrier.query('rollback');
          }
          for (const result of await launches) {
            if (result.status === 'rejected') throw result.reason;
            expect(result.value).toEqual({
              stdout: `Migrations applied from ${migrations}\n`,
              stderr: '',
            });
          }
        } finally {
          barrier.release();
        }
        const after = await entries();
        expect(after).toHaveLength(7);
        expect(after.slice(0, 6)).toEqual(before);
        expect(after[6].created_at).toBe(String(meta.entries[6].when));
        expect(
          (
            await pool.query(
              `select column_name from information_schema.columns where table_schema='public' and table_name='users' and column_name='token_version'`,
            )
          ).rows,
        ).toEqual([{ column_name: 'token_version' }]);
        await expect(start()).resolves.toEqual({
          stdout: `Migrations applied from ${migrations}\n`,
          stderr: '',
        });
        expect(await entries()).toEqual(after);
      } finally {
        await fixture.close();
      }
    } finally {
      await run.close();
    }
  } finally {
    await rm(dir, { recursive: true });
  }
});
