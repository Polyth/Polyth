// The Agents page of the handbook (PACKAGE_GUIDES): reference text the Start
// agent reads on demand when someone asks how Polyth Agents work.
import type { PackageGuideContribution } from "@polyth/plugins";
import { agentsNews } from "./agentNews.ts";

export const agentsGuide: PackageGuideContribution = {
  packageId: "agents",
  title: { en: "Agents", uk: "Агенти" },
  summary: {
    en: "Named agents that wake on a schedule, a heartbeat, events or on demand, and keep a notebook.",
    uk: "Іменовані агенти, що прокидаються за розкладом, серцебиттям, подіями або на вимогу і ведуть блокнот.",
  },
  keywords: ["agent", "schedule", "heartbeat", "automation", "notebook", "агент", "розклад", "автоматизація", "блокнот"],
  page: `A Polyth Agent is a named, long-lived assistant of a project. It has a charter (standing instructions), a notebook (notes you and it can read and edit), a memory of facts it keeps on its own (project memory on, one owner) and a diary of runs.

Make one
- Agents row in the navigator or the Agents launcher → New agent. Describe what it should do; Polyth drafts the charter.
- Or ask in any chat: "create an agent in Polyth that…".
- Or keep it in the repository: .agents/agents/<id>.md (format agent/v1). A file agent runs only after you trust its current version.

When it wakes
- Schedule: a clock (cron, at most hourly) in your time zone.
- Heartbeat: light, frequent checks inside one rolling conversation, during active hours. With "At random times" on, the agent picks the moments itself, around the interval you set. A new agent starts this way, checking a few times a day.
- Events: a chat finishing, another agent's run, a webhook, or an integration (GitHub, Monitoring, Start…). An optional wake script decides run or skip before any model runs.
- On demand: Run now, or write to it on its page.

What it does
- Planner (swipe left on its page, or the clock in its header): the next wake, the week and the day. A task there goes to the next wake, once.
- Always looks after: things with no date, listed in the planner. Every wake brings the list, so the charter stays short. Tell the agent "keep an eye on…" and it adds one itself.

Keep it cheap
- Fresh memory starts each wake in a new chat; rolling memory continues one and moves on when it fills or, for a personal agent, goes quiet. A personal agent's new chat starts from a summary of the last.
- With project memory on, a personal agent can search what it kept and reopen a short piece of one of its own earlier chats (the agent_recall tool) when something it needs is not in its prompt.
- Random check-ins get rarer while nothing happens. They stop once the agent has nothing to look after, and start again when you write to it or give it something to watch.
- A light check runs in a short conversation of its own instead of rereading the whole history, and hands what it found to the main conversation. One that found nothing leaves no conversation behind. It can run on a cheaper model, set as "Model for checks".
- Budget: runs, tokens or cost per day. Pause after repeated failures.
- Pick a smaller model for routine agents; add backups for when the main route is down.

Reading it
- Its page shows the latest report, what it needs from you ("Needs you") and its runs. Thumbs on a report teach it what helps.
- Notify: alerts only (default), every update, or off.
- Its composer is a plain field. Settings → Model → "Choose the model in the conversation" puts the model and harness under it.`,
  news: agentsNews,
};
