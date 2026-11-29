'use client';

import { TodoSwitch } from '@life/app-kit/todo-switch';
import { setMealTodosAction } from '@/app/meal-todo-actions';

/**
 * The meals → todos opt-in switch (`SPEC-todo-origin` assumption 12): the shared `TodoSwitch`
 * with this surface's wording and write seam. Turning it on creates *and ticks* the day's three
 * meal tasks as meals are logged, which is the one fact the label has to carry.
 */
export function MealTodoSwitch({ enabled }: Readonly<{ enabled: boolean }>) {
  return (
    <TodoSwitch label="Create daily meal tasks" enabled={enabled} setTodos={setMealTodosAction} />
  );
}
