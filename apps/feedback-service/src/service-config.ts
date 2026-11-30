import type { VerifierEnvNames } from '@life/service-kit';

/** Env var names this service feeds into the shared JWT verifier. */
export const VERIFIER_ENV: VerifierEnvNames = {
  jwksUrlEnv: 'FEEDBACK_IDP_JWKS_URL',
  audienceEnv: 'FEEDBACK_SERVICE_AUDIENCE',
};

/** Env var holding the base64 32-byte master key (fail-closed bootstrap). */
export const MASTER_KEY_ENV = 'FEEDBACK_MASTER_KEY';

/**
 * The Postgres connection string, assembled here rather than in compose.
 *
 * Compose used to interpolate the password straight into a `postgresql://` URL,
 * which put the secret in the URL as well as in its own variable: one string the
 * environment exposes, a driver prints when a connect fails, and `ps` can show on
 * a bad argument. Compose now passes the parts and this function builds the URL,
 * so the password only ever travels as its own variable.
 *
 * `FEEDBACK_DB_URL` still wins when it is set: a host-run dev service and the
 * e2e harness both point it at a loopback-mapped server instead of the compose
 * network. The parts carry no defaults for user, password or host, so a
 * half-configured service fails the boot instead of failing a query later.
 */
export function databaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.FEEDBACK_DB_URL?.trim();
  if (explicit) return explicit;

  const user = encodeURIComponent(required(env, 'FEEDBACK_DB_USER'));
  const password = encodeURIComponent(required(env, 'FEEDBACK_DB_PASSWORD'));
  const host = required(env, 'FEEDBACK_DB_HOST');
  const port = env.FEEDBACK_DB_PORT?.trim() || '5432';
  const name = env.FEEDBACK_DB_NAME?.trim() || 'feedback';

  return `postgresql://${user}:${password}@${host}:${port}/${name}`;
}

/**
 * The broker connection string, assembled the same way and for the same reason as
 * `databaseUrl`.
 *
 * A missing broker is a supported state — the publisher stays unconfigured and
 * reports it on the first publish instead of failing the boot — so this returns
 * `undefined` rather than throwing when no host is given. `RABBITMQ_URL` still
 * wins when it is set, for a host-run dev service and for a suite that deletes it
 * to keep the publisher out of the way.
 */
export function brokerUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.RABBITMQ_URL?.trim();
  if (explicit) return explicit;

  const host = env.FEEDBACK_RABBITMQ_HOST?.trim();
  if (!host) return undefined;

  const user = encodeURIComponent(env.FEEDBACK_RABBITMQ_USER?.trim() || 'feedback');
  const password = encodeURIComponent(required(env, 'FEEDBACK_RABBITMQ_PASSWORD'));
  const port = env.FEEDBACK_RABBITMQ_PORT?.trim() || '5672';

  return `amqp://${user}:${password}@${host}:${port}`;
}

/**
 * A required env var, or the boot failure that names it. The message keeps the
 * shape the old module-level check used (`FEEDBACK_DB_URL is not set`), so an
 * operator greps for the variable they forgot rather than for a stack trace.
 */
function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}
