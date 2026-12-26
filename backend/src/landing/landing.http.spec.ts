import { APP_GUARD } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { GlobalAuthGuard } from '../auth/guards/global-auth.guard.js';
import { sessionCookieName } from '../auth/session-cookie.js';
import {
  ADMIN_ID,
  MEMBER_ID,
  SUPER_ADMIN_ID,
  TEST_CLIENT_SECRET,
  authTestModule,
  bearer,
  createTestEnv,
  signToken,
} from '../auth/testing/auth-test-kit.js';
import { configureHttpApp } from '../config/http-setup.js';
import { createValidationPipe } from '../config/validation-pipe.js';
import { LandingModule } from './landing.module.js';
import {
  LANDING_REPOSITORY,
  type LandingRepository,
} from './ports/landing-repository.port.js';

const ORIGIN = 'https://landing.example.org';
const PUBLIC = '/landing/responses';
const ADMIN = '/admin/landing/responses';
const ID = '11111111-1111-4111-8111-111111111111';
const input = {
  audience: 'owner',
  name: 'Ana Pérez',
  email: 'ana@example.org',
  category: 'Gatos',
  message: 'Me gustaría guardar el carnet de vacunas.',
  consent: true,
};

describe('landing HTTP contract', () => {
  let app: NestExpressApplication;
  const repository = {
    create: vi.fn<LandingRepository['create']>().mockResolvedValue(undefined),
    list: vi
      .fn<LandingRepository['list']>()
      .mockResolvedValue({ items: [], total: 0 }),
    setStatus: vi.fn<LandingRepository['setStatus']>().mockResolvedValue(true),
  };
  let client = 0;
  const cookie = `${sessionCookieName(false)}=${signToken(ADMIN_ID)}`;
  const api = () => request(app.getHttpServer());
  const post = () =>
    api()
      .post(PUBLIC)
      .set('Origin', ORIGIN)
      .set('X-Forwarded-For', `192.0.2.${client}`);
  const patch = () => api().patch(`${ADMIN}/${ID}`).set('Cookie', cookie);

  beforeAll(async () => {
    const env = createTestEnv({
      CLIENT_SECRET: TEST_CLIENT_SECRET,
      CORS_ORIGIN: ORIGIN,
      TRUST_PROXY: '1',
    });
    const moduleRef = await Test.createTestingModule({
      imports: [
        authTestModule(env),
        ThrottlerModule.forRoot([{ ttl: 60_000, limit: 300 }]),
        LandingModule,
      ],
      providers: [
        { provide: APP_GUARD, useClass: GlobalAuthGuard },
        { provide: APP_GUARD, useClass: ThrottlerGuard },
      ],
    })
      .overrideProvider(LANDING_REPOSITORY)
      .useValue(repository)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureHttpApp(app, env);
    app.useGlobalPipes(createValidationPipe());
    await app.init();
  });
  afterAll(() => app.close());
  beforeEach(() => {
    vi.clearAllMocks();
    client++;
  });

  it.each(['business', 'owner'])(
    'trims and saves %s, returning no personal data',
    async (audience) => {
      await post()
        .send({
          ...input,
          audience,
          name: '  Ana Pérez  ',
          email: ' ana@example.org ',
          category: ' Gatos ',
          message: ` ${input.message}\n`,
        })
        .expect(201, { ok: true });
      expect(repository.create).toHaveBeenCalledWith({ ...input, audience });
    },
  );

  it.each([
    { consent: false },
    { consent: 'true' },
    { consent: undefined },
    { audience: 'other' },
    { name: ' a ' },
    { name: 'a'.repeat(101) },
    { email: 'bad' },
    { email: 'a'.repeat(250) + '@example.org' },
    { category: ' ' },
    { category: 'x'.repeat(81) },
    { category: ['Gatos'] },
    { message: '   corta    ' },
    { message: 'a'.repeat(1501) },
    { message: 'abc\0defghijkl' },
    { status: 'reviewed' },
    { id: ID },
  ])('rejects invalid submission #%# before persistence', async (invalid) => {
    await post()
      .send({ ...input, ...invalid })
      .expect(400);
    expect(repository.create).not.toHaveBeenCalled();
  });

  it('refuses a foreign Origin and limits submissions per IP', async () => {
    await post()
      .set('Origin', 'https://other.example.org')
      .send(input)
      .expect(403);
    client++;
    for (let i = 0; i < 5; i++) await post().send(input).expect(201);
    await post().send(input).expect(429);
    expect(repository.create).toHaveBeenCalledTimes(5);
  });

  it('never reports success or leaks submitted values on write failure', async () => {
    repository.create.mockRejectedValueOnce(new Error(input.email));
    const response = await post().send(input).expect(503);
    expect(response.text).not.toContain(input.email);
  });

  it('rejects unauthenticated, internal-secret-only and member access', async () => {
    await api().get(ADMIN).expect(401);
    await api()
      .get(ADMIN)
      .set('X-Client-Secret', TEST_CLIENT_SECRET)
      .expect(401);
    await api()
      .get(ADMIN)
      .set(bearer(signToken(MEMBER_ID)))
      .expect(403);
    await api()
      .patch(`${ADMIN}/${ID}`)
      .set(bearer(signToken(MEMBER_ID)))
      .send({ status: 'new' })
      .expect(403);
    expect(repository.list).not.toHaveBeenCalled();
    expect(repository.setStatus).not.toHaveBeenCalled();
  });

  it('uses defaults and accepts filters for admins and super admins', async () => {
    await api()
      .get(ADMIN)
      .set('Cookie', cookie)
      .expect('Cache-Control', 'no-store')
      .expect(200, { items: [], total: 0 });
    expect(repository.list).toHaveBeenCalledWith({ limit: 20, offset: 0 });
    const filters = { status: 'new', audience: 'owner', limit: 10, offset: 5 };
    await api()
      .get(ADMIN)
      .set(bearer(signToken(SUPER_ADMIN_ID)))
      .query(filters)
      .expect(200);
    expect(repository.list).toHaveBeenLastCalledWith(filters);
  });

  it.each([
    'limit=101',
    'limit=0',
    'limit=1&limit=2',
    'limit=2e1',
    'offset=-1',
    'offset=',
    'status=bad',
    'audience=x',
    'sort=email',
  ])('rejects invalid query %s', async (query) => {
    await api().get(`${ADMIN}?${query}`).set('Cookie', cookie).expect(400);
    expect(repository.list).not.toHaveBeenCalled();
  });

  it('checks CSRF, UUID, status and unexpected fields on updates', async () => {
    await patch().send({ status: 'reviewed' }).expect(403);
    await patch()
      .set('Origin', 'https://other.example.org')
      .send({ status: 'new' })
      .expect(403);
    await patch().set('Origin', ORIGIN).send({ status: 'bad' }).expect(400);
    await patch()
      .set('Origin', ORIGIN)
      .send({ status: 'new', email: input.email })
      .expect(400);
    await api()
      .patch(`${ADMIN}/wrong`)
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .send({ status: 'new' })
      .expect(400);
    expect(repository.setStatus).not.toHaveBeenCalled();
  });

  it('allows admin status changes and answers 404 for an absent response', async () => {
    await patch()
      .set('Origin', ORIGIN)
      .send({ status: 'reviewed' })
      .expect('Cache-Control', 'no-store')
      .expect(200, { ok: true });
    expect(repository.setStatus).toHaveBeenCalledWith(ID, 'reviewed');
    repository.setStatus.mockResolvedValueOnce(false);
    await patch().set('Origin', ORIGIN).send({ status: 'new' }).expect(404);
  });
});
