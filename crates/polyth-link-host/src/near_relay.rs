//! Keeps the host on the public relay nearest to it.
//!
//! A device that is not on the host's network reaches it through a relay, and
//! dials the relay the host last told it about. The transport keeps an endpoint
//! on one relay, its home, and picks it by comparing the relays that answer its
//! UDP probe. A relay that is up but does not answer that probe is never home
//! for long, however near it is: a host 11 ms away from such a relay moved its
//! home to another continent. Every device then paid twice, for a first dial to
//! a relay the host had left and for the longer way of every round trip:
//! measured, 1485 ms to connect against 98 ms with the near relay held.
//!
//! So the host measures the way to each relay itself and holds the nearest one.
//! An endpoint stays connected to any relay it has traffic on, and the traffic
//! here is one idle connection to a second endpoint of this process that can be
//! reached through that relay alone. That endpoint has no socket, publishes
//! nothing and lets nobody in but the host.

use std::time::{Duration, Instant};

use iroh::endpoint::{presets, Connection, PortmapperConfig};
use iroh::{Endpoint, EndpointAddr, RelayMode, RelayUrl};
use polyth_link_core::net::current_relay_urls;
use tokio::net::{lookup_host, TcpStream};
use tokio::sync::watch;
use tokio::task::JoinSet;
use tokio::time::{sleep, timeout};

const HOLD_ALPN: &[u8] = b"polyth/relay-hold/1";

/// Round trips that differ by less are the same distance.
const SAME_DISTANCE: Duration = Duration::from_millis(10);
/// The quickest of this many handshakes is the round trip to a relay.
const SAMPLES: usize = 3;
/// A relay that takes longer than this to answer is not a near one.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(2);
/// How long the connection that holds a relay may take to open.
const OPEN_TIMEOUT: Duration = Duration::from_secs(15);
/// How often the relays are measured again: a laptop travels.
const MEASURE_EVERY: Duration = Duration::from_secs(10 * 60);
/// How soon they are measured again while none is held: there is no network
/// yet, or it has just gone. Twice as long after each try, up to the most, for
/// a host on a network that no relay can be reached from.
const RETRY_FIRST: Duration = Duration::from_secs(5);
const RETRY_AT_MOST: Duration = Duration::from_secs(2 * 60);

/// The relay held at the moment, if any.
pub(crate) type NearRelay = watch::Receiver<Option<RelayUrl>>;

/// For a host without an endpoint, or one that uses no relays.
pub(crate) fn none() -> NearRelay {
    watch::channel(None).1
}

/// Holds the nearest of `relays` for `endpoint` until the endpoint is closed.
pub(crate) fn hold(endpoint: Endpoint, relays: Vec<RelayUrl>) -> NearRelay {
    if relays.is_empty() {
        return none();
    }
    let (held, near) = watch::channel(None);
    tokio::spawn(async move { hold_nearest(&endpoint, &relays, &held).await });
    near
}

/// The next relay a device should dial. Never resolves for a host that will
/// not hold one.
pub(crate) async fn next(near: &mut NearRelay) -> RelayUrl {
    while near.changed().await.is_ok() {
        if let Some(relay) = near.borrow_and_update().clone() {
            return relay;
        }
    }
    std::future::pending().await
}

async fn hold_nearest(
    endpoint: &Endpoint,
    relays: &[RelayUrl],
    held: &watch::Sender<Option<RelayUrl>>,
) {
    let mut current: Option<Hold> = None;
    let mut tries = 0u32;
    while !endpoint.is_closed() {
        let measured = measure(relays).await;
        let home = current_relay_urls(endpoint)
            .iter()
            .find_map(|url| url.parse().ok());
        let holding = current.as_ref().map(|hold| &hold.relay);
        if let Some(relay) = nearest(&measured, holding, home.as_ref()) {
            if holding != Some(&relay) {
                if let Some(hold) = Hold::open(endpoint, relay.clone()).await {
                    held.send_replace(Some(relay));
                    if let Some(left) = current.replace(hold) {
                        left.close().await;
                    }
                }
            }
        }
        tries = match current {
            Some(_) => 0,
            None => tries.saturating_add(1),
        };
        tokio::select! {
            _ = endpoint.closed() => break,
            _ = sleep(rest(tries)) => {}
            _ = lost(&current) => {
                held.send_replace(None);
                if let Some(gone) = current.take() {
                    gone.close().await;
                }
                sleep(Duration::from_secs(1)).await;
            }
        }
    }
    held.send_replace(None);
    if let Some(hold) = current {
        hold.close().await;
    }
}

