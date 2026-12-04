//! Compact pairing link for QR codes: `polyth://pair?v=2&t=<digits>`.
//!
//! It carries the same [`PairingTicket`] as the v1 link, packed into bytes and
//! written as decimal digits, so a QR code stores the payload in numeric mode
//! (about 8 bits per ticket byte instead of the ~10.7 a base64url character
//! costs in byte mode, before the JSON overhead v1 adds). A typical ticket
//! fits a version 6 code (41×41 modules) where its v1 link needs version
//! 24–30. The layout is documented in `docs/protocols/polyth-link-v1.md`
//! ("Compact QR link (v2)").
//!
//! Packing leaves out what the phone does not need before it connects: the
//! constants of the protocol, the host label, and the direct addresses of a
//! ticket that also names a relay (iroh learns the direct paths through the
//! relay). The pairing id is derived from the invite secret.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use sha2::{Digest, Sha256};

use crate::errors::LinkError;
use crate::limits::Limits;
use crate::ticket::{
    decode_invite_secret, parse_pairing_ticket, PairingCandidate, PairingTicket, TicketHost,
    TicketProtocol, POLYTH_LINK_ALPN, TICKET_KIND, TICKET_VERSION,
};
use crate::timefmt::{parse_rfc3339_to_unix_ms, unix_ms_to_rfc3339};

pub const COMPACT_LINK_PREFIX: &str = "polyth://pair?v=2&t=";

/// Flag byte: bits 0-1 profile, bits 2-3 policy, bit 4 invitation, bits 5-7
/// zero (a later format may use them; this one refuses them).
const PROFILES: [&str; 4] = ["observe", "interact", "developer", "full-remote"];
const POLICIES: [&str; 3] = ["direct-preferred", "relay-only", "air-gapped"];
const FLAG_INVITATION: u8 = 1 << 4;
const FLAG_RESERVED: u8 = 0b1110_0000;

/// Address records after the fixed header: one tag byte, then the body.
const TAG_N0_RELAY: u8 = 1;
const TAG_RELAY_URL: u8 = 2;
const TAG_IPV4: u8 = 4;
const TAG_IPV6: u8 = 6;

/// iroh's public relays (`RelayMode::Default`) are written as just their
/// region label, `https://<label>.relay.n0.iroh.link./` in full.
const N0_RELAY_PREFIX: &str = "https://";
const N0_RELAY_SUFFIX: &str = ".relay.n0.iroh.link./";

/// flags + host endpoint id + invite secret + issued + expires.
const HEADER_LEN: usize = 1 + 32 + 32 + 4 + 4;

/// Seven bytes (< 2^56) take 17 decimal digits; a final block of `k` bytes
/// takes `PARTIAL_DIGITS[k]`. Every entry is below 17 and distinct, so the
/// digit count alone tells where the payload ends.
const BLOCK_BYTES: usize = 7;
const BLOCK_DIGITS: usize = 17;
const PARTIAL_DIGITS: [usize; BLOCK_BYTES] = [0, 3, 5, 8, 10, 13, 15];

/// The pairing id a host issues for an invite secret. Deriving it lets the
/// compact link leave the id out; the hash keeps the secret out of reach of
/// anyone who only sees the id, which is sent and logged where the secret is
/// not.
pub fn pairing_id_for_secret(secret: &[u8; 32]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"polyth-link-pairing-id-v1");
    hasher.update(secret);
    URL_SAFE_NO_PAD.encode(&hasher.finalize()[..16])
}

/// The compact form of a v1 pairing link. An error means the ticket cannot be
/// packed (for example a pairing id that is not derived from its secret); the
/// caller then shows the v1 link.
pub fn compact_pairing_link(ticket_uri: &str) -> Result<String, LinkError> {
    encode_compact_ticket(&parse_pairing_ticket(ticket_uri)?)
}

pub fn encode_compact_ticket(ticket: &PairingTicket) -> Result<String, LinkError> {
    Ok(format!(
        "{COMPACT_LINK_PREFIX}{}",
        bytes_to_digits(&pack(ticket)?)
    ))
}

