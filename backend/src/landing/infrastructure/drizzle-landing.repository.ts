import { Inject, Injectable } from '@nestjs/common';
import { and, count, desc, eq } from 'drizzle-orm';
import type { DrizzleDb } from '../../database/database.module.js';
import { DRIZZLE } from '../../database/database.tokens.js';
import { landingResponses as responses } from '../../db/schema.js';
import type {
  LandingRepository,
  ResponseQuery,
  ResponseStatus,
  Submission,
} from '../ports/landing-repository.port.js';

@Injectable()
export class DrizzleLandingRepository implements LandingRepository {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDb) {}

  async create(submission: Submission): Promise<void> {
    const { audience, name, email, category, message, consent } = submission;
    await this.db.insert(responses).values({
      audience,
      name,
      email,
      category,
      message,
      consent,
    });
  }

  async list({ audience, status, limit, offset }: ResponseQuery) {
    const where = and(
      audience ? eq(responses.audience, audience) : undefined,
      status ? eq(responses.status, status) : undefined,
    );
    // Use one consistent snapshot, including when the requested page is empty.
    return this.db.transaction(
      async (tx) => {
        const [{ total }] = await tx
          .select({ total: count() })
          .from(responses)
          .where(where);
        const items = await tx
          .select({
            id: responses.id,
            audience: responses.audience,
            name: responses.name,
            email: responses.email,
            category: responses.category,
            message: responses.message,
            createdAt: responses.createdAt,
            status: responses.status,
          })
          .from(responses)
          .where(where)
          .orderBy(desc(responses.createdAt), desc(responses.id))
          .limit(limit)
          .offset(offset);
        return { items, total };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  async setStatus(id: string, status: ResponseStatus): Promise<boolean> {
    const [updated] = await this.db
      .update(responses)
      .set({ status })
      .where(eq(responses.id, id))
      .returning({ id: responses.id });
    return Boolean(updated);
  }
}
