import { createElement } from "react";
import { defineWebPackage, type ComposerDraftContext } from "@polyth/web-sdk";
import CompletionSource from "./CompletionSource.tsx";

export default defineWebPackage((host) => () => host.slots.register({
  slot: "composer.completion",
  id: "predictive-input.completion",
  render: (context) => context.composerDraft
    ? createElement(CompletionSource, { draft: context.composerDraft as ComposerDraftContext })
    : null,
}));
