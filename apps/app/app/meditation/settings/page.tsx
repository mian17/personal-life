import { AlertBanner, SettingsBlock, SettingsRow, SettingsShell, StatusText } from '@life/ui';
import { submitFeedbackAction } from '@/app/feedback-actions';
import {
  fetchSettings,
  getMeditationTodos,
  type MeditationTodoState,
  type SettingsRow as StoredSettings,
} from '@/lib/meditation-api';
import { DailyGoalForm, SAVE_FAILED_FLAG } from './daily-goal-form';
import { MeditationTodoSwitch } from './meditation-todo-toggle';

export const dynamic = 'force-dynamic';

/**
 * What the switch does, in the meals row's voice: one daily task, ticked when a sitting brings the
 * day to the goal — so the sentence never promises a task per sitting.
 *
 * The sentence is not the disclosure the owner agreed to. It is the row's own explanation, and it
 * is there in every state, including an integration that is off and a state that could not be read.
 */
const TODOS_DESCRIPTION =
  'Create one daily task and tick it once a sitting brings the day to your goal.';

/**
 * `/meditation/settings` — the shell draws Appearance, Comfort and Support; the page adds the three
 * groups it owns: the daily goal, the todo switch, and the sitting log's entry point.
 *
 * The log is a row rather than a toolbar icon, and it sits outside the goal's branch: it opens a
 * page, so an unreachable service must not take it away with the form. The todo switch is its own
 * block for the same reason — a goal the service will not read back says nothing about whether
 * meditation may write tasks, and the switch's state is read separately on purpose. That row says
 * what the switch does in a sentence of its own, and quotes the sentence the owner agreed to only
 * once that sentence has changed: the consent is evidence, not helper text.
 *
 * The stored sitting length and the bells have no editor here: the idle screen's stepper picks the
 * length of the sitting being started, and `/meditation`'s bells sheet owns the bells. Both are
 * read back with the goal on every save, so neither is ever reset from this screen.
 */
export default async function MeditationSettingsRoute({
  searchParams,
}: Readonly<{ searchParams: Promise<{ error?: string }> }>) {
  const settings = await readSettings();
  const todoState = await readTodoState();
  const saveFailed = (await searchParams).error === SAVE_FAILED_FLAG;

  return (
    <SettingsShell
      title="Settings"
      backHref="/meditation"
      app="meditation"
      onSubmit={submitFeedbackAction}
    >
      {settings === null ? (
        <UnavailableSettings />
      ) : (
        <DailyGoalForm goalMinutes={settings.goalMinutes} saveFailed={saveFailed} />
      )}
      <SettingsBlock title="Todos">
        <SettingsRow
          label="Daily task"
          description={todosDescription(todoState)}
          control={todoControl(todoState)}
        />
      </SettingsBlock>
      <SettingsBlock title="Sitting log">
        <SettingsRow
          label="Sitting log"
          href="/meditation/sessions"
          description="Every sitting you have kept, newest first."
        />
      </SettingsBlock>
    </SettingsShell>
  );
}

/**
 * The row's control: the switch, seeded from the state the service reports, or the reason the
 * state could not be read.
 *
 * An unread state is not an off state — drawing the switch off would invite a press that reports
 * success for something the user may already have turned on, so the row says what failed instead.
 */
function todoControl(state: MeditationTodoState | null) {
  if (state === null) {
    return <StatusText>{`Couldn't read your daily task setting. Reload to try again.`}</StatusText>;
  }

  return <MeditationTodoSwitch enabled={state.enabled} />;
}

/**
 * The row's description: `TODOS_DESCRIPTION` in every state, followed — only when the service
 * holds a consent sentence that is no longer this build's wording — by that stored sentence and
 * the plain statement that it changed.
 *
 * A wording that still matches adds nothing. The disclosure the owner already agreed to is
 * evidence, not permanent helper text, so repeating it beside the switch says nothing the switch
 * does not already say.
 *
 * The quoted sentence is the one stored on the consent row, never a copy of this build's constant,
 * so a re-worded sentence is visible as the old one plus a plain statement that it is no longer
 * current — the exact question the stored hash exists to answer. An unread state adds nothing:
 * its reason is already the control, and two explanations of one failure read as two failures.
 */
function todosDescription(state: MeditationTodoState | null): string {
  const changed = changedWordingNote(state);

  return changed === undefined ? TODOS_DESCRIPTION : `${TODOS_DESCRIPTION} ${changed}`;
}

/** The stored sentence plus the note that it has changed, or `undefined` while it still matches. */
function changedWordingNote(state: MeditationTodoState | null): string | undefined {
  if (state?.consent == null || state.consent.matchesCurrentWording) return undefined;

  return `You agreed to “${state.consent.disclosure}”. This wording has since changed.`;
}

/** No stored row to open on, so the screen says what is missing instead of inventing a goal. */
function UnavailableSettings() {
  return (
    <AlertBanner>
      Settings are unavailable — meditation-service did not answer. Reload to try again.
    </AlertBanner>
  );
}

/** The owner's configuration, or `null`: an unreachable service has nothing for a form to open on. */
async function readSettings(): Promise<StoredSettings | null> {
  try {
    return await fetchSettings();
  } catch {
    return null;
  }
}

/** The todo state the service reports, or `null` when it did not answer. */
async function readTodoState(): Promise<MeditationTodoState | null> {
  try {
    return await getMeditationTodos();
  } catch {
    return null;
  }
}
