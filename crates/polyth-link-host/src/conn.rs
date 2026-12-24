use std::sync::Arc;
use std::time::Duration;

use polyth_link_core::{POLYTH_LINK_ALPN, POLYTH_NUMERIC_ALPN};
use tokio::sync::{Mutex, Semaphore};
use tokio::time::timeout;

use crate::HostState;

#[path = "numeric.rs"]
mod numeric;

#[allow(dead_code)]
mod transport {
    include!("conn_transport.rs");
}

pub(crate) use numeric::{cancel_code, create_code, invalidate_codes};
pub(crate) use transport::close_device_connections;

pub async fn accept_loop(state: Arc<Mutex<HostState>>, endpoint: iroh::Endpoint) {
    let _advertisement = if lan_advertising_enabled() {
        match iroh_http_discovery::advertise_peer(&endpoint, "polyth") {
            Ok(session) => Some(session),
            Err(error) => {
                eprintln!("polyth-link-host: LAN discovery unavailable: {error}");
                None
            }
        }
    } else {
        None
    };
    accept_devices(state, endpoint).await;
}

/// Handshakes the host works on at the same time. A peer in one has yet to
/// prove who it is, so their number is bounded.
const PENDING_HANDSHAKES: usize = 32;

/// How long a peer may take to finish its handshake. One that takes longer is
/// gone: a phone put away in the middle of it, or one whose network changed.
/// It dials again when it is back.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);

/// Serves every device that connects to `endpoint`, until it is closed.
///
/// Each handshake runs on its own. Taken in turn, one that never finishes
/// keeps every other device out until the transport gives up on it: measured,
/// 30 s for each phone put away in the middle of connecting.
async fn accept_devices(state: Arc<Mutex<HostState>>, endpoint: iroh::Endpoint) {
    let handshakes = Arc::new(Semaphore::new(PENDING_HANDSHAKES));
    while let Ok(handshake) = handshakes.clone().acquire_owned().await {
        let Some(incoming) = endpoint.accept().await else {
            break;
        };
        let Ok(connecting) = incoming.accept() else {
            continue;
        };
        let state = state.clone();
        tokio::spawn(async move {
            let connected = timeout(HANDSHAKE_TIMEOUT, connecting).await;
            drop(handshake);
            if let Ok(Ok(connection)) = connected {
                serve_device(state, connection).await;
            }
        });
    }
}

async fn serve_device(state: Arc<Mutex<HostState>>, connection: iroh::endpoint::Connection) {
    let peer = connection.remote_id().to_string();
    match connection.alpn() {
        alpn if alpn == POLYTH_LINK_ALPN.as_bytes() => {
            let _ = transport::handle_connection(state, connection, peer).await;
        }
        alpn if alpn == POLYTH_NUMERIC_ALPN.as_bytes() && numeric_pairing_enabled() => {
            let _ = numeric::handle_connection(state, connection, peer).await;
        }
        _ => connection.close(0u32.into(), b"alpn"),
    }
}

pub(crate) fn lan_advertising_enabled() -> bool {
    std::env::var("POLYTH_LINK_DISABLE_LAN_DISCOVERY").as_deref() != Ok("1")
}

pub(crate) fn numeric_pairing_enabled() -> bool {
    std::env::var("POLYTH_LINK_DISABLE_NUMERIC_PAIRING").as_deref() != Ok("1")
}

#[cfg(test)]
mod tests {
    use std::net::{Ipv4Addr, SocketAddr};

    use iroh::{Endpoint, EndpointAddr, SecretKey};
    use polyth_link_core::net::bind_link_endpoint;
    use polyth_link_core::protocol::ControlMessage;
    use polyth_link_core::transport::TransportPolicy;
    use polyth_link_core::wire::{open_control, read_control, write_control};
    use polyth_link_core::PROTOCOL_VERSION;
    use tokio::net::UdpSocket;
    use tokio::sync::{watch, Notify};

    use super::*;
    use crate::TrustedDevice;

    async fn endpoint() -> Endpoint {
        bind_link_endpoint(SecretKey::generate(), TransportPolicy::AirGapped)
            .await
            .unwrap()
    }

    fn loopback(endpoint: &Endpoint) -> SocketAddr {
        let port = endpoint
            .bound_sockets()
            .into_iter()
            .find(SocketAddr::is_ipv4)
            .unwrap()
            .port();
        (Ipv4Addr::LOCALHOST, port).into()
    }

