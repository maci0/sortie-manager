//! The interaction core: every press, key and drag is one [`Op`], and [`Core::apply`] commits it.
//!
//! Budget: under 20 ns per operation at the fleet cap ([`MAX`]), which `tests/budget.rs` enforces.
//! The rule that keeps it: work that grows with the fleet happens when data arrives
//! ([`Core::ingest`]) or once per frame ([`Core::settle`]), never in `apply`. So `apply` allocates
//! nothing, formats nothing and loops over at most [`WORDS`] machine words.
//!
//! The budget covers the state change alone. egui's pass, the GPU and the display come after it.

/// Machines the deck holds, as `MAX_FLEET_IDS` in `src/server.ts` (it refuses readings past it).
pub const MAX: usize = 512;
pub const WORDS: usize = MAX / 64;
/// Bytes of a search the deck reads; the field takes no more.
pub const QUERY_MAX: usize = 32;
/// Hash rows of the letter-pair index.
const GRAMS: usize = 1024;
/// Pairs of a query that narrow the candidates. Any subset gives a superset of the matches, which
/// `settle` then checks in full.
const PAIRS: usize = 4;
/// Cells of the hover grid, over the whole window.
pub const PICK_W: usize = 96;
pub const PICK_H: usize = 60;
/// Requests waiting for the network. A press past it is refused, never dropped in silence.
pub const OUTBOX: usize = 32;

pub type Slot = u16;
pub const NONE: Slot = Slot::MAX;

/// One bit per machine.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
#[repr(C, align(16))]
pub struct Bits(pub [u64; WORDS]);

impl Bits {
    pub const EMPTY: Self = Self([0; WORDS]);

    #[inline(always)]
    pub fn get(&self, slot: Slot) -> bool {
        let i = slot as usize;
        i < MAX && self.0[i >> 6] >> (i & 63) & 1 == 1
    }
    #[inline(always)]
    pub fn set(&mut self, slot: Slot) {
        let i = slot as usize;
        if i < MAX {
            self.0[i >> 6] |= 1 << (i & 63);
        }
    }
    #[inline(always)]
    pub fn flip(&mut self, slot: Slot) {
        let i = slot as usize;
        if i < MAX {
            self.0[i >> 6] ^= 1 << (i & 63);
        }
    }
    #[inline(always)]
    pub fn and(&self, other: &Self) -> Self {
        let mut out = *self;
        for (a, b) in out.0.iter_mut().zip(&other.0) {
            *a &= b;
        }
        out
    }
    #[inline(always)]
    pub fn or(&self, other: &Self) -> Self {
        let mut out = *self;
        for (a, b) in out.0.iter_mut().zip(&other.0) {
            *a |= b;
        }
        out
    }
    pub fn count(&self) -> u32 {
        self.0.iter().map(|w| w.count_ones()).sum()
    }
    pub fn is_empty(&self) -> bool {
        self.0.iter().all(|w| *w == 0)
    }
    pub fn first(n: usize) -> Self {
        let mut out = Self::EMPTY;
        for i in 0..n.min(MAX) {
            out.set(i as Slot);
        }
        out
    }
    pub fn iter(&self) -> impl Iterator<Item = Slot> + '_ {
        self.0.iter().enumerate().flat_map(|(w, &bits)| {
            let mut rest = bits;
            std::iter::from_fn(move || {
                (rest != 0).then(|| {
                    let bit = rest.trailing_zeros() as usize;
                    rest &= rest - 1;
                    (w * 64 + bit) as Slot
                })
            })
        })
    }
}

/// The lamps of `web/viz/model.ts`, worst first, as `LAMP_ORDER` in `web/dashboard.ts`.
#[derive(Clone, Copy, PartialEq, Eq, Debug, PartialOrd, Ord)]
#[repr(u8)]
pub enum Lamp {
    Failed,
    Caution,
    Running,
    Idle,
}

impl Lamp {
    pub const ALL: [Self; 4] = [Self::Failed, Self::Caution, Self::Running, Self::Idle];
    /// A state the deck does not know is caution, as in `lampOf`: never a machine at rest.
    pub fn of(machine: &str) -> Self {
        match machine {
            "running" => Self::Running,
            "failed" | "refused" => Self::Failed,
            "stopped" => Self::Idle,
            _ => Self::Caution,
        }
    }
    pub fn name(self) -> &'static str {
        match self {
            Self::Failed => "failed",
            Self::Caution => "finished or unknown",
            Self::Running => "running",
            Self::Idle => "stopped",
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u8)]
pub enum Sort {
    State,
    Newest,
    Oldest,
    Rate,
    Name,
}

