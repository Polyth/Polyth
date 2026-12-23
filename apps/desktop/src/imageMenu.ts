// The picture part of the native context menu (main.ts `showContextMenu`).
interface PictureParams {
  mediaType: string;
  hasImageContents: boolean;
  x: number;
  y: number;
}

/** Copy Image, for a right-click on a picture that has loaded. */
export function imageMenuItems(
  params: PictureParams,
  contents: { copyImageAt(x: number, y: number): void },
): Array<{ label: string; click: () => void }> {
  if (params.mediaType !== "image" || !params.hasImageContents) return [];
  return [{ label: "Copy Image", click: () => contents.copyImageAt(params.x, params.y) }];
}
