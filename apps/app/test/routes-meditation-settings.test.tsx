/**
 * @jest-environment jsdom
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';

jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('next/navigation', () => ({ redirect: jest.fn() }));
jest.mock('@/lib/meditation-api', () => ({
  fetchSettings: jest.fn(),
  saveSettings: jest.fn(),
  getMeditationTodos: jest.fn(),
}));
jest.mock('@/lib/outbox-relay', () => ({ kickPendingTodos: jest.fn() }));
jest.mock('@/app/feedback-actions', () => ({ submitFeedbackAction: jest.fn() }));
jest.mock('@/app/meditation-todo-actions', () => ({ setMeditationTodosAction: jest.fn() }));

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { SettingsBlock, SettingsRow as SettingsRowItem, SettingsShell, StatusText } from '@life/ui';
import { submitFeedbackAction } from '@/app/feedback-actions';
import { setMeditationTodosAction } from '@/app/meditation-todo-actions';
import {
  fetchSettings,
  getMeditationTodos,
  saveSettings,
  type SettingsRow,
} from '@/lib/meditation-api';
import { kickPendingTodos } from '@/lib/outbox-relay';
import MeditationSettingsPage from '@/app/meditation/settings/page';
import { MeditationTodoSwitch } from '@/app/meditation/settings/meditation-todo-toggle';
import { DailyGoalForm } from '@/app/meditation/settings/daily-goal-form';

/**
 * `/meditation/settings` is the shared `SettingsShell` plus the three groups the app owns: the
 * daily goal, the todo switch, and the sitting log's way in. The shell draws Appearance, Comfort
 * and Support, so the page's own markup is a form around the goal's `SettingsBlock`, a block
 * holding the switch's row, and a third holding one route row — no bells group and no
 * sitting-length control, because the idle screen's stepper and `/meditation`'s bells sheet own
 * those two values now.
 */

const mockedFetchSettings = fetchSettings as jest.MockedFunction<typeof fetchSettings>;
const mockedSaveSettings = saveSettings as jest.MockedFunction<typeof saveSettings>;
const mockedGetMeditationTodos = getMeditationTodos as jest.MockedFunction<
  typeof getMeditationTodos
>;
const mockedSetMeditationTodos = setMeditationTodosAction as jest.MockedFunction<
  typeof setMeditationTodosAction
>;
const mockedRedirect = redirect as jest.MockedFunction<typeof redirect>;
const mockedRevalidatePath = revalidatePath as jest.MockedFunction<typeof revalidatePath>;
const mockedKick = kickPendingTodos as jest.Mock;

/**
 * Next's own `redirect()` ends the response by throwing its control-flow error, so nothing
 * after a refused save runs. The mock has to behave the same way, or a test would see the
 * action carry on past the refusal it is meant to prove the absence of.
 */
const REDIRECT_SIGNAL = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT' });

/** Make `redirect()` throw for one test, the way it does in a real request. */
function redirecting(): void {
  mockedRedirect.mockImplementation(() => {
    throw REDIRECT_SIGNAL;
  });
}

/** A stored row whose sitting length and bells this page never shows, so a save has to carry them. */
const STORED: SettingsRow = {
  goalMinutes: 30,
  plannedMinutes: 45,
  bells: { enabled: true, offsetSec: 300, intervalSec: 600, repeat: null },
};

/** The page's element for one stored row and one query flag. */
async function renderPageElement(
  settings: SettingsRow = STORED,
  params: { error?: string } = {},
): Promise<any> {
  mockedFetchSettings.mockResolvedValue(settings);
  return MeditationSettingsPage({ searchParams: Promise.resolve(params) });
}

/** The page as it renders for one stored row and one query flag. */
async function renderPage(
  settings: SettingsRow = STORED,
  params: { error?: string } = {},
): Promise<string> {
  return renderToStaticMarkup(await renderPageElement(settings, params));
}

/** React children flattened to one array (single child, list, or mapped list). */
function childList(node: any): any[] {
  const kids = node?.props?.children;
  if (kids == null) return [];
  return (Array.isArray(kids) ? kids : [kids]).flat();
}

/** The form the page's one app group renders; its `action` is this route's single write. */
function goalForm(page: any): any {
  const [group] = childList(page);
  return DailyGoalForm(group.props);
}

/** The block the page draws between Comfort and Support. */
function goalBlock(page: any): any {
  return childList(goalForm(page))[0];
}

/** The block the page draws between the goal and the sitting log. */
function todosBlock(page: any): any {
  return childList(page)[1];
}

/** The block the page draws for the sitting log. */
function logBlock(page: any): any {
  return childList(page)[2];
}

/** The `<input>` a name addresses, as markup, so its attributes can be read. */
function inputMarkup(html: string, name: string): string {
  return new RegExp(`<input[^>]*name="${name}"[^>]*>`).exec(html)?.[0] ?? '';
}

