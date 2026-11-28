import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { KeysModule } from '@life/service-kit';
import { MEDITATION_CACHE, createMeditationCache } from '../cache/meditation-cache.js';
import { MeditationTodoModule } from '../meditation-todo/meditation-todo.module.js';
import { MASTER_KEY_ENV } from '../service-config.js';
import { GoalHistoryController } from './goal-history.controller.js';
import { GoalHistory } from './goal-history.entity.js';
import { GoalHistoryService } from './goal-history.service.js';
import { Settings } from './settings.entity.js';
import { SettingsController } from './settings.controller.js';
import { SettingsService } from './settings.service.js';

@Module({
  imports: [
    TypeOrmModule.forFeature([Settings, GoalHistory]),
    KeysModule.forRoot({ masterKeyEnv: MASTER_KEY_ENV }),
    // `forwardRef` because the settings side reports a goal change to the todo producer: the
    // two modules need each other, and a plain import pair is a circular one. The producer is
    // reached through `TODOS_RENAME_PRODUCER`, so no class crosses the cycle.
    forwardRef(() => MeditationTodoModule),
  ],
  controllers: [SettingsController, GoalHistoryController],
  providers: [
    // Selection happens once at module init: no `REDIS_URL` keeps the direct-DB path,
    // a URL adds the service's single read-through adapter. Controllers are unaware.
    // `KeysModule` is here because the settings and goal rows are `enc.v1.` envelopes.
    {
      provide: MEDITATION_CACHE,
      useFactory: () => createMeditationCache(process.env.REDIS_URL),
    },
    SettingsService,
    GoalHistoryService,
  ],
  exports: [SettingsService, GoalHistoryService],
})
export class SettingsModule {}
