// The "To" line of a chat not yet started: the people it is addressed to, on
// the composer card above the words. It exists only while someone is picked,
// so an ordinary chat with the agent never shows it.
import { addressablePeople } from "../../conversations.ts";
import { tr } from "../../i18n/index.ts";
import { personInitials } from "../../sessionPeople.ts";
import { setNewChatPeople, toggleNewChatPerson, useNewChatRecipients, useTeam } from "../../team.ts";
import { CloseIcon, Icon, Menu, PlusIcon, type MenuEntry } from "../ui/index.ts";
import "./team.css";

export default function NewChatPeopleRow() {
  const recipients = useNewChatRecipients();
  const { people } = useTeam();
  if (recipients.length === 0) return null;
  const chosen = new Set(recipients.map((person) => person.userId));
  const others = addressablePeople(people).filter((person) => !chosen.has(person.userId));
  const entries: MenuEntry[] = others.map((person) => ({
    id: person.userId,
    label: person.name,
    onSelect: () => toggleNewChatPerson(person.userId),
  }));
  return (
    <div className="team-to" role="group" aria-label={tr("team.to.label")}>
      <span className="team-to-label" aria-hidden="true">{tr("team.to")}</span>
      <span className="team-to-people">
        {recipients.map((person) => (
          <span key={person.userId} className="team-to-person">
            <span className="person-mark team-to-mark" data-person-tone={person.tone} aria-hidden="true">
              {personInitials(person.name)}
            </span>
            <bdi className="team-to-name" data-private="">{person.name}</bdi>
            <button
              type="button"
              className="team-to-remove"
              aria-label={tr("conversation.removePerson", { name: person.name })}
              title={tr("conversation.removePerson", { name: person.name })}
              onClick={() => setNewChatPeople(recipients.filter((other) => other.userId !== person.userId).map((other) => other.userId))}
            >
              <Icon icon={CloseIcon} size="sm" />
            </button>
          </span>
        ))}
        {others.length > 0 && (
          <Menu label={tr("team.to.add")} entries={entries} align="start">
            {(trigger) => (
              <button type="button" className="team-to-add" {...trigger}>
                <Icon icon={PlusIcon} size="sm" />
                <span>{tr("team.to.add")}</span>
              </button>
            )}
          </Menu>
        )}
      </span>
    </div>
  );
}