impl Sort {
    pub const ALL: [Self; 5] = [Self::State, Self::Newest, Self::Oldest, Self::Rate, Self::Name];
    /// The labels of the page's own sort menu.
    pub fn name(self) -> &'static str {
        match self {
            Self::State => "Failed first",
            Self::Newest => "Newest first",
            Self::Oldest => "Oldest first",
            Self::Rate => "Fastest first",
            Self::Name => "By name",
        }
    }
}

/// How the camera reads the airspace: the same machines as a 3D scene, bar chart, line chart, or top-down map.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u8)]
pub enum View {
    Airspace,
    Front,
    Side,
    Top,
}

impl View {
    pub const ALL: [Self; 4] = [Self::Airspace, Self::Front, Self::Side, Self::Top];
    pub fn name(self) -> &'static str {
        match self {
            Self::Airspace => "Airspace",
            Self::Front => "Front",
            Self::Side => "Side",
            Self::Top => "Top",
        }
    }
    pub fn hint(self) -> &'static str {
        match self {
            Self::Airspace => "Altitude is tokens per second, the trail is the last six hours",
            Self::Front => "Who is fastest now: one bar per machine",
            Self::Side => "How the rates changed: time runs to the right",
            Self::Top => "The fleet from above",
        }
    }
}

/// What can be asked of a machine or of the ticked ones.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u8)]
pub enum Action {
    Pull,
    Check,
    Update,
    Pause,
    Resume,
    Recover,
    Release,
}

impl Action {
    /// Named as the page names it, so that a press here and a press there read the same.
    pub fn name(self) -> &'static str {
        match self {
            Self::Pull => "Pull work",
            Self::Check => "Check updates",
            Self::Update => "Update",
            Self::Pause => "Pause",
            Self::Resume => "Resume",
            Self::Recover => "Recover",
            Self::Release => "Release",
        }
    }
    /// Asks first: it stops the run and deletes its deploy key.
    pub fn confirms(self) -> bool {
        matches!(self, Self::Release)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u8)]
pub enum Panel {
    Fleet,
    Detail,
    Dock,
    Speed,
    Palette,
    Motion,
    Launch,
    Queue,
    Doctor,
    Profiles,
    Artifacts,
    Timeline,
    Logs,
    History,
    Nomad,
    Activity,
    Resources,
    Prune,
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Cam {
    pub yaw: f32,
    pub pitch: f32,
    pub dist: f32,
    /// Vertical field of view, radians. The flat views use a very narrow one, far away.
    pub fov: f32,
    pub target: [f32; 3],
}

impl Cam {
    pub const ZERO: Self = Self { yaw: 0.0, pitch: 0.0, dist: 1.0, fov: 0.5, target: [0.0; 3] };
}

/// Search text, folded to lower case, of at most [`QUERY_MAX`] bytes.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub struct Query {
    bytes: [u8; QUERY_MAX],
    len: u8,
}

impl Query {
    /// Trims, folds and cuts at a character boundary. ASCII, which names almost always are, takes
    /// one pass with no per-character table.
    #[inline]
    pub fn new(text: &str) -> Self {
        let mut out = Self::default();
        let b = text.trim_ascii().as_bytes();
        let n = b.len().min(QUERY_MAX);
        let mut non_ascii = 0u8;
        let mut has_nul = false;
        let mut i = 0;
        while i < n {
            let ch = b[i];
            non_ascii |= ch & 0x80;
            has_nul |= ch == 0;
            out.bytes[i] = ch | ((ch.is_ascii_uppercase() as u8) << 5);
            i += 1;
        }
        if non_ascii == 0 && !has_nul {
            out.len = n as u8;
            return out;
        }
        if non_ascii == 0 {
            let mut w = 0usize;
            for &ch in b {
                if ch != 0 {
                    out.bytes[w] = ch | ((ch.is_ascii_uppercase() as u8) << 5);
                    w += 1;
                    if w == QUERY_MAX {
                        break;
                    }
                }
            }
            out.len = w as u8;
            return out;
        }
        out.len = 0;
        let lower = text.trim().to_lowercase();
        for c in lower.chars() {
            if c == '\0' {
                continue;
            }
            let end = out.len as usize + c.len_utf8();
            if end > QUERY_MAX {
                break;
            }
            c.encode_utf8(&mut out.bytes[out.len as usize..end]);
            out.len = end as u8;
        }
        out
    }
    pub fn as_str(&self) -> &str {
        std::str::from_utf8(&self.bytes[..self.len as usize]).unwrap_or("")
    }
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }
}

