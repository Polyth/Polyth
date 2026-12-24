use std::net::{IpAddr, SocketAddr};
use std::str::FromStr;

use iroh::address_lookup::AddrFilter;
use iroh::{
    endpoint::presets, Endpoint, EndpointAddr, EndpointId, RelayMode, RelayUrl, SecretKey,
    TransportAddr,
};

use crate::errors::LinkError;
use crate::numeric_wire::POLYTH_NUMERIC_ALPN;
use crate::ticket::{PairingTicket, POLYTH_LINK_ALPN};
use crate::transport::TransportPolicy;

pub async fn bind_link_endpoint(
    secret: SecretKey,
    policy: TransportPolicy,
) -> Result<Endpoint, LinkError> {
    let mut builder = Endpoint::builder(presets::N0)
        .secret_key(secret)
        .alpns(vec![
            POLYTH_LINK_ALPN.as_bytes().to_vec(),
            POLYTH_NUMERIC_ALPN.as_bytes().to_vec(),
        ])
        .max_tls_tickets(0);
    builder = match policy {
        TransportPolicy::AirGapped => builder.relay_mode(RelayMode::Disabled),
        TransportPolicy::RelayOnly => builder
            .relay_mode(RelayMode::Default)
            .addr_filter(AddrFilter::relay_only()),
        TransportPolicy::DirectPreferred => builder.relay_mode(RelayMode::Default),
    };
    builder
        .bind()
        .await
        .map_err(|_| LinkError::TransportUnavailable)
}

/// The public relays an endpoint bound with `policy` may use.
pub fn public_relays(policy: TransportPolicy) -> Vec<RelayUrl> {
    if policy.allow_public_relays() {
        RelayMode::Default.relay_map().urls()
    } else {
        Vec::new()
    }
}

pub fn endpoint_addr_from_ticket(ticket: &PairingTicket) -> Result<EndpointAddr, LinkError> {
    let id =
        EndpointId::from_str(&ticket.host.endpoint_id).map_err(|_| LinkError::PairingInvalid)?;
    let mut addr = EndpointAddr::new(id);
    for candidate in &ticket.candidates {
        if candidate.endpoint_id != ticket.host.endpoint_id {
            return Err(LinkError::PairingInvalid);
        }
        for relay in &candidate.relay_urls {
            let url = RelayUrl::from_str(relay).map_err(|_| LinkError::PairingInvalid)?;
            addr = addr.with_relay_url(url);
        }
        if let Some(direct) = &candidate.direct_addresses {
            for item in direct {
                let socket = SocketAddr::from_str(item).map_err(|_| LinkError::PairingInvalid)?;
                addr = addr.with_ip_addr(socket);
            }
        }
    }
    Ok(addr)
}

pub fn endpoint_addr_from_discovery(
    endpoint_id: &str,
    direct_addresses: &[String],
    fallback_port: Option<u16>,
) -> Result<EndpointAddr, LinkError> {
    let id = EndpointId::from_str(endpoint_id).map_err(|_| LinkError::PairingInvalid)?;
    let mut addr = EndpointAddr::new(id);
    for item in direct_addresses.iter().take(16) {
        let socket = if let Ok(socket) = SocketAddr::from_str(item) {
            socket
        } else {
            let ip = IpAddr::from_str(item).map_err(|_| LinkError::PairingInvalid)?;
            SocketAddr::new(ip, fallback_port.ok_or(LinkError::PairingInvalid)?)
        };
        addr = addr.with_ip_addr(socket);
    }
    Ok(addr)
}

pub fn current_direct_addresses(endpoint: &Endpoint) -> Vec<String> {
    endpoint
        .addr()
        .ip_addrs()
        .map(ToString::to_string)
        .collect()
}

/// The direct addresses an invitation carries: the endpoint's own, without
/// those no other device can reach it by.
///
/// The endpoint reports an address for every interface of the machine. The
/// bridges container and VM runtimes create are among them, and their
/// addresses are the same on every machine that runs the same runtime
/// (`172.17.0.1`), so on the device they name nothing, or some unrelated host
/// of the network it happens to be on. A connect sends its first packet to
/// every address it was given, and an invitation is a QR code whose size they
/// add to.
///
/// VPN addresses stay: to a device on the same VPN they are reachable, and for
/// a connection without a relay they can be the only route.
pub fn advertised_direct_addresses(endpoint: &Endpoint) -> Vec<String> {
    let internal = container_networks();
    endpoint
        .addr()
        .ip_addrs()
        .filter(|addr| reachable_from_another_device(addr.ip(), &internal))
        .map(ToString::to_string)
        .collect()
}

