//! What the server answers, and how the deck writes it. The shapes mirror `web/types.ts`,
//! `web/gauntlet.ts` and `Metrics` in `src/stats.ts`; a value the server could not read is `None`
//! end to end and prints as `n/a`, never as zero.

use std::collections::BTreeMap;

use serde::Deserialize;

use crate::core::{Entry, Lamp, MAX, natural};

pub const NA: &str = "n/a";
/// Spans of a trend and their length, as `trend.ts`.
pub const SPANS: usize = 36;
pub const SPAN_S: f64 = 600.0;

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Item {
    pub id: String,
    pub name: Option<String>,
    pub labels: Option<Vec<String>>,
    pub backend: String,
    pub machine: String,
    pub repo: Option<String>,
    pub branch: Option<String>,
    pub profile: String,
    pub created: String,
    pub host: Option<String>,
    pub dir: Option<String>,
    pub gauntlet_version: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct Sessions {
    pub items: Vec<Item>,
    pub warnings: Option<Vec<String>>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct LaunchLimits {
    pub max_machines: Option<u32>,
    pub max_ttl_seconds: Option<u64>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Meta {
    pub version: String,
    pub manager_version: String,
    pub interval_s: Option<f64>,
    pub pause: bool,
    pub resume: bool,
    pub recover: bool,
    pub rename: bool,
    pub usage: bool,
    pub doctor_all: bool,
    pub session_name: bool,
    pub labels: bool,
    pub no_hold: bool,
    pub hold: bool,
    pub workload_ttl: bool,
    pub rendezvous: Vec<String>,
    pub backends: Vec<String>,
    pub profiles: Vec<String>,
    pub metric_history: bool,
    pub nomad_jobs: Vec<String>,
    pub launch_limits: Option<LaunchLimits>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Agent {
    pub reviews: f64,
    pub tokens: f64,
}

/// A run, or the sum of a fleet's runs.
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Run {
    pub reviews: f64,
    pub ok: f64,
    pub failed: f64,
    pub timeouts: f64,
    pub skipped: f64,
    pub other: f64,
    pub in_flight: f64,
    pub tokens: f64,
    pub thinking: f64,
    pub tok_per_s: Option<f64>,
    pub trend: Vec<Option<f64>>,
    pub lines_added: Option<f64>,
    pub lines_removed: Option<f64>,
    pub by_agent: BTreeMap<String, Agent>,
    pub truncated: bool,
    pub live: Option<f64>,
    pub machines: Option<f64>,
}

impl Run {
    /// The live rate when gauntlet gives one, else the last ten minutes', as `tokRate` in `web/app.ts`.
    pub fn rate(&self) -> Option<f64> {
        self.live.filter(|r| r.is_finite()).or_else(|| self.tok_per_s.filter(|r| r.is_finite()))
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
pub enum Answer {
    Fault { error: serde_json::Value },
    Run(Box<Run>),
}

impl Answer {
    pub fn fault_message(&self) -> Option<String> {
        match self {
            Self::Fault { error } => Some(
                error
                    .as_str()
                    .map(ToOwned::to_owned)
                    .or_else(|| error.get("message").and_then(serde_json::Value::as_str).map(ToOwned::to_owned))
                    .unwrap_or_else(|| "probe failed".to_owned()),
            ),
            Self::Run(_) => None,
        }
    }
}

#[derive(Deserialize)]
pub struct Gauntlet {
    pub machines: BTreeMap<String, Answer>,
    pub fleet: Run,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Card {
    Kv { title: String, rows: Vec<(String, String)> },
    Lines { title: String, lines: Vec<String> },
    Progress { title: String, done: f64, total: f64, label: String },
}

#[derive(Deserialize)]
pub struct Cards {
    pub cards: Vec<Card>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Info {
    pub kernel: String,
    pub hostname: String,
    pub cpus: f64,
    pub cpu_model: Option<String>,
    pub os: Option<String>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Fs {
    pub mount: String,
    #[serde(rename = "sizeKiB")]
    pub size_kib: f64,
    #[serde(rename = "usedKiB")]
    pub used_kib: f64,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Proc {
    pub pid: f64,
    pub cpu: f64,
    pub mem: Option<f64>,
    pub comm: String,
    pub started: Option<u64>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct ProvisionCopy {
    pub state: String,
    pub message: Option<String>,
    pub session: Option<String>,
    pub warnings: Option<Vec<String>>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct ProvisionJob {
    pub id: String,
    pub from: String,
    pub copies: Vec<ProvisionCopy>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct ProvisioningList {
    pub jobs: Vec<ProvisionJob>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct TimelineEvent {
    pub time: String,
    pub action: String,
    pub exit_code: Option<i64>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct TimelineResp {
    pub items: Vec<TimelineEvent>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct ArtifactEntry {
    pub path: String,
    pub size: f64,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct ArtifactList {
    pub entries: Vec<ArtifactEntry>,
    pub truncated: bool,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct ArtifactPreview {
    pub text: String,
    pub truncated: bool,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct DoctorCheck {
    pub name: String,
    pub status: String,
    pub message: Option<String>,
    pub detail: Option<String>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct DoctorReport {
    pub ok: Option<bool>,
    pub checks: Vec<DoctorCheck>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct CustomProfile {
    pub name: String,
    pub path: String,
    pub script: String,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct ProfilesResp {
    pub builtin: Vec<String>,
    pub custom: Vec<CustomProfile>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct LogRow {
    pub ts: Option<String>,
    pub level: String,
    pub msg: String,
    pub rid: Option<String>,
    pub route: Option<String>,
    pub status: Option<u16>,
    pub error: Option<String>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct LogsResp {
    pub items: Vec<LogRow>,
    pub more: bool,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct HistoryPoint {
    pub id: String,
    pub bucket: usize,
    pub count: u32,
    pub value: Option<f64>,
    pub peak: Option<f64>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct HistoryEvent {
    pub at: f64,
    pub id: String,
    pub kind: String,
    pub detail: String,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct HistoryResult {
    pub points: Vec<HistoryPoint>,
    pub events: Vec<HistoryEvent>,
    pub start: f64,
    pub step: f64,
    pub buckets: usize,
}

/// The token counts of `sortie usage`. One it does not report stays `None`.
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Usage {
    pub source: Option<String>,
    pub total_tokens: Option<f64>,
    pub launch_tokens: Option<f64>,
    pub followup_tokens: Option<f64>,
    pub cache_read_tokens: Option<f64>,
    pub cache_write_tokens: Option<f64>,
    pub cache_hit_percent: Option<f64>,
    pub input_tokens: Option<f64>,
    pub output_tokens: Option<f64>,
    pub model_steps: Option<f64>,
    pub followups: Option<f64>,
}

impl Usage {
    pub fn rows(&self) -> [(&'static str, String); 10] {
        [
            ("Total tokens", count(self.total_tokens)),
            ("Launch tokens", count(self.launch_tokens)),
            ("Follow-up tokens", count(self.followup_tokens)),
            ("Cache read", count(self.cache_read_tokens)),
            ("Cache write", count(self.cache_write_tokens)),
            ("Cache hit", self.cache_hit_percent.filter(|v| v.is_finite()).map_or_else(|| NA.to_owned(), |v| format!("{v:.1}%"))),
            ("Input tokens", count(self.input_tokens)),
            ("Output tokens", count(self.output_tokens)),
            ("Model steps", grouped(self.model_steps)),
            ("Follow-ups", grouped(self.followups)),
        ]
    }
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Untracked {
    pub agents: Vec<String>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct NomadStatus {
    pub allocations: Vec<Allocation>,
    pub total: usize,
    pub scheduling: Option<Scheduling>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Allocation {
    pub id: String,
    pub node: Option<String>,
    pub session: Option<String>,
    pub state: String,
    pub reason: String,
    pub cpu: Option<f64>,
    pub rss: Option<f64>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Scheduling {
    pub reason: String,
    pub failures: Vec<Unplaced>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Unplaced {
    pub group: String,
    pub exhausted: Option<f64>,
    pub constraints: Vec<Reason>,
    pub resources: Vec<Reason>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Reason {
    pub reason: String,
    pub count: Option<f64>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct PaseoStatus {
    pub version: Option<String>,
    pub local_port: Option<u16>,
    pub agents: Option<serde_json::Value>,
    pub error: Option<String>,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Metrics {
    pub load: Vec<f64>,
    pub uptime_s: Option<f64>,
    pub cpu_pct: Option<f64>,
    pub iowait_pct: Option<f64>,
    pub core_pct: Vec<Option<f64>>,
    pub gpu_pct: Option<f64>,
    pub gpu_temperature_c: Option<f64>,
    #[serde(rename = "memTotalKiB")]
    pub mem_total_kib: Option<f64>,
    #[serde(rename = "memUsedKiB")]
    pub mem_used_kib: Option<f64>,
    pub net_rx_bps: Option<f64>,
    pub net_tx_bps: Option<f64>,
    pub disk_read_bps: Option<f64>,
    pub disk_write_bps: Option<f64>,
    pub fs: Vec<Fs>,
    pub top: Vec<Proc>,
}

/// A frame of `/ws/stats`: the machine, a sample, or why the stream is down.
#[derive(Deserialize)]
#[serde(tag = "t")]
pub enum Stat {
    #[serde(rename = "info")]
    Info { info: Info },
    #[serde(rename = "m")]
    Metrics { m: Box<Metrics> },
    #[serde(rename = "down")]
    Down { message: String },
}

/// A machine as the deck draws it.
#[derive(Clone, Debug, Default)]
pub struct Machine {
    pub item: Item,
    pub name: String,
    /// The backend, with the host a person chose for it.
    pub hub: String,
    /// Pre-formatted `"{hub} · {profile}"` subtitle for zero-allocation fleet row rendering.
    pub sub: String,
    /// Pre-formatted token rate string (or `NA`) for zero-allocation fleet row rendering.
    pub rate_str: String,
    pub created: Option<f64>,
    pub run: Option<Run>,
    /// Why its run could not be read.
    pub fault: Option<String>,
}

impl Machine {
    fn new(item: Item) -> Self {
        let tail = |repo: &str| repo.split('/').rfind(|s| !s.is_empty()).unwrap_or(repo).to_owned();
        let filled = |s: &Option<String>| s.clone().filter(|s| !s.is_empty());
        let name = filled(&item.name).or_else(|| filled(&item.repo).map(|r| tail(&r))).unwrap_or_else(|| item.id.clone());
        // A provider's `host` is the address of that one VM, not a place to group by.
        let hub = match filled(&item.host) {
            Some(host) if item.backend == "ssh" => format!("ssh {host}"),
            _ => item.backend.clone(),
        };
        let sub = format!("{hub} · {}", item.profile);
        Self { created: instant_ms(&item.created), name, hub, sub, rate_str: NA.to_owned(), item, run: None, fault: None }
    }
    pub fn refresh_rate_str(&mut self) {
        self.rate_str = match self.rate() {
            Some(r) => count(Some(r)),
            None => NA.to_owned(),
        };
    }
    pub fn lamp(&self) -> Lamp {
        Lamp::of(&self.item.machine)
    }
    /// `isGone` in `machinestate.ts`: there is nothing to reach.
    pub fn is_gone(&self) -> bool {
        matches!(self.item.machine.as_str(), "stopped" | "failed" | "refused")
    }
    /// `isUp` in `machinestate.ts`: may hold telemetry.
    pub fn is_up(&self) -> bool {
        matches!(self.item.machine.as_str(), "running" | "finished")
    }
    pub fn is_gauntlet(&self) -> bool {
        self.item.profile == "gauntlet"
    }
    pub fn rate(&self) -> Option<f64> {
        self.run.as_ref().and_then(Run::rate)
    }
    pub fn entry(&self) -> Entry<'_> {
        let i = &self.item;
        let repo = i.repo.as_deref().unwrap_or("no repo");
        let mut hay = String::new();
        let labels = i.labels.iter().flatten().map(String::as_str);
        let rest = [i.name.as_deref(), Some(repo), Some(&i.profile), Some(&i.backend), i.branch.as_deref(), Some(&i.machine), i.host.as_deref(), Some(&i.id), i.gauntlet_version.as_deref()];
        for field in labels.chain(rest.into_iter().flatten()) {
            hay.push_str(field);
            hay.push('\0');
        }
        Entry { id: &i.id, hay: hay.to_lowercase(), name: &self.name, lamp: self.lamp(), created: self.created, rate: self.rate() }
    }
}

/// Every machine of the fleet in lane order: hubs together, then by age, so that a machine keeps
/// its lane while its rate and state change. Also returns how many the deck leaves out.
pub fn machines(sessions: Sessions) -> (Vec<Machine>, usize) {
    let mut out: Vec<Machine> = sessions.items.into_iter().map(Machine::new).collect();
    let oldest = |a: Option<f64>, b: Option<f64>| match (a.filter(|v| v.is_finite()), b.filter(|v| v.is_finite())) {
        (Some(a), Some(b)) => a.total_cmp(&b),
        (a, b) => b.is_some().cmp(&a.is_some()),
    };
    out.sort_by(|a, b| {
        natural(&a.hub, &b.hub)
            .then_with(|| a.hub.cmp(&b.hub))
            .then_with(|| oldest(a.created, b.created))
            .then_with(|| natural(&a.item.id, &b.item.id))
            .then_with(|| a.item.id.cmp(&b.item.id))
    });
    let over = out.len().saturating_sub(MAX);
    out.truncate(MAX);
    (out, over)
}

/// Epoch milliseconds of an ISO instant that names its zone; `None` for anything else.
pub fn instant_ms(s: &str) -> Option<f64> {
    let b = s.trim().as_bytes();
    let num = |from: usize, len: usize| -> Option<i64> {
        let part = b.get(from..from + len)?;
        part.iter().all(u8::is_ascii_digit).then(|| part.iter().fold(0, |n, d| n * 10 + i64::from(d - b'0')))
    };
    let sep = |at: usize, c: &[u8]| b.get(at).is_some_and(|x| c.contains(x));
    if !(sep(4, b"-") && sep(7, b"-") && sep(10, b"Tt ") && sep(13, b":") && sep(16, b":")) {
        return None;
    }
    let (y, mo, d, h, mi, sec) = (num(0, 4)?, num(5, 2)?, num(8, 2)?, num(11, 2)?, num(14, 2)?, num(17, 2)?);
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    let days = [31, if leap { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if !(1..=12).contains(&mo) || d < 1 || d > days[mo as usize - 1] || h > 23 || mi > 59 || sec > 59 {
        return None;
    }
    let mut at = 19;
    let mut frac_ms: i64 = 0;
    if sep(at, b".") {
        at += 1;
        let mut places = 0usize;
        let mut scale = 100i64;
        while let Some(digit) = b.get(at).filter(|c| c.is_ascii_digit()) {
            if places < 3 {
                frac_ms += i64::from(digit - b'0') * scale;
                scale /= 10;
            }
            places += 1;
            at += 1;
        }
        if places == 0 {
            return None;
        }
    }
    let offset = match b.get(at)? {
        b'Z' | b'z' if b.len() == at + 1 => 0,
        sign @ (b'+' | b'-') => {
            let rem = b.len() - at;
            let (oh, om) = if rem == 5 {
                (num(at + 1, 2)?, num(at + 3, 2)?)
            } else if rem == 6 && sep(at + 3, b":") {
                (num(at + 1, 2)?, num(at + 4, 2)?)
            } else {
                return None;
            };
            if oh > 23 || om > 59 {
                return None;
            }
            let minutes = oh * 60 + om;
            if *sign == b'-' { -minutes } else { minutes }
        }
        _ => return None,
    };
    // Days from 1970-01-01 (Howard Hinnant's days_from_civil), as `instant.ts`.
    let y = if mo <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * ((mo + 9) % 12) + 2) / 5 + d - 1;
    let day = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    Some(((day * 86_400 + h * 3600 + mi * 60 + sec - offset * 60) * 1000 + frac_ms) as f64)
}

/// `duration` in `duration.ts`: the two largest units.
pub fn duration(s: Option<f64>) -> String {
    let Some(s) = s.filter(|s| s.is_finite() && *s >= 0.0) else { return NA.to_owned() };
    let s = s as u64;
    let (d, h, m) = (s / 86_400, s % 86_400 / 3600, s % 3600 / 60);
    match (d, h) {
        (0, 0) => format!("{m}m"),
        (0, _) => format!("{h}h {m}m"),
        _ => format!("{d}d {h}h"),
    }
}

/// `formatCount` in `web/bytes.ts`: `999`, `1.5k`, `2.5M`.
pub fn count(n: Option<f64>) -> String {
    let Some(n) = n.filter(|n| n.is_finite()) else { return NA.to_owned() };
    let mut v = n;
    for (i, unit) in ["", "k", "M", "B", "T"].iter().enumerate() {
        let digits = usize::from(i > 0 && !(i == 1 && v.abs() >= 100.0));
        let shown = format!("{v:.digits$}");
        // A value that rounds to 1000 reads 1.0 of the next unit.
        if i == 4 || shown.parse::<f64>().is_ok_and(|x| x.abs() < 1000.0) {
            return format!("{}{unit}", if shown == "-0" { "0" } else { &shown });
        }
        v /= 1000.0;
    }
    NA.to_owned()
}

/// `formatBytes` in `web/bytes.ts`. `v` counts units of 1024^`from` bytes.
pub fn bytes(v: Option<f64>, from: usize) -> String {
    let Some(mut v) = v.filter(|v| v.is_finite()) else { return NA.to_owned() };
    const UNITS: [&str; 7] = ["B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB"];
    let mut i = if v == 0.0 { 0 } else { from.min(UNITS.len() - 1) };
    while i + 1 < UNITS.len() && (v.abs() >= 1023.5 || i == 0 && v.abs() >= 999.5) {
        v /= 1024.0;
        i += 1;
    }
    let shown = format!("{v:.*}", usize::from(i > 0 && v.abs() < 10.0));
    let clean = match shown.as_str() {
        "-0" => "0",
        "-0.0" => "0.0",
        s => s,
    };
    format!("{clean} {}", UNITS[i])
}

pub fn percent(v: Option<f64>) -> String {
    v.filter(|v| v.is_finite()).map_or_else(
        || NA.to_owned(),
        |v| {
            let shown = format!("{v:.0}");
            format!("{}%", if shown == "-0" { "0" } else { &shown })
        },
    )
}

pub fn byte_rate(v: Option<f64>) -> String {
    v.filter(|v| v.is_finite()).map_or_else(|| NA.to_owned(), |v| format!("{}/s", bytes(Some(v), 0)))
}

/// "1 job", "2 jobs".
pub fn counted(n: usize, one: &str) -> String {
    format!("{} {one}{}", grouped(Some(n as f64)), if n == 1 { "" } else { "s" })
}

pub fn agent_line(agent: &Agent) -> String {
    let reviews = agent.reviews.max(0.0) as usize;
    format!("{} · {} tok", counted(reviews, "review"), count(Some(agent.tokens)))
}

/// The first `n` characters.
pub fn prefix(s: &str, n: usize) -> &str {
    s.char_indices().nth(n).map_or(s, |(at, _)| &s[..at])
}

/// Seconds of a span such as `90m`, `2h` or `3600`.
pub fn span_seconds(text: &str) -> Option<u64> {
    let digits = text.trim_end_matches(|c: char| c.is_ascii_alphabetic());
    let unit = match &text[digits.len()..] {
        "" | "s" => 1,
        "m" => 60,
        "h" => 3600,
        "d" => 86400,
        _ => return None,
    };
    digits.trim_end().parse::<u64>().ok()?.checked_mul(unit).filter(|&s| s > 0)
}

/// Whole number with thousands separators, for figures read in full.
pub fn grouped(v: Option<f64>) -> String {
    let Some(v) = v.filter(|v| v.is_finite()) else { return NA.to_owned() };
    let digits = format!("{:.0}", v.abs());
    let mut out = String::new();
    if v < 0.0 && digits != "0" {
        out.push('-');
    }
    for (i, d) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(d);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instants_need_a_zone_and_a_real_date() {
        assert_eq!(instant_ms("1970-01-01T00:00:00Z"), Some(0.0));
        assert_eq!(instant_ms("2026-12-26T14:00:00.250Z"), Some(1_798_293_600_250.0));
        assert_eq!(instant_ms("2026-12-26T15:00:00+01:00"), instant_ms("2026-12-26T14:00:00Z"));
        for bad in ["", "2026-12-26", "2026-12-26T14:00:00", "2026-02-30T00:00:00Z", "2026-12-26T14:00:00Zjunk", "2026-12-26T24:00:00Z", "é026-12-26T14:00:00Z"] {
            assert_eq!(instant_ms(bad), None, "{bad}");
        }
    }

    /// Values from `tests/resources.test.ts` and the comments of `web/bytes.ts`.
    #[test]
    fn numbers_read_as_on_the_page() {
        let c = |n: f64| count(Some(n));
        assert_eq!([c(0.0), c(-0.2), c(999.0), c(999.6), c(1500.0), c(99_950.0), c(123_456.0), c(999_999.0), c(2.5e6), c(9.9995e8)], ["0", "0", "999", "1.0k", "1.5k", "100.0k", "123k", "1.0M", "2.5M", "1.0B"]);
        assert_eq!(count(None), NA);
        let b = |n: f64| bytes(Some(n), 0);
        assert_eq!([b(0.0), b(512.0), b(1000.0), b(1536.0), b(1_048_575.0), b(5e10)], ["0 B", "512 B", "1.0 KiB", "1.5 KiB", "1.0 MiB", "47 GiB"]);
        assert_eq!([bytes(Some(0.0), 1), bytes(Some(2048.0), 1), bytes(None, 0)], ["0 B", "2.0 MiB", NA]);
        assert_eq!([duration(Some(9_780.0)), duration(Some(90_000.0)), duration(Some(59.0)), duration(None)], ["2h 43m", "1d 1h", "0m", NA]);
        assert_eq!([grouped(Some(14_825.0)), grouped(Some(-6_335.0)), grouped(Some(7.0)), grouped(None)], ["14,825", "-6,335", "7", NA]);
    }

    #[test]
    fn a_count_agrees_with_its_noun() {
        assert_eq!([counted(0, "job"), counted(1, "job"), counted(1_204, "allocation")], ["0 jobs", "1 job", "1,204 allocations"]);
        assert_eq!([byte_rate(Some(2048.0)), byte_rate(None)], ["2.0 KiB/s", NA]);
    }

    #[test]
    fn a_span_is_read_in_its_unit() {
        assert_eq!(["90", "45s", "90m", "2h", "1d", "3 h"].map(span_seconds), [Some(90), Some(45), Some(5_400), Some(7_200), Some(86_400), Some(10_800)]);
        for bad in ["", "h", "0", "-5m", "1.5h", "2w", "2hh", "é", "99999999999999999d"] {
            assert_eq!(span_seconds(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_cut_id_keeps_whole_characters() {
        assert_eq!([prefix("11aa22bb-1111", 8), prefix("né", 8), prefix("ééé", 2)], ["11aa22bb", "né", "éé"]);
    }

    #[test]
    fn a_missing_reading_stays_missing() {
        let m: Metrics = serde_json::from_str(r#"{"cpuPct":null,"memUsedKiB":12,"corePct":[null,3],"fs":[{"mount":"/","type":"ext4","sizeKiB":4,"usedKiB":1}]}"#).expect("parses");
        assert_eq!((m.cpu_pct, m.mem_used_kib, m.core_pct.clone(), m.net_rx_bps, m.fs[0].size_kib), (None, Some(12.0), vec![None, Some(3.0)], None, 4.0));
        let run: Run = serde_json::from_str(r#"{"tokPerS":4,"live":null}"#).expect("parses");
        assert_eq!(run.rate(), Some(4.0));
        assert_eq!(Machine::default().rate(), None);
    }

    #[test]
    fn a_fault_is_not_read_as_an_empty_run() {
        let g: Gauntlet = serde_json::from_str(r#"{"machines":{"a":{"error":"down"},"b":{"reviews":3,"tokPerS":1.5}},"traces":{},"fleet":{"machines":1}}"#).expect("parses");
        assert_eq!(g.machines["a"].fault_message().as_deref(), Some("down"));
        assert!(matches!(&g.machines["b"], Answer::Run(r) if r.reviews == 3.0 && r.rate() == Some(1.5)));
    }

    #[test]
    fn lanes_keep_hubs_together() {
        let item = |id: &str, backend: &str, host: Option<&str>| Item { id: id.into(), backend: backend.into(), host: host.map(Into::into), repo: Some("acme/web/".into()), ..Item::default() };
        let (all, over) = machines(Sessions { items: vec![item("3", "ssh", Some("b")), item("2", "grok", Some("10.0.0.1")), item("1", "ssh", Some("b"))], warnings: None });
        assert_eq!(all.iter().map(|m| (m.item.id.as_str(), m.hub.as_str(), m.name.as_str())).collect::<Vec<_>>(), [("2", "grok", "web"), ("1", "ssh b", "web"), ("3", "ssh b", "web")]);
        assert_eq!(over, 0);
    }
}