/// One user interaction.
#[derive(Clone, Copy, Debug)]
pub enum Op {
    /// The pointer is at this cell of the hover grid.
    Point(u16, u16),
    /// The pointer is over a list row, or over nothing.
    Hover(Slot),
    Select(Slot),
    Deselect,
    /// Up or down the list as it is shown.
    Step(i16),
    Query(Query),
    State(Option<Lamp>),
    Sort(Sort),
    Tick(Slot),
    TickShown,
    Untick,
    View(View),
    Orbit(f32, f32),
    Pan(f32, f32),
    Zoom(f32),
    /// Shows the fleet as it was: 0 is six hours ago, 1 is now.
    Scrub(f32),
    /// Flies the last six hours again, or stops where it is.
    Play,
    Toggle(Panel),
    Open(Panel),
    Close(Panel),
    /// Asks for an action on the ticked machines, or on the selected one when none is ticked.
    Ask(Action),
    /// Asks for an action on the selected machine only, ignoring any ticked machines.
    AskSelected(Action),
    Confirm,
    Dismiss,
    /// Up to 8 bytes typed into the terminal.
    Key([u8; 8], u8),
}

/// An action on its way to the server.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Request {
    pub action: Action,
    pub on: Bits,
}

/// What a frame has to do because of the operations since the last one.
#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub struct Dirty {
    /// The list or the drawn machines changed.
    pub shown: bool,
    /// The selected machine changed: its streams follow.
    pub selected: bool,
    /// The list scrolls to the selected row.
    pub reveal: bool,
}

/// One machine as the core needs it; `data::Machine` holds the rest.
pub struct Entry<'a> {
    pub id: &'a str,
    /// Lower-case fields joined by NUL, so that no search matches across two of them.
    pub hay: String,
    pub name: &'a str,
    pub lamp: Lamp,
    /// Epoch milliseconds; none sorts last either way.
    pub created: Option<f64>,
    /// Tokens per second; none when there is no reading, which is not zero.
    pub rate: Option<f64>,
}

pub struct Core {
    pub n: usize,
    ids: Vec<String>,
    hay: Vec<String>,
    all: Bits,
    lamps: [Bits; 4],
    orders: Box<[[Slot; MAX]; 5]>,
    grams: Box<[Bits; GRAMS]>,

    pub query: Query,
    /// Machines that may match the query; `settle` removes those that do not.
    candidates: Bits,
    pub state: Option<Lamp>,
    pub sort: Sort,

    pub selected: Slot,
    pub hover: Slot,
    pub ticked: Bits,

    /// The list from the last `settle`: what the user sees, and so what `Step` moves in.
    shown: Box<[Slot; MAX]>,
    shown_n: usize,
    rank: Box<[u16; MAX]>,
    pub visible: Bits,

    pub view: View,
    /// The instant shown: 0 is six hours ago, 1 is now.
    pub time: f32,
    pub playing: bool,
    /// Where the camera is going; the scene eases towards it.
    pub cam: Cam,
    presets: [Cam; 4],
    lanes: Box<[f32; MAX]>,
    close_up: f32,
    pub pick: Box<[Slot; PICK_W * PICK_H]>,

    panels: u32,
    pub asking: Option<Request>,
    outbox: [Request; OUTBOX],
    outbox_n: usize,
    /// Requests refused since they were last read, because the outbox was full.
    pub refused: u32,
    /// Key chunks refused since they were last read, because the key buffer was full.
    pub keys_refused: u32,
    keys: Box<[u8; 1024]>,
    keys_n: usize,
    pub dirty: Dirty,
}

