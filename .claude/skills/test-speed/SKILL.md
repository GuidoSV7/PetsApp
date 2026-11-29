---
name: test-speed
description: Make a repo's test suites faster and decide which tests to run and where (affected tests while iterating, CI as the full gate, one queued full run on a shared server; Vitest isolation/pool splits, environment choice, PGlite snapshots, Postgres template databases, NestJS module reuse, Playwright server/build reuse). Use when asked to speed up tests, when a suite is slow, when an agent waits a long time on tests, or when onboarding a new project's tests on an agent VPS.
---

# Speed up a repo's tests

Recipes 1-6 were measured on our repos in October 2026. Sections 0, 7 and 8 come from measuring Tinkazo and Rumbo on the shared server in November 2026. Apply **one recipe at a time**, measure before and after, and keep test identities and outcomes identical: same cases, passed, failed and skipped. Use `test-profile` to capture fresh reports and compare candidates with `--baseline`. Counts alone cannot detect replacing one test with another. A speedup that changes results is a bug.

## 0. First: where does the time go, and who already gives the verdict?
1. Record the versions: Vitest (3 / 4 / 5 differ, see notes), Vite, Next, Playwright, PGlite.
2. Look for a verdict that already exists: `.github/workflows/` and `gh run list --limit 10 --json name,conclusion,createdAt,updatedAt`. If CI runs the full suite on every pull request, a full local run repeats it on the slowest machine. Tinkazo took **24-30 min** per issue on the VPS and **5.7-9.7 min** on GitHub Actions (6 shards on 6 machines). Then section 7 matters more than any recipe.
3. Run the suite once and record wall time and pass/fail counts. On an agent VPS run it under `heavy -- …` with an explicit `--maxWorkers` (section 7). On Vitest ≥ 4.1, `--experimental.importDurations.print` shows slow imports. On ≥ 5.0, `vitest doctor` runs the suite under alternative configs and says whether `isolate: false` is safe.
4. Get the time per file (`--reporter=json --outputFile=…`, or `test-profile`), sort it, and read Vitest's `Duration` breakdown. If a few files hold most of the time, recipes 1-2 will not help. In Tinkazo, 10 of 1,030 files took 58% and the `tests` phase was 70-95% of each run, so Vitest estimated only 33-38 s per shard from turning isolation off. Split those files (tests inside one file run in series) or cut their rounds, and ask the owner which heavy rounds must run on every pull request and which can run nightly.
5. Note the files that already fail and why, so you do not blame the change for them. A test that needs the network or `.git` fails in a `--network none` container or a `git archive` copy: that is the harness, not the code.
6. A suite under a minute needs no work (Rumbo: 23-65 s for about 440 tests). Run it whole every time.

## 1. Vitest: turn off isolation where it is safe (biggest win)
- ElayBet backend measured **172 s → 26 s** with `--no-isolate`.
- Try `vitest run --no-isolate` and diff the failures against the baseline. Files that fail only without isolation leak state (module singletons, `vi.mock`, timers). Keep those in an isolated project:
  ```ts
  test: { pool: 'forks', projects: [
    { extends: true, test: { name: 'unit', isolate: false, include: ['src/**/*.spec.ts'], exclude: ['**/*.integration.spec.ts', ...LEAKY] } },
    { extends: true, test: { name: 'isolated', isolate: true, include: ['**/*.integration.spec.ts', ...LEAKY] } },
  ] }
  ```
- On Vitest 3, check that per-project `isolate` is honoured: count the files per project. If it is not, use two config files.
- Do **not** use `threads` when the config sets `env.TZ`, because TZ does not apply inside worker threads. Stay on `forks`.

## 2. Frontend: environment per test type
- Tests that need no DOM run on `environment: 'node'` + `isolate: false`. Measured **159 s → 9 s** for 206 files.
- DOM tests run on `environment: 'jsdom'`, `pool: 'vmForks'`. Measured 406 s → about 98 s total. Some files break under vm pools (`instanceof` across realms); move those to a `forks` project.
- Name DOM-needing `.ts` tests `*.dom.test.ts`, so `include` patterns stay simple.
- Do not switch to happy-dom without benchmarking: `getByRole`-heavy suites can get much slower.

## 3. PGlite: migrate once, then load a snapshot
- create + migrate measured **2.2 s**; `loadDataDir` of a migrated dump measured **0.42 s**.
- In `globalSetup`, migrate one instance, `dumpDataDir('none')` to a file keyed by a hash of the migrations folder, and pass the path with `provide`. Workers do `PGlite.create({ loadDataDir: new Blob([readFileSync(inject('pgliteSnapshot'))]) })`.
- Do not pass it through `process.env`, which does not reach workers in every pool.
- With `isolate: false`, keep one template per worker and `clone()` it (about 0.5 s).
- Memory: about 700 MB for the first instance and about 200 MB for each extra one. Close instances in `afterAll`. Keep ≤ 3 workers. Nothing caps a session's memory since 2026-11-04 (the 6 GB cap went away with the jail), so a runaway suite takes memory from the other agents and from Paseo.

## 4. Real Postgres: template databases in code
- create + migrate measured **1.37 s**; `CREATE DATABASE … TEMPLATE … STRATEGY FILE_COPY` measured **30-80 ms**.
- In the repo's real-PG helper:
  1. Build the template once, under a `pg_advisory_lock`: `tpl_<hash of migrations>`, migrate it, then `ALTER DATABASE … WITH IS_TEMPLATE true ALLOW_CONNECTIONS false`.
  2. Clone it for each suite.
