import { createElement } from "react";
import { defineWebPackage } from "@polyth/web-sdk";
import { imageCopy } from "./copy.ts";
import ImageSettingsPage from "./ImageSettingsPage.tsx";

export default defineWebPackage((host) => () => {
  const copy = imageCopy(host.ui.locale.get());
  const off = [
    host.settings.registerPage({
      id: "image-generation",
      packageId: "image-generation",
      label: copy.title,
      group: "Integrations",
      icon: "image",
      order: 11,
      component: () => createElement(ImageSettingsPage, { host }),
      words: imageCopy,
      settingsItems: [
        { id: "image-generation.enabled", pageId: "image-generation", label: copy.enabled, description: copy.enabledDescription, keywords: ["image", "images", "picture", "generate", "photo", "illustration", "gemini", "dall-e"], focusTarget: "image-generation.enabled" },
        { id: "image-generation.model", pageId: "image-generation", label: copy.model, description: copy.modelHint, keywords: ["image", "model", "gemini", "openai", "openrouter"], focusTarget: "image-generation.model" },
      ],
    }),
    host.capabilities.register({
      id: "image-generation",
      label: copy.title,
      plainDescription: copy.description,
      keywords: ["image", "images", "picture", "generate", "photo", "illustration", "gemini"],
      standardTier: "more",
      standardRank: 19,
      open: () => host.navigation.openSettingsPage("image-generation"),
      available: () => true,
    }),
  ];
  return () => off.toReversed().forEach((dispose) => dispose());
});