impl Default for Core {
    fn default() -> Self {
        Self {
            n: 0,
            ids: Vec::new(),
            hay: Vec::new(),
            all: Bits::EMPTY,
            lamps: [Bits::EMPTY; 4],
            orders: Box::new([[0; MAX]; 5]),
            grams: vec![Bits::EMPTY; GRAMS].into_boxed_slice().try_into().unwrap_or_else(|_| unreachable!()),
            query: Query::default(),
            candidates: Bits::EMPTY,
            state: None,
            sort: Sort::State,
            selected: NONE,
            hover: NONE,
            ticked: Bits::EMPTY,
            shown: Box::new([0; MAX]),
            shown_n: 0,
            rank: Box::new([NONE; MAX]),
            visible: Bits::EMPTY,
            view: View::Airspace,
            // The deck opens by flying in from the past.
            time: 0.0,
            playing: true,
            cam: Cam::ZERO,
            presets: [Cam::ZERO; 4],
            lanes: Box::new([0.0; MAX]),
            close_up: 1.0,
            pick: Box::new([NONE; PICK_W * PICK_H]),
            panels: 1 << Panel::Fleet as u32 | 1 << Panel::Detail as u32 | 1 << Panel::Motion as u32,
            asking: None,
            outbox: [Request { action: Action::Pull, on: Bits::EMPTY }; OUTBOX],
            outbox_n: 0,
            refused: 0,
            keys_refused: 0,
            keys: Box::new([0; 1024]),
            keys_n: 0,
            dirty: Dirty::default(),
        }
    }
}

/// The row of a letter pair; `(0, b)` is the single letter `b`.
#[inline(always)]
fn gram(a: u8, b: u8) -> usize {
    (a as usize).wrapping_mul(157).wrapping_add(b as usize) & (GRAMS - 1)
}

/// The next step of a clamped angle or distance; a value that is not a number changes nothing.
#[inline(always)]
fn moved(from: f32, by: f32, low: f32, high: f32) -> f32 {
    if !(low.is_finite() && high.is_finite() && low <= high) {
        return from;
    }
    let to = from + by;
    if to.is_finite() { to.clamp(low, high) } else { from }
}

impl Core {
    /// Commits one interaction. Never inlined, so a measurement times the call the interface makes.
    #[inline(never)]
    pub fn apply(&mut self, op: Op) {
        match op {
            Op::Point(x, y) => {
                let cell = y as usize * PICK_W + x as usize;
                self.hover = if (x as usize) < PICK_W { self.pick.get(cell).copied().unwrap_or(NONE) } else { NONE };
            }
            Op::Hover(slot) => self.hover = if (slot as usize) < self.n { slot } else { NONE },
            Op::Select(slot) => self.select(slot),
            Op::Deselect => {
                self.dirty.selected |= self.selected != NONE;
                self.selected = NONE;
                self.cam = self.presets[self.view as usize];
            }
            Op::Step(by) => {
                if self.shown_n > 0 {
                    let last = self.shown_n as i32 - 1;
                    let at = match self.rank.get(self.selected as usize) {
                        Some(&rank) if rank != NONE => (i32::from(rank) + i32::from(by)).clamp(0, last),
                        // Nothing selected, or it is filtered out: enter from the end moved from.
                        _ if by < 0 => last,
                        _ => 0,
                    };
                    self.select(self.shown[at as usize]);
                    self.dirty.reveal = true;
                }
            }
            Op::Query(query) => {
                self.query = query;
                self.candidates = self.narrowed(&query);
                self.dirty.shown = true;
            }
            Op::State(state) => {
                self.state = if self.state == state { None } else { state };
                self.dirty.shown = true;
            }
            Op::Sort(sort) => {
                self.sort = sort;
                self.dirty.shown = true;
            }
            Op::Tick(slot) => {
                if (slot as usize) < self.n {
                    self.ticked.flip(slot);
                }
            }
            Op::TickShown => self.ticked = self.visible,
            Op::Untick => self.ticked = Bits::EMPTY,
            Op::View(view) => {
                self.view = view;
                self.cam = self.presets[view as usize];
            }
            Op::Orbit(dx, dy) => {
                self.cam.yaw = moved(self.cam.yaw, dx, -8.0, 8.0);
                self.cam.pitch = moved(self.cam.pitch, dy, 0.02, 1.55);
            }
            Op::Pan(dx, dz) => {
                self.cam.target[0] = moved(self.cam.target[0], dx, -400.0, 400.0);
                self.cam.target[2] = moved(self.cam.target[2], dz, -400.0, 400.0);
            }
            Op::Zoom(by) => {
                let full = self.presets[self.view as usize].dist;
                if full.is_finite() && full > 0.0 {
                    self.cam.dist = moved(self.cam.dist, -self.cam.dist * by, full * 0.08, full * 2.5);
                }
            }
            Op::Scrub(to) => {
                if to.is_finite() {
                    self.time = to.clamp(0.0, 1.0);
                    self.playing = false;
                }
            }
            Op::Play => {
                self.playing = !self.playing;
                if self.playing && self.time >= 1.0 {
                    self.time = 0.0;
                }
            }
            Op::Toggle(panel) => self.panels ^= 1u32 << panel as u32,
            Op::Open(panel) => self.panels |= 1u32 << panel as u32,
            Op::Close(panel) => self.panels &= !(1u32 << panel as u32),
            Op::Ask(action) => {
                let on = if !self.ticked.is_empty() {
                    self.ticked
                } else {
                    let mut one = Bits::EMPTY;
                    one.set(self.selected);
                    one
                };
                if !on.is_empty() {
                    let request = Request { action, on };
                    if action.confirms() { self.asking = Some(request) } else { self.send(request) }
                }
            }
            Op::AskSelected(action) => {
                let mut one = Bits::EMPTY;
                one.set(self.selected);
                if !one.is_empty() {
                    let request = Request { action, on: one };
                    if action.confirms() { self.asking = Some(request) } else { self.send(request) }
                }
            }
            Op::Confirm => {
                if let Some(request) = self.asking.take() {
                    self.send(request);
                }
            }
            Op::Dismiss => self.asking = None,
            Op::Key(bytes, len) => {
                let len = (len as usize).min(8);
                if let Some(room) = self.keys.get_mut(self.keys_n..self.keys_n + len) {
                    room.copy_from_slice(&bytes[..len]);
                    self.keys_n += len;
                } else {
                    self.keys_refused = self.keys_refused.saturating_add(1);
                }
            }
        }
    }

