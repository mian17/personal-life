'use client';

import { useState } from 'react';
import { StatusText, Switch } from '@life/ui';

/** What a surface's write seam answers: the switch stayed moved, or why it did not. */
export type TodoSwitchResult = { ok: true } | { ok: false; message: string };

export interface TodoSwitchProps {
  /** The switch's accessible name; the surface's own wording, frozen once it ships. */
  label: string;
  /** The state the server read, so the control opens on what is stored rather than on a guess. */
  enabled: boolean;
  /**
   * The surface's write seam — a server action that returns rather than throws, so a refused
   * write arrives here as a message instead of a rejected promise nothing would catch.
   */
  setTodos: (next: boolean) => Promise<TodoSwitchResult>;
}

/**
 * The on/off switch every app draws for its todo integration (`SPEC-todo-origin` assumption 12),
 * one implementation for all of them: the surface supplies its wording and its write seam, and
 * gets the optimistic, revert-on-failure behaviour that reads the same everywhere.
 *
 * The switch is optimistic because a control that waits for a round trip before showing what the
 * user just did reads as broken; it reverts on failure because one that stays moved after a
 * failed write lies. The revert goes to the state the server still holds rather than to the value
 * before the press — another tab may have moved it, and the server is the one that knows.
 *
 * `busy` disables the control for the duration so a second press cannot race the first: the
 * integration is one row per owner, so the last write wins and two in flight would leave the
 * screen disagreeing with the database.
 *
 * Composition is `@life/ui` only — `Switch` for the control, `StatusText` for the one failure
 * line — so no surface here owns any visual language of its own (Contract 1).
 */
export function TodoSwitch({ label, enabled, setTodos }: Readonly<TodoSwitchProps>) {
  const [on, setOn] = useState(enabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle(next: boolean) {
    setBusy(true);
    setError(null);
    setOn(next);
    const result = await setTodos(next);
    setBusy(false);
    if (!result.ok) {
      setOn(!next);
      setError(result.message);
    }
  }

  return (
    <>
      <Switch
        label={label}
        checked={on}
        disabled={busy}
        onCheckedChange={(next) => void toggle(next)}
      />
      {error !== null && <StatusText>{error}</StatusText>}
    </>
  );
}
