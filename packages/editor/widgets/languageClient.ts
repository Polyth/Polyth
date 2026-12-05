import type { EditorLanguageCapability, EditorLanguageRequest, EditorLanguageResponse, EditorPosition } from "../src/languageTypes.ts";

/** Browser-only transport for the editor package's scoped language routes. */
export async function requestEditorLanguage(
  input: Omit<EditorLanguageRequest, "position"> & { position: EditorPosition; capability: EditorLanguageCapability },
  signal?: AbortSignal,
): Promise<EditorLanguageResponse> {
  const response = await fetch("/api/editor/language", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
    signal,
  });
  if (!response.ok) throw new Error(`language service request failed (${response.status})`);
  return await response.json() as EditorLanguageResponse;
}