/** The value the browser opens a named input on. */
function inputValue(html: string, name: string): string | undefined {
  return /value="([^"]*)"/.exec(inputMarkup(html, name))?.[1];
}

/** The number of minutes one attribute of a named input holds, or `undefined` when absent. */
function inputNumber(html: string, name: string, attribute: string): number | undefined {
  const found = new RegExp(`${attribute}="([^"]*)"`).exec(inputMarkup(html, name))?.[1];
  return found === undefined ? undefined : Number(found);
}

/** The `FormData` the browser would post for a one-field form. */
function formData(values: Record<string, string>): FormData {
  const data = new FormData();

  for (const [field, value] of Object.entries(values)) data.set(field, value);

  return data;
}

/**
 * The consent evidence the service serves, seeded with a sentence no build composes: the row has to
 * render what came back, so a page that drew the wording itself could not pass this.
 */
const STORED_CONSENT = {
  disclosure: 'The sentence this owner agreed to, quoted back by the service.',
  disclosureHash: 'a'.repeat(64),
  matchesCurrentWording: true,
};

/**
 * What the todos row says about its switch, in every state: one daily task, ticked when a sitting
 * brings the day to the goal. Pinned as a literal here on purpose — it is user-facing copy, and a
 * row that stops explaining the switch has to fail this file rather than quietly go blank.
 */
const TODOS_DESCRIPTION =
  'Create one daily task and tick it once a sitting brings the day to your goal.';

beforeEach(() => {
  jest.resetAllMocks();
  mockedSaveSettings.mockResolvedValue(STORED);
  mockedGetMeditationTodos.mockResolvedValue({ enabled: false, consent: null });
  mockedSetMeditationTodos.mockResolvedValue({ ok: true });
});

afterEach(cleanup);

describe('/meditation/settings through the shared shell', () => {
  it('composes one SettingsShell titled Settings, backed to /meditation, wired to meditation feedback', async () => {
    const page = await renderPageElement();

    expect(page.type).toBe(SettingsShell);
    expect(page.props.title).toBe('Settings');
    expect(page.props.backHref).toBe('/meditation');
    expect(page.props.app).toBe('meditation');
    expect(page.props.onSubmit).toBe(submitFeedbackAction);
  });

  it('adds three app groups: the Daily goal block, the Todos block, then the sitting log row', async () => {
    const page = await renderPageElement();

    expect(childList(page)).toHaveLength(3);
    const block = goalBlock(page);
    expect(block.type).toBe(SettingsBlock);
    expect(block.props.title).toBe('Meditation');
    const rows = childList(block);
    expect(rows).toHaveLength(1);
    expect(rows[0].props.label).toBe('Daily goal');
  });

  it('reaches the sitting log from a route row, not from the toolbar', async () => {
    const page = await renderPageElement();

    const logGroup = logBlock(page);
    expect(logGroup.type).toBe(SettingsBlock);
    expect(logGroup.props.title).toBe('Sitting log');
    const [logRow] = childList(logGroup);
    expect(logRow.type).toBe(SettingsRowItem);
    expect(logRow.props.label).toBe('Sitting log');
    expect(logRow.props.href).toBe('/meditation/sessions');
  });

  it('leaves Appearance, Comfort and Support to the shell', async () => {
    const html = await renderPage();

    expect(html).toContain('role="group" aria-label="Appearance"');
    expect(html).toContain('Reduce motion');
    expect(html).toContain(
      'Follows the system setting. Turn it on in iOS Settings › Accessibility.',
    );
    expect(html).toContain('Send feedback');
    expect(html).toContain('Personal Life · prototype');
  });

  it('takes the goal as a typed whole minute from 1 to 1440', async () => {
    const html = await renderPage();
    const field = inputMarkup(html, 'goalMinutes');

    expect(field).toContain('type="number"');
    expect(inputNumber(html, 'goalMinutes', 'min')).toBe(1);
    expect(inputNumber(html, 'goalMinutes', 'max')).toBe(1440);
    expect(inputNumber(html, 'goalMinutes', 'step')).toBe(1);
  });

  it('names the goal control and opens it on the stored minutes', async () => {
    const html = await renderPage();

    expect(html).toContain('name="goalMinutes"');
    expect(html).toContain('aria-label="Daily goal"');
    expect(html).toContain('Save goal');
    expect(inputValue(html, 'goalMinutes')).toBe('30');
  });

  it('carries no bells control and no sitting-length control on the route', async () => {
    const html = await renderPage();

    expect(html).not.toContain('Interval bells');
    expect(html).not.toContain('First bell at');
    expect(html).not.toContain('Bell interval');
    expect(html).not.toContain('Rings');
    expect(html).not.toContain('Sitting length');
    expect(html).not.toMatch(/name="(plannedMinutes|offsetSec|intervalSec|repeat|bellsEnabled)"/);
    // The goal is a typed field now, so the route draws no select at all.
    expect(html).not.toContain('<select');
  });

  it('saves the goal over the row the service holds, sending plannedMinutes and bells back unchanged', async () => {
    const page = await renderPageElement();
    const form = goalForm(page);

    mockedFetchSettings.mockClear();
    await form.props.action(formData({ goalMinutes: '60' }));

    expect(mockedFetchSettings).toHaveBeenCalledTimes(1);
    expect(mockedSaveSettings).toHaveBeenCalledTimes(1);
    expect(mockedSaveSettings).toHaveBeenCalledWith({
      goalMinutes: 60,
      plannedMinutes: STORED.plannedMinutes,
      bells: STORED.bells,
    });
    expect(mockedRevalidatePath).toHaveBeenCalledWith('/meditation/settings');
  });

  it('sends the typed minutes as typed, not as the fifteen they sit nearest', async () => {
    const page = await renderPageElement();

    await goalForm(page).props.action(formData({ goalMinutes: '23' }));

    expect(mockedSaveSettings).toHaveBeenCalledWith({ ...STORED, goalMinutes: 23 });
  });

  it('refuses an empty or out-of-range field instead of writing it', async () => {
    redirecting();
    const page = await renderPageElement();
    const saveGoal = goalForm(page).props.action;

    await expect(saveGoal(formData({ goalMinutes: '' }))).rejects.toThrow('NEXT_REDIRECT');
    await expect(saveGoal(formData({ goalMinutes: '1441' }))).rejects.toThrow('NEXT_REDIRECT');

    expect(mockedSaveSettings).not.toHaveBeenCalled();
    expect(mockedRedirect).toHaveBeenCalledTimes(2);
    expect(mockedRedirect).toHaveBeenCalledWith('/meditation/settings?error=save');
  });

  it('sends a refused write back to the page flagged instead of reporting a save', async () => {
    redirecting();
    mockedSaveSettings.mockRejectedValue(new Error('meditation-service is down'));

    const page = await renderPageElement();

    await expect(goalForm(page).props.action(formData({ goalMinutes: '60' }))).rejects.toThrow(
      'NEXT_REDIRECT',
    );

    expect(mockedRedirect).toHaveBeenCalledWith('/meditation/settings?error=save');
  });

  it('shows the refused write as the banner, and only under the flag', async () => {
    expect(await renderPage(STORED, { error: 'save' })).toContain(
      'Could not save your settings. Try again.',
    );
    expect(await renderPage()).not.toContain('Could not save your settings.');
  });
});