/// An IPv4 network a local interface is attached to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Ipv4Network {
    base: u32,
    mask: u32,
}

impl Ipv4Network {
    fn contains(&self, ip: std::net::Ipv4Addr) -> bool {
        u32::from(ip) & self.mask == self.base
    }
}

fn reachable_from_another_device(ip: IpAddr, internal: &[Ipv4Network]) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            !(ip.is_loopback()
                || ip.is_unspecified()
                || ip.is_link_local()
                || internal.iter().any(|network| network.contains(ip)))
        }
        // fe80::/10 is link-local: it names an interface of this machine only.
        IpAddr::V6(ip) => {
            !(ip.is_loopback() || ip.is_unspecified() || ip.segments()[0] & 0xffc0 == 0xfe80)
        }
    }
}

/// Whether `name` is an interface a container or VM runtime made for its own
/// guests: Docker (`docker0`, `docker_gwbridge`, `br-<network id>`), Podman
/// and CNI, libvirt's NAT bridge, LXC, LXD and Incus, and the host ends of
/// container links. A bridge the machine itself is on the network through
/// (`br0`, `vmbr0`) is not one of them.
#[cfg(any(target_os = "linux", test))]
fn container_interface(name: &str) -> bool {
    let docker_network = name
        .strip_prefix("br-")
        .is_some_and(|id| id.len() == 12 && id.bytes().all(|byte| byte.is_ascii_hexdigit()));
    docker_network
        || [
            "docker", "veth", "cni", "podman", "virbr", "lxcbr", "lxdbr", "incusbr",
        ]
        .iter()
        .any(|prefix| name.starts_with(prefix))
}

/// The networks of container interfaces in a kernel IPv4 route table
/// (`/proc/net/route`): its directly attached routes, by interface name.
#[cfg(any(target_os = "linux", test))]
fn container_networks_in(routes: &str) -> Vec<Ipv4Network> {
    // The kernel prints the big-endian address as a native integer.
    let field = |hex: &str| {
        u32::from_str_radix(hex, 16)
            .ok()
            .map(|native| u32::from_be_bytes(native.to_ne_bytes()))
    };
    let mut networks = Vec::new();
    for line in routes.lines().skip(1) {
        let fields: Vec<&str> = line.split_whitespace().collect();
        let (Some(name), Some(base), Some(gateway), Some(mask)) = (
            fields.first(),
            fields.get(1).and_then(|hex| field(hex)),
            fields.get(2).and_then(|hex| field(hex)),
            fields.get(7).and_then(|hex| field(hex)),
        ) else {
            continue;
        };
        let network = Ipv4Network { base, mask };
        if gateway == 0 && mask != 0 && container_interface(name) && !networks.contains(&network) {
            networks.push(network);
        }
    }
    networks
}

#[cfg(target_os = "linux")]
fn container_networks() -> Vec<Ipv4Network> {
    std::fs::read_to_string("/proc/net/route")
        .map(|routes| container_networks_in(&routes))
        .unwrap_or_default()
}

/// Other systems have no such interfaces by these names; nothing is held back.
#[cfg(not(target_os = "linux"))]
fn container_networks() -> Vec<Ipv4Network> {
    Vec::new()
}

pub fn current_relay_urls(endpoint: &Endpoint) -> Vec<String> {
    endpoint
        .addr()
        .relay_urls()
        .map(ToString::to_string)
        .collect()
}

