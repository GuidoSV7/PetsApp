import type { PetCoat, PetNeeds } from '../pet-rules.js';

export const PET_REPOSITORY = Symbol('PET_REPOSITORY');

export type PetStateRow = {
  id: string;
  guestKey: string;
  coins: number;
  needs: PetNeeds;
  coat: PetCoat;
  statusKey: string;
  name: string;
  renameCount: number;
  createdAt: Date;
  updatedAt: Date;
};

export type PetStateWrite = {
  coins: number;
  needs: PetNeeds;
  coat: PetCoat;
  statusKey: string;
  name: string;
  renameCount: number;
};

/** The row is gone when an update expected it (mapped to 404 upstream). */
export class PetStateMissingError extends Error {
  constructor(guestKey: string) {
    super(`pet state missing for guest ${guestKey}`);
    this.name = 'PetStateMissingError';
  }
}

/**
 * Raised by the repository when the bounded guest table refuses to create a
 * new row because the global cap (PET_GUEST_STATE_MAX_ROWS) is reached;
 * mapped to 503 upstream. Existing rows keep working at the cap.
 */
export class PetStateCapacityError extends Error {
  constructor(readonly cap: number) {
    super(`pet_states reached its guest-row cap of ${cap}`);
    this.name = 'PetStateCapacityError';
  }
}

export type PetMutate = (current: PetStateRow) => PetStateWrite;

export interface PetRepository {
  findByGuestKey(guestKey: string): Promise<PetStateRow | null>;
  /**
   * Race-safe first write: inserts the row or, on a concurrent insert with the
   * same guest key, re-reads and answers the winner's row. Never throws for a
   * duplicate guest key.
   */
  create(guestKey: string, data: PetStateWrite): Promise<PetStateRow>;
  /**
   * Reads the row `FOR UPDATE` inside one transaction, computes the next
   * state with `mutate`, and writes it back. Concurrent mutations therefore
   * cannot lose updates. Throws `PetStateMissingError` when the row is gone.
   */
  mutateLocked(guestKey: string, mutate: PetMutate): Promise<PetStateRow>;
}
