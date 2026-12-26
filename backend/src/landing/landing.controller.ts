import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../auth/decorators/public.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { AuthOriginGuard } from '../auth/guards/auth-origin.guard.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { RolesGuard } from '../auth/guards/roles.guard.js';
import { UserRole } from '../users/enums/user-role.enum.js';
import {
  CreateResponseDto,
  ListResponsesDto,
  UpdateResponseDto,
} from './dto/landing.dto.js';
import { LandingService } from './landing.service.js';

@Controller('landing/responses')
export class LandingController {
  constructor(private readonly landing: LandingService) {}

  @Post()
  @Public()
  @UseGuards(AuthOriginGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Header('Cache-Control', 'no-store')
  create(@Body() submission: CreateResponseDto) {
    return this.landing.create(submission);
  }
}

@Controller('admin/landing/responses')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN)
export class AdminLandingController {
  constructor(private readonly landing: LandingService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Query() query: ListResponsesDto) {
    return this.landing.list(query);
  }

  @Patch(':id')
  @UseGuards(AuthOriginGuard)
  @Header('Cache-Control', 'no-store')
  setStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateResponseDto,
  ) {
    return this.landing.setStatus(id, body.status);
  }
}
