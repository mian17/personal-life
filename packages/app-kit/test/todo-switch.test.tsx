import { act, fireEvent, render, screen } from '@testing-library/react';
import { TodoSwitch, type TodoSwitchResult } from '../src/todo-switch';

/**
 * `TodoSwitch` is the one switch every app draws for its todo integration, so what is pinned
 * here is the behaviour a surface inherits by composing it: it opens on the state the server
 * read, moves before the write answers, refuses a second press while the first is in flight,
 * and either stays moved or returns to the stored state with the reason the write gave.
 */

const LABEL = 'Meditation todos';

const REFUSAL = 'The meditation service is not reachable right now.';

/**
 * A write seam whose answer the test delivers, so "in flight" is a state the test can stand in
 * and look at instead of one a timer has to be guessed past.
 */
function pendingWrite() {
  let answer: (result: TodoSwitchResult) => void = () => {};
  const setTodos = jest.fn(
    () =>
      new Promise<TodoSwitchResult>((resolve) => {
        answer = resolve;
      }),
  );

  return { setTodos, answerWith: (result: TodoSwitchResult) => answer(result) };
}

/** The control found the way a screen reader finds it: by its role and the label it was given. */
function control(): HTMLButtonElement {
  return screen.getByRole('switch', { name: LABEL }) as HTMLButtonElement;
}

function isOn(): boolean {
  return control().getAttribute('aria-checked') === 'true';
}

describe('TodoSwitch', () => {
  it.each([true, false])('opens on the state the server read (enabled: %s)', (enabled) => {
    render(<TodoSwitch label={LABEL} enabled={enabled} setTodos={jest.fn()} />);

    expect(control().getAttribute('aria-checked')).toBe(String(enabled));
  });

  it('writes the flipped value when pressed', async () => {
    const write = pendingWrite();
    render(<TodoSwitch label={LABEL} enabled={false} setTodos={write.setTodos} />);

    fireEvent.click(control());

    expect(write.setTodos).toHaveBeenCalledWith(true);
    await act(async () => {
      write.answerWith({ ok: true });
    });
  });

  it('closes while the write is in flight, showing what was asked for, so a second press cannot race the first', async () => {
    const write = pendingWrite();
    render(<TodoSwitch label={LABEL} enabled={false} setTodos={write.setTodos} />);

    fireEvent.click(control());

    expect(control().disabled).toBe(true);
    expect(isOn()).toBe(true);
    await act(async () => {
      write.answerWith({ ok: true });
    });
  });

  it('returns to the stored state and shows why when the write is refused', async () => {
    const write = pendingWrite();
    render(<TodoSwitch label={LABEL} enabled={false} setTodos={write.setTodos} />);

    fireEvent.click(control());
    expect(isOn()).toBe(true);

    await act(async () => {
      write.answerWith({ ok: false, message: REFUSAL });
    });

    expect(isOn()).toBe(false);
    expect(control().disabled).toBe(false);
    expect(screen.getByRole('status').textContent).toBe(REFUSAL);
  });

  it('stays moved and reports nothing when the write lands', async () => {
    const write = pendingWrite();
    render(<TodoSwitch label={LABEL} enabled={false} setTodos={write.setTodos} />);

    fireEvent.click(control());
    await act(async () => {
      write.answerWith({ ok: true });
    });

    expect(isOn()).toBe(true);
    expect(control().disabled).toBe(false);
    expect(screen.queryByRole('status')).toBeNull();
  });
});
