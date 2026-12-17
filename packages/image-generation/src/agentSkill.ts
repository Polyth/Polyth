import type { AgentCapabilityContribution } from "@polyth/contracts";
import { IMAGE_GENERATION_PACKAGE_ID } from "./settings.ts";

export const IMAGE_SKILL_ID = `${IMAGE_GENERATION_PACKAGE_ID}.skill.images`;

export const imageSkill: AgentCapabilityContribution = {
  descriptor: {
    id: IMAGE_SKILL_ID,
    kind: "skill",
    owner: IMAGE_GENERATION_PACKAGE_ID,
    scope: "deployment",
    revision: "1",
    name: "polyth-images",
    title: "Images",
    description: "Generate a new image or edit an existing one with image_generate when the person asks for a picture, illustration, icon, texture or a photo edit.",
    instructions: `Use \`image_generate\` when the person asks for a picture: an illustration, a photo-style image, an icon or logo draft, a texture, or a change to an image they gave you. Each call is billed by the model's provider, so make one deliberate call rather than several speculative ones, and never generate images nobody asked for.

Do not use it for things you can make exactly. Charts, diagrams, UI mockups and anything with precise text or data are better as code (SVG, HTML, a plotting script). A screenshot of a real page comes from the browser tool.

Writing the prompt
- Describe the image, not the task: subject, setting, composition, style or medium, lighting, colours, and what must not appear.
- Put text that must appear in the image in quotes and keep it short; image models misspell long text.
- Write the prompt in English unless the image itself must carry text in another language.
- Set \`aspect\` (square, landscape, portrait) when the use implies a shape.

Editing
- Pass the source files in \`images\`: paths inside the project, PNG, JPEG or WebP, up to 4. An image the person attached is already a file in the project; use its path.
- Say what to change and what to keep: "Replace the background with plain studio grey. Keep the person, pose and lighting unchanged."
- The original file is never overwritten; the result is a new file.

After the call
- The image is saved in the project, by default under \`.polyth/images/\`. Pass \`path\` to put it where it belongs, for example \`public/hero.png\`.
- Show it in your reply with \`![short caption](path)\` using the returned path, and look at the file yourself before you describe it or build on it.
- If the tool says image generation is off or no model is chosen, tell the person it is set in Settings → Images. Do not look for another way to make the image.
- If the provider refuses the prompt, say so plainly and offer a changed prompt. Do not send the same prompt again.`,
  },
};
