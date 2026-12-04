import type { ComponentProps } from "react";
import ModelPicker from "@polyth/models/model-picker";
import SlotHost from "../slots/SlotHost.tsx";

type PickerProps = Omit<ComponentProps<typeof ModelPicker>, "header" | "direction">;

/** The composer's model picker, opening upward, with the host's header slot. */
export default function ModelControl({ executionPickerContext, ...picker }: PickerProps & {
  executionPickerContext: ComponentProps<typeof SlotHost>["context"];
}) {
  return (
    <ModelPicker
      {...picker}
      header={<SlotHost slot="modelPicker.header" context={executionPickerContext} />}
      direction="up"
    />
  );
}
