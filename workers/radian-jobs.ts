// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- Wrangler generates the global Env declaration.
/// <reference path="./worker-configuration.d.ts" />

import { dispatchDueJobs, processQueueBatch, type QueueBatchLike } from '../functions/lib/radian-api/jobs-worker';
import { drainMediaCleanup, type MediaCleanupBucket } from '../functions/lib/radian-api/media-cleanup';
import { cleanupExpiredOperationalRecords } from '../functions/lib/radian-api/retention-cleanup';
import { flushPairCleanup, type PairR2Bucket } from '../functions/lib/pairing/v2';
import type { PushEnvironment } from '../functions/lib/radian-api/push';

interface ScheduledControllerLike { cron: string }
interface ExecutionContextLike { waitUntil(promise: Promise<unknown>): void }
type WorkerBindings = Env & PushEnvironment & { MEDIA_BUCKET?: MediaCleanupBucket; PAIR_OBJECTS?: PairR2Bucket };

const MINUTE_CRON = '* * * * *';
const HOURLY_CRON = '0 * * * *';

const runScheduledTask = async (task: string, cron: string, work: () => Promise<unknown>): Promise<void> => {
  const startedAt = Date.now();
  try {
    await work();
  } catch (error: unknown) {
    console.error('Scheduled task failed', {
      task,
      cron,
      durationMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error && error.stack ? error.stack.slice(0, 1000) : undefined,
    });
  }
};

export default {
  queue(batch: QueueBatchLike, env: WorkerBindings): Promise<void> {
    return processQueueBatch(batch, env);
  },
  scheduled(controller: ScheduledControllerLike, env: WorkerBindings, context: ExecutionContextLike): void {
    const cron = controller.cron;
    if (cron !== HOURLY_CRON && env.PUSH_QUEUE) {
      context.waitUntil(runScheduledTask('dispatchDueJobs', cron, () => dispatchDueJobs(env.DB, env.PUSH_QUEUE!)));
    }
    if (cron !== MINUTE_CRON) {
      if (env.MEDIA_BUCKET) context.waitUntil(runScheduledTask('drainMediaCleanup', cron, () => drainMediaCleanup(env.DB, env.MEDIA_BUCKET!)));
      if (env.PAIR_OBJECTS) context.waitUntil(runScheduledTask('flushPairCleanup', cron, () => flushPairCleanup(env.DB, env.PAIR_OBJECTS!)));
      context.waitUntil(runScheduledTask('cleanupExpiredOperationalRecords', cron, () => cleanupExpiredOperationalRecords(env.DB)));
    }
  },
};
