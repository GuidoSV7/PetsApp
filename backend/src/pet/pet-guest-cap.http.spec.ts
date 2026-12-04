import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { createValidationPipe } from '../config/validation-pipe.js';
import { DRIZZLE } from '../database/database.tokens.js';
import { createTestDb, type TestDb } from '../testing/postgres.js';
import { DrizzlePetRepository } from './infrastructure/drizzle-pet.repository.js';
import { PET_REPOSITORY } from './ports/pet-repository.port.js';
import { PetController } from './pet.controller.js';
import { PetService } from './pet.service.js';

const GUEST = '50505050-5050-4505-8505-505050505050';
const CAP = '60606060-6060-4606-8606-606060606060';
const CAP_MAX = '70707070-7070-4707-8707-707070707070';

const initial = {
  coins: 0,
  needs: { hunger: 72, fun: 80, energy: 65, hygiene: 78 },
  coat: {
    primary: '#8a8a8e',
    secondary: '#b4b4b8',
    accent: '#c9a0a8',
    pattern: 'solid',
  },
  statusKey: 'idle',
  name: 'Michi',
  renameCount: 0,
  mood: 'Feliz',
};

async function petStatesCount(testDb: TestDb): Promise<number> {
  const result = await testDb.client.query(
    'SELECT count(*)::int AS n FROM pet_states',
  );
  return result.rows[0].n;
}

/** Bounded guest persistence policy (issue #76):
 *  - GET /pet/state is read-only: fresh unknown keys are served an ephemeral
 *    default snapshot and never materialize a row; existing keys are served
 *    from their persisted row.
 *  - guest rows are only created by the first legitimate write, and that
 *    creation path is bounded by a hard global row cap (503 at the cap). */