    #[inline(always)]
    fn select(&mut self, slot: Slot) {
        if slot as usize >= self.n {
            return;
        }
        self.dirty.selected |= self.selected != slot;
        self.selected = slot;
        // The flat views are charts of the whole fleet: a pick there must not slide the axes.
        if self.view == View::Airspace {
            self.cam.target[0] = self.lanes[slot as usize];
            self.cam.dist = self.cam.dist.min(self.close_up);
        }
    }

    #[inline(always)]
    fn send(&mut self, request: Request) {
        if let Some(place) = self.outbox.get_mut(self.outbox_n) {
            *place = request;
            self.outbox_n += 1;
        } else {
            self.refused = self.refused.saturating_add(1);
        }
    }

    #[inline(always)]
    fn narrowed(&self, query: &Query) -> Bits {
        let len = query.len as usize;
        match len {
            0 => self.all,
            1 => self.grams[gram(0, query.bytes[0])],
            _ => {
                let mut out = self.grams[gram(query.bytes[0], query.bytes[1])];
                for i in 1..(len - 1).min(PAIRS) {
                    out = out.and(&self.grams[gram(query.bytes[i], query.bytes[i + 1])]);
                }
                out
            }
        }
    }

    /// Takes a new fleet: builds every sort order and the letter index, carries the selection,
    /// ticks and queued outbox targets over by id, and clears hover.
    pub fn ingest(&mut self, entries: Vec<Entry<'_>>) {
        let keep = |ids: &[String], slot: Slot| ids.get(slot as usize).cloned();
        let selected = keep(&self.ids, self.selected);
        let ticked: Vec<String> = self.ticked.iter().filter_map(|s| keep(&self.ids, s)).collect();
        let queued: Vec<(Action, Vec<String>)> = self.outbox[..self.outbox_n]
            .iter()
            .map(|r| (r.action, r.on.iter().filter_map(|s| keep(&self.ids, s)).collect()))
            .collect();
        let had = selected.is_some();

        self.n = entries.len().min(MAX);
        let entries = &entries[..self.n];
        self.all = Bits::first(self.n);
        self.lamps = [Bits::EMPTY; 4];
        self.grams.fill(Bits::EMPTY);
        for (i, e) in entries.iter().enumerate() {
            let slot = i as Slot;
            self.lamps[e.lamp as usize].set(slot);
            let mut last = 0;
            for &b in e.hay.as_bytes() {
                self.grams[gram(0, b)].set(slot);
                self.grams[gram(last, b)].set(slot);
                last = b;
            }
        }
        for sort in Sort::ALL {
            let mut order: Vec<Slot> = (0..self.n as Slot).collect();
            let of = |s: Slot| &entries[s as usize];
            let newest = |a: Slot, b: Slot| dated(of(a).created, of(b).created, true);
            order.sort_by(|&a, &b| {
                match sort {
                    Sort::State => of(a).lamp.cmp(&of(b).lamp).then_with(|| newest(a, b)),
                    Sort::Newest => newest(a, b),
                    Sort::Oldest => dated(of(a).created, of(b).created, false),
                    Sort::Rate => dated(of(a).rate, of(b).rate, true).then_with(|| newest(a, b)),
                    Sort::Name => natural(of(a).name, of(b).name),
                }
                .then_with(|| natural(of(a).id, of(b).id))
            });
            self.orders[sort as usize][..self.n].copy_from_slice(&order);
        }
        self.hay = entries.iter().map(|e| e.hay.clone()).collect();
        self.ids = entries.iter().map(|e| e.id.to_owned()).collect();

        self.selected = selected.and_then(|id| self.slot_of(&id)).unwrap_or(NONE);
        self.dirty.selected |= had && self.selected == NONE;
        self.ticked = Bits::EMPTY;
        for id in ticked {
            if let Some(slot) = self.slot_of(&id) {
                self.ticked.set(slot);
            }
        }
        self.outbox_n = 0;
        for (action, target_ids) in queued {
            let mut on = Bits::EMPTY;
            for id in target_ids {
                if let Some(slot) = self.slot_of(&id) {
                    on.set(slot);
                }
            }
            if !on.is_empty() && self.outbox_n < OUTBOX {
                self.outbox[self.outbox_n] = Request { action, on };
                self.outbox_n += 1;
            }
        }
        self.hover = NONE;
        self.pick.fill(NONE);
        // A question names machines by slot, and the slots just moved.
        self.asking = None;
        self.candidates = self.narrowed(&self.query);
        self.dirty.shown = true;
        self.settle();
    }

