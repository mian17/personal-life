'use server';

import { revalidatePath } from 'next/cache';
import { unstable_rethrow } from 'next/navigation';
import { getToday } from '@/lib/today';
import { setMeditationTodos } from '@/lib/meditation-api';
import { kickPendingTodos } from '@/lib/outbox-relay';

/** What the switch needs back: whether it stayed moved, and why not when it did not. */
export type MeditationTodoResult = { ok: true } | { ok: false; message: string };

/**
 * The meditation switch's write seam (`SPEC-meditation-todos` §8.1).
 *
 * `getToday()` is read here rather than in the service because the day belongs to the
 * client (lesson 0019): the service is told which day to seed the task for. Both
 * `/meditation/settings` and `/todos` are revalidated on success — the switch lives on
 * the first and its effect is one new task on the second, so leaving either cached
 * would show the user a screen that disagrees with what just happened.
 *
 * A failure is one message for the row to render, the failure contract
 * `setMealTodosAction` sets; `unstable_rethrow` keeps Next's own control-flow errors
 * (redirect, notFound) from being swallowed as a user-facing message.
 */
export async function setMeditationTodosAction(enabled: boolean): Promise<MeditationTodoResult> {
  try {
    await setMeditationTodos(enabled, await getToday());
    // Enabling seeds the day's create, so the first drain is what turns it into a real
    // task. Best-effort: the switch has moved, and a tick that cannot be delivered yet
    // must not un-move it. Off needs no drain — nothing is owed.
    if (enabled) kickPendingTodos();
    revalidatePath('/meditation/settings');
    revalidatePath('/todos');
    return { ok: true };
  } catch (error) {
    unstable_rethrow(error);
    return {
      ok: false,
      message:
        enabled === true
          ? "Couldn't turn on your daily task. Try again."
          : "Couldn't turn off your daily task. Try again.",
    };
  }
}