pub fn path_transport(conn: &iroh::endpoint::Connection) -> &'static str {
    match conn.paths().iter().find(|path| path.is_selected()) {
        Some(path) if matches!(path.remote_addr(), TransportAddr::Relay(_)) => "relay",
        Some(_) => "direct",
        None => "relay",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn container_interfaces_are_told_from_the_ones_a_machine_is_reached_by() {
        for name in [
            "docker0",
            "docker_gwbridge",
            "br-1c7683b4ec7f",
            "veth3cc9e65",
            "cni0",
            "podman0",
            "virbr0",
            "lxcbr0",
            "lxdbr0",
            "incusbr0",
        ] {
            assert!(container_interface(name), "{name}");
        }
        // Uplinks, a bridge the machine itself is on the network through, VPNs.
        for name in [
            "eth0",
            "enp0s6",
            "wlan0",
            "br0",
            "vmbr0",
            "br-lan",
            "bridge0",
            "tailscale0",
            "wg0",
            "tun0",
        ] {
            assert!(!container_interface(name), "{name}");
        }
    }

    #[test]
    fn an_invitation_leaves_out_addresses_no_other_device_can_reach() {
        // `/proc/net/route` as the kernel prints it on a little-endian machine.
        let routes =
            "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n\
            enp0s6\t00000000\t0100000A\t0003\t0\t0\t100\t00000000\t0\t0\t0\n\
            enp0s6\t0000000A\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0\n\
            docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n\
            br-fe3ce9576d80\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n\
            br-fe3ce9576d80\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n\
            docker0\t00000000\t010011AC\t0003\t0\t0\t0\t00000000\t0\t0\t0\n\
            short line\n";
        let internal = container_networks_in(routes);
        if cfg!(target_endian = "little") {
            assert_eq!(
                internal,
                vec![
                    Ipv4Network {
                        base: 0xAC11_0000,
                        mask: 0xFFFF_0000
                    },
                    Ipv4Network {
                        base: 0xAC12_0000,
                        mask: 0xFFFF_0000
                    },
                ]
            );
        }
        let internal = [
            Ipv4Network {
                base: 0xAC11_0000,
                mask: 0xFFFF_0000,
            },
            Ipv4Network {
                base: 0xAC12_0000,
                mask: 0xFFFF_0000,
            },
        ];
        let kept = |ip: &str| reachable_from_another_device(ip.parse().unwrap(), &internal);
        // The local network, the public address, a VPN and a real 172.16/12 LAN.
        for ip in [
            "10.0.0.106",
            "141.148.230.180",
            "100.106.158.61",
            "192.168.1.200",
            "172.20.4.7",
            "2a01:4f8::1",
            "fd7a:115c:a1e0::1",
        ] {
            assert!(kept(ip), "{ip}");
        }
        for ip in [
            "172.17.0.1",
            "172.18.0.1",
            "127.0.0.1",
            "0.0.0.0",
            "169.254.10.2",
            "::1",
            "::",
            "fe80::1",
        ] {
            assert!(!kept(ip), "{ip}");
        }
    }
    use crate::ticket::{encode_pairing_ticket, PairingCandidate, TicketHost, TicketProtocol};
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;

    #[test]
    fn ticket_addr_rejects_endpoint_mismatch() {
        let mut ticket = PairingTicket {
            version: 1,
            kind: "polyth-link-pair".into(),
            pairing_id: URL_SAFE_NO_PAD.encode([1u8; 16]),
            invite_secret: URL_SAFE_NO_PAD.encode([2u8; 32]),
            host: TicketHost {
                endpoint_id: "aa".repeat(32),
                label: None,
            },
            issued_at: "t0".into(),
            expires_at: "t1".into(),
            protocol: TicketProtocol {
                alpn: POLYTH_LINK_ALPN.into(),
                min_version: 1,
                max_version: 1,
            },
            candidates: vec![PairingCandidate {
                kind: "iroh".into(),
                endpoint_id: "aa".repeat(32),
                relay_urls: vec!["https://relay.example/".into()],
                direct_addresses: Some(vec!["127.0.0.1:9".into()]),
                priority: 0,
                policy: "direct-preferred".into(),
            }],
            profile: "interact".into(),
            invitation: false,
        };
        assert!(endpoint_addr_from_ticket(&ticket).is_ok());
        ticket.candidates[0].direct_addresses = Some(vec!["not-an-addr".into()]);
        assert!(endpoint_addr_from_ticket(&ticket).is_err());
        let _ = encode_pairing_ticket(&ticket);
    }

    #[test]
    fn discovery_addr_is_pinned_to_endpoint_identity_and_bounded_candidates() {
        let endpoint = "aa".repeat(32);
        let addr = endpoint_addr_from_discovery(
            &endpoint,
            &["192.168.1.10".into(), "[fd00::10]:4433".into()],
            Some(4433),
        )
        .unwrap();
        assert_eq!(addr.id.to_string(), endpoint);
        assert_eq!(addr.ip_addrs().count(), 2);
    }

    #[test]
    fn discovery_addr_rejects_unparseable_candidates() {
        let endpoint = "aa".repeat(32);
        assert!(endpoint_addr_from_discovery(
            &endpoint,
            &["https://evil.example/".into()],
            Some(4433),
        )
        .is_err());
    }
}
