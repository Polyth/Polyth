import Foundation

/// Keeps one page of the server current while its screen is open; ends with
/// the task of the view.
///
/// On its own route the watch lets the server hold the request until something
/// changes, so an answer shows up at once and costs one request. Through the
/// iPhone, or with a server that cannot wait, it asks again every `pace`
/// seconds. `load` returns the page's tag; a server without tags cannot wait.
@MainActor
func follow(_ link: WatchLink, pace: () -> Double, load: (_ hold: Int) async throws -> String?, failed: (Trouble) -> Void) async {
    var failures = 0
    var waits = false
    while !Task.isCancelled {
        let began = Date()
        do {
            waits = try await load(waits && link.way == .direct ? 20_000 : 0) != nil
            failures = 0
            // Something that changes all the time never becomes a tight loop.
            let rest = (waits && link.way == .direct ? 0.8 : pace()) - Date().timeIntervalSince(began)
            if rest > 0 { await link.nudge.wait(rest) }
        } catch {
            if Task.isCancelled || error is CancellationError { return }
            failures += 1
            waits = false
            failed(Trouble(error))
            await link.nudge.wait([1, 2, 4, 8, 15][min(failures, 5) - 1])
        }
    }
}