/// Decodes the `t` value of a v2 link. The caller validates the result exactly
/// as it validates a v1 ticket.
pub(crate) fn decode_compact_payload(
    digits: &str,
    limits: Limits,
) -> Result<PairingTicket, LinkError> {
    // A digit is a little over 3 bits; this bounds the work before decoding.
    if digits.len() > limits.ticket_decoded_bytes.saturating_mul(3) {
        return Err(LinkError::RequestTooLarge);
    }
    unpack(&digits_to_bytes(digits)?, limits)
}

fn pack(ticket: &PairingTicket) -> Result<Vec<u8>, LinkError> {
    let [candidate] = ticket.candidates.as_slice() else {
        return Err(LinkError::PairingInvalid);
    };
    if ticket.version != TICKET_VERSION
        || ticket.kind != TICKET_KIND
        || ticket.protocol.alpn != POLYTH_LINK_ALPN
        || ticket.protocol.min_version != 1
        || ticket.protocol.max_version != 1
        || candidate.kind != "iroh"
        || candidate.endpoint_id != ticket.host.endpoint_id
        || candidate.priority != 0
    {
        return Err(LinkError::PairingInvalid);
    }
    let secret = decode_invite_secret(ticket)?;
    if ticket.pairing_id != pairing_id_for_secret(&secret) {
        return Err(LinkError::PairingInvalid);
    }
    let profile = PROFILES
        .iter()
        .position(|name| *name == ticket.profile)
        .ok_or(LinkError::PairingInvalid)?;
    let policy = POLICIES
        .iter()
        .position(|name| *name == candidate.policy)
        .ok_or(LinkError::PairingInvalid)?;
    let endpoint = hex32(&ticket.host.endpoint_id).ok_or(LinkError::PairingInvalid)?;
    let issued = unix_seconds(&ticket.issued_at)?;
    let expires = unix_seconds(&ticket.expires_at)?;

    let mut out = Vec::with_capacity(HEADER_LEN + 16);
    let mut flags = profile as u8 | (policy as u8) << 2;
    if ticket.invitation {
        flags |= FLAG_INVITATION;
    }
    out.push(flags);
    out.extend_from_slice(&endpoint);
    out.extend_from_slice(&secret);
    out.extend_from_slice(&issued.to_be_bytes());
    out.extend_from_slice(&expires.to_be_bytes());
    for relay in &candidate.relay_urls {
        push_relay(&mut out, relay)?;
    }
    if candidate.relay_urls.is_empty() {
        let mut packed = 0usize;
        for addr in candidate.direct_addresses.iter().flatten() {
            if push_direct(&mut out, addr) {
                packed += 1;
            }
        }
        // Nothing left to dial: the v1 link is the only usable form.
        if packed == 0 {
            return Err(LinkError::PairingInvalid);
        }
    }
    Ok(out)
}

