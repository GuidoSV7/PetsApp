import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '../../testing/postgres.js';
import type { Submission } from '../ports/landing-repository.port.js';
import { DrizzleLandingRepository } from './drizzle-landing.repository.js';

const submission: Submission = {
  audience: 'business',
  name: 'Lucía',
  email: 'lucia@example.org',
  category: 'Veterinaria',
  message: 'Quiero organizar los turnos de los sábados.',
  consent: true,
};
const query = { limit: 20, offset: 0 };

describe('DrizzleLandingRepository (isolated PostgreSQL)', () => {
  let db: TestDb;
  let repository: DrizzleLandingRepository;

  beforeAll(async () => {
    db = await createTestDb();
    repository = new DrizzleLandingRepository(db.db);
  });
  afterAll(async () => db?.close());

  it('stores consent and both audiences, pages newest first and filters the full count', async () => {
    await repository.create(submission);
    await repository.create({
      ...submission,
      audience: 'owner',
      category: 'Perros',
    });
    await db.client.query(
      "UPDATE landing_responses SET created_at = '2026-01-01' WHERE audience = 'business'",
    );
    expect(
      (await db.client.query('SELECT consent FROM landing_responses')).rows,
    ).toEqual([{ consent: true }, { consent: true }]);
    const first = await repository.list({ ...query, limit: 1 });
    expect(first.total).toBe(2);
    expect(first.items).toHaveLength(1);
    const [owner] = first.items;
    expect(owner).toMatchObject({
      audience: 'owner',
      category: 'Perros',
      status: 'new',
      id: expect.any(String),
      createdAt: expect.any(Date),
    });
    expect(owner).not.toHaveProperty('consent');
    const second = await repository.list({ limit: 1, offset: 1 });
    expect(second.items[0]).toMatchObject({
      audience: 'business',
      status: 'new',
    });
    expect(await repository.list({ ...query, offset: 2 })).toEqual({
      items: [],
      total: 2,
    });
    expect(await repository.setStatus(owner.id, 'reviewed')).toBe(true);
    expect(
      await repository.list({
        ...query,
        status: 'reviewed',
        audience: 'owner',
      }),
    ).toEqual({
      items: [{ ...owner, status: 'reviewed' }],
      total: 1,
    });
    expect(
      await repository.list({ ...query, status: 'new', audience: 'owner' }),
    ).toEqual({
      items: [],
      total: 0,
    });
    expect(await repository.setStatus(owner.id, 'new')).toBe(true);
    expect(
      await repository.setStatus('11111111-1111-4111-8111-111111111111', 'new'),
    ).toBe(false);
  });

  it.each([
    ['business', 'new', false],
    ['guest', 'new', true],
    ['owner', 'deleted', true],
  ])(
    'enforces audience %s, status %s and consent %s on direct inserts',
    async (audience, status, consent) => {
      await expect(
        db.client.query(
          'INSERT INTO landing_responses (audience, status, consent, name, email, category, message) VALUES ($1,$2,$3,$4,$5,$6,$7)',
          [
            audience,
            status,
            consent,
            submission.name,
            submission.email,
            submission.category,
            submission.message,
          ],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    },
  );
});
