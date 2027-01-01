export interface D1ResultLike {
  success: boolean;
  meta?: { changes?: number; last_row_id?: number };
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<D1ResultLike>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch(statements: D1PreparedStatementLike[]): Promise<D1ResultLike[]>;
}

export interface RateLimiterLike {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface JobQueueLike {
  send(message: { jobId: string }, options?: { delaySeconds: number }): Promise<unknown>;
}

export interface R2ObjectLike {
  body: ReadableStream<Uint8Array>;
  size: number;
  httpMetadata?: { contentType?: string };
  httpEtag?: string;
  writeHttpMetadata?(headers: Headers): void;
}

export interface R2BucketLike {
  get(key: string): Promise<R2ObjectLike | null>;
  head(key: string): Promise<{ size: number } | null>;
  put(key: string, value: Uint8Array | ArrayBuffer | ArrayBufferView | ReadableStream, options?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> }): Promise<unknown>;
  delete(key: string | string[]): Promise<void>;
}

export interface SyncEnv {
  DB?: D1DatabaseLike;
  AUTH_RATE_LIMITER?: RateLimiterLike;
  MEDIA_BUCKET?: R2BucketLike;
  PAIR_OBJECTS?: R2BucketLike;
  PUSH_QUEUE?: JobQueueLike;
  JOB_DLQ_QUEUE?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  MEDIA_IMAGE_MB?: string;
  MEDIA_GIF_MB?: string;
  MEDIA_VIDEO_MB?: string;
  MEDIA_QUOTA_MB?: string;
  SESSION_SECRET?: string;
  WEBAUTHN_RP_ID?: string;
  WEBAUTHN_RP_NAME?: string;
  WEBAUTHN_ORIGIN?: string;
  MCP_ORIGIN?: string;
  UMAMI_ORIGIN?: string;
  PASSWORD_LOGIN?: string;
  INVITE_ONLY?: string;
  FIRST_USER_ADMIN?: string;
  ADMIN_UIDS?: string;
  AUDIT_LOG?: string;
  AUDIT_MAX?: string;
  AUDIT_DAYS?: string;
  AUDIT_IP?: string;
  ALLOW_GUEST?: string;
  ADMIN_DATA_VIEW?: string;
}

export interface SyncContext {
  request: Request;
  env: SyncEnv;
}
