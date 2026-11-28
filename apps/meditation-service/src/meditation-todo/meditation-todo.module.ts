import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { OutboxModule, TODOS_RENAME_PRODUCER, createHttpDelivery } from '@life/service-kit';
import { SettingsModule } from '../settings/settings.module.js';
import { MeditationTodoToggle } from './meditation-toggle.entity.js';
import { MeditationTodoProducerService } from './meditation-todo-producer.service.js';

/**
 * What meditation-service owes todo-service (`SPEC-meditation-todos` §1): the
 * producer that decides which intents an owner is owed, over the kit's shared outbox
 * and this service's own `meditation_todo_toggle` consent row.
 *
 * The outbox itself is not this module's — it is `OutboxModule.forRoot()` from
 * `@life/service-kit`, which brings the writer (`OutboxService`) and the relay
 * (`OutboxPollerService`) over one `outbox` table in this service's own database.
 * The delivery token is composed from the environment here, so a service that later
 * holds a real credential swaps one factory argument and nothing else; a test
 * overrides it with a fake, so no suite ever reaches the network.
 *
 * `SettingsModule` is imported for `GoalHistoryService` and `SettingsService` (the
 * producer reads the goal valid on a day through them) and not for its cache: the
 * `MEDITATION_CACHE` token stays unexported, so this service still has exactly one
 * adapter instance and never a second client.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([MeditationTodoToggle]),
    OutboxModule.forRoot({ delivery: createHttpDelivery() }),
    // `forwardRef` because the settings side reports a goal change back to this
    // producer: the two modules need each other, and a plain import pair is a
    // circular one.
    forwardRef(() => SettingsModule),
  ],
  providers: [
    MeditationTodoProducerService,
    // The same instance under the token the settings slice injects. The token exists
    // because the producer injects that slice, so importing this class over there
    // would be a cycle its decorator metadata turns into a boot-time error.
    { provide: TODOS_RENAME_PRODUCER, useExisting: MeditationTodoProducerService },
  ],
  // `OutboxModule` is re-exported, not just imported: the routes that serve the drain
  // leg sit on `MeditationTodoController` in `AppModule`, and it injects
  // `OutboxService`. Re-exporting the module reuses this one instance — a second
  // `forRoot()` elsewhere would start a second poller on a second timer.
  exports: [MeditationTodoProducerService, TODOS_RENAME_PRODUCER, OutboxModule],
})
export class MeditationTodoModule {}