fn unpack(bytes: &[u8], limits: Limits) -> Result<PairingTicket, LinkError> {
    if bytes.len() < HEADER_LEN {
        return Err(LinkError::PairingInvalid);
    }
    if bytes.len() > limits.ticket_decoded_bytes {
        return Err(LinkError::RequestTooLarge);
    }
    let flags = bytes[0];
    if flags & FLAG_RESERVED != 0 {
        return Err(LinkError::PairingInvalid);
    }
    let profile = PROFILES[usize::from(flags & 0b11)];
    let policy = *POLICIES
        .get(usize::from((flags >> 2) & 0b11))
        .ok_or(LinkError::PairingInvalid)?;
    let endpoint_id = hex_lower(&bytes[1..33]);
    let secret: [u8; 32] = bytes[33..65]
        .try_into()
        .map_err(|_| LinkError::PairingInvalid)?;
    let issued = u32::from_be_bytes(
        bytes[65..69]
            .try_into()
            .map_err(|_| LinkError::PairingInvalid)?,
    );
    let expires = u32::from_be_bytes(
        bytes[69..73]
            .try_into()
            .map_err(|_| LinkError::PairingInvalid)?,
    );

    let mut relay_urls = Vec::new();
    let mut direct = Vec::new();
    let mut rest = &bytes[HEADER_LEN..];
    while let Some((&tag, body)) = rest.split_first() {
        rest = match tag {
            TAG_N0_RELAY => {
                let (label, next) = take_short(body)?;
                let label = std::str::from_utf8(label).map_err(|_| LinkError::PairingInvalid)?;
                if !n0_label(label) {
                    return Err(LinkError::PairingInvalid);
                }
                relay_urls.push(format!("{N0_RELAY_PREFIX}{label}{N0_RELAY_SUFFIX}"));
                next
            }
            TAG_RELAY_URL => {
                let (url, next) = take_short(body)?;
                let url = std::str::from_utf8(url).map_err(|_| LinkError::PairingInvalid)?;
                relay_urls.push(url.to_string());
                next
            }
            TAG_IPV4 => {
                let (addr, next) = take(body, 6)?;
                let ip = Ipv4Addr::new(addr[0], addr[1], addr[2], addr[3]);
                let port = u16::from_be_bytes([addr[4], addr[5]]);
                direct.push(SocketAddr::new(IpAddr::V4(ip), port).to_string());
                next
            }
            TAG_IPV6 => {
                let (addr, next) = take(body, 18)?;
                let octets: [u8; 16] = addr[..16]
                    .try_into()
                    .map_err(|_| LinkError::PairingInvalid)?;
                let port = u16::from_be_bytes([addr[16], addr[17]]);
                direct.push(SocketAddr::new(IpAddr::V6(Ipv6Addr::from(octets)), port).to_string());
                next
            }
            _ => return Err(LinkError::PairingInvalid),
        };
        if relay_urls.len() > limits.relay_urls || direct.len() > limits.direct_addresses {
            return Err(LinkError::PairingInvalid);
        }
    }

    Ok(PairingTicket {
        version: TICKET_VERSION,
        kind: TICKET_KIND.into(),
        pairing_id: pairing_id_for_secret(&secret),
        invite_secret: URL_SAFE_NO_PAD.encode(secret),
        host: TicketHost {
            endpoint_id: endpoint_id.clone(),
            label: None,
        },
        issued_at: unix_ms_to_rfc3339(u64::from(issued) * 1000)?,
        expires_at: unix_ms_to_rfc3339(u64::from(expires) * 1000)?,
        protocol: TicketProtocol {
            alpn: POLYTH_LINK_ALPN.into(),
            min_version: 1,
            max_version: 1,
        },
        candidates: vec![PairingCandidate {
            kind: "iroh".into(),
            endpoint_id,
            relay_urls,
            direct_addresses: (!direct.is_empty()).then_some(direct),
            priority: 0,
            policy: policy.into(),
        }],
        profile: profile.into(),
        invitation: flags & FLAG_INVITATION != 0,
    })
}

fn push_relay(out: &mut Vec<u8>, url: &str) -> Result<(), LinkError> {
    let n0 = url
        .strip_prefix(N0_RELAY_PREFIX)
        .and_then(|rest| rest.strip_suffix(N0_RELAY_SUFFIX))
        .filter(|label| n0_label(label));
    match n0 {
        Some(label) => {
            out.push(TAG_N0_RELAY);
            push_short(out, label.as_bytes())
        }
        None => {
            out.push(TAG_RELAY_URL);
            push_short(out, url.as_bytes())
        }
    }
}

/// `false` for an address the record cannot hold exactly (an IPv6 scope or
/// flow label): it is skipped rather than sent changed.
fn push_direct(out: &mut Vec<u8>, addr: &str) -> bool {
    match addr.parse::<SocketAddr>() {
        Ok(SocketAddr::V4(v4)) => {
            out.push(TAG_IPV4);
            out.extend_from_slice(&v4.ip().octets());
            out.extend_from_slice(&v4.port().to_be_bytes());
            true
        }
        Ok(SocketAddr::V6(v6)) if v6.scope_id() == 0 && v6.flowinfo() == 0 => {
            out.push(TAG_IPV6);
            out.extend_from_slice(&v6.ip().octets());
            out.extend_from_slice(&v6.port().to_be_bytes());
            true
        }
        _ => false,
    }
}

