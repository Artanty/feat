/**
 * Type declarations for the stat-event feature (back/spec/stat-event.md).
 * Settings mirror the FEAT_STAT_EVENT_* env rows, lowercased by the backend-slots loader.
 */
export interface StatEventSettings {
  /** absolute http(s) URL of the stat /add-event endpoint; ${ENV} refs allowed (FEAT_STAT_EVENT_TARGET; default ${STAT_URL}/add-event) */
  target?: string;
  /** stage to report (FEAT_STAT_EVENT_STAGE; default RUNTIME_START) */
  stage?: string;
  /** outbound budget seconds per attempt (FEAT_STAT_EVENT_TIMEOUT_S; default 10) */
  timeout_s?: string;
  /** loader slot value (free-form for attach-kind features) */
  slot?: string;
  /** env used for ${UPPER_SNAKE} expansion + deploy identity (default process.env) */
  env?: Record<string, string | undefined>;
}

export interface StatEventRequest {
  url: string;
  stage: string;
  payload: {
    projectId: string;
    namespace: string;
    stage: string;
    eventData: string;
    workflowRunId?: string;
    commitMessage?: string;
  };
  timeoutS: number;
}

/** Build the boot event request. Pure; throws Error on misconfiguration. */
export function buildStatEventRequest(settings?: StatEventSettings, env?: Record<string, string | undefined>): StatEventRequest;

/** Null = report this boot; a string = human-readable reason it is not a deploy (local dev, missing identity). */
export function identitySkipReason(env?: Record<string, string | undefined>): string | null;

/** POST the event with retries: resolves true/false, never throws. opts: { fetchImpl, retries, backoffMs }. */
export function fireStatEvent(
  request: StatEventRequest,
  opts?: {
    fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
    retries?: number;
    backoffMs?: number[];
  },
): Promise<boolean>;

/** Standard backend-feature entry: validates config (throws = loader logs + skips), fires the boot event. */
export function attachStatEvent(app: any, settings?: StatEventSettings, opts?: { env?: Record<string, string | undefined>; fetchImpl?: (url: string, init: RequestInit) => Promise<Response>; retries?: number; backoffMs?: number[] }): Promise<boolean>;

/** Loader entry — legacy attach form (back/spec/backend-slots.md). */
export function attach(app: any, settings?: StatEventSettings): Promise<boolean>;