/// How long to rest after `tries` measurements in a row that left none held.
fn rest(tries: u32) -> Duration {
    match tries {
        0 => MEASURE_EVERY,
        _ => (RETRY_FIRST * 2u32.saturating_pow(tries - 1)).min(RETRY_AT_MOST),
    }
}

/// Resolves when the connection that holds a relay ends; never without one.
async fn lost(current: &Option<Hold>) {
    match current {
        Some(hold) => {
            hold.near.closed().await;
        }
        None => std::future::pending().await,
    }
}

/// The relay to hold: the nearest by round trip. Of those as near as it the
/// one already held is kept, then the endpoint's own `home`. Relays that are
/// equally far therefore do not take turns, and on a network where something
/// nearer answers for all of them the measurement decides nothing.
fn nearest(
    measured: &[(RelayUrl, Duration)],
    held: Option<&RelayUrl>,
    home: Option<&RelayUrl>,
) -> Option<RelayUrl> {
    let (closest, distance) = measured.iter().min_by_key(|(_, distance)| *distance)?;
    let as_near = |relay: &&RelayUrl| {
        measured
            .iter()
            .any(|(url, other)| url == *relay && *other < *distance + SAME_DISTANCE)
    };
    let kept = held.filter(as_near).or_else(|| home.filter(as_near));
    Some(kept.unwrap_or(closest).clone())
}

/// The round trip to each relay that answers.
async fn measure(relays: &[RelayUrl]) -> Vec<(RelayUrl, Duration)> {
    let mut asked = JoinSet::new();
    for relay in relays.iter().cloned() {
        asked.spawn(async move { round_trip(&relay).await.map(|distance| (relay, distance)) });
    }
    let mut measured = Vec::new();
    while let Some(answer) = asked.join_next().await {
        measured.extend(answer.ok().flatten());
    }
    measured
}

/// A TCP handshake with the relay takes one round trip and asks nothing of it.
async fn round_trip(relay: &RelayUrl) -> Option<Duration> {
    let place = (relay.host_str()?, relay.port_or_known_default()?);
    let addresses: Vec<_> = timeout(ANSWER_TIMEOUT, lookup_host(place))
        .await
        .ok()?
        .ok()?
        .collect();
    let mut quickest: Option<Duration> = None;
    for _ in 0..SAMPLES {
        let asked = Instant::now();
        timeout(ANSWER_TIMEOUT, TcpStream::connect(&addresses[..]))
            .await
            .ok()?
            .ok()?;
        let answered = asked.elapsed();
        quickest = Some(quickest.map_or(answered, |best| best.min(answered)));
    }
    quickest
}

/// An open connection from the host to an endpoint that lives on `relay`.
struct Hold {
    relay: RelayUrl,
    near: Connection,
    _far: Connection,
    resident: Endpoint,
}

impl Hold {
    async fn open(endpoint: &Endpoint, relay: RelayUrl) -> Option<Self> {
        let resident = Endpoint::builder(presets::Minimal)
            .alpns(vec![HOLD_ALPN.to_vec()])
            .relay_mode(RelayMode::custom([relay.clone()]))
            .clear_ip_transports()
            .portmapper_config(PortmapperConfig::Disabled)
            .bind()
            .await
            .ok()?;
        let connected = timeout(OPEN_TIMEOUT, async {
            resident.online().await;
            let address = EndpointAddr::new(resident.id()).with_relay_url(relay.clone());
            let (near, far) = tokio::join!(
                endpoint.connect(address, HOLD_ALPN),
                admit(&resident, endpoint)
            );
            Some((near.ok()?, far?))
        })
        .await;
        match connected {
            Ok(Some((near, far))) => Some(Self {
                relay,
                near,
                _far: far,
                resident,
            }),
            _ => {
                resident.close().await;
                None
            }
        }
    }

