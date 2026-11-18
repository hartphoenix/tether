import { UNREACHABLE_CODE } from "../shared/errors";
type ApiErrorPayload = {
  error?: string | { message?: unknown };
  message?: unknown;
};

export function apiErrorMessage(text: string, fallback: string): string {
  if (!text) return fallback;
  try {
    const payload = JSON.parse(text) as ApiErrorPayload;
    if (typeof payload.error === "string") return payload.error;
    if (payload.error && typeof payload.error.message === "string") return payload.error.message;
    if (typeof payload.message === "string") return payload.message;
  } catch {}
  return text;
}

export type ApiFailure = Error & { status?: number; code?: string; details?: unknown };

/** fetch, where a request that got no answer is the only failure marked unreachable. */
export async function answered(input: string, init: RequestInit = {}): Promise<Response> {
  try { return await fetch(input, init); }
  catch (cause) {
    if (init.signal?.aborted && (init.signal.reason as Error | undefined)?.name !== "TimeoutError") throw cause;
    throw Object.assign(new Error("Tether can't be reached.", { cause }), { code: UNREACHABLE_CODE });
  }
}

/** The service's error answer, with its code and details. */
export async function responseFailure(response: Response): Promise<ApiFailure> {
  const text = await response.text();
  const error: ApiFailure = new Error(apiErrorMessage(text, response.statusText));
  error.status = response.status;
  try { const payload = JSON.parse(text); error.code = payload.error?.code; error.details = payload.error?.details; } catch {}
  return error;
}