/**
 * The save's second obligation: meditation-service enqueued a `todos.rename` inside the goal
 * write, so the action owes the queue a drain. Order is the whole point — a kick that ran before
 * the write, or one that ran after a refusal, would deliver a rename for a goal that never landed
 * — and `/todos` has to be revalidated or the renamed row stays a stale list entry.
 */
describe('the goal save drains the rename it caused', () => {
  /** The goal form's action, as the page renders it for the stored row. */
  async function goalSaveAction(): Promise<(form: FormData) => Promise<void>> {
    return goalForm(await renderPageElement()).props.action;
  }

  it('kicks the drain once, after the goal write resolved', async () => {
    const saveGoal = await goalSaveAction();

    await saveGoal(formData({ goalMinutes: '60' }));

    expect(mockedKick).toHaveBeenCalledTimes(1);
    expect(mockedKick.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockedSaveSettings.mock.invocationCallOrder[0],
    );
  });

  it('revalidates the todos list the rename changes, as well as the settings screen', async () => {
    const saveGoal = await goalSaveAction();

    await saveGoal(formData({ goalMinutes: '60' }));

    expect(mockedRevalidatePath).toHaveBeenCalledWith('/meditation/settings');
    expect(mockedRevalidatePath).toHaveBeenCalledWith('/todos');
  });

  it('kicks nothing and revalidates nothing when the write is refused', async () => {
    redirecting();
    mockedSaveSettings.mockRejectedValue(new Error('meditation-service is down'));
    const saveGoal = await goalSaveAction();

    await expect(saveGoal(formData({ goalMinutes: '60' }))).rejects.toThrow('NEXT_REDIRECT');

    expect(mockedKick).not.toHaveBeenCalled();
    expect(mockedRevalidatePath).not.toHaveBeenCalled();
  });
});

