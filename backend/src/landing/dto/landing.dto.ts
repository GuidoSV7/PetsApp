import { Transform, type TransformFnParams } from 'class-transformer';
import {
  Equals,
  IsEmail,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  AUDIENCES,
  STATUSES,
  type Audience,
  type ResponseQuery,
  type ResponseStatus,
  type Submission,
} from '../ports/landing-repository.port.js';

function trim({ value }: TransformFnParams): unknown {
  return typeof value === 'string' ? value.trim() : value;
}

// Don't coerce blanks, repeated parameters, exponent notation or hex into valid pages.
function decimal({ value }: TransformFnParams): unknown {
  return typeof value === 'string' && /^\d+$/.test(value)
    ? Number(value)
    : value;
}

export class CreateResponseDto implements Submission {
  @IsIn(AUDIENCES)
  audience: Audience;

  @Transform(trim)
  @IsString()
  @Length(2, 100)
  @Matches(/^[^\0\r\n]+$/u)
  name: string;

  @Transform(trim)
  @IsEmail()
  @MaxLength(254)
  email: string;

  @Transform(trim)
  @IsString()
  @Length(2, 80)
  @Matches(/^[^\0\r\n]+$/u)
  category: string;

  @Transform(trim)
  @IsString()
  @Length(10, 1500)
  @Matches(/^[^\0]+$/u)
  message: string;

  @Equals(true)
  consent: true;
}

export class ListResponsesDto implements ResponseQuery {
  @IsOptional()
  @IsIn(AUDIENCES)
  audience?: Audience;

  @IsOptional()
  @IsIn(STATUSES)
  status?: ResponseStatus;

  @Transform(decimal)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 20;

  @Transform(decimal)
  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  offset = 0;
}

export class UpdateResponseDto {
  @IsIn(STATUSES)
  status: ResponseStatus;
}
