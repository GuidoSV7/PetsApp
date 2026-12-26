import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  LANDING_REPOSITORY,
  type LandingRepository,
  type ResponseQuery,
  type ResponseStatus,
  type Submission,
} from './ports/landing-repository.port.js';

@Injectable()
export class LandingService {
  private readonly logger = new Logger(LandingService.name);

  constructor(
    @Inject(LANDING_REPOSITORY) private readonly repository: LandingRepository,
  ) {}

  async create(submission: Submission) {
    await this.persist('create', this.repository.create(submission));
    this.logger.log('Landing response saved');
    return { ok: true };
  }

  list(query: ResponseQuery) {
    return this.persist('list', this.repository.list(query));
  }

  async setStatus(id: string, status: ResponseStatus) {
    const found = await this.persist(
      'update',
      this.repository.setStatus(id, status),
    );
    if (!found) {
      this.logger.warn('Landing response status update rejected: unknown id');
      throw new NotFoundException('Landing response not found');
    }
    this.logger.log('Landing response status updated');
    return { ok: true };
  }

  // Database errors can include submitted values in the SQL parameters.
  private async persist<T>(operation: string, result: Promise<T>): Promise<T> {
    try {
      return await result;
    } catch {
      this.logger.error(`Landing response ${operation} failed`);
      throw new ServiceUnavailableException('Landing responses unavailable');
    }
  }
}