    /// Passes a device's datagrams on to `host` and loses every answer: what a
    /// host sees of a phone that was put away in the middle of a handshake.
    /// Notified for each datagram passed on.
    async fn answers_lost(host: SocketAddr) -> (SocketAddr, Arc<Notify>) {
        let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let address = socket.local_addr().unwrap();
        let passed = Arc::new(Notify::new());
        let notify = passed.clone();
        tokio::spawn(async move {
            let mut datagram = vec![0u8; 4096];
            while let Ok((length, from)) = socket.recv_from(&mut datagram).await {
                if from != host && socket.send_to(&datagram[..length], host).await.is_ok() {
                    notify.notify_one();
                }
            }
        });
        (address, passed)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_handshake_that_never_finishes_holds_up_no_other_device() {
        let dir = tempfile::tempdir().unwrap();
        let host = endpoint().await;
        let address = loopback(&host);
        let accepting = tokio::spawn(accept_devices(
            HostState::for_test(dir.path()),
            host.clone(),
        ));

        let (lossy, passed) = answers_lost(address).await;
        let asleep = endpoint().await;
        let gone = {
            let (asleep, host) = (
                asleep.clone(),
                EndpointAddr::new(host.id()).with_ip_addr(lossy),
            );
            tokio::spawn(async move { asleep.connect(host, POLYTH_LINK_ALPN.as_bytes()).await })
        };
        timeout(Duration::from_secs(5), passed.notified())
            .await
            .unwrap();
        // The host has the first packet in hand once it had a moment to read it.
        tokio::time::sleep(Duration::from_millis(100)).await;

        let device = endpoint().await;
        timeout(
            Duration::from_secs(5),
            device.connect(
                EndpointAddr::new(host.id()).with_ip_addr(address),
                POLYTH_LINK_ALPN.as_bytes(),
            ),
        )
        .await
        .expect("held up by the handshake that never finishes")
        .unwrap();

        gone.abort();
        accepting.abort();
        for endpoint in [asleep, device, host] {
            endpoint.close().await;
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_connected_device_is_told_which_relay_to_dial_from_now_on() {
        let dir = tempfile::tempdir().unwrap();
        let (host, device) = (endpoint().await, endpoint().await);
        let state = HostState::for_test(dir.path());
        let (held, near_relay) = watch::channel(Some("https://eu.relay.example/".parse().unwrap()));
        {
            let mut state = state.lock().await;
            state.near_relay = near_relay;
            state.trust.insert(
                device.id().to_string(),
                TrustedDevice {
                    device_id: "phone".into(),
                    grants: vec!["core.sessions.read".into()],
                    grant_revision: 1,
                    revoked: false,
                },
            );
        }
        let accepting = tokio::spawn(accept_devices(state, host.clone()));

        let link = device
            .connect(
                EndpointAddr::new(host.id()).with_ip_addr(loopback(&host)),
                POLYTH_LINK_ALPN.as_bytes(),
            )
            .await
            .unwrap();
        let (mut send, mut recv) = link.open_bi().await.unwrap();
        open_control(&mut send).await.unwrap();
        write_control(
            &mut send,
            &ControlMessage::ConnectionHello {
                version: PROTOCOL_VERSION,
                device_endpoint: device.id().to_string(),
            },
        )
        .await
        .unwrap();
        let accepted = read_control(&mut recv).await.unwrap();
        assert!(matches!(
            accepted,
            ControlMessage::ConnectionAccepted { .. }
        ));
        let told = |url: &str| ControlMessage::HostDescriptorUpdated {
            relay_urls: vec![url.into()],
        };
        let first = timeout(Duration::from_secs(5), read_control(&mut recv));
        assert_eq!(
            first.await.unwrap().unwrap(),
            told("https://eu.relay.example/")
        );

        // The host moved while the device is connected.
        held.send_replace(None);
        held.send_replace(Some("https://us.relay.example/".parse().unwrap()));
        let next = timeout(Duration::from_secs(5), read_control(&mut recv));
        assert_eq!(
            next.await.unwrap().unwrap(),
            told("https://us.relay.example/")
        );

        accepting.abort();
        for endpoint in [device, host] {
            endpoint.close().await;
        }
    }
}
