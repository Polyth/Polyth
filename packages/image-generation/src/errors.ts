export type ImageErrorCode =
  | "busy"
  | "conflict"
  | "forbidden"
  | "invalid-input"
  | "not-found"
  | "refused"
  | "storage-unavailable"
  | "unavailable"
  | "unsupported";

export function imageError(code: ImageErrorCode, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export function imageErrorCode(cause: unknown): string | undefined {
  if (!cause || typeof cause !== "object") return undefined;
  const code = (cause as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}
