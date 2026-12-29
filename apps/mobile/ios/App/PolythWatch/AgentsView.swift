import SwiftUI

/// Every agent and what it is doing.
struct AgentsView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        List {
            if app.home.agents.isEmpty {
                EmptyNote(symbol: "cpu", title: tr("No agents yet"), detail: tr("Create one on the Agents page of Polyth."))
                    .listRowBackground(Color.clear)
            }
            ForEach(app.home.agents) { agent in
                NavigationLink(value: Route.agent(agent.id)) { AgentLine(agent: agent) }
                    .listRowBackground(
                        RoundedRectangle(cornerRadius: Theme.radius, style: .continuous).fill(.white.opacity(0.10))
                    )
            }
        }
        .pageStyle(Theme.violet)
        .navigationTitle(tr("Agents"))
    }
}

struct AgentLine: View {
    let agent: AgentRow

    var body: some View {
        HStack(alignment: .top, spacing: 9) {
            AgentBadge(agent: agent)
            VStack(alignment: .leading, spacing: 2) {
                Text(agent.name)
                    .font(.system(.callout, design: .rounded, weight: .semibold))
                    .lineLimit(2)
                HStack(alignment: .firstTextBaseline, spacing: 5) {
                    if agent.phase == .working { WorkingDot() }
                    Text(Inline.plain(agent.state))
                        .foregroundStyle(agent.tint)
                        .lineLimit(2)
                }
                .font(.footnote)
                HStack(spacing: 6) {
                    if agent.phase == .working { Elapsed(since: agent.since) } else { Ago(at: agent.at) }
                }
                .font(.caption2)
                .foregroundStyle(.tertiary)
            }
            Spacer(minLength: 0)
            CountBadge(count: max(agent.asks, agent.unread), color: agent.asks > 0 ? Theme.amber : Theme.accent)
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }
}