fn push_short(out: &mut Vec<u8>, bytes: &[u8]) -> Result<(), LinkError> {
    let len = u8::try_from(bytes.len()).map_err(|_| LinkError::PairingInvalid)?;
    out.push(len);
    out.extend_from_slice(bytes);
    Ok(())
}

fn take_short(body: &[u8]) -> Result<(&[u8], &[u8]), LinkError> {
    let (&len, rest) = body.split_first().ok_or(LinkError::PairingInvalid)?;
    if len == 0 {
        return Err(LinkError::PairingInvalid);
    }
    take(rest, usize::from(len))
}

fn take(body: &[u8], len: usize) -> Result<(&[u8], &[u8]), LinkError> {
    if body.len() < len {
        return Err(LinkError::PairingInvalid);
    }
    Ok(body.split_at(len))
}

fn n0_label(label: &str) -> bool {
    !label.is_empty()
        && label.len() <= 63
        && label
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn unix_seconds(rfc3339: &str) -> Result<u32, LinkError> {
    let ms = parse_rfc3339_to_unix_ms(rfc3339)?;
    if ms % 1000 != 0 {
        return Err(LinkError::PairingInvalid);
    }
    u32::try_from(ms / 1000).map_err(|_| LinkError::PairingInvalid)
}

/// Lowercase hex only: the endpoint id must come back as the same string.
fn hex32(value: &str) -> Option<[u8; 32]> {
    let nibble = |b: u8| match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        _ => None,
    };
    if value.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (slot, pair) in out.iter_mut().zip(value.as_bytes().chunks_exact(2)) {
        *slot = nibble(pair[0])? << 4 | nibble(pair[1])?;
    }
    Some(out)
}

fn hex_lower(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn bytes_to_digits(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(BLOCK_BYTES) * BLOCK_DIGITS);
    for block in bytes.chunks(BLOCK_BYTES) {
        let value = block.iter().fold(0u64, |acc, &b| acc << 8 | u64::from(b));
        let width = if block.len() == BLOCK_BYTES {
            BLOCK_DIGITS
        } else {
            PARTIAL_DIGITS[block.len()]
        };
        out.push_str(&format!("{value:0width$}"));
    }
    out
}

fn digits_to_bytes(digits: &str) -> Result<Vec<u8>, LinkError> {
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return Err(LinkError::PairingInvalid);
    }
    let tail_digits = digits.len() % BLOCK_DIGITS;
    let tail_bytes = PARTIAL_DIGITS
        .iter()
        .position(|&count| count == tail_digits)
        .ok_or(LinkError::PairingInvalid)?;
    let (full, tail) = digits.as_bytes().split_at(digits.len() - tail_digits);
    let mut out = Vec::with_capacity(digits.len() / 2);
    for block in full.chunks(BLOCK_DIGITS) {
        push_block(&mut out, block, BLOCK_BYTES)?;
    }
    if tail_bytes > 0 {
        push_block(&mut out, tail, tail_bytes)?;
    }
    Ok(out)
}