- No connection may be open to a template while it is cloned.
- On an agent VPS, `pgtest-db clone` gives the same effect from the shell without code changes. Always use the URL it prints: on VPS 2 the password is random, not `postgres`.
- Use per-test rollback when the code lets you inject the connection (2 ms vs about 100 ms for TRUNCATE). Keep TRUNCATE for multi-connection or concurrency suites.

## 5. NestJS
- Build the `TestingModule` in `beforeAll`, not `beforeEach`, when providers are stateless.
- Keep AppModule and wiring specs in the isolated project.
- With supertest, call `app.listen(0)` once and reuse the server.

## 6. Playwright E2E
- Keep one owned server and browser alive for the desktop/mobile matrix. The shared helper `browser.mjs` (VPS 1: `~/.local/lib/agent-workstation/test-tools/`; VPS 2: `~/.local/share/agent-workstation/test-tools/`) validates the listener's process group, HTTP readiness and cleanup. Never reuse an unknown listener merely because its port responds. Ports 3000/3001 are reserved; choose another free loopback port.
- Use `test-build --cwd frontend --source . --env <OTHER_BUILD_VARIABLE> --artifact .next -- heavy -- node_modules/.bin/next build` for reuse. It fingerprints sources, dependency manifests/locks, command, Node, build environment and output content. Declare all additional build inputs and variables; a commit ID and a clean/dirty flag are insufficient. Keep `.next/cache`.
- Capture the first failure with `trace: 'retain-on-failure'` in Playwright Test, or pass `{ artifactsDir: '/owned/private/path' }` to `browserMatrix`. Do not rerun a flaky case solely to recover the missing first-failure trace. Keep traces private because they can contain test data.
- Subscribe to a response before the triggering click (`waitForResponseDuring`). Scope selectors to the component and use deterministic fixtures. Fix the first failing hypothesis, run that case, then the required desktop/mobile matrix.
- `--last-failed` and focused cases speed up iteration; they do not replace required final coverage. No automatic retry should conceal a failed attempt.
- Increase browser workers only after proving isolation of accounts/data and measuring; keep the shared VPS cap of two. Clone seeded test templates rather than reseeding production or sharing a mutable database.

## 7. What to run, and where (shared agent server)
- **While iterating:** only the tests of what you touched, by path (`vitest run <files>`, `vitest related <changed files>`, `node --test <file>`), plus the typecheck. In Tinkazo a focused run took 6-30 s and types 19 s. `related` and `--changed` follow static imports only: they miss dynamic imports, files read from disk, dependency bumps and config changes. They are for the loop, never the final verdict.
- **Full verdict:** if CI runs the suite on the pull request, push and read its result (`gh pr checks <number> --watch`). Do not repeat it locally, unless the repo's own guide demands a local full run. If it does, run it once, right before the pull request, and tell the owner how many minutes per issue that rule costs.
- **A full local run, when it is needed, follows one recipe:**
  - Start it with `heavy -- <command>`, so at most two heavy jobs run at once. Never start several full suites side by side. Measured: a shard went from 491 s to 862 s when four containers ran instead of two, three suites at once had not finished after 50 min, and CPU taken by the hypervisor rose from 2% idle to 23-39% under load.
  - Set the workers explicitly: start with `--maxWorkers=3` on the 8-vCPU server and `2` on the 4-vCPU one. Vitest's default is cores − 1 **per run**.
  - No short timeout. Four runs under `timeout 480` died with exit 124 and gave no result (23 min lost). Use the last known duration plus a margin.
  - Run it where the tests have what they need: in the worktree, on the host, with network and `.git`. A `git archive` copy in a `--network none` container gave four false failures and, with one load-sensitive test, 39 min of partial re-runs.
  - Sharding pays across machines. On one machine it helps only if the shards are balanced by duration from the last JSON report: split by file count, shard 1 carried 1,076 s and shard 4 carried 197 s.
  - Remove your run folders afterwards. Each one weighed 2.4-5.3 GB in `/tmp`.
- Browser audits and E2E on fixed ports go under `exclusive <name> -- …`, not beside a full suite.

## 8. What does not make tests faster
- **A CI server on the same machine** (Jenkins and similar) changes who starts the tests, not how long they take: same cores, plus a service to patch. It helps only when its workers are other machines, which hosted CI already gives.
- **Static analysis** (SonarQube and similar) reads code without running it. It is a quality signal, not speed, and it adds a step. If the repo has no linter, add plain commands to CI first: Biome or ESLint, Knip, `cargo clippy`, `cargo deny`.
- **More tests** add runtime. Add a unit test when it replaces a slower one or covers a path that a coverage report shows is missing; measure coverage once before writing tests "for coverage".
- **Mutation testing** re-runs the suite many times. Nightly only.

## Version notes
- Vitest 3: `VITEST_MAX_FORKS`/`_THREADS`, `poolOptions`. Vitest 4+: `VITEST_MAX_WORKERS`, top-level `maxWorkers`/`isolate`/`execArgv`.
- `experimental.recordDependencies` (reliable `--changed`/`related`) needs **≥ 5.0.4**. `importDurations` needs ≥ 4.1.
- Upgrading to Vitest 5 is reported as 8-25% faster. It requires Vite ≥ 6.4 and Node ≥ 22.12, and `clearMocks` defaults to `true`. After changing SWC/tsconfig decorator options, run `vitest --clearCache`.

## Deliver
- Commit per recipe, following the repo's own rules (AGENTS.md: branch policy, build gates).
- Report: before/after time, test counts before/after (must match), and files moved to isolated projects with the reason.
- Say which verdict you relied on: a local full run (command and duration) or the CI run (its link).
