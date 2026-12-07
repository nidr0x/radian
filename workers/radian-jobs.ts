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

const runScheduledTask = async (task: string, work: () => Promise<unknown>): Promise<void> => {
  try {
    await work();
  } catch (error: unknown) {
    console.error('Scheduled task failed', {
      task,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

export default {
  queue(batch: QueueBatchLike, env: WorkerBindings): Promise<void> {
    return processQueueBatch(batch, env);
  },
  scheduled(_controller: ScheduledControllerLike, env: WorkerBindings, context: ExecutionContextLike): void {
    if (env.PUSH_QUEUE) context.waitUntil(runScheduledTask('dispatchDueJobs', () => dispatchDueJobs(env.DB, env.PUSH_QUEUE!)));
    if (env.MEDIA_BUCKET) context.waitUntil(runScheduledTask('drainMediaCleanup', () => drainMediaCleanup(env.DB, env.MEDIA_BUCKET!)));
    if (env.PAIR_OBJECTS) context.waitUntil(runScheduledTask('flushPairCleanup', () => flushPairCleanup(env.DB, env.PAIR_OBJECTS!)));
    context.waitUntil(runScheduledTask('cleanupExpiredOperationalRecords', () => cleanupExpiredOperationalRecords(env.DB)));
  },
};
