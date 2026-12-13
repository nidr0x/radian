import { json } from '../../lib/auth';
import { requireAdmin } from '../../lib/radian-api/admin';
import type { D1DatabaseLike, SyncContext } from '../../types';

type HealthEnv = SyncContext['env'] & {
  MEDIA_BUCKET?: unknown;
  PAIR_OBJECTS?: unknown;
  PUSH_QUEUE?: unknown;
};

const countWhere = async (database: D1DatabaseLike, sql: string, ...bindings: unknown[]): Promise<number> => {
  const row = await database.prepare(sql).bind(...bindings).first<{ total: number }>();
  return Number(row?.total ?? 0);
};

export const onRequestGet = async (context: SyncContext): Promise<Response> => {
  const admin = await requireAdmin(context);
  if (admin instanceof Response) return admin;
  const database = admin.env.DB!;
  const env = admin.env as HealthEnv;
  const now = new Date();
  const staleRunningBefore = new Date(now.getTime() - 16 * 60_000).toISOString();
  const failedSince = new Date(now.getTime() - 24 * 60 * 60_000).toISOString();
  const staleClaimBefore = new Date(now.getTime() - 5 * 60_000).toISOString();

  const [queuedJobs, staleRunningJobs, failedJobsLast24h, pendingMediaCleanup, staleMediaCleanupClaims] = await Promise.all([
    countWhere(database, "SELECT COUNT(*) AS total FROM gym_durable_jobs WHERE status = 'queued'"),
    countWhere(database, "SELECT COUNT(*) AS total FROM gym_durable_jobs WHERE status = 'running' AND updated_at <= ?", staleRunningBefore),
    countWhere(database, "SELECT COUNT(*) AS total FROM gym_durable_jobs WHERE status = 'failed' AND updated_at >= ?", failedSince),
    countWhere(database, 'SELECT COUNT(*) AS total FROM gym_media_cleanup_objects'),
    countWhere(database, 'SELECT COUNT(*) AS total FROM gym_media_cleanup_objects WHERE deleting_at IS NOT NULL AND deleting_at <= ?', staleClaimBefore),
  ]);

  return json({
    ok: true,
    service: 'radian',
    checkedAt: now.toISOString(),
    bindings: {
      database: Boolean(env.DB),
      mediaBucket: Boolean(env.MEDIA_BUCKET),
      pairObjects: Boolean(env.PAIR_OBJECTS),
      pushQueue: Boolean(env.PUSH_QUEUE),
      authRateLimiter: Boolean(env.AUTH_RATE_LIMITER),
    },
    backlog: {
      queuedJobs,
      staleRunningJobs,
      failedJobsLast24h,
      pendingMediaCleanup,
      staleMediaCleanupClaims,
    },
  });
};
