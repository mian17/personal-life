import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { HealthModule } from '@life/service-kit';
import { MeditationTodoController } from './meditation-todo.controller.js';
import { MeditationTodoModule } from './meditation-todo/meditation-todo.module.js';
import { SessionsModule } from './sessions/sessions.module.js';
import { SettingsModule } from './settings/settings.module.js';
import { MASTER_KEY_ENV, resolveDatabasePath } from './service-config.js';

/**
 * SQLite through `better-sqlite3`, the `focus-service` shape: this service keeps
 * its own rows in its own file, and the default path is this workspace's `data/`
 * directory (`app.factory` creates it). Three domain slices: the owner's settings, the
 * sitting log, and the todo producer over the owner's consent row.
 * `autoLoadEntities` lets each slice declare its own entity through `forFeature`
 * instead of every one of them being listed here.
 */
@Module({
  imports: [
    TypeOrmModule.forRoot({
      type: 'better-sqlite3',
      database: resolveDatabasePath(),
      autoLoadEntities: true,
      synchronize: true,
    }),
    HealthModule.forRoot({ masterKeyEnv: MASTER_KEY_ENV }),
    SettingsModule,
    SessionsModule,
    MeditationTodoModule,
  ],
  // The todo-integration switch and its drain routes ride here rather than on a
  // resource module of their own: they are routes this application owns, and the
  // drain routes inject the one `OutboxService` `MeditationTodoModule` exports.
  controllers: [MeditationTodoController],
})
export class AppModule {}