describe('the todos block on /meditation/settings', () => {
  it('is one row whose control is the switch, with no route of its own', async () => {
    const block = todosBlock(await renderPageElement());
    const [todosRow] = childList(block);

    expect(block.type).toBe(SettingsBlock);
    expect(todosRow.props.label).toBe('Daily task');
    expect(todosRow.props.href).toBeUndefined();
    expect(todosRow.props.control.type).toBe(MeditationTodoSwitch);
  });

  it('seeds the switch from the state the service reports', async () => {
    mockedGetMeditationTodos.mockResolvedValue({ enabled: true, consent: STORED_CONSENT });
    const block = todosBlock(await renderPageElement());

    expect(childList(block)[0].props.control.props.enabled).toBe(true);
  });

  it('describes what the switch does while the integration is off', async () => {
    const [todosRow] = childList(todosBlock(await renderPageElement()));

    // An off integration has no stored disclosure, but the row still has to say what turning the
    // switch on would do — a bare label and a switch explain nothing.
    expect(todosRow.props.description).toBe(TODOS_DESCRIPTION);
  });

  it('describes the switch instead of repeating the consent the owner agreed to', async () => {
    mockedGetMeditationTodos.mockResolvedValue({ enabled: true, consent: STORED_CONSENT });
    const [todosRow] = childList(todosBlock(await renderPageElement()));

    // Equality, not containment: a matching stored sentence must not be appended to the fixed one
    // either: the consent is evidence of what was accepted, not helper text beside a switch.
    expect(todosRow.props.description).toBe(TODOS_DESCRIPTION);
  });

  it('quotes the stored sentence and says it changed once the wording moves on', async () => {
    mockedGetMeditationTodos.mockResolvedValue({
      enabled: true,
      consent: { ...STORED_CONSENT, matchesCurrentWording: false },
    });
    const [todosRow] = childList(todosBlock(await renderPageElement()));
    const description: string = todosRow.props.description;

    // The stored sentence is the fetched one, so a page quoting this build's constant instead of
    // what the service answered fails here; the note is the reason the stored hash is kept at all.
    expect(description).toContain(TODOS_DESCRIPTION);
    expect(description).toContain(STORED_CONSENT.disclosure);
    expect(description).toContain('This wording has since changed.');
  });

  it('says the state could not be read instead of seeding a switch that reports success', async () => {
    mockedGetMeditationTodos.mockRejectedValue(new Error('meditation-service is down'));
    const [todosRow] = childList(todosBlock(await renderPageElement()));
    const control = todosRow.props.control;

    expect(control.type).toBe(StatusText);
    expect(control.props.children).toContain('Reload to try again.');
    // An unread state replaces the control, never the explanation: the row still says what the
    // switch does.
    expect(todosRow.props.description).toBe(TODOS_DESCRIPTION);
  });

  it('renders the switch from @life/ui, never a raw control', async () => {
    const html = await renderPage();

    expect(html).toContain('data-slot="switch"');
    expect(html).toContain('aria-label="Create a daily meditation task"');
    // The row is a bare label row plus a control: no anchor, so no chevron.
    expect(html).toContain('>Daily task<');
  });
});

describe('MeditationTodoSwitch', () => {
  /** The control as a browser finds it — by the accessible name the atom gives it. */
  const switchControl = () =>
    screen.getByRole<HTMLButtonElement>('switch', { name: 'Create a daily meditation task' });

  it('opens on the state the server read', () => {
    render(<MeditationTodoSwitch enabled={true} />);

    expect(switchControl().getAttribute('aria-checked')).toBe('true');
  });

  it('moves on the press, before the write answers', async () => {
    let settle: (result: { ok: true }) => void = () => undefined;
    mockedSetMeditationTodos.mockReturnValue(new Promise((resolve) => (settle = resolve)));

    render(<MeditationTodoSwitch enabled={false} />);
    fireEvent.click(switchControl());

    await waitFor(() => expect(switchControl().getAttribute('aria-checked')).toBe('true'));
    expect(mockedSetMeditationTodos).toHaveBeenCalledWith(true);

    await act(async () => settle({ ok: true }));
  });

  it('goes back and says why when the write fails', async () => {
    mockedSetMeditationTodos.mockResolvedValue({
      ok: false,
      message: 'meditation-service is down',
    });

    render(<MeditationTodoSwitch enabled={false} />);
    fireEvent.click(switchControl());

    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe('meditation-service is down'),
    );
    expect(switchControl().getAttribute('aria-checked')).toBe('false');
  });

  it('disables the control for the flight, so a second press cannot race the first', async () => {
    let settle: (result: { ok: true }) => void = () => undefined;
    mockedSetMeditationTodos.mockReturnValue(new Promise((resolve) => (settle = resolve)));

    render(<MeditationTodoSwitch enabled={false} />);
    fireEvent.click(switchControl());

    await waitFor(() => expect(switchControl().disabled).toBe(true));

    await act(async () => settle({ ok: true }));
    await waitFor(() => expect(switchControl().disabled).toBe(false));
  });
});