/// One block back to `len` bytes. Every value has exactly one zero-padded
/// spelling, so a link decodes to one payload or to none.
fn push_block(out: &mut Vec<u8>, digits: &[u8], len: usize) -> Result<(), LinkError> {
    let value = digits
        .iter()
        .fold(0u64, |acc, &d| acc * 10 + u64::from(d - b'0'));
    if value >> (8 * len) != 0 {
        return Err(LinkError::PairingInvalid);
    }
    out.extend_from_slice(&value.to_be_bytes()[8 - len..]);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ticket::{encode_pairing_ticket, parse_with_limits};
    use crate::timefmt::now_unix_ms;

    fn live_ticket(
        relays: Vec<String>,
        direct: Option<Vec<String>>,
        policy: &str,
    ) -> PairingTicket {
        let secret = [7u8; 32];
        let issued = now_unix_ms() / 1000 * 1000;
        PairingTicket {
            version: TICKET_VERSION,
            kind: TICKET_KIND.into(),
            pairing_id: pairing_id_for_secret(&secret),
            invite_secret: URL_SAFE_NO_PAD.encode(secret),
            host: TicketHost {
                endpoint_id: "0f".repeat(32),
                label: Some("Home server".into()),
            },
            issued_at: unix_ms_to_rfc3339(issued).unwrap(),
            expires_at: unix_ms_to_rfc3339(issued + 120_000).unwrap(),
            protocol: TicketProtocol {
                alpn: POLYTH_LINK_ALPN.into(),
                min_version: 1,
                max_version: 1,
            },
            candidates: vec![PairingCandidate {
                kind: "iroh".into(),
                endpoint_id: "0f".repeat(32),
                relay_urls: relays,
                direct_addresses: direct,
                priority: 0,
                policy: policy.into(),
            }],
            profile: "developer".into(),
            invitation: false,
        }
    }

    fn n0(label: &str) -> String {
        format!("https://{label}.relay.n0.iroh.link./")
    }

    #[test]
    fn digits_round_trip_every_tail_length() {
        for len in 0..40usize {
            let bytes: Vec<u8> = (0..len).map(|i| (i * 37 + 255) as u8).collect();
            let digits = bytes_to_digits(&bytes);
            if len == 0 {
                assert!(digits.is_empty());
                continue;
            }
            assert!(digits.bytes().all(|b| b.is_ascii_digit()));
            assert_eq!(digits_to_bytes(&digits).unwrap(), bytes, "len {len}");
        }
        let max = [0xffu8; 7];
        assert_eq!(digits_to_bytes(&bytes_to_digits(&max)).unwrap(), max);
    }

    #[test]
    fn digits_refuse_noncanonical_input() {
        // 1, 2 and 4 trailing digits name no byte count.
        for bad in ["1", "12", "1234", "123456789012345678"] {
            assert!(digits_to_bytes(bad).is_err(), "{bad}");
        }
        // 256 does not fit one byte; 2^56 does not fit a seven-byte block.
        assert!(digits_to_bytes("256").is_err());
        assert!(digits_to_bytes("72057594037927936").is_err());
        assert!(digits_to_bytes("").is_err());
        assert!(digits_to_bytes("12a").is_err());
        assert!(digits_to_bytes("+12").is_err());
    }

    #[test]
    fn relay_ticket_round_trips_without_label_or_direct_addresses() {
        let ticket = live_ticket(
            vec![n0("euc1-1"), "https://relay.example.com/".into()],
            Some(vec!["192.168.1.23:54123".into()]),
            "direct-preferred",
        );
        let link = encode_compact_ticket(&ticket).unwrap();
        assert!(link.starts_with(COMPACT_LINK_PREFIX));
        assert!(link[COMPACT_LINK_PREFIX.len()..]
            .bytes()
            .all(|b| b.is_ascii_digit()));
        let parsed = parse_pairing_ticket(&link).unwrap();
        let mut expected = ticket.clone();
        expected.host.label = None;
        expected.candidates[0].direct_addresses = None;
        assert_eq!(parsed, expected);
    }

    #[test]
    fn air_gapped_ticket_keeps_its_direct_addresses() {
        let direct = vec![
            "192.168.1.23:54123".to_string(),
            "[2a02:1234:5678:9abc:def0:1234:5678:9abc]:54123".to_string(),
        ];
        let mut ticket = live_ticket(Vec::new(), Some(direct.clone()), "air-gapped");
        ticket.invitation = true;
        ticket.profile = "observe".into();
        let parsed = parse_pairing_ticket(&encode_compact_ticket(&ticket).unwrap()).unwrap();
        assert_eq!(parsed.candidates[0].direct_addresses, Some(direct));
        assert!(parsed.invitation);
        assert_eq!(parsed.profile, "observe");
        assert_eq!(parsed.candidates[0].policy, "air-gapped");
    }

    #[test]
    fn unpackable_tickets_fall_back_to_v1() {
        // A pairing id that is not derived from the secret.
        let mut random_id = live_ticket(vec![n0("use1-1")], None, "direct-preferred");
        random_id.pairing_id = URL_SAFE_NO_PAD.encode([1u8; 16]);
        assert!(encode_compact_ticket(&random_id).is_err());
        // Uppercase hex would not come back as the same endpoint id.
        let mut upper = live_ticket(vec![n0("use1-1")], None, "direct-preferred");
        upper.host.endpoint_id = "0F".repeat(32);
        upper.candidates[0].endpoint_id = "0F".repeat(32);
        assert!(encode_compact_ticket(&upper).is_err());
        // No relay and no address that fits a record.
        let scoped = live_ticket(Vec::new(), Some(vec!["[fe80::1%2]:5".into()]), "air-gapped");
        assert!(encode_compact_ticket(&scoped).is_err());
    }

    #[test]
    fn compact_link_from_v1_link() {
        let ticket = live_ticket(vec![n0("aps1-1")], None, "relay-only");
        let v1 = encode_pairing_ticket(&ticket).unwrap();
        let v2 = compact_pairing_link(&v1).unwrap();
        assert_eq!(v2, encode_compact_ticket(&ticket).unwrap());
        assert!(v2.len() < v1.len() / 3, "{} vs {}", v2.len(), v1.len());
    }

    #[test]
    fn malformed_payloads_are_refused() {
        let ticket = live_ticket(vec![n0("euc1-1")], None, "direct-preferred");
        let bytes = pack(&ticket).unwrap();
        let limits = Limits::v1();
        let decode = |bytes: &[u8]| decode_compact_payload(&bytes_to_digits(bytes), limits);
        assert!(decode(&bytes).is_ok());
        // Reserved flag bits, the unused policy value, truncation, unknown tag.
        let mut reserved = bytes.clone();
        reserved[0] |= 0b0010_0000;
        assert!(decode(&reserved).is_err());
        let mut policy = bytes.clone();
        policy[0] |= 0b1100;
        assert!(decode(&policy).is_err());
        assert!(decode(&bytes[..HEADER_LEN - 1]).is_err());
        assert!(decode(&bytes[..bytes.len() - 1]).is_err());
        let mut tag = bytes.clone();
        tag.push(9);
        assert!(decode(&tag).is_err());
        // A relay label outside the hostname alphabet.
        let mut label = bytes[..HEADER_LEN].to_vec();
        label.extend_from_slice(&[TAG_N0_RELAY, 3, b'a', b'/', b'b']);
        assert!(decode(&label).is_err());
        // More relays than a ticket may carry.
        let mut many = bytes[..HEADER_LEN].to_vec();
        for _ in 0..=limits.relay_urls {
            many.extend_from_slice(&[TAG_N0_RELAY, 1, b'a']);
        }
        assert!(decode(&many).is_err());
    }

    #[test]
    fn v2_links_go_through_v1_validation() {
        // Expired: the decoded ticket is checked like any other.
        let mut ticket = live_ticket(vec![n0("euc1-1")], None, "direct-preferred");
        ticket.issued_at = "2001-01-01T00:00:00Z".into();
        ticket.expires_at = "2001-01-01T00:02:00Z".into();
        let link = encode_compact_ticket(&ticket).unwrap();
        assert_eq!(
            parse_pairing_ticket(&link).unwrap_err(),
            LinkError::PairingExpired
        );
        // A relay that is not https.
        let http = live_ticket(
            vec!["http://relay.example/".into()],
            None,
            "direct-preferred",
        );
        let link = encode_compact_ticket(&http).unwrap();
        assert!(parse_with_limits(&link, Limits::v1()).is_err());
        // An unknown link version.
        assert_eq!(
            parse_pairing_ticket("polyth://pair?v=3&t=123").unwrap_err(),
            LinkError::TransportVersionUnsupported
        );
    }

    #[test]
    fn share_form_of_a_compact_link_parses() {
        let ticket = live_ticket(vec![n0("euc1-1")], None, "direct-preferred");
        let link = encode_compact_ticket(&ticket).unwrap();
        let share = link.replace("polyth://pair?", crate::ticket::SHARE_LINK_PREFIX);
        assert_eq!(
            parse_pairing_ticket(&share).unwrap(),
            parse_pairing_ticket(&link).unwrap()
        );
    }
}
