'use client';

import { TodoSwitch } from '@life/app-kit/todo-switch';
import { setMeditationTodosAction } from '@/app/meditation-todo-actions';

/**
 * The meditation → todos opt-in switch (`SPEC-meditation-todos` §8.1): the shared `TodoSwitch`
 * with this surface's wording and write seam. Enabling seeds one daily `Sit {N} min` task, and
 * the task ticks when a sitting brings the day to its goal — so the label promises a task, not a
 * count of sittings.
 */
export function MeditationTodoSwitch({ enabled }: Readonly<{ enabled: boolean }>) {
  return (
    <TodoSwitch
      label="Create a daily meditation task"
      enabled={enabled}
      setTodos={setMeditationTodosAction}
    />
  );
}
