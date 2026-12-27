import type { Request, Response, NextFunction } from 'express';

export declare function shortHash(input: string): string;
export declare function sanitizePath(input: string): string;
export declare function tokenFilePath(storageDir: string, origin: string, token: string): string;

export interface AuthMiddlewareOpts {
  storageDir?: string;
  publicPaths?: string[];
  cache?: Map<string, unknown>;
}
export declare function createAuthMiddleware(opts?: AuthMiddlewareOpts): (
  req: Request, res: Response, next: NextFunction,
) => Promise<void>;

export interface SaveTempHandlers {
  save(req: Request, res: Response): Promise<void>;
  check(req: Request, res: Response): Promise<void>;
}
export declare function createSaveTempHandlers(opts?: {
  storageDir?: string;
  cache?: Map<string, unknown>;
}): SaveTempHandlers;

export interface AuthSettings {
  endpoint?: string;
  storage_dir?: string;
  public_paths?: string;
}
export declare function attachAuth(app: unknown, settings?: AuthSettings): {
  middleware: ReturnType<typeof createAuthMiddleware>;
  handlers: SaveTempHandlers;
};
export declare function attach(app: unknown, settings?: AuthSettings): ReturnType<typeof attachAuth>;
