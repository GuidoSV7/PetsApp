import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  applyCare,
  applyCoat,
  applyRename,
  initialSnapshot,
  isCareAction,
  isCoatPattern,
  isHexColor,
  moodFromNeeds,
  normalizePetName,
  type CareAction,
  type PetCoatInput,
  type PetSnapshot,
} from './pet-rules.js';
import {
  PET_REPOSITORY,
  PetStateCapacityError,
  PetStateMissingError,
  type PetMutate,
  type PetRepository,
  type PetStateRow,
} from './ports/pet-repository.port.js';

export type PetStateDto = PetSnapshot & { mood: string };

const GUEST_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Bounded guest persistence policy (issue #76): the public pet endpoints
 * accept a self-asserted X-Pet-Guest-Key UUID, so persistence must not grow
 * with requests. Chosen policy (hybrid of issue-authorized options a + b):
 * - GET /pet/state is strictly read-only: an existing key is served from its
 *   persisted row (single-session persistence UX unchanged), while a
 *   first-seen key is served an ephemeral default snapshot WITHOUT inserting.
 *   Flooding GET with fresh UUIDs therefore creates zero rows.
 * - Rows materialize only on the first explicit write (care action, coat,
 *   name) for that key, and that creation path is capped by a hard global
 *   row cap enforced in the repository (PET_GUEST_STATE_MAX_ROWS, default
 *   DEFAULT_MAX_GUEST_ROWS); at the cap a first write answers 503 while
 *   existing keys keep working. Invalid writes never create a row.
 */
@Injectable()
export class PetService {
  constructor(
    @Inject(PET_REPOSITORY) private readonly pets: PetRepository,
  ) {}

  assertGuestKey(guestKey: string | undefined): string {
    if (!guestKey || !GUEST_KEY.test(guestKey)) {
      throw new BadRequestException(
        'X-Pet-Guest-Key must be a valid UUID',
      );
    }
    return guestKey;
  }

  async getState(guestKey: string | undefined): Promise<PetStateDto> {
    const key = this.assertGuestKey(guestKey);
    const existing = await this.pets.findByGuestKey(key);
    return this.toDto(existing ?? this.ephemeralRow(key));
  }

  async applyAction(
    guestKey: string | undefined,
    actionRaw: string,
  ): Promise<PetStateDto> {
    const key = this.assertGuestKey(guestKey);
    if (!isCareAction(actionRaw)) {
      throw new BadRequestException(`Unknown care action: ${actionRaw}`);
    }
    const action: CareAction = actionRaw;
    return this.mutate(key, (current) =>
      applyCare(this.toSnapshot(current), action).snapshot,
    );
  }

  async setCoat(
    guestKey: string | undefined,
    coat: PetCoatInput,
  ): Promise<PetStateDto> {
    const key = this.assertGuestKey(guestKey);
    if (
      !isHexColor(coat.primary) ||
      !isHexColor(coat.secondary) ||
      !isHexColor(coat.accent)
    ) {
      throw new BadRequestException('Coat colors must be #RRGGBB');
    }
    if (coat.pattern !== undefined && !isCoatPattern(coat.pattern)) {
      throw new BadRequestException('Unknown coat pattern');
    }
    return this.mutate(key, (current) =>
      applyCoat(this.toSnapshot(current), {
        primary: coat.primary.toLowerCase(),
        secondary: coat.secondary.toLowerCase(),
        accent: coat.accent.toLowerCase(),
        pattern: coat.pattern,
      }),
    );
  }

  async rename(
    guestKey: string | undefined,
    rawName: string,
  ): Promise<PetStateDto> {
    const key = this.assertGuestKey(guestKey);
    // Pre-validate the name format so a rejected write never materializes a
    // row for a key that has none yet (the stored-name check still runs in
    // mutate against the real row).
    if (!normalizePetName(rawName)) {
      throw new BadRequestException('Invalid pet name');
    }
    return this.mutate(key, (current) => {
      const result = applyRename(this.toSnapshot(current), rawName);
      if (!result.ok && result.reason === 'invalid') {
        throw new BadRequestException('Invalid pet name');
      }
      return result.snapshot;
    });
  }

  /**
   * Mutates the pet under a row lock so concurrent writes cannot lose updates.
   * A pet never seen before is created first (race-safe); a row that vanishes
   * after it was known answers 404 instead of a plain 500.
   */
  private async mutate(
    guestKey: string,
    compute: PetMutate,
  ): Promise<PetStateDto> {
    const existing = await this.pets.findByGuestKey(guestKey);
    if (!existing) {
      try {
        await this.pets.create(guestKey, initialSnapshot());
      } catch (error) {
        if (error instanceof PetStateCapacityError) {
          throw new ServiceUnavailableException(
            'Guest pet storage limit reached',
          );
        }
        throw error;
      }
    }
    try {
      return this.toDto(await this.pets.mutateLocked(guestKey, compute));
    } catch (error) {
      if (error instanceof PetStateMissingError) {
        throw new NotFoundException('Pet state not found');
      }
      throw error;
    }
  }

  /** Ephemeral default snapshot used to answer a first-seen guest key on
   * GET /pet/state without persisting anything (see getState). */
  private ephemeralRow(guestKey: string): PetStateRow {
    return {
      id: guestKey,
      guestKey,
      ...initialSnapshot(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  }

  private toSnapshot(row: PetStateRow): PetSnapshot {
    return {
      coins: row.coins,
      needs: { ...row.needs },
      coat: { ...row.coat },
      statusKey: row.statusKey,
      name: row.name,
      renameCount: row.renameCount,
    };
  }

  private toDto(row: PetStateRow): PetStateDto {
    const snapshot = this.toSnapshot(row);
    return {
      ...snapshot,
      statusKey: snapshot.statusKey === 'broke' ? 'idle' : snapshot.statusKey,
      mood: moodFromNeeds(snapshot.needs),
    };
  }
}
