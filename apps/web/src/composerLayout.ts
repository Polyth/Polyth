type ComposerLayoutState = "desktop" | "phone-resting" | "phone-engaged";

export function composerLayoutState(input: {
  phoneLayout: boolean;
  inputFocused: boolean;
  shellMode: boolean;
  hasDraft: boolean;
  /** Arranging the launcher rail shows the look being arranged. */
  railEditing?: boolean;
  /** Which look is arranged: the resting row ("compact") is shown as it
   *  rests, even with the editor focused or a draft written, so its buttons
   *  are arranged where they live; the engaged card is the default. */
  railView?: "compact" | "full";
}): ComposerLayoutState {
  if (!input.phoneLayout) return "desktop";
  if (input.railEditing) return input.railView === "compact" ? "phone-resting" : "phone-engaged";
  return input.inputFocused || input.shellMode || input.hasDraft
    ? "phone-engaged"
    : "phone-resting";
}
