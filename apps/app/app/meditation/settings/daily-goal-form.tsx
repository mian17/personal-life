import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  AlertBanner,
  Button,
  Input,
  SettingsBlock,
  SettingsRow,
  Stack,
  StatusText,
} from '@life/ui';
import { fetchSettings, saveSettings } from '@/lib/meditation-api';
import { kickPendingTodos } from '@/lib/outbox-relay';

/** The one flag a failed write sends back, and the page it reopens with the banner up. */
export const SAVE_FAILED_FLAG = 'save';
const SAVE_FAILED_HREF = `/meditation/settings?error=${SAVE_FAILED_FLAG}`;

/**
 * The goal's range (`SPEC-meditation-app` §1): any whole minute from 1 to 1440.
 *
 * Those are the sitting stepper's bounds (`MEDITATION_MINUTE_STEP` in
 * `apps/app/lib/meditation-clock.ts`), because a goal can ask for anything a single sitting can
 * be, and the service clamps to the same two numbers (`GOAL_MIN_MINUTES`/`GOAL_MAX_MINUTES` in
 * `apps/meditation-service/src/settings/goal.ts`). Nothing is imported across that boundary, so
 * the three ranges are kept equal by hand: changing one is changing all three.
 */
const GOAL_BOUNDS = { min: 1, max: 1440 } as const;

/**
 * The page's one app-specific group: the daily goal, saved on its own.
 *
 * The submit carries the goal and nothing else, so no value this screen does not show can be
 * rewritten from here — the sitting length and the bells ride back on the read row untouched.
 */
export function DailyGoalForm({
  goalMinutes,
  saveFailed,
}: Readonly<{ goalMinutes: number; saveFailed: boolean }>) {
  return (
    <form action={saveDailyGoal}>
      <SettingsBlock
        title="Meditation"
        footer={
          <Stack gap="md">
            {saveFailed && <AlertBanner>Could not save your settings. Try again.</AlertBanner>}
            <StatusText>
              {`A daily goal is ${GOAL_BOUNDS.min} to ${GOAL_BOUNDS.max} whole minutes.`}
            </StatusText>
            <Button type="submit">Save goal</Button>
          </Stack>
        }
      >
        <SettingsRow
          label="Daily goal"
          description="Minutes of sitting that make a day done."
          control={
            <Input
              type="number"
              name="goalMinutes"
              min={GOAL_BOUNDS.min}
              max={GOAL_BOUNDS.max}
              step={1}
              aria-label="Daily goal"
              defaultValue={goalMinutes}
            />
          }
        />
      </SettingsBlock>
    </form>
  );
}

/**
 * Write the submitted goal and re-render on the value the service stored. An empty or worded
 * field is refused before the write, so it can never land as 0.
 *
 * The save also owes the owner's OPEN task a new title — the number in that title is the goal —
 * and meditation-service enqueues one `todos.rename` for it inside the same write
 * (`refreshTitles`). That queue is drained here, by the BFF, because `origin_grant` is keyed to
 * this app's client id and no service holds a credential that could deliver it. Without this kick
 * the intent sits pending until some unrelated write happens to drain it, so a changed goal left
 * the task naming the old one. Best-effort and after the write, the same contract as every other
 * meditation write: the goal has already landed, and a delivery that cannot run yet must not fail
 * the save.
 *
 * `/todos` is revalidated alongside the settings screen because the rename changes a row there,
 * and a cached list would keep showing the old title even after the drain delivered. That
 * revalidation is what makes the renamed row visible rather than a stale cache.
 */
async function saveDailyGoal(formData: FormData): Promise<void> {
  'use server';
  const typedMinutes = Number(formData.get('goalMinutes'));

  if (isGoalInRange(typedMinutes)) await storeGoal(typedMinutes);
  else redirect(SAVE_FAILED_HREF);

  // The rename is already in the queue; delivering it is this app's job. Best-effort, after the
  // save: the goal is stored either way, and a drain that cannot run must not fail it.
  kickPendingTodos();
  revalidatePath('/meditation/settings');
  revalidatePath('/todos');
}

/**
 * One read, one write over the row the service holds, so the sitting length and the bells this
 * screen never shows ride back untouched. A refused or unreachable service reopens the page
 * flagged rather than leaving the owner believing a goal was saved.
 */
async function storeGoal(goalMinutes: number): Promise<void> {
  try {
    const current = await fetchSettings();
    await saveSettings({ ...current, goalMinutes });
  } catch {
    redirect(SAVE_FAILED_HREF);
  }
}

/** A whole minute inside the range — an empty field reads as 0, and 0 is not a goal. */
function isGoalInRange(minutes: number): boolean {
  return Number.isInteger(minutes) && minutes >= GOAL_BOUNDS.min && minutes <= GOAL_BOUNDS.max;
}
