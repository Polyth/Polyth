use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::errors::LinkError;
use crate::limits::Limits;

pub const POLYTH_LINK_ALPN: &str = "polyth-link/1";
pub const TICKET_VERSION: u32 = 1;
pub const TICKET_KIND: &str = "polyth-link-pair";

/// A one-time invitation is sent as a plain https link a messenger can make
/// clickable; the ticket itself travels in the fragment, so it never reaches
/// a server in a request line or a referrer.
pub const SHARE_LINK_PREFIX: &str = "https://polyth.app/join#";
const SHARE_LINK_PREFIX_SLASH: &str = "https://polyth.app/join/#";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PairingCandidate {
    pub kind: String,
    #[serde(rename = "endpointId")]
    pub endpoint_id: String,
    #[serde(rename = "relayUrls")]
    pub relay_urls: Vec<String>,
    #[serde(
        rename = "directAddresses",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub direct_addresses: Option<Vec<String>>,
    pub priority: u32,
    pub policy: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PairingTicket {
    pub version: u32,
    pub kind: String,
    #[serde(rename = "pairingId")]
    pub pairing_id: String,
    #[serde(rename = "inviteSecret")]
    pub invite_secret: String,
    pub host: TicketHost,
    #[serde(rename = "issuedAt")]
    pub issued_at: String,
    #[serde(rename = "expiresAt")]
    pub expires_at: String,
    pub protocol: TicketProtocol,
    pub candidates: Vec<PairingCandidate>,
    #[serde(default = "default_profile")]
    pub profile: String,
    /// `true` for a long-lived, one-time invitation link. Live tickets keep
    /// their bytes: the key is absent when it is `false`.
    #[serde(default, skip_serializing_if = "is_false")]
    pub invitation: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

fn default_profile() -> String {
    "interact".into()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TicketHost {
    #[serde(rename = "endpointId")]
    pub endpoint_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TicketProtocol {
    pub alpn: String,
    #[serde(rename = "minVersion")]
    pub min_version: u32,
    #[serde(rename = "maxVersion")]
    pub max_version: u32,
}

pub fn encode_pairing_ticket(ticket: &PairingTicket) -> Result<String, LinkError> {
    let json = serde_json::to_vec(ticket).map_err(|_| LinkError::PairingInvalid)?;
    if json.len() > Limits::v1().ticket_decoded_bytes {
        return Err(LinkError::RequestTooLarge);
    }
    let payload = URL_SAFE_NO_PAD.encode(json);
    Ok(format!("polyth://pair?v=1&t={payload}"))
}

/// `polyth://pair?v=1&t=X` → `https://polyth.app/join#v=1&t=X`, the form a
/// person can paste into a messenger. Anything that is not exactly our own
/// encoded ticket is refused.
pub fn share_link(ticket_uri: &str) -> Result<String, LinkError> {
    let query = url_query(ticket_uri)?;
    let (version, payload) = parse_query(&query)?;
    if version != "1" {
        return Err(LinkError::TransportVersionUnsupported);
    }
    decode_payload(&payload, Limits::v1())?;
    Ok(format!("{SHARE_LINK_PREFIX}v=1&t={payload}"))
}

/// Standards-based URL parser plus a fallback string parser for WebView custom schemes.
pub fn parse_pairing_ticket(raw: &str) -> Result<PairingTicket, LinkError> {
    parse_with_limits(raw, Limits::v1())
}

pub fn parse_with_limits(raw: &str, limits: Limits) -> Result<PairingTicket, LinkError> {
    if raw.len() > limits.ticket_raw_bytes {
        return Err(LinkError::RequestTooLarge);
    }
    if raw.is_empty() || raw.chars().any(|ch| ch == '\0' || ch.is_control()) {
        return Err(LinkError::PairingInvalid);
    }
    let query = extract_query(raw)?;
    let (v, t) = parse_query(&query)?;
    match v.as_str() {
        "1" => decode_payload(&t, limits),
        // The compact QR form of the same ticket (`ticket_compact`).
        "2" => {
            let ticket = crate::ticket_compact::decode_compact_payload(&t, limits)?;
            let value = serde_json::to_value(&ticket).map_err(|_| LinkError::PairingInvalid)?;
            validate_ticket(&ticket, &value, limits)?;
            Ok(ticket)
        }
        _ => Err(LinkError::TransportVersionUnsupported),
    }
}

fn extract_query(raw: &str) -> Result<String, LinkError> {
    if let Some(rest) = share_query(raw) {
        return Ok(rest.to_string());
    }
    if let Ok(url) = url_query(raw) {
        return Ok(url);
    }
    fallback_query(raw)
}

/// The share form keeps everything in the fragment, so a `?` query, userinfo,
/// a port or any other host never reaches the ticket parser: the prefix must
/// match exactly.
fn share_query(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    trimmed
        .strip_prefix(SHARE_LINK_PREFIX)
        .or_else(|| trimmed.strip_prefix(SHARE_LINK_PREFIX_SLASH))
}

fn url_query(raw: &str) -> Result<String, LinkError> {
    // `polyth://pair?v=1&t=` — some parsers treat `pair` as the host.
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("polyth://pair?") {
        return Ok(rest.to_string());
    }
    if let Some(rest) = trimmed.strip_prefix("polyth://pair/?") {
        return Ok(rest.to_string());
    }
    Err(LinkError::PairingInvalid)
}

fn fallback_query(raw: &str) -> Result<String, LinkError> {
    let trimmed = raw.trim();
    if !trimmed.starts_with("polyth://pair") {
        return Err(LinkError::PairingInvalid);
    }
    let Some(idx) = trimmed.find('?') else {
        return Err(LinkError::PairingInvalid);
    };
    let before = &trimmed[..idx];
    if before != "polyth://pair" && before != "polyth://pair/" {
        return Err(LinkError::PairingInvalid);
    }
    if trimmed.contains('#') {
        return Err(LinkError::PairingInvalid);
    }
    Ok(trimmed[idx + 1..].to_string())
}

fn parse_query(query: &str) -> Result<(String, String), LinkError> {
    if query.contains('#') {
        return Err(LinkError::PairingInvalid);
    }
    let mut version: Option<String> = None;
    let mut ticket: Option<String> = None;
    for part in query.split('&') {
        let Some((key, value)) = part.split_once('=') else {
            return Err(LinkError::PairingInvalid);
        };
        match key {
            "v" if version.is_none() => version = Some(value.to_string()),
            "t" if ticket.is_none() => ticket = Some(value.to_string()),
            "v" | "t" => return Err(LinkError::PairingInvalid),
            _ => return Err(LinkError::PairingInvalid),
        }
    }
    match (version, ticket) {
        (Some(v), Some(t)) => Ok((v, t)),
        _ => Err(LinkError::PairingInvalid),
    }
}

fn decode_payload(t: &str, limits: Limits) -> Result<PairingTicket, LinkError> {
    if t.is_empty() || t.contains('/') || t.contains('+') || t.contains('=') {
        return Err(LinkError::PairingInvalid);
    }
    let decoded = URL_SAFE_NO_PAD
        .decode(t.as_bytes())
        .map_err(|_| LinkError::PairingInvalid)?;
    if decoded.len() > limits.ticket_decoded_bytes {
        return Err(LinkError::RequestTooLarge);
    }
    let value: Value = serde_json::from_slice(&decoded).map_err(|_| LinkError::PairingInvalid)?;
    let ticket: PairingTicket =
        serde_json::from_value(value.clone()).map_err(|_| LinkError::PairingInvalid)?;
    validate_ticket(&ticket, &value, limits)?;
    Ok(ticket)
}

fn validate_ticket(ticket: &PairingTicket, raw: &Value, limits: Limits) -> Result<(), LinkError> {
    if ticket.version != TICKET_VERSION || ticket.kind != TICKET_KIND {
        return Err(LinkError::TransportVersionUnsupported);
    }
    if ticket.protocol.alpn != POLYTH_LINK_ALPN
        || ticket.protocol.min_version != 1
        || ticket.protocol.max_version != 1
    {
        return Err(LinkError::TransportVersionUnsupported);
    }
    if ticket.invite_secret.is_empty() || decode_b64(&ticket.invite_secret)?.len() != 32 {
        return Err(LinkError::PairingInvalid);
    }
    if decode_b64(&ticket.pairing_id)?.len() < 16 {
        return Err(LinkError::PairingInvalid);
    }
    if !valid_endpoint(&ticket.host.endpoint_id) {
        return Err(LinkError::PairingInvalid);
    }
    if let Some(label) = &ticket.host.label {
        if label.chars().count() > limits.label_chars {
            return Err(LinkError::PairingInvalid);
        }
    }
    if ticket.candidates.is_empty() || ticket.candidates.len() > limits.candidates {
        return Err(LinkError::PairingInvalid);
    }
    for candidate in &ticket.candidates {
        if candidate.kind != "iroh" {
            return Err(LinkError::PairingInvalid);
        }
        if candidate.endpoint_id != ticket.host.endpoint_id
            || !valid_endpoint(&candidate.endpoint_id)
        {
            return Err(LinkError::PairingInvalid);
        }
        validate_relays(&candidate.relay_urls, limits)?;
        if let Some(addrs) = &candidate.direct_addresses {
            if addrs.len() > limits.direct_addresses {
                return Err(LinkError::PairingInvalid);
            }
        }
        if candidate.policy != "direct-preferred"
            && candidate.policy != "relay-only"
            && candidate.policy != "air-gapped"
        {
            return Err(LinkError::PairingInvalid);
        }
    }
    if raw.get("inviteSecret").is_none() {
        return Err(LinkError::PairingInvalid);
    }
    validate_ticket_time(ticket, limits)?;
    validate_ticket_candidates(ticket)?;
    match ticket.profile.as_str() {
        "observe" | "interact" | "developer" | "full-remote" => {}
        _ => return Err(LinkError::PairingInvalid),
    }
    Ok(())
}

fn validate_ticket_time(ticket: &PairingTicket, limits: Limits) -> Result<(), LinkError> {
    let issued = crate::timefmt::parse_rfc3339_to_unix_ms(&ticket.issued_at)?;
    let expires = crate::timefmt::parse_rfc3339_to_unix_ms(&ticket.expires_at)?;
    if expires <= issued {
        return Err(LinkError::PairingInvalid);
    }
    if expires - issued > max_lifetime_ms(ticket, limits) {
        return Err(LinkError::PairingInvalid);
    }
    if crate::timefmt::now_unix_ms() >= expires {
        return Err(LinkError::PairingExpired);
    }
    Ok(())
}

fn max_lifetime_ms(ticket: &PairingTicket, limits: Limits) -> u64 {
    if ticket.invitation {
        limits.invitation_ttl_ms
    } else {
        limits.pairing_ttl_ms
    }
}

fn validate_ticket_candidates(ticket: &PairingTicket) -> Result<(), LinkError> {
    let mut seen = std::collections::HashSet::new();
    for candidate in &ticket.candidates {
        if !seen.insert((
            candidate.kind.clone(),
            candidate.endpoint_id.clone(),
            candidate.policy.clone(),
        )) {
            return Err(LinkError::PairingInvalid);
        }
        if let Some(addrs) = &candidate.direct_addresses {
            for addr in addrs {
                if addr.parse::<std::net::SocketAddr>().is_err() {
                    return Err(LinkError::PairingInvalid);
                }
            }
        }
    }
    Ok(())
}

pub fn decode_invite_secret(ticket: &PairingTicket) -> Result<[u8; 32], LinkError> {
    let bytes = decode_b64(&ticket.invite_secret)?;
    bytes.try_into().map_err(|_| LinkError::PairingInvalid)
}

/// A server name as people see it: one printable line of at most
/// `label_chars` characters. `None` when nothing printable is left.
pub fn clean_label(raw: &str) -> Option<String> {
    let limit = Limits::v1().label_chars;
    let words = raw
        .split(|ch: char| ch.is_whitespace() || ch.is_control())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let kept: String = words.chars().take(limit).collect();
    let kept = kept.trim_end();
    (!kept.is_empty()).then(|| kept.to_string())
}

fn decode_b64(value: &str) -> Result<Vec<u8>, LinkError> {
    URL_SAFE_NO_PAD
        .decode(value.as_bytes())
        .map_err(|_| LinkError::PairingInvalid)
}

fn valid_endpoint(value: &str) -> bool {
    let hex = value.len() == 64 && value.chars().all(|ch| ch.is_ascii_hexdigit());
    let z32 = value.len() >= 32
        && value.len() <= 64
        && value.chars().all(|ch| ch.is_ascii_alphanumeric());
    hex || z32
}

/// Whether a device may dial through `relays`, wherever the list came from.
pub fn validate_relays(relays: &[String], limits: Limits) -> Result<(), LinkError> {
    if relays.len() > limits.relay_urls {
        return Err(LinkError::PairingInvalid);
    }
    relays.iter().try_for_each(|relay| validate_relay(relay))
}

fn validate_relay(url: &str) -> Result<(), LinkError> {
    if url.contains('#') || url.contains('@') {
        return Err(LinkError::PairingInvalid);
    }
    let Ok(parsed) = url::Url::parse(url) else {
        return Err(LinkError::PairingInvalid);
    };
    if parsed.scheme() != "https" {
        return Err(LinkError::PairingInvalid);
    }
    if parsed.username() != "" || parsed.password().is_some() {
        return Err(LinkError::PairingInvalid);
    }
    if parsed.fragment().is_some() {
        return Err(LinkError::PairingInvalid);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> PairingTicket {
        PairingTicket {
            version: 1,
            kind: TICKET_KIND.into(),
            pairing_id: URL_SAFE_NO_PAD.encode([1u8; 16]),
            invite_secret: URL_SAFE_NO_PAD.encode([2u8; 32]),
            host: TicketHost {
                endpoint_id: "ab".repeat(32),
                label: Some("Desk".into()),
            },
            issued_at: "2099-01-01T00:00:00Z".into(),
            expires_at: "2099-01-01T00:02:00Z".into(),
            protocol: TicketProtocol {
                alpn: POLYTH_LINK_ALPN.into(),
                min_version: 1,
                max_version: 1,
            },
            candidates: vec![PairingCandidate {
                kind: "iroh".into(),
                endpoint_id: "ab".repeat(32),
                relay_urls: vec!["https://relay.example/".into()],
                direct_addresses: None,
                priority: 0,
                policy: "direct-preferred".into(),
            }],
            profile: "interact".into(),
            invitation: false,
        }
    }

    fn with_lifetime(kind_invitation: bool, lifetime_ms: u64) -> PairingTicket {
        let mut ticket = sample();
        let issued = crate::timefmt::now_unix_ms();
        let expires = issued + lifetime_ms;
        ticket.invitation = kind_invitation;
        ticket.issued_at = crate::timefmt::unix_ms_to_rfc3339(issued).unwrap();
        ticket.expires_at = crate::timefmt::unix_ms_to_rfc3339(expires).unwrap();
        ticket
    }

    #[test]
    fn invitation_may_live_days_but_a_live_code_may_not() {
        let week = Limits::v1().invitation_ttl_ms;
        let parsed =
            parse_pairing_ticket(&encode_pairing_ticket(&with_lifetime(true, week)).unwrap())
                .unwrap();
        assert!(parsed.invitation);
        assert!(parse_pairing_ticket(
            &encode_pairing_ticket(&with_lifetime(false, 121_000)).unwrap()
        )
        .is_err());
        assert!(parse_pairing_ticket(
            &encode_pairing_ticket(&with_lifetime(false, 120_000)).unwrap()
        )
        .is_ok());
        // One second is under the RFC3339 second resolution the ticket keeps.
        assert_eq!(
            parse_pairing_ticket(
                &encode_pairing_ticket(&with_lifetime(true, week + 5_000)).unwrap()
            )
            .unwrap_err(),
            LinkError::PairingInvalid
        );
    }

    #[test]
    fn share_link_round_trips_both_prefixes() {
        let ticket = with_lifetime(true, 60_000);
        let encoded = encode_pairing_ticket(&ticket).unwrap();
        let link = share_link(&encoded).unwrap();
        assert_eq!(
            link,
            format!(
                "{}{}",
                SHARE_LINK_PREFIX,
                encoded.strip_prefix("polyth://pair?").unwrap()
            )
        );
        assert_eq!(
            parse_pairing_ticket(&link).unwrap(),
            parse_pairing_ticket(&encoded).unwrap()
        );
        let slashed = link.replace("polyth.app/join#", "polyth.app/join/#");
        assert_eq!(
            parse_pairing_ticket(&slashed).unwrap(),
            parse_pairing_ticket(&encoded).unwrap()
        );
        assert_eq!(
            parse_pairing_ticket(&format!("  {link}  ")).unwrap(),
            parse_pairing_ticket(&link).unwrap()
        );
        assert!(share_link(&link).is_err());
        assert!(share_link("https://polyth.app/join#v=1&t=x").is_err());
        assert!(share_link("v=1&t=x").is_err());
    }

    #[test]
    fn foreign_share_links_are_rejected() {
        let encoded = encode_pairing_ticket(&with_lifetime(true, 60_000)).unwrap();
        let query = encoded.strip_prefix("polyth://pair?").unwrap();
        for bad in [
            format!("http://polyth.app/join#{query}"),
            format!("https://polyth.app.evil.example/join#{query}"),
            format!("https://evil.example/join#{query}"),
            format!("https://polyth.app/other#{query}"),
            format!("https://polyth.app/join?{query}#tail"),
            format!("https://polyth.app/join#{query}#tail"),
            format!("https://polyth.app/join/?{query}"),
            format!("https://user@polyth.app/join#{query}"),
            format!("https://polyth.app:443/join#{query}"),
            format!("HTTPS://polyth.app/join#{query}"),
            format!("https://polyth.app/join#{query}&v=1"),
        ] {
            assert_eq!(
                parse_pairing_ticket(&bad).unwrap_err(),
                LinkError::PairingInvalid,
                "accepted {bad}"
            );
        }
    }

    #[test]
    fn live_ticket_json_has_no_invitation_key() {
        let value = serde_json::to_value(sample()).unwrap();
        assert!(value.get("invitation").is_none());
        let value = serde_json::to_value(with_lifetime(true, 60_000)).unwrap();
        assert_eq!(value.get("invitation"), Some(&Value::Bool(true)));
    }

    #[test]
    fn round_trip() {
        let encoded = encode_pairing_ticket(&sample()).unwrap();
        let parsed = parse_pairing_ticket(&encoded).unwrap();
        assert_eq!(parsed.host.endpoint_id, sample().host.endpoint_id);
        assert!(!parsed.invitation);
    }

    #[test]
    fn labels_are_one_bounded_printable_line() {
        assert_eq!(
            clean_label("  Studio\n Mac\u{7}  ").as_deref(),
            Some("Studio Mac")
        );
        assert_eq!(clean_label(" \t\r\n"), None);
        let long = "й".repeat(120);
        assert_eq!(
            clean_label(&long).unwrap().chars().count(),
            Limits::v1().label_chars
        );
    }

    #[test]
    fn rejects_duplicate_params_and_http_relays() {
        let encoded = encode_pairing_ticket(&sample()).unwrap();
        assert!(parse_pairing_ticket(&format!("{encoded}&v=1")).is_err());
        let mut bad = sample();
        bad.candidates[0].relay_urls = vec!["http://relay.example/".into()];
        let encoded = encode_pairing_ticket(&bad).unwrap();
        assert!(parse_pairing_ticket(&encoded).is_err());
    }

    #[test]
    fn fallback_parser_matches_url_parser() {
        let encoded = encode_pairing_ticket(&sample()).unwrap();
        assert_eq!(
            parse_pairing_ticket(&encoded).unwrap(),
            parse_pairing_ticket(&encoded.replace("polyth://pair?", "polyth://pair/?")).unwrap()
        );
    }

    #[test]
    fn oversized_payload_is_rejected() {
        let huge = "polyth://pair?v=1&t=".to_string() + &"A".repeat(20_000);
        assert_eq!(
            parse_pairing_ticket(&huge).unwrap_err(),
            LinkError::RequestTooLarge
        );
    }

    #[test]
    fn unknown_version_and_endpoint_mismatch_fail_closed() {
        let mut ticket = sample();
        ticket.version = 2;
        assert!(parse_pairing_ticket(&encode_pairing_ticket(&ticket).unwrap()).is_err());
        ticket = sample();
        ticket.candidates[0].endpoint_id = "cd".repeat(32);
        assert!(parse_pairing_ticket(&encode_pairing_ticket(&ticket).unwrap()).is_err());
    }

    #[test]
    fn expired_ticket_is_rejected() {
        let mut ticket = sample();
        ticket.issued_at = "2020-01-01T00:00:00Z".into();
        ticket.expires_at = "2020-01-01T00:02:00Z".into();
        assert_eq!(
            parse_pairing_ticket(&encode_pairing_ticket(&ticket).unwrap()).unwrap_err(),
            LinkError::PairingExpired
        );
    }

    #[test]
    fn random_bytes_never_panic_and_never_partially_accept() {
        for i in 0..64u8 {
            let blob = vec![i; 1024];
            let raw = String::from_utf8_lossy(&blob);
            assert!(parse_pairing_ticket(&raw).is_err());
        }
        assert!(parse_pairing_ticket("polyth://pair?v=1&t=@@@@").is_err());
    }

    #[test]
    fn fuzz_smoke_never_panics() {
        let mut seed = 0x9e37_79b9_u64;
        for _ in 0..256 {
            seed = seed.wrapping_mul(0x5851_f42d_4c95_7f2d).wrapping_add(1);
            let len = (seed % 4096) as usize;
            let bytes: Vec<u8> = (0..len)
                .map(|i| ((seed >> ((i % 8) * 8)) as u8).wrapping_add(i as u8))
                .collect();
            let raw = String::from_utf8_lossy(&bytes);
            let _ = parse_pairing_ticket(&raw);
            let prefixed = format!("polyth://pair?v=1&t={}", URL_SAFE_NO_PAD.encode(&bytes));
            let _ = parse_pairing_ticket(&prefixed);
        }
    }
}
