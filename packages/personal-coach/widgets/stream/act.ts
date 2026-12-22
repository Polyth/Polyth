// One thing at a time at one entry: what was pressed cannot be pressed twice,
// and what did not work is said where it was pressed.
import { useEffect, useRef, useState } from "react";

export function useWork(): { busy: boolean; failed: boolean; run(work: () => Promise<unknown>): void } {
  const [state, setState] = useState<"rest" | "busy" | "failed">("rest");
  const going = useRef(false);
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  return {
    busy: state === "busy",
    failed: state === "failed",
    run(work) {
      if (going.current) return;
      going.current = true;
      setState("busy");
      work().then(() => "rest" as const, () => "failed" as const).then((next) => {
        going.current = false;
        if (here.current) setState(next);
      });
    },
  };
}
