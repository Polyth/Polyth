// What a small model makes of one agent session: its handover text and what is worth keeping.
export interface CellDigest {
  capsule: string;
  threads: { text: string; open: boolean }[];
  facts: string[];
  keywords: string[];
}
