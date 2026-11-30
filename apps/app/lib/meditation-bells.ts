/**
 * The bells of a sitting (`SPEC-meditation-app` §5): when the interval bowls ring, the sheet's
 * own arithmetic, and the recordings they play — a bowl for each interval, a gong when the
 * sitting reaches its planned length.
 *
 * Fire times are absolute (`offset + n × interval`), never accumulated, so the n-th bowl
 * lands where the arithmetic says no matter how late a frame or a timer arrives.
 *
 * Web Audio gives a page no sound until its context has been created or resumed inside a user
 * gesture, and a context opened at the strike itself is refused — which is why `primeSittingAudio`
 * runs from the Start tap, while that tap still counts. The device's ringer switch is obeyed too:
 * a muted phone plays nothing however correct this code is, so a silent sitting is not on its own
 * proof of a fault here.
 */
import { MEDITATION_MINUTE_STEP, type BellChoice } from './meditation-clock';

/** One sitting's bell settings: when the first rings, how often, and how many. */
export interface BellSchedule {
  durationSec: number;
  offsetSec: number;
  intervalSec: number;
  /** `null` rings until the sitting ends; a number caps the count. */
  repeat: number | null;
}

/** The sheet's working copy: the offset in seconds, the interval in whole minutes. */
export interface BellsDraft {
  enabled: boolean;
  offsetSec: number;
  intervalMin: number;
  repeat: number | null;
}

/** The three offset fields' parts, in the units the sheet draws them in. */
export interface OffsetParts {
  hours: number;
  minutes: number;
  seconds: number;
}

const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;

/** The three fields' bounds: hours 0–23, minutes and seconds 0–59 (spec C2). */
export const OFFSET_PART_MAX = { hours: 23, minutes: 59, seconds: 59 } as const;

/** The service's own ceiling: 23:59:59, the last second of a day (spec C2). */
export const OFFSET_MAX_SEC =
  OFFSET_PART_MAX.hours * SECONDS_PER_HOUR +
  OFFSET_PART_MAX.minutes * SECONDS_PER_MINUTE +
  OFFSET_PART_MAX.seconds;

/** The fire times of the interval bells, in seconds after the sitting starts. */
export function intervalBellTimes({
  durationSec,
  offsetSec,
  intervalSec,
  repeat,
}: BellSchedule): number[] {
  if (intervalSec <= 0) return [];
  if (offsetSec >= durationSec) return [];

  const ringCount = repeat ?? Infinity;
  const times: number[] = [];

  for (let index = 0; index < ringCount; index += 1) {
    const fireAtSec = offsetSec + index * intervalSec;
    if (fireAtSec >= durationSec) break;
    times.push(fireAtSec);
  }

  return times;
}

/** The sheet's draft, read from the bells the service holds: seconds in, whole minutes out. */
export function draftFrom(bells: BellChoice): BellsDraft {
  return {
    enabled: bells.enabled,
    offsetSec: bells.offsetSec,
    intervalMin: Math.round(bells.intervalSec / SECONDS_PER_MINUTE),
    repeat: bells.repeat,
  };
}

/** The draft as the settings row stores it — the one place whole minutes become seconds. */
export function bellsFrom(draft: BellsDraft): BellChoice {
  return {
    enabled: draft.enabled,
    offsetSec: draft.offsetSec,
    intervalSec: draft.intervalMin * SECONDS_PER_MINUTE,
    repeat: draft.repeat,
  };
}

