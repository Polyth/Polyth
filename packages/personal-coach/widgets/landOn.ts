const WASH_MS = 1700;
const STEP_MS = 16;
const TRIES = 30;

/** Bring the reader to a line of today by the page's own hand, as the conversation does it on a day with words.
 *  The line may still be behind a matter that is closing, so it is waited for a moment. Returns how to give up waiting. */
export function landOn(id: string): () => void {
  let timer = 0;
  let tries = 0;
  const look = (): void => {
    const row = [...document.querySelectorAll<HTMLElement>(".standing-scroll [data-holds]")].find(({ dataset }) => dataset.holds!.split(" ").includes(id));
    if (!row) { if ((tries += 1) < TRIES) timer = window.setTimeout(look, STEP_MS); return; }
    row.scrollIntoView({ block: "center" });
    row.classList.add("standing-landed");
    window.setTimeout(() => row.classList.remove("standing-landed"), WASH_MS);
    row.tabIndex = -1;
    row.focus({ preventScroll: true });
  };
  timer = window.setTimeout(look, STEP_MS);
  return () => clearTimeout(timer);
}