    /// Where the machines and the cameras stand, from the scene's layout.
    pub fn place(&mut self, lanes: &[f32], presets: [Cam; 4], close_up: f32) {
        for (to, from) in self.lanes.iter_mut().zip(lanes) {
            *to = *from;
        }
        let was = self.presets[self.view as usize];
        self.presets = presets;
        self.close_up = close_up;
        // A camera nobody moved follows the new layout; one the user placed stays.
        if self.cam == was || was == Cam::ZERO {
            self.cam = presets[self.view as usize];
        }
    }

    /// Once per frame: the exact list for the current query, filter and order.
    pub fn settle(&mut self) {
        if !self.dirty.shown {
            return;
        }
        self.dirty.shown = false;
        let mut visible = match self.state {
            Some(lamp) => self.candidates.and(&self.lamps[lamp as usize]),
            None => self.candidates,
        };
        if !self.query.is_empty() {
            let query = self.query;
            let cand = visible;
            for slot in cand.iter() {
                if !self.hay[slot as usize].contains(query.as_str()) {
                    visible.flip(slot);
                }
            }
        }
        self.visible = visible;
        self.rank.fill(NONE);
        self.shown_n = 0;
        for &slot in &self.orders[self.sort as usize][..self.n] {
            if visible.get(slot) {
                self.rank[slot as usize] = self.shown_n as u16;
                self.shown[self.shown_n] = slot;
                self.shown_n += 1;
            }
        }
    }

    pub fn shown(&self) -> &[Slot] {
        &self.shown[..self.shown_n]
    }
    pub fn rank_of(&self, slot: Slot) -> Option<usize> {
        self.rank.get(slot as usize).filter(|r| **r != NONE).map(|r| *r as usize)
    }
    pub fn lamp_count(&self, lamp: Lamp) -> u32 {
        self.lamps[lamp as usize].count()
    }
    pub fn slot_of(&self, id: &str) -> Option<Slot> {
        self.ids.iter().position(|x| x == id).map(|i| i as Slot)
    }
    pub fn is_open(&self, panel: Panel) -> bool {
        self.panels >> panel as u32 & 1 == 1
    }
    pub fn preset(&self) -> Cam {
        self.presets[self.view as usize]
    }
    /// Empties the queues without reading them, for the timing loops.
    pub fn drain(&mut self) {
        (self.outbox_n, self.keys_n) = (0, 0);
    }
    pub fn take_requests(&mut self) -> Vec<Request> {
        let out = self.outbox[..self.outbox_n].to_vec();
        self.outbox_n = 0;
        out
    }
    pub fn take_keys(&mut self) -> Vec<u8> {
        let out = self.keys[..self.keys_n].to_vec();
        self.keys_n = 0;
        out
    }
}

