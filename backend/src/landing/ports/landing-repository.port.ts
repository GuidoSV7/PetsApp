export const LANDING_REPOSITORY = Symbol('LANDING_REPOSITORY');

export const AUDIENCES = ['business', 'owner'] as const;
export const STATUSES = ['new', 'reviewed'] as const;
export type Audience = (typeof AUDIENCES)[number];
export type ResponseStatus = (typeof STATUSES)[number];

export interface Submission {
  audience: Audience;
  name: string;
  email: string;
  category: string;
  message: string;
  consent: true;
}

export interface LandingResponse extends Omit<Submission, 'consent'> {
  id: string;
  createdAt: Date;
  status: ResponseStatus;
}

export interface ResponseQuery {
  audience?: Audience;
  status?: ResponseStatus;
  limit: number;
  offset: number;
}

export interface LandingRepository {
  create(submission: Submission): Promise<void>;
  list(
    query: ResponseQuery,
  ): Promise<{ items: LandingResponse[]; total: number }>;
  setStatus(id: string, status: ResponseStatus): Promise<boolean>;
}
