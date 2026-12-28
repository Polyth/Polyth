import Foundation
import Observation

/// The coach's day on the wrist.
@MainActor
@Observable
final class CoachModel {
    private(set) var day: CoachDay?
    private(set) var trouble: Trouble?
    /// Ticks the server has not confirmed yet, by item.
    private(set) var ticks: [String: Bool] = [:]

    @ObservationIgnored private let link: WatchLink
    @ObservationIgnored private var tag: String?

    init(link: WatchLink) { self.link = link }

    func isDone(_ item: CoachItem) -> Bool { ticks[item.id] ?? item.done }

    /// The ring as the person's ticks make it.
    var ring: CoachRing {
        guard let day else { return CoachRing(done: 0, total: 0) }
        let moved = day.today.reduce(0) { $0 + (isDone($1) ? 1 : 0) - ($1.done ? 1 : 0) }
        return CoachRing(done: max(0, day.ring.done + moved), total: day.ring.total)
    }

    func follow() async {
        await PolythWatch.follow(link, pace: { 15 }, load: { [weak self] hold in
            try await self?.load(hold: hold)
        }, failed: { [weak self] trouble in
            self?.trouble = trouble
        })
    }

    func load(hold: Int = 0) async throws -> String? {
        let page = try await link.coachPage(tag: tag, hold: hold)
        if !page.same, let fresh = page.day {
            day = fresh
            tag = page.tag
            ticks = ticks.filter { id, done in fresh.today.contains { $0.id == id && $0.done != done } }
        }
        trouble = nil
        return tag
    }

    func toggle(_ item: CoachItem) {
        guard item.kind != .other, ticks[item.id] == nil else { return }
        let done = !item.done
        ticks[item.id] = done
        (done ? Haptic.done : Haptic.click).play()
        Task {
            do {
                try await link.mark(item, done: done)
            } catch {
                ticks[item.id] = nil
                Haptic.failed.play()
            }
            link.nudge.raise()
        }
    }
}
