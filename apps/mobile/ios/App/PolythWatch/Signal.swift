import Foundation

/// Lets a loop sleep until something happens or a time has passed.
@MainActor
final class Signal {
    private var sleepers: [Int: CheckedContinuation<Void, Never>] = [:]
    private var last = 0

    /// Wakes everybody who waits now.
    func raise() {
        let woken = sleepers.values
        sleepers = [:]
        for sleeper in woken { sleeper.resume() }
    }

    /// Returns after `seconds`, on the next `raise` or when the task is
    /// cancelled, whichever comes first.
    func wait(_ seconds: Double) async {
        last += 1
        let id = last
        let timer = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(max(0, seconds) * 1_000_000_000))
            self?.wake(id)
        }
        await withTaskCancellationHandler {
            await withCheckedContinuation { sleeper in
                if Task.isCancelled { sleeper.resume() } else { sleepers[id] = sleeper }
            }
        } onCancel: {
            Task { @MainActor [weak self] in self?.wake(id) }
        }
        timer.cancel()
    }

    private func wake(_ id: Int) {
        sleepers.removeValue(forKey: id)?.resume()
    }
}
