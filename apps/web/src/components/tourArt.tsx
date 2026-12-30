// Drawings of single features for the announcement cards. One thread runs
// through all of them: it enters at the left edge and leaves at the right one at
// the same height (y 84), so paging from card to card reads as following it.
// Neutral ink is what was there before, the accent is only what is new. No words
// inside, so nothing here needs translating. Colours live in tourArt.css.
//
// Loaded with the first card that needs one (PackageTourOverlay.tsx).
import type { ReactNode } from "react";
import { ArrowUpIcon, CheckIcon, ClockIcon, CpuIcon, ScheduleIcon, SendIcon,  } from "./ui/index.ts";
import "./tourArt.css";

export const TOUR_ART: Readonly<Record<string, ReactNode>> = {
  "talk": (
    <>
      <path className="art-thread" d="M0 84 C34 84 40 54 72 54" />
      <path className="art-thread" d="M288 54 C338 54 352 62 352 96" />
      <path className="art-thread" d="M412 118 C436 118 436 84 460 84" />
      <rect className="art-box" x={72} y={26} width={216} height={58} rx={16} />
      <rect className="art-text" x={90} y={41} width={168} height={5} rx={2.5} />
      <rect className="art-text" x={90} y={53} width={132} height={5} rx={2.5} />
      <rect className="art-text" x={90} y={65} width={150} height={5} rx={2.5} />
      <rect className="art-fill" x={268} y={96} width={144} height={44} rx={16} />
      <rect className="art-text-on" x={286} y={109} width={104} height={5} rx={2.5} />
      <rect className="art-text-on" x={286} y={121} width={66} height={5} rx={2.5} />
    </>
  ),
  "facts": (
    <>
      <path className="art-thread" d="M0 84 C46 84 58 40 106 40 H354 C402 40 414 84 460 84" />
      <path className="art-thread" d="M130 40 V54" />
      <rect className="art-box" x={93} y={54} width={74} height={74} rx={12} />
      <rect className="art-text" x={107} y={72} width={46} height={5} rx={2.5} />
      <rect className="art-text" x={107} y={86} width={34} height={5} rx={2.5} />
      <rect className="art-text" x={107} y={100} width={40} height={5} rx={2.5} />
      <path className="art-thread" d="M330 40 V54" />
      <rect className="art-box" x={293} y={54} width={74} height={74} rx={12} />
      <rect className="art-text" x={307} y={72} width={46} height={5} rx={2.5} />
      <rect className="art-text" x={307} y={86} width={34} height={5} rx={2.5} />
      <rect className="art-text" x={307} y={100} width={40} height={5} rx={2.5} />
      <path className="art-new" d="M230 40 V64" />
      <rect className="art-box-new" x={193} y={64} width={74} height={74} rx={12} />
      <rect className="art-text-new" x={207} y={82} width={46} height={5} rx={2.5} />
      <rect className="art-text-new" x={207} y={96} width={34} height={5} rx={2.5} />
      <rect className="art-text-new" x={207} y={110} width={40} height={5} rx={2.5} />
      <circle className="art-fill" cx={230} cy={40} r={7} />
    </>
  ),
  "forget": (
    <>
      <path className="art-thread" d="M0 84 C46 84 58 40 106 40 H354 C402 40 414 84 460 84" />
      <path className="art-thread" d="M130 40 V54" />
      <rect className="art-box" x={93} y={54} width={74} height={74} rx={12} />
      <rect className="art-text" x={107} y={72} width={46} height={5} rx={2.5} />
      <rect className="art-text" x={107} y={86} width={34} height={5} rx={2.5} />
      <rect className="art-text" x={107} y={100} width={40} height={5} rx={2.5} />
      <path className="art-thread" d="M330 40 V54" />
      <rect className="art-box" x={293} y={54} width={74} height={74} rx={12} />
      <rect className="art-text" x={307} y={72} width={46} height={5} rx={2.5} />
      <rect className="art-text" x={307} y={86} width={34} height={5} rx={2.5} />
      <rect className="art-text" x={307} y={100} width={40} height={5} rx={2.5} />
      <g transform="rotate(14 236 118)">
      <rect className="art-ghost" x={199} y={84} width={74} height={74} rx={12} />
      <rect className="art-text art-faint" x={213} y={103} width={46} height={5} rx={2.5} />
      <rect className="art-text art-faint" x={213} y={117} width={34} height={5} rx={2.5} />
      <rect className="art-text art-faint" x={213} y={131} width={40} height={5} rx={2.5} />
      </g>
      <circle className="art-ring-new" cx={230} cy={40} r={11} />
      <path className="art-new" d="M224 40 H236" />
    </>
  ),
  "handover": (
    <>
      <path className="art-thread" d="M0 84 H52 L52.0 84.0 L54.4 87.1 L57.7 88.5 L61.2 88.8 L64.7 88.3 L67.8 86.8 L70.3 84.7 L72.1 81.9 L72.9 78.7 L72.7 75.4 L71.6 72.3 L69.7 69.8 L67.1 67.9 L64.1 67.1 L61.0 67.4 L58.0 68.9 L55.5 71.6 L53.7 75.4 L52.9 80.1 L53.2 85.4 L54.8 90.9 L57.7 96.3 L61.8 101.2 L66.9 105.3 L72.9 108.1 L79.3 109.5 L86.0 109.3 L92.4 107.4 L98.3 103.8 L103.4 98.9 L107.3 92.8 L109.8 85.8 L110.8 78.5 L110.2 71.3 L108.3 64.7 L105.0 59.1 L100.7 54.9 L95.7 52.5 L90.3 52.1 L85.1 53.7 L80.3 57.3 L76.4 62.7 L73.8 69.6 L72.6 77.6 L73.1 86.2 L75.3 94.8 L79.1 102.9 L84.5 109.9 L91.1 115.4 L98.6 119.0 L106.7 120.4 L114.8 119.6 L122.5 116.4 L129.5 111.1 L135.3 104.1 L139.5 95.7 L142.1 86.4 L142.8 76.9 L141.8 67.7 L139.0 59.4 L134.8 52.7 L129.5 47.8 L123.5 45.3 L117.2 45.1 L111.1 47.5 L105.6 52.1 L101.2 58.8 L98.3 67.1 L97.0 76.6 L97.6 86.5 L100.1 96.3 L104.3 105.4 L110.2 113.1 L117.4 119.0 L125.4 122.7 L134.0 124.0 L142.6 122.7 L150.6 119.0 L157.8 113.1 L163.7 105.4 L167.9 96.3 L170.4 86.5 L171.0 76.6 L169.7 67.1 L166.8 58.8 L162.4 52.1 L156.9 47.5 L150.8 45.1 L144.5 45.3 L138.5 47.8 L133.2 52.7 L129.0 59.4 L126.2 67.7 L125.2 76.9 L125.9 86.4 L128.5 95.7 L132.7 104.1 L138.5 111.1 L145.5 116.4 L153.2 119.6 L161.3 120.4 L169.4 119.0 L176.9 115.4 L183.5 109.9 L188.9 102.9 L192.7 94.8 L194.9 86.2 L195.4 77.6 L194.2 69.6 L191.6 62.7 L187.7 57.3 L182.9 53.7 L177.7 52.1 L172.3 52.5 L167.3 54.9 L163.0 59.1 L159.7 64.7 L157.8 71.3 L157.2 78.5 L158.2 85.8 L160.7 92.8 L164.6 98.9 L169.7 103.8 L175.6 107.4 L182.0 109.3 L188.7 109.5 L195.1 108.1 L201.1 105.3 L206.2 101.2 L210.3 96.3 L213.2 90.9 L214.8 85.4 L215.1 80.1 L214.3 75.4 L212.5 71.6 L210.0 68.9 L207.0 67.4 L203.9 67.1 L200.9 67.9 L198.3 69.8 L196.4 72.3 L195.3 75.4 L195.1 78.7 L195.9 81.9 L197.7 84.7 L200.2 86.8 L203.3 88.3 L206.8 88.8 L210.3 88.5 L213.6 87.1 L216.0 84.0" />
      <path className="art-new" d="M216 84 H296" />
      <circle className="art-fill" cx={296} cy={84} r={4} />
      <rect className="art-box" x={296} y={44} width={116} height={80} rx={16} />
      <rect className="art-text-new" x={314} y={64} width={80} height={5} rx={2.5} />
      <rect className="art-text" x={314} y={81} width={58} height={5} rx={2.5} />
      <rect className="art-text" x={314} y={98} width={70} height={5} rx={2.5} />
      <path className="art-thread" d="M412 84 H460" />
    </>
  ),
  "planner": (
    <>
      <path className="art-thread" d="M0 84 H460" />
      <path className="art-tick" d="M20 84 v7" />
      <path className="art-tick" d="M40 84 v7" />
      <path className="art-tick" d="M60 84 v12" />
      <path className="art-tick" d="M80 84 v7" />
      <path className="art-tick" d="M100 84 v7" />
      <path className="art-tick" d="M120 84 v7" />
      <path className="art-tick" d="M140 84 v12" />
      <path className="art-tick" d="M160 84 v7" />
      <path className="art-tick" d="M180 84 v7" />
      <path className="art-tick" d="M200 84 v7" />
      <path className="art-tick" d="M220 84 v12" />
      <path className="art-tick" d="M240 84 v7" />
      <path className="art-tick" d="M260 84 v7" />
      <path className="art-tick" d="M280 84 v7" />
      <path className="art-tick" d="M300 84 v12" />
      <path className="art-tick" d="M320 84 v7" />
      <path className="art-tick" d="M340 84 v7" />
      <path className="art-tick" d="M360 84 v7" />
      <path className="art-tick" d="M380 84 v12" />
      <path className="art-tick" d="M400 84 v7" />
      <path className="art-tick" d="M420 84 v7" />
      <path className="art-tick" d="M440 84 v7" />
      <circle className="art-past" cx={60} cy={84} r={8} />
      <circle className="art-past" cx={130} cy={84} r={8} />
      <path className="art-now" d="M184 44 V124" />
      <circle className="art-now-dot" cx={184} cy={44} r={3.5} />
      <circle className="art-halo" cx={270} cy={84} r={27} />
      <circle className="art-fill" cx={270} cy={84} r={21} />
      <ScheduleIcon className="art-glyph-on" x={259} y={73} width={22} height={22} strokeWidth={1.97} />
      <circle className="art-knot" cx={390} cy={84} r={8} />
      <path className="art-thread" d="M270 111 V122" />
      <rect className="art-text" x={248} y={126} width={44} height={5} rx={2.5} />
      <rect className="art-text" x={254} y={138} width={32} height={5} rx={2.5} />
    </>
  ),
  "always": (
    <>
      <path className="art-thread" d="M0 84 H112" />
      <path className="art-thread" d="M348 84 H460" />
      <path className="art-new art-heavy" d="M112 84 C112 26 186 26 230 84 S348 142 348 84 S274 26 230 84 S112 142 112 84Z" />
      <circle className="art-knot" cx={141} cy={42} r={7} />
      <circle className="art-knot" cx={319} cy={42} r={7} />
      <circle className="art-knot" cx={319} cy={126} r={7} />
      <circle className="art-knot" cx={141} cy={126} r={7} />
    </>
  ),
  "consent": (
    <>
      <path className="art-thread" d="M0 84 H88" />
      <rect className="art-box" x={88} y={28} width={262} height={112} rx={16} />
      <rect className="art-text art-strong" x={108} y={47} width={150} height={5} rx={2.5} />
      <rect className="art-text" x={108} y={63} width={206} height={5} rx={2.5} />
      <rect className="art-text" x={108} y={75} width={122} height={5} rx={2.5} />
      <rect className="art-fill" x={108} y={96} width={94} height={28} rx={9} />
      <CheckIcon className="art-glyph-on" x={122.5} y={102.5} width={15} height={15} strokeWidth={2.90} />
      <rect className="art-text-on" x={144} y={107.5} width={40} height={5} rx={2.5} />
      <rect className="art-box" x={212} y={96} width={78} height={28} rx={9} />
      <rect className="art-text" x={232} y={107.5} width={38} height={5} rx={2.5} />
      <path className="art-thread art-dotted" d="M350 84 H460" />
    </>
  ),
  "letter": (
    <>
      <path className="art-thread" d="M0 84 H146" />
      <path className="art-thread art-dotted" d="M314 84 H460" />
      <g transform="translate(10 -14) rotate(7 230 90)">
      <rect className="art-ghost" x={154} y={40} width={152} height={96} rx={12} />
      </g>
      <g transform="translate(4 -7) rotate(3 230 88)">
      <rect className="art-box art-behind" x={150} y={40} width={156} height={96} rx={12} />
      </g>
      <rect className="art-box" x={146} y={38} width={168} height={100} rx={12} />
      <path className="art-thread" d="M150 44 L222 96 Q230 101 238 96 L310 44" />
      <circle className="art-fill" cx={230} cy={100} r={19} />
      <SendIcon className="art-glyph-on" x={221} y={91} width={18} height={18} strokeWidth={2.41} />
    </>
  ),
  "later": (
    <>
      <path className="art-thread" d="M0 84 H460" />
      <circle className="art-past" cx={90} cy={84} r={8} />
      <path className="art-new" d="M136 46 C210 6 344 0 348 56" />
      <path className="art-new" d="M341 49 L348 58 L356 50" />
      <path className="art-fill" d="M64 22 h52 a8 8 0 0 1 8 8 v28 l-12 12 h-48 a8 8 0 0 1 -8 -8 v-32 a8 8 0 0 1 8 -8z" />
      <rect className="art-text-on" x={68} y={36} width={42} height={5} rx={2.5} />
      <rect className="art-text-on" x={68} y={48} width={28} height={5} rx={2.5} />
      <circle className="art-ring-new" cx={348} cy={84} r={21} />
      <ClockIcon className="art-glyph-new" x={337} y={73} width={22} height={22} strokeWidth={1.97} />
    </>
  ),
  "composer-looks": (
    <>
      <path className="art-thread" d="M0 84 H34" />
      <path className="art-new" d="M192 84 H250" />
      <path className="art-new" d="M242 77 L250 84 L242 91" />
      <path className="art-thread" d="M426 84 H460" />
      <rect className="art-box" x={34} y={62} width={158} height={44} rx={22} />
      <path className="art-sign" d="M50 84 h12 M56 78 v12" />
      <rect className="art-text" x={74} y={81.5} width={62} height={5} rx={2.5} />
      <circle className="art-fill" cx={170} cy={84} r={14} />
      <ArrowUpIcon className="art-glyph-on" x={162.5} y={76.5} width={15} height={15} strokeWidth={2.90} />
      <rect className="art-box" x={258} y={26} width={168} height={116} rx={18} />
      <rect className="art-text" x={276} y={45} width={122} height={5} rx={2.5} />
      <rect className="art-text" x={276} y={58} width={84} height={5} rx={2.5} />
      <path className="art-tick" d="M258 92 H426" />
      <circle className="art-knot" cx={280} cy={117} r={9} />
      <circle className="art-knot" cx={306} cy={117} r={9} />
      <circle className="art-knot" cx={332} cy={117} r={9} />
      <circle className="art-knot" cx={358} cy={117} r={9} />
      <circle className="art-fill" cx={402} cy={117} r={14} />
      <ArrowUpIcon className="art-glyph-on" x={394.5} y={109.5} width={15} height={15} strokeWidth={2.90} />
    </>
  ),
  "composer-model": (
    <>
      <path className="art-thread" d="M0 84 H34" />
      <path className="art-new" d="M194 84 H244" />
      <path className="art-new" d="M236 77 L244 84 L236 91" />
      <path className="art-thread" d="M428 84 H460" />
      <rect className="art-box" x={34} y={60} width={160} height={48} rx={16} />
      <path className="art-sign" d="M52 84 h12 M58 78 v12" />
      <rect className="art-text" x={78} y={81.5} width={58} height={5} rx={2.5} />
      <circle className="art-past" cx={170} cy={84} r={14} />
      <ArrowUpIcon className="art-glyph-cut" x={162.5} y={76.5} width={15} height={15} strokeWidth={2.90} />
      <rect className="art-box" x={252} y={34} width={176} height={100} rx={18} />
      <path className="art-sign" d="M270 58 h12 M276 52 v12" />
      <rect className="art-text" x={296} y={55.5} width={70} height={5} rx={2.5} />
      <circle className="art-past" cx={404} cy={58} r={14} />
      <ArrowUpIcon className="art-glyph-cut" x={396.5} y={50.5} width={15} height={15} strokeWidth={2.90} />
      <rect className="art-fill" x={266} y={88} width={118} height={32} rx={10} />
      <CpuIcon className="art-glyph-on" x={277.5} y={95.5} width={17} height={17} strokeWidth={2.55} />
      <rect className="art-text-on" x={304} y={101.5} width={62} height={5} rx={2.5} />
    </>
  ),
  "compass": (
    <>
      <path className="art-thread" d="M0 84 H170" />
      <path className="art-thread" d="M290 84 H460" />
      <circle className="art-knot" cx={230} cy={84} r={60} />
      <path className="art-tick" d="M230 32 v10" transform="rotate(0 230 84)" />
      <path className="art-tick" d="M230 32 v5" transform="rotate(30 230 84)" />
      <path className="art-tick" d="M230 32 v5" transform="rotate(60 230 84)" />
      <path className="art-tick" d="M230 32 v10" transform="rotate(90 230 84)" />
      <path className="art-tick" d="M230 32 v5" transform="rotate(120 230 84)" />
      <path className="art-tick" d="M230 32 v5" transform="rotate(150 230 84)" />
      <path className="art-tick" d="M230 32 v10" transform="rotate(180 230 84)" />
      <path className="art-tick" d="M230 32 v5" transform="rotate(210 230 84)" />
      <path className="art-tick" d="M230 32 v5" transform="rotate(240 230 84)" />
      <path className="art-tick" d="M230 32 v10" transform="rotate(270 230 84)" />
      <path className="art-tick" d="M230 32 v5" transform="rotate(300 230 84)" />
      <path className="art-tick" d="M230 32 v5" transform="rotate(330 230 84)" />
      <g transform="rotate(38 230 84)">
      <path className="art-fill" d="M230 44 L242 84 H218Z" />
      <path className="art-past" d="M230 124 L242 84 H218Z" />
      </g>
      <circle className="art-knot" cx={230} cy={84} r={5} />
    </>
  ),
};

export default function TourArt({ name }: { name: string }) {
  return (
    <svg className="package-tour-art tour-art" viewBox="0 0 460 168" preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">
      {TOUR_ART[name]}
    </svg>
  );
}
