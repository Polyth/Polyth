import type { AgentCapabilityContribution, JsonObject, ToolExecutionContext } from "@polyth/contracts";
import type { ImageGenerateInput } from "./runtime.ts";
import { IMAGE_GENERATION_PACKAGE_ID } from "./settings.ts";

export interface ImageAgentRuntime {
  generate(input: ImageGenerateInput, ctx: ToolExecutionContext): Promise<{ output: string; metadata?: JsonObject }>;
}

export const IMAGE_TOOL_ID = `${IMAGE_GENERATION_PACKAGE_ID}.generate`;

const inputSchema: JsonObject = {
  type: "object",
  additionalProperties: false,
  required: ["prompt"],
  properties: {
    prompt: {
      type: "string",
      minLength: 1,
      maxLength: 4000,
      description: "What the image shows, or for an edit what to change and what to keep.",
    },
    images: {
      type: "array",
      maxItems: 4,
      items: { type: "string" },
      description: "Project-relative paths of images to edit or use as references (PNG, JPEG, WebP).",
    },
    aspect: { type: "string", enum: ["square", "landscape", "portrait"] },
    path: {
      type: "string",
      maxLength: 300,
      description: "Project-relative file to save to. Default: .polyth/images/.",
    },
  },
};

export function createImageAgentTool(runtime: () => ImageAgentRuntime): AgentCapabilityContribution {
  return {
    descriptor: {
      id: IMAGE_TOOL_ID,
      kind: "tool",
      owner: IMAGE_GENERATION_PACKAGE_ID,
      scope: "deployment",
      revision: "1",
      name: "image_generate",
      description: "Generate a new image, or edit existing ones, with the image model chosen in Settings → Images. Saves the result as a file in the project and returns its path. Each call is billed by the model's provider.",
      inputSchema,
      trust: "network",
      mutating: true,
    },
    async execute(input, context) {
      return runtime().generate({
        prompt: input.prompt as string,
        ...(Array.isArray(input.images) ? { images: input.images as string[] } : {}),
        ...(input.aspect !== undefined ? { aspect: input.aspect as ImageGenerateInput["aspect"] } : {}),
        ...(input.path !== undefined ? { path: input.path as string } : {}),
      }, context);
    },
  };
}