describe('pet guest bounded persistence (HTTP)', () => {
  let app: NestExpressApplication;
  let fixture: TestDb;

  beforeAll(async () => {
    fixture = await createTestDb();
    const module = await Test.createTestingModule({
      controllers: [PetController],
      providers: [
        PetService,
        { provide: DRIZZLE, useValue: fixture.db },
        { provide: PET_REPOSITORY, useClass: DrizzlePetRepository },
      ],
    }).compile();
    app = module.createNestApplication<NestExpressApplication>();
    app.useGlobalPipes(createValidationPipe());
    await app.init();
  });

  beforeEach(async () => {
    await fixture.client.query('TRUNCATE pet_states RESTART IDENTITY CASCADE');
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      await fixture?.close();
    }
  });

  function http(
    method: 'get' | 'post',
    path: string,
    body?: object,
    guest = GUEST,
  ) {
    const req = request(app.getHttpServer())
      [method](path)
      .set('X-Pet-Guest-Key', guest);
    return body ? req.send(body) : req;
  }

  describe('read-only GET (guest ephemeral without persist)', () => {
    it('serves many fresh unknown keys without creating any pet_states row', async () => {
      const keys = Array.from(
        { length: 10 },
        (_, i) =>
          `ab${`${i}`.padStart(2, '0')}1234-1111-4111-8111-111111111111`,
      );
      const responses = await Promise.all(
        keys.flatMap((key) => [
          http('get', '/pet/state', undefined, key),
          http('get', '/pet/state', undefined, key),
        ]),
      );
      for (const response of responses) {
        expect(response.status).toBe(200);
        expect(response.body).toEqual(initial);
      }
      expect(await petStatesCount(fixture)).toBe(0);
    });

    it('serves an existing key from its persisted row', async () => {
      await fixture.client.query(
        `INSERT INTO pet_states (guest_key, coins, name, rename_count, status_key)
         VALUES ($1, 7, 'Rufo', 2, 'renamed')`,
        [GUEST],
      );
      const response = await http('get', '/pet/state');
      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        ...initial,
        coins: 7,
        name: 'Rufo',
        renameCount: 2,
        statusKey: 'renamed',
      });
      expect(await petStatesCount(fixture)).toBe(1);
    });
  });

  describe('legitimate first write creates exactly one row', () => {
    it('materializes a row on the first write and keeps it', async () => {
      expect(await petStatesCount(fixture)).toBe(0);
      const response = await http('post', '/pet/actions/pet', {});
      expect(response.status).toBe(201);
      expect(response.body).toEqual({
        ...initial,
        needs: { ...initial.needs, fun: 88 },
        statusKey: 'petted',
      });
      expect(await petStatesCount(fixture)).toBe(1);
      const reloaded = await http('get', '/pet/state');
      expect(reloaded.status).toBe(200);
      expect(reloaded.body).toEqual({
        ...initial,
        needs: { ...initial.needs, fun: 88 },
        statusKey: 'petted',
      });
    });

    it('never materializes a row for an invalid first write', async () => {
      const response = await http('post', '/pet/name', { name: '   ' });
      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        statusCode: 400,
        error: 'Bad Request',
        message: 'Invalid pet name',
      });
      expect(await petStatesCount(fixture)).toBe(0);
    });
  });

  describe('hard global cap on guest rows (PET_GUEST_STATE_MAX_ROWS)', () => {
    /** Compiles a fresh app after pinning the env cap small enough to test. */
    async function withCappedApp(
      run: (cappedHttp: typeof http) => Promise<void>,
    ): Promise<void> {
      process.env.PET_GUEST_STATE_MAX_ROWS = '1';
      try {
        const module = await Test.createTestingModule({
          controllers: [PetController],
          providers: [
            PetService,
            { provide: DRIZZLE, useValue: fixture.db },
            { provide: PET_REPOSITORY, useClass: DrizzlePetRepository },
          ],
        }).compile();
        const cappedApp = module.createNestApplication<NestExpressApplication>();
        cappedApp.useGlobalPipes(createValidationPipe());
        await cappedApp.init();
        try {
          const cappedHttp: typeof http = (method, path, body, guest) => {
            const req = request(cappedApp.getHttpServer())
              [method](path)
              .set('X-Pet-Guest-Key', guest ?? GUEST);
            return body ? req.send(body) : req;
          };
          await run(cappedHttp);
        } finally {
          await cappedApp.close();
        }
      } finally {
        delete process.env.PET_GUEST_STATE_MAX_ROWS;
      }
    }

    it('refuses a first write with 503 when the cap is reached', async () => {
      await fixture.client.query(
        'INSERT INTO pet_states (guest_key) VALUES ($1)',
        [CAP],
      );
      await withCappedApp(async (cappedHttp) => {
        const response = await cappedHttp('post', '/pet/actions/pet', {}, CAP_MAX);
        expect(response.status).toBe(503);
        expect(response.body).toMatchObject({
          statusCode: 503,
          message: 'Guest pet storage limit reached',
        });
      });
      expect(await petStatesCount(fixture)).toBe(1);
    });

    it('keeps existing keys fully usable at the cap', async () => {
      await fixture.client.query(
        'INSERT INTO pet_states (guest_key) VALUES ($1)',
        [CAP],
      );
      await withCappedApp(async (cappedHttp) => {
        const fed = await cappedHttp('post', '/pet/actions/feed', {}, CAP);
        expect(fed.status).toBe(201);
        expect(fed.body).toEqual({
          ...initial,
          needs: { ...initial.needs, hunger: 90 },
          statusKey: 'fed',
        });
        const reloaded = await cappedHttp('get', '/pet/state', undefined, CAP);
        expect(reloaded.status).toBe(200);
        expect(reloaded.body).toEqual({
          ...initial,
          needs: { ...initial.needs, hunger: 90 },
          statusKey: 'fed',
        });
      });
    });

    it('serves ephemeral GET even when the cap is reached', async () => {
      await fixture.client.query(
        'INSERT INTO pet_states (guest_key) VALUES ($1)',
        [CAP],
      );
      await withCappedApp(async (cappedHttp) => {
        const response = await cappedHttp('get', '/pet/state', undefined, CAP_MAX);
        expect(response.status).toBe(200);
        expect(response.body).toEqual(initial);
      });
      expect(await petStatesCount(fixture)).toBe(1);
    });
  });
});
