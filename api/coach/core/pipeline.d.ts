export interface CoachAdapterLike {
  id?: string;
  invoke?: (...args: unknown[]) => Promise<unknown>;
  listModels?: (...args: unknown[]) => Promise<unknown>;
  [key: string]: unknown;
}

export type CoachPipelineResult =
  | { ok: false; errorClass?: string; detail?: string }
  | { ok: true; nochange: true; reading?: string }
  | { ok: true; nochange?: false; result: Record<string, unknown> };

export function runPipeline(opts: {
  adapter: CoachAdapterLike | null;
  cfg: { provider: string; providerOptions: Record<string, Record<string, unknown>> };
  kind: 'create' | 'review' | 'debrief';
  payload: Record<string, unknown>;
  model: string | null;
  timeoutMs: number;
  invokeOpts?: Record<string, unknown>;
}): Promise<CoachPipelineResult>;