impl IntoIterator for Bits {
    type Item = Slot;
    type IntoIter = std::vec::IntoIter<Slot>;
    fn into_iter(self) -> Self::IntoIter {
        self.iter().collect::<Vec<_>>().into_iter()
    }
}

fn dated(a: Option<f64>, b: Option<f64>, newest: bool) -> std::cmp::Ordering {
    match (a.filter(|v| v.is_finite()), b.filter(|v| v.is_finite())) {
        (Some(a), Some(b)) if newest => b.total_cmp(&a),
        (Some(a), Some(b)) => a.total_cmp(&b),
        (a, b) => b.is_some().cmp(&a.is_some()),
    }
}

/// Text order in which `web-2` comes before `web-10`, ignoring case.
pub fn natural(a: &str, b: &str) -> std::cmp::Ordering {
    let (mut a, mut b) = (a.chars().peekable(), b.chars().peekable());
    let number = |it: &mut std::iter::Peekable<std::str::Chars<'_>>| {
        let mut n: u128 = 0;
        while let Some(d) = it.peek().and_then(|c| c.to_digit(10)) {
            n = n.saturating_mul(10).saturating_add(u128::from(d));
            it.next();
        }
        n
    };
    loop {
        match (a.peek().copied(), b.peek().copied()) {
            (None, None) => return std::cmp::Ordering::Equal,
            (None, _) => return std::cmp::Ordering::Less,
            (_, None) => return std::cmp::Ordering::Greater,
            (Some(x), Some(y)) if x.is_ascii_digit() && y.is_ascii_digit() => {
                let order = number(&mut a).cmp(&number(&mut b));
                if order.is_ne() {
                    return order;
                }
            }
            (Some(x), Some(y)) => {
                let order = x.to_lowercase().cmp(y.to_lowercase());
                if order.is_ne() {
                    return order;
                }
                a.next();
                b.next();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(crate) fn entry(id: &'static str, name: &'static str, lamp: Lamp, created: f64, rate: Option<f64>) -> Entry<'static> {
        Entry { id, hay: format!("{name}\0{id}").to_lowercase(), name, lamp, created: Some(created), rate }
    }

    fn fleet() -> Core {
        let mut core = Core::default();
        core.ingest(vec![
            entry("a1", "Web-10", Lamp::Running, 1.0, Some(5.0)),
            entry("a2", "web-2", Lamp::Failed, 2.0, None),
            entry("a3", "ledger", Lamp::Running, 3.0, Some(0.0)),
        ]);
        core
    }

    fn query(core: &mut Core, text: &str) -> Vec<Slot> {
        core.apply(Op::Query(Query::new(text)));
        core.settle();
        core.shown().to_vec()
    }

    #[test]
    fn a_missing_rate_sorts_below_zero() {
        let mut core = fleet();
        core.apply(Op::Sort(Sort::Rate));
        core.settle();
        assert_eq!(core.shown(), [0, 2, 1]);
    }

    #[test]
    fn names_sort_by_number() {
        let mut core = fleet();
        core.apply(Op::Sort(Sort::Name));
        core.settle();
        assert_eq!(core.shown(), [2, 1, 0]);
    }

    #[test]
    fn a_search_is_exact_and_stays_inside_one_field() {
        let mut core = fleet();
        assert_eq!(query(&mut core, " WEB "), [1, 0]);
        assert_eq!(query(&mut core, "web-1"), [0]);
        assert_eq!(query(&mut core, "10a1"), [] as [Slot; 0], "must not match across fields");
        assert_eq!(query(&mut core, "zz"), [] as [Slot; 0]);
        assert_eq!(query(&mut core, ""), [1, 2, 0]);
    }

    /// The letter index may only ever let too many through: compare it with a plain scan.
    #[test]
    fn the_index_never_loses_a_match() {
        let names: Vec<String> = (0..MAX).map(|i| format!("svc-{:x}-{}", i * 2654435761usize % 65521, ["api", "docs", "käse", "web"][i % 4])).collect();
        let ids: Vec<String> = (0..MAX).map(|i| format!("20261101-{i:06}")).collect();
        let hay: Vec<String> = names.iter().zip(&ids).map(|(n, i)| format!("{n}\0{i}").to_lowercase()).collect();
        let mut core = Core::default();
        core.ingest((0..MAX).map(|i| Entry { id: &ids[i], hay: hay[i].clone(), name: &names[i], lamp: Lamp::Running, created: Some(i as f64), rate: None }).collect());
        for text in ["a", "-", "KÄSE", "svc-1", "20261101-0001", "docs", "1101-00", "vc-2f", "svc-1a2b3c4d5e6f7a8b9c"] {
            let mut got = query(&mut core, text);
            got.sort_unstable();
            let want: Vec<Slot> = (0..MAX as Slot).filter(|&s| hay[s as usize].contains(&text.to_lowercase())).collect();
            assert_eq!(got, want, "{text}");
        }
    }

    #[test]
    fn a_long_query_is_cut_at_a_character() {
        let q = Query::new(&"é".repeat(40));
        assert_eq!(q.as_str(), "é".repeat(16));
        assert_eq!(Query::new(&"X".repeat(99)).as_str(), "x".repeat(QUERY_MAX));
    }

    #[test]
    fn steps_move_in_the_list_as_shown() {
        let mut core = fleet();
        core.apply(Op::Step(1));
        assert_eq!(core.selected, 1, "enters at the top");
        core.apply(Op::Step(1));
        assert_eq!(core.selected, 2);
        core.apply(Op::Step(99));
        assert_eq!(core.selected, 0, "stops at the end");
        query(&mut core, "ledger");
        core.apply(Op::Step(-1));
        assert_eq!(core.selected, 2, "a hidden selection enters from the end");
    }

    #[test]
    fn a_new_fleet_keeps_the_selection_by_id() {
        let mut core = fleet();
        core.apply(Op::Select(2));
        core.apply(Op::Tick(0));
        core.dirty = Dirty::default();
        core.ingest(vec![entry("a3", "ledger", Lamp::Running, 3.0, None), entry("a1", "Web-10", Lamp::Idle, 1.0, None)]);
        assert_eq!((core.selected, core.ticked.iter().collect::<Vec<_>>()), (0, vec![1]));
        assert!(!core.dirty.selected, "its streams go on");
        core.ingest(vec![entry("a1", "Web-10", Lamp::Idle, 1.0, None)]);
        assert_eq!(core.selected, NONE);
        assert!(core.dirty.selected);
    }

    #[test]
    fn release_asks_first_and_acts_on_what_it_named() {
        let mut core = fleet();
        core.apply(Op::Ask(Action::Release));
        assert!(core.asking.is_none(), "nothing is selected");
        core.apply(Op::Select(1));
        core.apply(Op::Ask(Action::Release));
        assert!(core.take_requests().is_empty(), "not before the answer");
        core.apply(Op::Select(0));
        core.apply(Op::Confirm);
        let sent = core.take_requests();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].on.iter().collect::<Vec<_>>(), [1], "the machine asked about, not the one picked since");
        core.apply(Op::Ask(Action::Release));
        core.ingest(vec![entry("a9", "other", Lamp::Running, 1.0, None)]);
        core.apply(Op::Confirm);
        assert!(core.take_requests().is_empty(), "a question does not outlive the fleet it named");
    }

    #[test]
    fn a_full_outbox_refuses_and_says_so() {
        let mut core = fleet();
        core.apply(Op::Select(0));
        for _ in 0..OUTBOX + 2 {
            core.apply(Op::Ask(Action::Pull));
        }
        assert_eq!((core.take_requests().len(), core.refused), (OUTBOX, 2));
    }

    #[test]
    fn no_operation_leaves_the_fleet() {
        let mut core = Core::default();
        for op in [Op::Select(0), Op::Select(NONE), Op::Step(1), Op::Tick(700), Op::Point(u16::MAX, u16::MAX), Op::Hover(NONE), Op::TickShown, Op::Ask(Action::Pull), Op::Confirm, Op::Zoom(f32::NAN), Op::Scrub(f32::NAN), Op::Scrub(9.0), Op::Orbit(f32::INFINITY, f32::NAN), Op::Pan(f32::NAN, 1.0), Op::Key([1; 8], 200)] {
            core.apply(op);
        }
        assert_eq!((core.selected, core.hover), (NONE, NONE));
        assert_eq!(core.time, 1.0);
        assert!(core.cam.dist.is_finite() && core.cam.yaw.is_finite() && core.cam.target[0].is_finite());
    }
}
