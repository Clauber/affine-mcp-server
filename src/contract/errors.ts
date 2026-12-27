import { ToolSurfaceConfigError } from "../toolSurface.js";
import { text } from "../util/mcp.js";
export type ErrorCode = "object_not_found" | "validation_error" | "unauthorized" | "rate_limited";
export type Warning = {
  code: string;
  message: string;
};
export class ContractError extends Error {
  warnings?: Warning[];
  constructor(
    public code: ErrorCode,
    message: string,
    public retry_after_seconds?: number,
  ) {
    super(message);
  }
}
export function invalid(message: string): never {
  throw new ContractError("validation_error", message);
}
export function missing(message: string): never {
  throw new ContractError("object_not_found", message);
}
export function contractError(error: unknown): ContractError | undefined {
  if (error instanceof ContractError) return error;
  if (error instanceof ToolSurfaceConfigError) return new ContractError("validation_error", error.message);
  const e = error as {
    code?: string;
    status?: number;
    message?: string;
    retry_after_seconds?: number;
  };
  if (
    ["auth_required", "access_denied"].includes(e?.code ?? "") ||
    [401, 403].includes(e?.status ?? 0) ||
    /HTTP (401|403)|UNAUTHENTICATED|FORBIDDEN|authentication failed/i.test(e?.message ?? "")
  )
    return new ContractError("unauthorized", "AFFiNE access denied.");
  if (e?.code === "rate_limited" || e?.status === 429 || /HTTP 429/.test(e?.message ?? ""))
    return new ContractError("rate_limited", "AFFiNE rate limit reached.", e.retry_after_seconds ?? 1);
  return undefined;
}
export function resultWrapper<T extends Record<string, unknown>>(handler: (args: any) => Promise<T>) {
  return async (args: any) => {
    try {
      return text(await handler(args));
    } catch (error) {
      const e = contractError(error);
      if (!e) throw error;
      return {
        ...text({
          code: e.code,
          message: e.message,
          ...(e.retry_after_seconds === undefined ? {} : { retry_after_seconds: e.retry_after_seconds }),
          ...(e.warnings ? { warnings: e.warnings } : {}),
        }),
        isError: true,
      };
    }
  };
}
