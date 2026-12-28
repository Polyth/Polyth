// The canvas of a standing conversation and the parts its variants are made of.
export { Standing } from "./Standing.tsx";
export { useStandingTalk, type StandingEnd, type StandingQuestion, type StandingTalk } from "./talk.ts";
export { createStandingStream, type StandingStream, type StandingStreamOptions, type StandingStreamState } from "./stream.ts";
export { standingSource, type StandingQuery, type StandingRequest, type StandingSource } from "./source.ts";
export { useStanding, useStandingOptional, type StandingContextValue } from "./context.ts";
export { StandingSaid, StandingYou } from "./words.tsx";
export {
  StandingAct, StandingEdit, StandingFold, StandingFolds, StandingGo, StandingIcon, StandingLine, StandingLines, StandingLink, StandingMishap,
  StandingOffer, StandingRecord, StandingReplies, StandingTopic, StandingUnder, StandingWait, type StandingAnswer,
} from "./pieces.tsx";
export { useBackStep } from "./backStep.ts";
export { useEntryPress } from "./press.ts";
export { StandingWhole } from "./Peek.tsx";
export { StandingLong, StandingTurn } from "./turn.tsx";
export { quickAsk, StandingForm, useChatLog } from "./chatLog.tsx";
export { permissionWords } from "./matters/ask.ts";
export { factWords, leavingWords, useOutgoingContent } from "./matters/HoldParts.tsx";
export { useLeft } from "./matters/holds.ts";
export { gistOf } from "./Past.tsx";
export { MatterLine, MatterSign } from "./matters/MatterLine.tsx";
export { MatterPage } from "./matters/MatterPage.tsx";
export { PressAct, PressButton, useReplacedPress } from "./matters/press.tsx";
export { RESULT_VIEWS, type ResultView, type ResultViewProps } from "./matters/views.tsx";
export { useNow } from "./clock.ts";
export type {
  StandingAction, StandingEntryProps, StandingField, StandingHistoryOptions, StandingKinds, StandingKindView, StandingMattersProps, StandingProps, StandingReturn,
  StandingSending, StandingTarget, StandingViews, StandingWho,
} from "./types.ts";
