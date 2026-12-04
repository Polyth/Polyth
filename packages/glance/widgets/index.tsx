import { defineWebPackage } from "@polyth/web-sdk";

// Glance registers no widgets: the Clock, World clock and Weather tiles were
// removed. The package keeps its server-side weather route (`src/serverEntry.ts`).
export default defineWebPackage((_host) => () => () => {});
