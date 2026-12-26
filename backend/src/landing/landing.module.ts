import { Module } from '@nestjs/common';
import { DrizzleLandingRepository } from './infrastructure/drizzle-landing.repository.js';
import {
  AdminLandingController,
  LandingController,
} from './landing.controller.js';
import { LandingService } from './landing.service.js';
import { LANDING_REPOSITORY } from './ports/landing-repository.port.js';

@Module({
  controllers: [LandingController, AdminLandingController],
  providers: [
    LandingService,
    { provide: LANDING_REPOSITORY, useClass: DrizzleLandingRepository },
  ],
})
export class LandingModule {}
