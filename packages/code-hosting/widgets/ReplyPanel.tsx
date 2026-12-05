import { useEffect, useRef, useState, type ChangeEvent } from "react";
import type { SessionEvent } from "@polyth/contracts";
import { api } from "@polyth/session/web-api";
import { useCodeHosting } from "./context.tsx";

export interface ReplyContext {
  kind: "issue" | "pr";
  number: number;
  title: string;
  body: string;
  url: string;
  comments: Array<{ author: string; body: string; createdAt: string }>;
}

type AgentState = "idle" | "working" | "ready" | "publishing" | "published" | "error";

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function agentPrompt(context: ReplyContext, request: string, serviceName: string, changeLabel: string, issueLabel: string, numberPrefix: string): string {
  const label = context.kind === "pr" ? changeLabel : issueLabel;
  const conversation = context.comments.length === 0
    ? "(No comments yet.)"
    : context.comments.map((comment) =>
      `### ${comment.author}${comment.createdAt ? ` — ${comment.createdAt}` : ""}\n${comment.body}`,
    ).join("\n\n");
  return [
    `Draft a helpful ${serviceName} comment for the following ${label}.`,
    "Return only the publishable comment in Markdown. Do not include analysis, preambles, or quotation fences.",
    "",
    `## ${label} ${context.kind === "pr" ? numberPrefix : "#"}${context.number}: ${context.title}`,
    `URL: ${context.url}`,
    "",
    "### Description",
    context.body || "(No description provided.)",
    "",
    "### Conversation",
    conversation,
    "",
    "### User request",
    request,
  ].join("\n");
}

function latestAssistant(events: readonly SessionEvent[]): { text: string; finalized: boolean } | null {
  for (const event of events.toReversed()) {
    if (event.type === "assistant/message" && typeof event.data.text === "string") return { text: event.data.text, finalized: true };
  }
  return null;
}

