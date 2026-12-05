/**
 * Canonical English messages owned by the team-tasks package. Every other
 * locale in this directory is checked against these keys.
 */
export const en = {
  "teamtasks.name": "Team tasks",
  "teamtasks.description": "Turn messages in a team chat into tasks that move through stages.",
  "teamtasks.task": "Task",
  "teamtasks.make": "Make task",
  "teamtasks.new.title": "New task",
  "teamtasks.field.title": "Title",
  "teamtasks.field.brief": "Brief",
  "teamtasks.field.builder": "Builds",
  "teamtasks.field.reviewer": "Reviews",
  "teamtasks.field.project": "Project",
  "teamtasks.nobody": "Nobody yet",
  "teamtasks.you": "You",
  "teamtasks.someone": "Someone",
  "teamtasks.create": "Create task",
  "teamtasks.creating": "Creating…",
  "teamtasks.createFailed": "Couldn't create the task",
  "teamtasks.peopleFailed": "Couldn't load the people in this chat",
  "teamtasks.by": "by {name}",
  "teamtasks.builds": "Builds — {name}",
  "teamtasks.reviews": "Reviews — {name}",
  "teamtasks.stages": "Stages",
  "teamtasks.stage.brief": "Brief",
  "teamtasks.stage.plan": "Plan",
  "teamtasks.stage.build": "Build",
  "teamtasks.stage.review": "Review",
  "teamtasks.stage.release": "Release",
  "teamtasks.stage.done": "Done",
  "teamtasks.stageDone": "{stage}, done",
  "teamtasks.start": "Start",
  "teamtasks.openChat": "Open task chat",
  "teamtasks.move": "Move to…",
  "teamtasks.moveFailed": "Couldn't move the task",
  "teamtasks.startFailed": "Couldn't start the task",
  "teamtasks.linkFailed": "The chat started, but it isn't linked to the task",
  "teamtasks.line": "Task · {stage}",
  "teamtasks.rowLabel": "Task stage: {stage}",
  "teamtasks.more": "Show more",
  "teamtasks.less": "Show less",
} as const;

export type TeamTasksMessageKey = keyof typeof en;
export type TeamTasksMessages = Record<TeamTasksMessageKey, string>;