/** Seconds after the start, split into the three fields the sheet draws. */
export function offsetParts(offsetSec: number): OffsetParts {
  return {
    hours: Math.floor(offsetSec / SECONDS_PER_HOUR),
    minutes: Math.floor((offsetSec % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE),
    seconds: offsetSec % SECONDS_PER_MINUTE,
  };
}

/**
 * The three fields read back as seconds. Each part is clamped to its own bound and the sum to
 * a day, so a typed 90 into the minutes field lands on 23:59:59 rather than rolling the hours.
 */
export function offsetFromParts(parts: OffsetParts): number {
  const hours = clampPart(parts.hours, OFFSET_PART_MAX.hours);
  const minutes = clampPart(parts.minutes, OFFSET_PART_MAX.minutes);
  const seconds = clampPart(parts.seconds, OFFSET_PART_MAX.seconds);
  const offsetSec = hours * SECONDS_PER_HOUR + minutes * SECONDS_PER_MINUTE + seconds;
  return Math.min(offsetSec, OFFSET_MAX_SEC);
}

/** The offset one ± press moves: a whole minute, clamped at zero and at the last second. */
export function stepOffset(offsetSec: number, minutes: number): number {
  const moved = offsetSec + minutes * SECONDS_PER_MINUTE;
  return Math.min(Math.max(moved, 0), OFFSET_MAX_SEC);
}

/** The interval one press moves: one minute on the shared grid, clamped at either end of it. */
export function stepInterval(intervalMin: number, steps: number): number {
  const moved = intervalMin + steps * MEDITATION_MINUTE_STEP.step;
  return Math.min(Math.max(moved, MEDITATION_MINUTE_STEP.floor), MEDITATION_MINUTE_STEP.ceiling);
}

/** The offset in words, for the summary: `2 h`, `1 min 30 sec`, `0 min` when it is nothing. */
export function formatOffset(offsetSec: number): string {
  const { hours, minutes, seconds } = offsetParts(offsetSec);
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours} h`);
  if (minutes > 0) parts.push(`${minutes} min`);
  if (seconds > 0) parts.push(`${seconds} sec`);
  return parts.length > 0 ? parts.join(' ') : '0 min';
}

/** The draft as the schedule one sitting rings from. */
export function scheduleOf(draft: BellsDraft, sessionMinutes: number): BellSchedule {
  return {
    durationSec: sessionMinutes * SECONDS_PER_MINUTE,
    offsetSec: draft.offsetSec,
    intervalSec: draft.intervalMin * SECONDS_PER_MINUTE,
    repeat: draft.repeat,
  };
}

/**
 * The sheet's live summary: what the draft will do in a sitting this long. It is derived from
 * the draft on every press, never from what the service holds, and it says so when the schedule
 * yields nothing inside the sitting's own length.
 */
export function describeSchedule(draft: BellsDraft, sessionMinutes: number): string {
  if (!draft.enabled) return 'No interval bells. Only the ending gong.';

  const repeat = draft.repeat === null ? 'unlimited' : `${draft.repeat}×`;
  const offset = formatOffset(draft.offsetSec);
  const schedule = `Bowl every ${draft.intervalMin} min, starting after ${offset}, ${repeat}`;

  const bowls = intervalBellTimes(scheduleOf(draft, sessionMinutes)).length;
  if (bowls === 0) return `${schedule} — no bowl will sound in a ${sessionMinutes} min session.`;
  return `${schedule}. ${bowls} ${bowls === 1 ? 'bowl' : 'bowls'} this session.`;
}

/**
 * Rings the bells the schedule asks for while the sitting runs. The returned function
 * silences what has not rung yet — the caller stops a sitting that ended early.
 */
export function ringIntervalBells(schedule: BellSchedule): () => void {
  const pendingTimers = intervalBellTimes(schedule).map((fireAtSec) =>
    setTimeout(ringBell, fireAtSec * 1000),
  );

  return () => pendingTimers.forEach(clearTimeout);
}

/** The two recordings a sitting rings, served by Next from `public/sounds`. */
const BOWL_RECORDING = '/sounds/bowl.mp3';
const GONG_RECORDING = '/sounds/gong.mp3';

type Recording = typeof BOWL_RECORDING | typeof GONG_RECORDING;

/**
 * The page's one audio context and each recording's decoded buffer. Kept for the life of the page
 * and never closed: one visit may sit more than once, and a closed context would need a fresh
 * gesture before the next gong could sound.
 */
let pageContext: AudioContext | null = null;
const decodedBuffers = new Map<Recording, Promise<AudioBuffer | null>>();

/** The interval bell: one bowl. */
function ringBell(): void {
  void playRecording(BOWL_RECORDING);
}

/**
 * The ending bell: the gong a sitting rings as it reaches its planned length. It plays on the
 * page's own audio context, so the panel unmounting the instant it rings cannot cut it off.
 */
export function ringGong(): void {
  void playRecording(GONG_RECORDING);
}

/**
 * The Start gesture unlocks audio, so the gong at the sitting's end is not a blocked autoplay. It
 * also decodes both recordings here, because a fetch at ring time could land the gong late.
 */
export function primeSittingAudio(): void {
  if (audioIsUnavailable()) return;

  pageContext ??= openPageContext();
  if (pageContext === null) return;

  resumePageContext(pageContext);
  void decodedBuffer(pageContext, BOWL_RECORDING);
  void decodedBuffer(pageContext, GONG_RECORDING);
}

/**
 * Starts one strike and returns at once. The first strike of a recording fetches and decodes it;
 * every later strike reuses the decoded buffer. A browser without Web Audio, or a fetch or decode
 * that fails, is silence the sitting never hears about.
 */
async function playRecording(recording: Recording): Promise<void> {
  if (audioIsUnavailable()) return;

  pageContext ??= openPageContext();
  if (pageContext === null) return;

  const buffer = await decodedBuffer(pageContext, recording);
  if (buffer === null) return;

  try {
    strike(pageContext, buffer);
  } catch {
    return;
  }
}

function openPageContext(): AudioContext | null {
  try {
    return new AudioContext();
  } catch {
    return null;
  }
}

/** A browser without Web Audio simply has no bell; no caller hears about it. */
function audioIsUnavailable(): boolean {
  return typeof window === 'undefined' || typeof AudioContext === 'undefined';
}

/** Each recording decoded once: a one-minute interval never refetches a 296 KB bowl. */
function decodedBuffer(context: AudioContext, recording: Recording): Promise<AudioBuffer | null> {
  const cached = decodedBuffers.get(recording);
  if (cached !== undefined) return cached;

  // A failure is not cached: a later strike retries rather than staying silent for the page.
  const loading = decodeRecording(context, recording).then((buffer) => {
    if (buffer === null) decodedBuffers.delete(recording);
    return buffer;
  });
  decodedBuffers.set(recording, loading);
  return loading;
}

async function decodeRecording(
  context: AudioContext,
  recording: Recording,
): Promise<AudioBuffer | null> {
  try {
    const response = await fetch(recording);
    if (!response.ok) return null;
    return await context.decodeAudioData(await response.arrayBuffer());
  } catch {
    return null;
  }
}

/** One strike is its own source node, so a bowl still ringing is never cut by the next strike. */
function strike(context: AudioContext, buffer: AudioBuffer): void {
  resumePageContext(context);

  const source = context.createBufferSource();
  const gain = context.createGain();
  source.buffer = buffer;
  source.connect(gain);
  gain.connect(context.destination);
  source.start();
}

/**
 * Brings the page's context back to running, and says so when the browser refuses. Pomodoro resumes
 * with no handling at all; here the warn is deliberate, because an un-resumable context was
 * misdiagnosed as a missing recording and then as a muted device.
 */
function resumePageContext(context: AudioContext): void {
  if (context.state === 'running') return;

  void context.resume().catch(() => {
    console.warn('The audio context could not be resumed, so a bell may be silent.');
  });
}

/** One field's part, on whole numbers inside its own bound: a typed 90 is its 59, not a roll-over. */
function clampPart(value: number, max: number): number {
  return Math.min(Math.max(Math.round(value), 0), max);
}