export default function ReplyPanel({
  projectId,
  context,
  onPublished,
}: {
  projectId: string;
  context: ReplyContext;
  onPublished: () => void | Promise<void>;
}) {
  const { client, provider, host } = useCodeHosting();
  const { Button, Textarea, MarkdownDoc } = host.ui.components;
  const t = provider.t;
  const friendlyError = host.errors.friendly;
  const alive = useRef(true);
  const run = useRef(0);
  const [draft, setDraft] = useState("");
  const [agentState, setAgentState] = useState<AgentState>("idle");
  const [agentText, setAgentText] = useState("");
  const [agentSessionId, setAgentSessionId] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [noticeError, setNoticeError] = useState(false);
  const [publishingDraft, setPublishingDraft] = useState(false);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      run.current += 1;
    };
  }, []);

  const publish = async (text: string, sessionId?: string) => {
    const result = await client.addComment({
      kind: context.kind,
      number: context.number,
      projectId,
      body: text,
      ...(sessionId ? { sessionId } : {}),
    });
    if (!result.ok) throw new Error(result.reason);
    // Publishing succeeded even if the best-effort conversation refresh does
    // not; never encourage a duplicate provider comment by reporting otherwise.
    void Promise.resolve(onPublished()).catch(() => {});
  };

  const publishDraft = async () => {
    const text = draft.trim();
    if (!text || publishingDraft) return;
    setPublishingDraft(true);
    setNotice("");
    setNoticeError(false);
    try {
      await publish(text);
      setDraft("");
      setNotice(t("githubreply.commentPublished"));
    } catch (cause) {
      setNoticeError(true);
      setNotice(friendlyError(t("githubreply.publishFailed"), cause));
    } finally {
      setPublishingDraft(false);
    }
  };

  const askAgent = async () => {
    const request = draft.trim();
    if (!request || agentState === "working") return;
    const thisRun = ++run.current;
    setAgentState("working");
    setAgentText("");
    setAgentSessionId(null);
    setNotice("");
    setNoticeError(false);
    try {
      const session = await api.createSession({
        projectId,
        title: t("hosting.replySessionTitle", {
          service: provider.presentation.serviceName,
          kind: context.kind === "pr" ? provider.presentation.changeLabel : provider.presentation.issueLabel,
          ref: `${provider.presentation.changeNumberPrefix}${context.number}`,
        }),
      });
      if (!alive.current || thisRun !== run.current) return;
      setAgentSessionId(session.id);
      await api.sendMessage(session.id, { text: agentPrompt(context, request, provider.presentation.serviceName, provider.presentation.changeLabel, provider.presentation.issueLabel, provider.presentation.changeNumberPrefix) });
      let afterSeq = 0;
      const events: SessionEvent[] = [];
      for (let attempt = 0; attempt < 180; attempt += 1) {
        if (!alive.current || thisRun !== run.current) return;
        const next = await api.getEvents(session.id, afterSeq);
        if (next.length > 0) {
          events.push(...next);
          afterSeq = next.at(-1)?.seq ?? afterSeq;
          const assistant = latestAssistant(events);
          if (assistant?.text) setAgentText(assistant.text);
          if (assistant?.finalized && assistant.text.trim()) {
            setAgentState("ready");
            return;
          }
          const failed = next.find((event) => event.type === "turn/failed");
          if (failed) throw new Error(String(failed.data.error ?? t("githubreply.agentFailed")));
        }
        await pause(1_000);
      }
      throw new Error(t("githubreply.agentTimedOut"));
    } catch (cause) {
      if (!alive.current || thisRun !== run.current) return;
      setAgentState("error");
      setNoticeError(true);
      setNotice(friendlyError(t("githubreply.agentFailed"), cause));
    }
  };

  const publishAgentReply = async () => {
    const text = agentText.trim();
    if (!text || agentState !== "ready") return;
    setAgentState("publishing");
    setNotice("");
    setNoticeError(false);
    try {
      await publish(text, agentSessionId ?? undefined);
      setAgentState("published");
      setNotice(t("githubreply.agentReplyPublished"));
    } catch (cause) {
      setAgentState("ready");
      setNoticeError(true);
      setNotice(friendlyError(t("githubreply.publishFailed"), cause));
    }
  };

  const agentVisible = agentState !== "idle";
  return (
    <section className={`gh-reply-panel${agentVisible ? " agent-open" : ""}`}>
      <div className="gh-reply-heading">
        <div>
          <strong>{t("githubreply.replyOnGithub")}</strong>
          <span className="muted">{t("githubreply.chooseHowToContinue")}</span>
        </div>
        <span className="tag">{context.kind === "pr" ? provider.presentation.changeNumberPrefix : "#"}{context.number}</span>
      </div>
      <Textarea
        rows={4}
        value={draft}
        placeholder={t("githubreply.writeReplyOrInstructions")}
        aria-label={t("githubreply.replyDraft")}
        onChange={(event: ChangeEvent<HTMLTextAreaElement>) => setDraft(event.target.value)}
      />
      <div className="gh-reply-actions">
        <Button
          size="sm"
          iconStart={undefined}
          busy={agentState === "working"}
          disabled={!draft.trim() || publishingDraft || agentState === "working"}
          onClick={() => void askAgent()}
        >
          {agentState === "working" ? t("githubreply.agentWorking") : t("githubreply.sendToAgent")}
        </Button>
        <span className="header-spacer" />
        <Button size="sm" variant="primary" iconStart={undefined} busy={publishingDraft} disabled={!draft.trim()} onClick={() => void publishDraft()}>
          {publishingDraft ? t("githubreply.publishing") : t("githubreply.publish")}
        </Button>
      </div>

      <div className="gh-agent-drawer" aria-hidden={!agentVisible}>
        <div className="gh-agent-drawer-inner">
          <header>
            <span className={`gh-agent-orb ${agentState === "working" ? "working" : ""}`} aria-hidden="true" />
            <div>
              <strong>{t("githubreply.agentReply")}</strong>
              <span className="muted">
                {agentState === "working" ? t("githubreply.agentHasFullContext") : t("githubreply.reviewBeforePublishing")}
              </span>
            </div>
          </header>
          {agentState === "working" && !agentText && (
            <div className="gh-agent-thinking ui-meta" role="status">
              <i /><i /><i /><span>{t("githubreply.draftingResponse")}</span>
            </div>
          )}
          {agentText && (
            <div className="gh-agent-response markdown-body" aria-live="polite">
              <MarkdownDoc text={agentText} keyBase={`github-agent-${context.kind}-${context.number}`} />
            </div>
          )}
          {(agentState === "ready" || agentState === "publishing") && (
            <div className="gh-agent-send">
              <span className="muted">{t("githubreply.publishesAgentResponse")}</span>
              <Button size="sm" variant="primary" iconStart={undefined} busy={agentState === "publishing"} onClick={() => void publishAgentReply()}>
                {agentState === "publishing" ? t("githubreply.publishing") : t("githubreply.send")}
              </Button>
            </div>
          )}
        </div>
      </div>
      {notice && <div className={noticeError ? "form-error" : "form-success"} role="status">{notice}</div>}
    </section>
  );
}
