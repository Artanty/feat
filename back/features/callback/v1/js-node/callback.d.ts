/**
 * Type declarations for the callback feature (back/spec/callback.md).
 * Settings mirror the FEAT_CALLBACK_* env rows, lowercased by the backend-slots loader.
 */
export interface CallbackSettings {
  /** trigger path to mount, e.g. /add-event (FEAT_CALLBACK_ENDPOINT; required) */
  endpoint?: string;
  /** absolute http(s) URL of the outbound request (FEAT_CALLBACK_TARGET; required) */
  target?: string;
  /** get/post/put/patch/delete, default post (FEAT_CALLBACK_METHOD) */
  method?: string;
  /** JSON object of outbound headers as a string — where secrets go (FEAT_CALLBACK_HEADERS) */
  headers?: string;
  /** JSON object or string template; absent → default body "{{$now}}" (FEAT_CALLBACK_BODY) */
  body?: string;
  /** outbound budget seconds, default 5 (FEAT_CALLBACK_TIMEOUT_S) */
  timeout_s?: string;
  /** loader slot value (free-form for attach-kind features) */
  slot?: string;
  /** env used for ${UPPER_SNAKE} reference expansion (default process.env) */
  env?: Record<string, string | undefined>;
}

export interface CallbackRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  timeoutS: number;
}

/** Build the outbound request from settings. Pure; throws Error on misconfiguration. */
export function buildCallbackRequest(settings: CallbackSettings, now?: string): CallbackRequest;

/** Fire one outbound request fire-and-forget: resolves false + logs on failure, never throws. */
export function fireCallback(
  request: CallbackRequest,
  opts?: { fetchImpl?: (url: string, init: RequestInit) => Promise<Response> },
): Promise<boolean>;

/** Middleware: next() immediately; fires on res 'finish' with a 2xx status. */
export function createCallbackMiddleware(opts?: {
  settings?: CallbackSettings;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
}): (req: any, res: any, next: (err?: unknown) => void) => void;

/** Register the trigger middleware: app.use(<endpoint>, mw). Throws on misconfiguration. */
export function attachCallback(app: any, settings?: CallbackSettings): (req: any, res: any, next: (err?: unknown) => void) => void;

/** Standard backend-feature entry (back/spec/backend-slots.md). */
export function attach(app: any, settings?: CallbackSettings): (req: any, res: any, next: (err?: unknown) => void) => void;