    async fn close(self) {
        self.near.close(0u32.into(), b"done");
        self.resident.close().await;
    }
}

/// The host's own connection to `resident`; anyone else is turned away.
async fn admit(resident: &Endpoint, host: &Endpoint) -> Option<Connection> {
    while let Some(incoming) = resident.accept().await {
        let Ok(connection) = incoming.await else {
            continue;
        };
        if connection.remote_id() == host.id() {
            return Some(connection);
        }
        connection.close(0u32.into(), b"private");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    fn relay(name: &str) -> RelayUrl {
        format!("https://{name}.relay.example/").parse().unwrap()
    }

    fn at(name: &str, millis: u64) -> (RelayUrl, Duration) {
        (relay(name), Duration::from_millis(millis))
    }

    #[test]
    fn the_nearest_relay_wins_over_a_home_on_another_continent() {
        let measured = [at("us", 87), at("eu", 11), at("asia", 160)];
        assert_eq!(nearest(&measured, None, None), Some(relay("eu")));
        assert_eq!(
            nearest(&measured, None, Some(&relay("us"))),
            Some(relay("eu"))
        );
        // A host that travelled lets go of the relay it held.
        assert_eq!(
            nearest(&measured, Some(&relay("asia")), Some(&relay("us"))),
            Some(relay("eu"))
        );
    }

    #[test]
    fn relays_as_near_as_each_other_do_not_take_turns() {
        let measured = [at("a", 20), at("b", 12), at("c", 21)];
        assert_eq!(
            nearest(&measured, Some(&relay("a")), Some(&relay("c"))),
            Some(relay("a"))
        );
        assert_eq!(
            nearest(&measured, None, Some(&relay("c"))),
            Some(relay("c"))
        );
        // Ten milliseconds further is another distance.
        assert_eq!(
            nearest(
                &[at("a", 22), at("b", 12)],
                Some(&relay("a")),
                Some(&relay("a"))
            ),
            Some(relay("b"))
        );
    }

    #[test]
    fn a_relay_that_did_not_answer_is_not_chosen() {
        assert_eq!(
            nearest(&[at("us", 87)], Some(&relay("eu")), Some(&relay("eu"))),
            Some(relay("us"))
        );
        assert_eq!(nearest(&[], Some(&relay("eu")), Some(&relay("eu"))), None);
    }

    #[test]
    fn a_host_no_relay_answers_asks_less_and_less_often() {
        let seconds = |tries| rest(tries).as_secs();
        assert_eq!([1, 2, 3].map(seconds), [5, 10, 20]);
        assert_eq!([6, 1_000, u32::MAX].map(seconds), [120, 120, 120]);
        assert_eq!(rest(0), MEASURE_EVERY);
    }

    #[tokio::test]
    async fn only_relays_that_answer_are_measured() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed = {
            let unused = TcpListener::bind("127.0.0.1:0").await.unwrap();
            unused.local_addr().unwrap()
        };
        let url = |address: std::net::SocketAddr| -> RelayUrl {
            format!("http://{address}/").parse().unwrap()
        };
        let up = url(listener.local_addr().unwrap());
        let measured = measure(&[url(closed), up.clone()]).await;
        assert_eq!(measured.len(), 1);
        assert_eq!(measured[0].0, up);
        assert!(measured[0].1 < ANSWER_TIMEOUT);
    }

    #[tokio::test]
    async fn a_device_hears_of_the_relay_held_and_of_every_later_one() {
        let (held, mut near) = watch::channel(Some(relay("eu")));
        near.mark_changed();
        assert_eq!(next(&mut near).await, relay("eu"));
        // Losing a relay is no news to a device; the next one is.
        held.send_replace(None);
        held.send_replace(Some(relay("us")));
        assert_eq!(next(&mut near).await, relay("us"));
        // Nothing more will come: wait, instead of answering at once for ever.
        drop(held);
        assert!(timeout(Duration::from_millis(50), next(&mut near))
            .await
            .is_err());
    }
}
