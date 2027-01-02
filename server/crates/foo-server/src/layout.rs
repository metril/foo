//! Sessions, their tabs and the split trees in them. Pure: the server applies
//! requests here and tells the clients what changed.

use std::collections::BTreeSet;

use foo_proto::pb;
use pb::node::Kind;
use pb::target::To;
use prost::Message;

use crate::text;

const WHOLE: u32 = 10_000;
/// Splits inside one another.
const MAX_DEPTH: u32 = 32;
/// The largest number taken from a saved layout, which leaves as many to give.
const MAX_SAVED: u32 = 1 << 31;

#[derive(Debug, Clone, Default)]
pub struct Layout {
    sessions: Vec<pb::Session>,
}

/// What a client has to be told.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Change {
    /// New or changed. A new one is at the end unless `Order` follows.
    Session(u32),
    Closed(u32),
    Order,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Bad {
    NoSuch,
    Invalid,
}

impl Layout {
    /// Put a new pane at `target`. `name` is for the session or tab made for it.
    pub fn add(
        &mut self,
        pane: u32,
        name: String,
        target: Option<&pb::Target>,
        ids: &mut dyn FnMut() -> u32,
    ) -> Result<Vec<Change>, Bad> {
        let to = to(target)?;
        self.change(|layout| {
            if layout.find(pane).is_some() {
                return Err(Bad::Invalid);
            }
            let end = layout.sessions.len();
            let name = text::clean(&name, text::MAX_NAME);
            layout.put(pane, name, to, pane, end, ids)
        })
    }

    pub fn remove(&mut self, pane: u32) -> Vec<Change> {
        self.change(|layout| {
            layout.detach(pane);
            Ok(())
        })
        .unwrap_or_default()
    }

    pub fn place(
        &mut self,
        place: &pb::Place,
        ids: &mut dyn FnMut() -> u32,
    ) -> Result<Vec<Change>, Bad> {
        let to = to(place.target.as_ref())?;
        self.change(|layout| match place.what {
            Some(pb::place::What::Pane(pane)) => layout.place_pane(pane, to, ids),
            Some(pb::place::What::Tab(tab)) => layout.place_tab(tab, to, ids),
            None => Err(Bad::Invalid),
        })
    }

    /// Two panes change places. Their weights stay with the places.
    pub fn swap(&mut self, pane: u32, with: u32) -> Result<Vec<Change>, Bad> {
        fn exchange(node: &mut pb::Node, a: u32, b: u32) {
            match &mut node.kind {
                Some(Kind::Pane(p)) if *p == a => *p = b,
                Some(Kind::Pane(p)) if *p == b => *p = a,
                Some(Kind::Split(s)) => s.children.iter_mut().for_each(|c| exchange(c, a, b)),
                _ => {}
            }
        }
        self.change(|layout| {
            if layout.find(pane).is_none() || layout.find(with).is_none() {
                return Err(Bad::NoSuch);
            }
            if pane == with {
                return Err(Bad::Invalid);
            }
            let tabs = layout.sessions.iter_mut().flat_map(|s| &mut s.tabs);
            tabs.filter_map(|t| t.root.as_mut())
                .for_each(|root| exchange(root, pane, with));
            Ok(())
        })
    }

    pub fn set_weights(&mut self, w: &pb::SetWeights) -> Result<Vec<Change>, Bad> {
        self.change(|layout| {
            let split = layout
                .sessions
                .iter_mut()
                .flat_map(|s| &mut s.tabs)
                .find_map(|t| split_mut(t.root.as_mut()?, w.split))
                .ok_or(Bad::NoSuch)?;
            if w.weights.len() != split.children.len()
                || !w.weights.iter().all(|w| (1..=WHOLE).contains(w))
            {
                return Err(Bad::Invalid);
            }
            for (child, &weight) in split.children.iter_mut().zip(&w.weights) {
                child.weight = weight;
            }
            Ok(())
        })
    }

    pub fn rename(&mut self, r: &pb::Rename) -> Result<Vec<Change>, Bad> {
        self.change(|layout| {
            let name = match r.what {
                Some(pb::rename::What::Session(id)) => {
                    let at = layout.session_at(id)?;
                    &mut layout.sessions[at].name
                }
                Some(pb::rename::What::Tab(id)) => {
                    let (s, t) = layout.tab_at(id)?;
                    &mut layout.sessions[s].tabs[t].name
                }
                None => return Err(Bad::Invalid),
            };
            *name = text::clean(&r.name, text::MAX_NAME);
            Ok(())
        })
    }

    pub fn move_session(&mut self, m: &pb::MoveSession) -> Result<Vec<Change>, Bad> {
        self.change(|layout| {
            let from = layout.session_at(m.session)?;
            let session = layout.sessions.remove(from);
            let to = (m.index as usize).min(layout.sessions.len());
            layout.sessions.insert(to, session);
            Ok(())
        })
    }

    pub fn session(&self, id: u32) -> Option<&pb::Session> {
        self.sessions.iter().find(|s| s.session == id)
    }

    /// The panes of a session, in the order of its tabs.
    pub fn panes_of(&self, session: u32) -> Option<Vec<u32>> {
        fn add(node: &pb::Node, into: &mut Vec<u32>) {
            match &node.kind {
                Some(Kind::Pane(p)) => into.push(*p),
                Some(Kind::Split(s)) => s.children.iter().for_each(|c| add(c, into)),
                None => {}
            }
        }
        let mut panes = Vec::new();
        let tabs = &self.session(session)?.tabs;
        tabs.iter()
            .filter_map(|t| t.root.as_ref())
            .for_each(|r| add(r, &mut panes));
        Some(panes)
    }

    pub fn sessions(&self) -> &[pb::Session] {
        &self.sessions
    }

    /// The session and tab a pane is in.
    pub fn find(&self, pane: u32) -> Option<(u32, u32)> {
        let (s, t) = self.pane_at(pane)?;
        Some((self.sessions[s].session, self.sessions[s].tabs[t].tab))
    }

    /// Whether the pane is its session's only one.
    pub fn alone(&self, pane: u32) -> bool {
        self.sessions.iter().any(|s| match &s.tabs[..] {
            [tab] => {
                matches!(&tab.root, Some(pb::Node { kind: Some(Kind::Pane(p)), .. }) if *p == pane)
            }
            _ => false,
        })
    }

    /// The largest number in use: new ones must be above it.
    pub fn highest(&self) -> u32 {
        fn node(n: &pb::Node) -> u32 {
            match &n.kind {
                Some(Kind::Pane(p)) => *p,
                Some(Kind::Split(s)) => s.children.iter().map(node).fold(s.split, u32::max),
                None => 0,
            }
        }
        let tabs = |s: &pb::Session| {
            s.tabs
                .iter()
                .map(|t| t.tab.max(t.root.as_ref().map_or(0, node)))
                .fold(s.session, u32::max)
        };
        self.sessions.iter().map(tabs).max().unwrap_or(0)
    }

    /// What is saved: a `ListReply` with only the sessions.
    pub fn encode(&self) -> Vec<u8> {
        pb::ListReply {
            sessions: self.sessions.clone(),
            ..Default::default()
        }
        .encode_to_vec()
    }

    /// The layout saved, without the panes that are gone from `panes`, and with
    /// those it lacks as sessions of their own. No number up to `used` is given
    /// to anything but its own pane. Takes any bytes.
    pub fn restore(saved: &[u8], panes: &[u32], used: u32) -> Layout {
        let mut seen = Seen {
            alive: panes.iter().copied().collect(),
            ..Default::default()
        };
        let mut layout = Layout::default();
        for mut session in pb::ListReply::decode(saved).unwrap_or_default().sessions {
            if !usable(session.session) || !seen.sessions.insert(session.session) {
                continue;
            }
            session.tabs.retain_mut(|tab| {
                if !usable(tab.tab) || !seen.tabs.insert(tab.tab) {
                    return false;
                }
                tab.name = text::clean(&tab.name, text::MAX_NAME);
                tab.root = tab.root.take().and_then(|root| seen.tidy(root, 0));
                tab.root.is_some()
            });
            if !session.tabs.is_empty() {
                session.name = text::clean(&session.name, text::MAX_NAME);
                layout.sessions.push(session);
            }
        }
        let mut spare = panes
            .iter()
            .copied()
            .fold(layout.highest().max(used), u32::max);
        for &pane in panes {
            if !seen.panes.insert(pane) {
                continue;
            }
            let taken = layout.session_at(pane).is_ok() || layout.tab_at(pane).is_ok();
            let number = if taken {
                spare = spare.saturating_add(1);
                spare
            } else {
                pane
            };
            let end = layout.sessions.len();
            let root = leaf(pane, WHOLE);
            layout.insert_session(end, number, String::new(), tab(number, String::new(), root));
        }
        layout
    }

    /// Apply `f` to a copy, which replaces this one if all went well, and say
    /// how the two differ.
    fn change(
        &mut self,
        f: impl FnOnce(&mut Layout) -> Result<(), Bad>,
    ) -> Result<Vec<Change>, Bad> {
        let mut next = self.clone();
        f(&mut next)?;
        let mut changes = Vec::new();
        // The order a client would have without being told.
        let mut known: Vec<u32> = Vec::new();
        let mut closed = Vec::new();
        for old in &self.sessions {
            match next.session(old.session) {
                Some(_) => known.push(old.session),
                None => closed.push(Change::Closed(old.session)),
            }
        }
        for new in &next.sessions {
            let old = self.session(new.session);
            if old != Some(new) {
                changes.push(Change::Session(new.session));
            }
            if old.is_none() {
                known.push(new.session);
            }
        }
        changes.extend(closed);
        if !known
            .into_iter()
            .eq(next.sessions.iter().map(|s| s.session))
        {
            changes.push(Change::Order);
        }
        *self = next;
        Ok(changes)
    }

    fn session_at(&self, id: u32) -> Result<usize, Bad> {
        self.sessions
            .iter()
            .position(|s| s.session == id)
            .ok_or(Bad::NoSuch)
    }

    fn tab_at(&self, id: u32) -> Result<(usize, usize), Bad> {
        self.sessions
            .iter()
            .enumerate()
            .find_map(|(s, session)| Some((s, session.tabs.iter().position(|t| t.tab == id)?)))
            .ok_or(Bad::NoSuch)
    }

    fn pane_at(&self, pane: u32) -> Option<(usize, usize)> {
        self.sessions.iter().enumerate().find_map(|(s, session)| {
            let holds = |t: &pb::Tab| t.root.as_ref().is_some_and(|r| holds(r, pane));
            Some((s, session.tabs.iter().position(holds)?))
        })
    }

    fn insert_session(&mut self, at: usize, session: u32, name: String, tab: pb::Tab) {
        let tabs = vec![tab];
        self.sessions.insert(
            at,
            pb::Session {
                session,
                name,
                tabs,
            },
        );
    }

    /// Put a pane that is nowhere at `to`. A new session or tab made for it is
    /// numbered `number`, and a new session goes at `at`.
    fn put(
        &mut self,
        pane: u32,
        name: String,
        to: Option<&To>,
        number: u32,
        at: usize,
        ids: &mut dyn FnMut() -> u32,
    ) -> Result<(), Bad> {
        match to {
            None | Some(To::NewSession(_)) => {
                let tab = tab(number, String::new(), leaf(pane, WHOLE));
                self.insert_session(at, number, name, tab);
            }
            Some(&To::Session(id)) => {
                let s = self.session_at(id)?;
                let tab = tab(number, name, leaf(pane, WHOLE));
                self.sessions[s].tabs.push(tab);
            }
            Some(To::Beside(beside)) => {
                let (s, t) = self.pane_at(beside.pane).ok_or(Bad::NoSuch)?;
                if let Some(root) = &mut self.sessions[s].tabs[t].root {
                    split_beside(root, 0, pane, beside, ids)?;
                }
            }
            Some(To::TabAt(_)) => return Err(Bad::Invalid),
        }
        Ok(())
    }

    fn place_pane(
        &mut self,
        pane: u32,
        to: Option<&To>,
        ids: &mut dyn FnMut() -> u32,
    ) -> Result<(), Bad> {
        let (from, _) = self.pane_at(pane).ok_or(Bad::NoSuch)?;
        // Refused before a number is taken.
        match to {
            None | Some(To::NewSession(_)) if self.alone(pane) => return Err(Bad::Invalid),
            Some(To::Beside(b)) if b.pane == pane => return Err(Bad::Invalid),
            // Its own session, which would be gone before it got there.
            Some(&To::Session(id)) if self.alone(pane) && self.sessions[from].session == id => {
                return Err(Bad::Invalid);
            }
            Some(&To::Session(id)) => {
                self.session_at(id)?;
            }
            Some(To::TabAt(_)) => return Err(Bad::Invalid),
            _ => {}
        }
        let at = match to {
            Some(To::NewSession(_)) => from + 1,
            // Detaching leaves this session: the pane is not alone in it.
            _ => self.sessions.len(),
        };
        self.detach(pane);
        let number = match to {
            Some(To::Beside(_)) => 0,
            _ => ids(),
        };
        self.put(pane, String::new(), to, number, at, ids)
    }

    fn place_tab(
        &mut self,
        id: u32,
        to: Option<&To>,
        ids: &mut dyn FnMut() -> u32,
    ) -> Result<(), Bad> {
        let (from, t) = self.tab_at(id)?;
        match to {
            None | Some(To::NewSession(_)) => {
                if self.sessions[from].tabs.len() == 1 {
                    return Err(Bad::Invalid);
                }
                let at = match to {
                    Some(_) => from + 1,
                    None => self.sessions.len(),
                };
                let tab = self.sessions[from].tabs.remove(t);
                self.insert_session(at, ids(), String::new(), tab);
            }
            Some(&To::Session(session)) => {
                let s = self.session_at(session)?;
                let tab = self.sessions[from].tabs.remove(t);
                self.sessions[s].tabs.push(tab);
            }
            Some(To::TabAt(place)) => {
                let s = self.session_at(place.session)?;
                let tab = self.sessions[from].tabs.remove(t);
                let tabs = &mut self.sessions[s].tabs;
                tabs.insert((place.index as usize).min(tabs.len()), tab);
            }
            Some(To::Beside(_)) => return Err(Bad::Invalid),
        }
        self.sessions.retain(|s| !s.tabs.is_empty());
        Ok(())
    }

    /// Take a pane out, with its tab and session if they are left empty.
    fn detach(&mut self, pane: u32) {
        let Some((s, t)) = self.pane_at(pane) else {
            return;
        };
        let tabs = &mut self.sessions[s].tabs;
        match &mut tabs[t].root {
            Some(root) if !matches!(root.kind, Some(Kind::Pane(_))) => remove_from(root, pane),
            _ => {
                tabs.remove(t);
                if tabs.is_empty() {
                    self.sessions.remove(s);
                }
            }
        }
    }
}

/// Whether a saved session, tab or split number can be kept.
fn usable(number: u32) -> bool {
    (1..=MAX_SAVED).contains(&number)
}

/// `None` is an absent target.
fn to(target: Option<&pb::Target>) -> Result<Option<&To>, Bad> {
    match target {
        None => Ok(None),
        Some(target) => target.to.as_ref().map(Some).ok_or(Bad::Invalid),
    }
}

fn leaf(pane: u32, weight: u32) -> pb::Node {
    pb::Node {
        kind: Some(Kind::Pane(pane)),
        weight,
    }
}

fn tab(tab: u32, name: String, root: pb::Node) -> pb::Tab {
    pb::Tab {
        tab,
        name,
        root: Some(root),
    }
}

fn holds(node: &pb::Node, pane: u32) -> bool {
    match &node.kind {
        Some(Kind::Pane(p)) => *p == pane,
        Some(Kind::Split(s)) => s.children.iter().any(|c| holds(c, pane)),
        None => false,
    }
}

fn split_mut(node: &mut pb::Node, id: u32) -> Option<&mut pb::Split> {
    let Some(Kind::Split(split)) = &mut node.kind else {
        return None;
    };
    if split.split == id {
        return Some(split);
    }
    split.children.iter_mut().find_map(|c| split_mut(c, id))
}

/// Give `pane` half the space of the pane it goes beside. `node` is inside
/// `above` splits.
fn split_beside(
    node: &mut pb::Node,
    above: u32,
    pane: u32,
    beside: &pb::Beside,
    ids: &mut dyn FnMut() -> u32,
) -> Result<(), Bad> {
    match &mut node.kind {
        Some(Kind::Pane(p)) if *p == beside.pane => {
            if above == MAX_DEPTH {
                return Err(Bad::Invalid);
            }
            let mut children = vec![leaf(*p, WHOLE / 2), leaf(pane, WHOLE / 2)];
            if beside.before {
                children.reverse();
            }
            node.kind = Some(Kind::Split(pb::Split {
                split: ids(),
                down: beside.down,
                children,
            }));
        }
        Some(Kind::Split(split)) => {
            let found = split
                .children
                .iter()
                .position(|c| c.kind == Some(Kind::Pane(beside.pane)));
            match found {
                // A split in this direction takes one more.
                Some(i) if split.down == beside.down => {
                    let old = &mut split.children[i].weight;
                    let half = old.div_ceil(2);
                    *old = (*old - half).max(1);
                    let at = if beside.before { i } else { i + 1 };
                    split.children.insert(at, leaf(pane, half));
                }
                Some(i) => split_beside(&mut split.children[i], above + 1, pane, beside, ids)?,
                None => {
                    for child in &mut split.children {
                        split_beside(child, above + 1, pane, beside, ids)?;
                    }
                }
            }
        }
        _ => {}
    }
    Ok(())
}

/// Take `pane` out of the split `node`, or out of one inside it.
fn remove_from(node: &mut pb::Node, pane: u32) {
    let Some(Kind::Split(split)) = &mut node.kind else {
        return;
    };
    let Some(i) = split.children.iter().position(|c| holds(c, pane)) else {
        return;
    };
    if split.children[i].kind != Some(Kind::Pane(pane)) {
        remove_from(&mut split.children[i], pane);
        // What is left there may now run the same way as this split.
        let child = split.children.remove(i);
        splice(&mut split.children, i, split.down, child);
        return;
    }
    let freed = split.children.remove(i).weight;
    give(&mut split.children, i.saturating_sub(1), freed);
    if split.children.len() == 1
        && let Some(only) = split.children.pop()
    {
        node.kind = only.kind;
    }
}

/// Add `freed` to the weight of one child. Past the limit, all are scaled down
/// to keep their proportions.
fn give(children: &mut [pb::Node], to: usize, freed: u32) {
    let Some(child) = children.get_mut(to) else {
        return;
    };
    let total = child.weight + freed;
    child.weight = total;
    if total > WHOLE {
        for child in children {
            let scaled = (u64::from(child.weight) * u64::from(WHOLE) + u64::from(total / 2))
                / u64::from(total);
            child.weight = (scaled as u32).max(1);
        }
    }
}

/// Insert `child` at `at` among the children of a split running `down`. One
/// that runs the same way joins them, its own sharing its weight.
fn splice(children: &mut Vec<pb::Node>, at: usize, down: bool, child: pb::Node) {
    match child.kind {
        Some(Kind::Split(inner)) if inner.down == down => {
            let total: u64 = inner.children.iter().map(|c| u64::from(c.weight)).sum();
            let weight = u64::from(child.weight);
            let scaled = inner.children.into_iter().map(|mut c| {
                let share = (weight * u64::from(c.weight) + total / 2) / total.max(1);
                c.weight = (share as u32).clamp(1, WHOLE);
                c
            });
            children.splice(at..at, scaled);
        }
        kind => children.insert(
            at,
            pb::Node {
                kind,
                weight: child.weight,
            },
        ),
    }
}

/// What a saved layout has used so far.
#[derive(Default)]
struct Seen {
    alive: BTreeSet<u32>,
    sessions: BTreeSet<u32>,
    tabs: BTreeSet<u32>,
    splits: BTreeSet<u32>,
    panes: BTreeSet<u32>,
}

impl Seen {
    /// A saved tree made valid, if anything is left of it.
    fn tidy(&mut self, node: pb::Node, above: u32) -> Option<pb::Node> {
        let weight = node.weight.clamp(1, WHOLE);
        match node.kind? {
            Kind::Pane(p) => {
                (self.alive.contains(&p) && self.panes.insert(p)).then(|| leaf(p, weight))
            }
            Kind::Split(s) => {
                if above == MAX_DEPTH || !usable(s.split) || !self.splits.insert(s.split) {
                    return None;
                }
                let mut children = Vec::new();
                for child in s.children {
                    if let Some(child) = self.tidy(child, above + 1) {
                        let end = children.len();
                        splice(&mut children, end, s.down, child);
                    }
                }
                let kind = match children.len() {
                    0 => return None,
                    1 => children.pop()?.kind,
                    _ => Some(Kind::Split(pb::Split { children, ..s })),
                };
                Some(pb::Node { kind, weight })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, BTreeSet};

    use foo_proto::pb;
    use pb::node::Kind;
    use pb::target::To;
    use prost::Message;

    use super::*;

    /// A layout and the numbers it takes.
    struct T {
        layout: Layout,
        next: u32,
    }

    fn target(to: To) -> Option<pb::Target> {
        Some(pb::Target { to: Some(to) })
    }

    fn beside(pane: u32, down: bool, before: bool) -> To {
        To::Beside(pb::Beside { pane, down, before })
    }

    fn pane_to(pane: u32, to: To) -> pb::Place {
        pb::Place {
            what: Some(pb::place::What::Pane(pane)),
            target: target(to),
        }
    }

    fn tab_to(tab: u32, to: To) -> pb::Place {
        pb::Place {
            what: Some(pb::place::What::Tab(tab)),
            target: target(to),
        }
    }

    fn tab_at(session: u32, index: u32) -> To {
        To::TabAt(pb::TabAt { session, index })
    }

    fn weights(split: u32, weights: &[u32]) -> pb::SetWeights {
        pb::SetWeights {
            split,
            weights: weights.to_vec(),
        }
    }

    fn rename(what: pb::rename::What, name: &str) -> pb::Rename {
        pb::Rename {
            what: Some(what),
            name: name.into(),
        }
    }

    fn move_to(session: u32, index: u32) -> pb::MoveSession {
        pb::MoveSession { session, index }
    }

    /// `1:10000`, or `-100:10000[1:5000 2:5000]` with `|` for a split that puts
    /// one above the other.
    fn node(n: &pb::Node) -> String {
        match &n.kind {
            Some(Kind::Pane(p)) => format!("{p}:{}", n.weight),
            Some(Kind::Split(s)) => {
                let mark = if s.down { '|' } else { '-' };
                let children: Vec<_> = s.children.iter().map(node).collect();
                format!("{mark}{}:{}[{}]", s.split, n.weight, children.join(" "))
            }
            None => "nothing".into(),
        }
    }

    /// `session(tab=tree, tab=tree)`, in order.
    fn show(layout: &Layout) -> String {
        let sessions = layout.sessions().iter().map(|s| {
            let tabs: Vec<_> = s
                .tabs
                .iter()
                .map(|t| format!("{}={}", t.tab, node(t.root.as_ref().unwrap())))
                .collect();
            format!("{}({})", s.session, tabs.join(", "))
        });
        sessions.collect::<Vec<_>>().join(" ")
    }

    impl T {
        fn new() -> T {
            T {
                layout: Layout::default(),
                next: 100,
            }
        }

        /// Sessions of one pane each.
        fn with(panes: &[u32]) -> T {
            let mut t = T::new();
            for &p in panes {
                t.add(p, None).unwrap();
            }
            t
        }

        fn add(&mut self, pane: u32, to: Option<To>) -> Result<Vec<Change>, Bad> {
            let next = &mut self.next;
            let target = to.and_then(target);
            self.layout
                .add(pane, String::new(), target.as_ref(), &mut || {
                    *next += 1;
                    *next - 1
                })
        }

        fn place(&mut self, place: pb::Place) -> Result<Vec<Change>, Bad> {
            let next = &mut self.next;
            self.layout.place(&place, &mut || {
                *next += 1;
                *next - 1
            })
        }

        fn show(&self) -> String {
            show(&self.layout)
        }
    }

    #[test]
    fn a_split_in_the_same_direction_joins_and_halves_the_pane() {
        let mut t = T::with(&[1]);
        t.add(2, Some(beside(1, false, false))).unwrap();
        assert_eq!(t.show(), "1(1=-100:10000[1:5000 2:5000])");
        let changed = t.add(3, Some(beside(1, false, false))).unwrap();
        assert_eq!(changed, [Change::Session(1)]);
        assert_eq!(t.show(), "1(1=-100:10000[1:2500 3:2500 2:5000])");
        // An odd weight: the new pane takes the larger half.
        t.layout.set_weights(&weights(100, &[5, 1, 5])).unwrap();
        t.add(4, Some(beside(1, false, false))).unwrap();
        t.add(5, Some(beside(3, false, false))).unwrap();
        assert_eq!(t.show(), "1(1=-100:10000[1:2 4:3 3:1 5:1 2:5])");
    }

    #[test]
    fn a_split_across_nests() {
        let mut t = T::with(&[1]);
        t.add(2, Some(beside(1, false, false))).unwrap();
        t.add(3, Some(beside(2, true, false))).unwrap();
        assert_eq!(t.show(), "1(1=-100:10000[1:5000 |101:5000[2:5000 3:5000]])");
    }

    #[test]
    fn before_and_after_land_on_the_right_side() {
        let mut t = T::with(&[1]);
        t.add(2, Some(beside(1, true, true))).unwrap();
        assert_eq!(t.show(), "1(1=|100:10000[2:5000 1:5000])");
        t.add(3, Some(beside(1, true, true))).unwrap();
        t.add(4, Some(beside(1, true, false))).unwrap();
        assert_eq!(t.show(), "1(1=|100:10000[2:5000 3:2500 1:1250 4:1250])");
    }

    #[test]
    fn removing_gives_space_to_the_neighbour_and_collapses() {
        let mut t = T::with(&[1]);
        t.add(2, Some(beside(1, false, false))).unwrap();
        t.add(3, Some(beside(2, false, false))).unwrap();
        assert_eq!(t.show(), "1(1=-100:10000[1:5000 2:2500 3:2500])");
        assert_eq!(t.layout.remove(2), [Change::Session(1)]);
        assert_eq!(t.show(), "1(1=-100:10000[1:7500 3:2500])");
        t.layout.remove(1);
        assert_eq!(t.show(), "1(1=3:10000)");
        assert_eq!(t.layout.remove(9), []);
    }

    #[test]
    fn freed_space_past_the_limit_scales_the_others_down() {
        let mut t = T::with(&[1]);
        t.add(2, Some(beside(1, false, false))).unwrap();
        t.add(3, Some(beside(2, false, false))).unwrap();
        t.layout
            .set_weights(&weights(100, &[10000, 10000, 10000]))
            .unwrap();
        t.layout.remove(3);
        assert_eq!(t.show(), "1(1=-100:10000[1:5000 2:10000])");
    }

    #[test]
    fn a_collapsed_split_merges_into_a_parent_of_its_direction() {
        let mut t = T::with(&[1]);
        t.add(2, Some(beside(1, false, false))).unwrap();
        t.add(3, Some(beside(2, true, false))).unwrap();
        t.add(4, Some(beside(3, false, false))).unwrap();
        t.layout.set_weights(&weights(102, &[3000, 1000])).unwrap();
        assert_eq!(
            t.show(),
            "1(1=-100:10000[1:5000 |101:5000[2:5000 -102:5000[3:3000 4:1000]]])"
        );
        t.layout.remove(2);
        assert_eq!(t.show(), "1(1=-100:10000[1:5000 3:3750 4:1250])");
    }

    #[test]
    fn the_last_pane_takes_tab_and_session_with_it() {
        let mut t = T::with(&[1, 2]);
        t.add(3, Some(To::Session(1))).unwrap();
        assert_eq!(t.show(), "1(1=1:10000, 3=3:10000) 2(2=2:10000)");
        assert_eq!(t.layout.remove(3), [Change::Session(1)]);
        assert_eq!(t.layout.remove(1), [Change::Closed(1)]);
        assert_eq!(t.show(), "2(2=2:10000)");
        assert!(t.layout.session(1).is_none());
    }

    #[test]
    fn a_moved_pane_changes_both_sessions() {
        let mut t = T::with(&[1, 2]);
        t.add(3, Some(beside(1, false, false))).unwrap();
        let changed = t.place(pane_to(3, beside(2, true, false))).unwrap();
        assert_eq!(changed, [Change::Session(1), Change::Session(2)]);
        assert_eq!(t.show(), "1(1=1:10000) 2(2=|101:10000[2:5000 3:5000])");
        assert_eq!(t.layout.find(3), Some((2, 2)));
        assert!(!t.layout.alone(3) && t.layout.alone(1));
        // The last pane out closes its session.
        let changed = t.place(pane_to(1, To::Session(2))).unwrap();
        assert_eq!(changed, [Change::Session(2), Change::Closed(1)]);
        assert_eq!(t.show(), "2(2=|101:10000[2:5000 3:5000], 102=1:10000)");
    }

    #[test]
    fn a_pane_or_tab_goes_to_a_new_session_after_its_own() {
        let mut t = T::with(&[1, 2]);
        t.add(3, Some(beside(1, false, false))).unwrap();
        t.add(4, Some(To::Session(1))).unwrap();
        let changed = t.place(pane_to(3, To::NewSession(true))).unwrap();
        assert_eq!(
            changed,
            [Change::Session(1), Change::Session(101), Change::Order]
        );
        assert_eq!(
            t.show(),
            "1(1=1:10000, 4=4:10000) 101(101=3:10000) 2(2=2:10000)"
        );
        t.layout
            .rename(&rename(pb::rename::What::Tab(4), "logs"))
            .unwrap();
        t.place(tab_to(4, To::NewSession(true))).unwrap();
        assert_eq!(
            t.show(),
            "1(1=1:10000) 102(4=4:10000) 101(101=3:10000) 2(2=2:10000)"
        );
        assert_eq!(t.layout.session(102).unwrap().tabs[0].name, "logs");
    }

    #[test]
    fn tabs_and_sessions_are_put_in_order_and_named() {
        let mut t = T::with(&[1, 2]);
        t.add(3, Some(To::Session(1))).unwrap();
        t.place(tab_to(3, tab_at(1, 0))).unwrap();
        assert_eq!(t.show(), "1(3=3:10000, 1=1:10000) 2(2=2:10000)");
        // Past the end is the end, and where it already is changes nothing.
        t.place(tab_to(3, tab_at(1, 9))).unwrap();
        assert_eq!(t.place(tab_to(3, tab_at(1, 1))), Ok(vec![]));
        assert_eq!(t.show(), "1(1=1:10000, 3=3:10000) 2(2=2:10000)");
        let changed = t.place(tab_to(2, To::Session(1))).unwrap();
        assert_eq!(changed, [Change::Session(1), Change::Closed(2)]);

        t.add(4, None).unwrap();
        assert_eq!(
            t.layout.move_session(&move_to(4, 0)),
            Ok(vec![Change::Order])
        );
        assert_eq!(t.layout.move_session(&move_to(4, 0)), Ok(vec![]));
        assert_eq!(t.layout.sessions()[0].session, 4);
        t.layout.move_session(&move_to(4, 9)).unwrap();
        assert_eq!(t.layout.sessions()[1].session, 4);

        use pb::rename::What;
        let changed = t.layout.rename(&rename(What::Session(1), "  web\x07 "));
        assert_eq!(changed, Ok(vec![Change::Session(1)]));
        assert_eq!(
            t.layout.session(1).unwrap().name,
            text::clean("  web\x07 ", 256)
        );
        t.layout.rename(&rename(What::Session(1), "")).unwrap();
        assert_eq!(t.layout.session(1).unwrap().name, "");
        // A name given with a pane goes to what is made for it.
        let mut ids = || unreachable!();
        t.layout.add(5, "build".into(), None, &mut ids).unwrap();
        assert_eq!(t.layout.session(5).unwrap().name, "build");
        let to = target(To::Session(5));
        t.layout
            .add(6, "test".into(), to.as_ref(), &mut ids)
            .unwrap();
        assert_eq!(t.layout.session(5).unwrap().tabs[1].name, "test");
    }

    #[test]
    fn moving_the_only_pane_of_a_session_to_a_new_one_is_invalid() {
        let mut t = T::with(&[1]);
        assert_eq!(t.place(pane_to(1, To::NewSession(true))), Err(Bad::Invalid));
        assert_eq!(t.place(tab_to(1, To::NewSession(true))), Err(Bad::Invalid));
        assert_eq!(t.place(pane_to(1, To::Session(1))), Err(Bad::Invalid));
        assert_eq!(t.show(), "1(1=1:10000)");
    }

    #[test]
    fn splits_nest_32_deep_and_no_deeper() {
        let mut t = T::with(&[1]);
        for p in 2..=33 {
            t.add(p, Some(beside(p - 1, p % 2 == 0, false))).unwrap();
        }
        let before = t.layout.encode();
        let next = t.next;
        assert_eq!(t.add(34, Some(beside(33, true, false))), Err(Bad::Invalid));
        assert_eq!(t.layout.encode(), before);
        assert_eq!(t.next, next, "a number was taken");
        // The deepest still decodes, inside a reply.
        let reply = pb::ServerMessage {
            id: 1,
            body: Some(pb::server_message::Body::ListReply(pb::ListReply {
                sessions: t.layout.sessions().to_vec(),
                ..Default::default()
            })),
        };
        assert!(pb::ServerMessage::decode(&reply.encode_to_vec()[..]).is_ok());
        assert_eq!(
            show(&Layout::restore(&before, &(1..=33).collect::<Vec<_>>(), 0)),
            t.show()
        );
    }

    #[test]
    fn a_failed_request_changes_nothing() {
        use pb::rename::What;
        let mut t = T::with(&[1, 2]);
        t.add(3, Some(beside(1, false, false))).unwrap();
        let before = t.layout.encode();
        let none = Some(pb::Target { to: None });
        let mut ids = || 500;

        assert_eq!(t.add(1, None), Err(Bad::Invalid));
        assert_eq!(t.add(9, Some(To::Session(9))), Err(Bad::NoSuch));
        assert_eq!(t.add(9, Some(beside(9, false, false))), Err(Bad::NoSuch));
        assert_eq!(t.add(9, Some(tab_at(1, 0))), Err(Bad::Invalid));
        assert_eq!(
            t.layout.add(9, String::new(), none.as_ref(), &mut ids),
            Err(Bad::Invalid)
        );

        let places = [
            (pane_to(9, To::NewSession(true)), Bad::NoSuch),
            (pane_to(3, beside(3, false, false)), Bad::Invalid),
            (pane_to(3, beside(9, false, false)), Bad::NoSuch),
            (pane_to(3, To::Session(9)), Bad::NoSuch),
            (pane_to(3, tab_at(1, 0)), Bad::Invalid),
            (tab_to(9, To::NewSession(true)), Bad::NoSuch),
            (tab_to(1, beside(2, false, false)), Bad::Invalid),
            (tab_to(1, To::Session(9)), Bad::NoSuch),
            (tab_to(1, tab_at(9, 0)), Bad::NoSuch),
            (
                pb::Place {
                    what: None,
                    target: None,
                },
                Bad::Invalid,
            ),
            (
                pb::Place {
                    what: Some(pb::place::What::Pane(3)),
                    target: none,
                },
                Bad::Invalid,
            ),
        ];
        for (place, bad) in places {
            assert_eq!(t.place(place), Err(bad), "{place:?}");
        }

        for (w, bad) in [
            (weights(9, &[1, 1]), Bad::NoSuch),
            (weights(100, &[1]), Bad::Invalid),
            (weights(100, &[1, 1, 1]), Bad::Invalid),
            (weights(100, &[0, 1]), Bad::Invalid),
            (weights(100, &[1, 10001]), Bad::Invalid),
        ] {
            assert_eq!(t.layout.set_weights(&w), Err(bad), "{w:?}");
        }
        for (r, bad) in [
            (rename(What::Session(9), "x"), Bad::NoSuch),
            (rename(What::Tab(9), "x"), Bad::NoSuch),
        ] {
            assert_eq!(t.layout.rename(&r), Err(bad), "{r:?}");
        }
        let nothing = pb::Rename {
            what: None,
            name: "x".into(),
        };
        assert_eq!(t.layout.rename(&nothing), Err(Bad::Invalid));
        assert_eq!(t.layout.move_session(&move_to(9, 0)), Err(Bad::NoSuch));

        assert_eq!(t.layout.encode(), before);
    }

    #[test]
    fn restore_drops_the_dead_and_adds_the_missing() {
        let mut t = T::with(&[1, 2]);
        t.add(3, Some(beside(1, false, false))).unwrap();
        t.add(4, Some(To::Session(1))).unwrap();
        t.layout
            .rename(&rename(pb::rename::What::Session(1), "web"))
            .unwrap();
        let saved = t.layout.encode();
        assert_eq!(show(&Layout::restore(&saved, &[1, 2, 3, 4], 0)), t.show());

        let restored = Layout::restore(&saved, &[3, 4, 7], 0);
        assert_eq!(show(&restored), "1(1=3:10000, 4=4:10000) 7(7=7:10000)");
        assert_eq!(restored.session(1).unwrap().name, "web");
        assert_eq!(restored.highest(), 7);

        // A missing pane whose number a session has taken gets another.
        t.place(pane_to(1, beside(2, false, false))).unwrap();
        let mut saved = pb::ListReply::decode(&t.layout.encode()[..]).unwrap();
        saved.sessions.truncate(1);
        let restored = Layout::restore(&saved.encode_to_vec(), &[1, 3, 4], 0);
        assert_eq!(show(&restored), "1(1=3:10000, 4=4:10000) 5(5=1:10000)");
    }

    /// Every pane once, splits of 2 or more that do not repeat their parent's
    /// direction, weights in range, no empty tab or session, no number twice.
    fn check(layout: &Layout, panes: &BTreeSet<u32>) {
        fn walk(n: &pb::Node, parent: Option<bool>, depth: u32, seen: &mut Seen) {
            assert!((1..=10000).contains(&n.weight), "weight {}", n.weight);
            match n.kind.as_ref().unwrap() {
                Kind::Pane(p) => assert!(seen.panes.insert(*p), "pane {p} twice"),
                Kind::Split(s) => {
                    assert!(seen.splits.insert(s.split), "split {} twice", s.split);
                    assert!(s.children.len() >= 2 && depth < 32);
                    assert_ne!(parent, Some(s.down), "same direction nests");
                    for child in &s.children {
                        walk(child, Some(s.down), depth + 1, seen);
                    }
                }
            }
        }
        #[derive(Default)]
        struct Seen {
            sessions: BTreeSet<u32>,
            tabs: BTreeSet<u32>,
            splits: BTreeSet<u32>,
            panes: BTreeSet<u32>,
        }
        let mut seen = Seen::default();
        for s in layout.sessions() {
            assert!(seen.sessions.insert(s.session) && !s.tabs.is_empty());
            for t in &s.tabs {
                assert!(seen.tabs.insert(t.tab), "tab {} twice", t.tab);
                walk(t.root.as_ref().unwrap(), None, 0, &mut seen);
            }
        }
        assert_eq!(&seen.panes, panes);
    }

    #[test]
    fn restore_survives_garbage() {
        let mut random = Random(7);
        let panes = [1, 2, 3];
        let all = BTreeSet::from(panes);
        for len in 0..2000 {
            let bytes: Vec<u8> = (0..len % 200).map(|_| random.next(256) as u8).collect();
            check(&Layout::restore(&bytes, &panes, 0), &all);
        }
        let mut t = T::with(&[1]);
        t.add(2, Some(beside(1, false, false))).unwrap();
        t.add(3, Some(beside(2, true, false))).unwrap();
        let saved = t.layout.encode();
        for cut in 0..saved.len() {
            check(&Layout::restore(&saved[..cut], &panes, 0), &all);
        }
        for at in 0..saved.len() {
            for _ in 0..20 {
                let mut bytes = saved.clone();
                bytes[at] = random.next(256) as u8;
                check(&Layout::restore(&bytes, &panes, 0), &all);
            }
        }

        let leaf = |p, weight| pb::Node {
            kind: Some(Kind::Pane(p)),
            weight,
        };
        let split = |split, down, weight, children| pb::Node {
            kind: Some(Kind::Split(pb::Split {
                split,
                down,
                children,
            })),
            weight,
        };
        let session = |session, tab, root| pb::Session {
            session,
            name: String::new(),
            tabs: vec![pb::Tab {
                tab,
                name: String::new(),
                root: Some(root),
            }],
        };
        let restored = |sessions| {
            let saved = pb::ListReply {
                sessions,
                ..Default::default()
            };
            let layout = Layout::restore(&saved.encode_to_vec(), &panes, 0);
            check(&layout, &all);
            show(&layout)
        };
        // A pane twice, weights out of range, splits of one and of none.
        assert_eq!(
            restored(vec![session(
                1,
                1,
                split(
                    9,
                    false,
                    0,
                    vec![
                        leaf(1, 0),
                        leaf(1, 5),
                        split(10, true, 99999, vec![leaf(2, 5)]),
                        split(11, true, 5, vec![]),
                    ]
                )
            )]),
            "1(1=-9:1[1:1 2:10000]) 3(3=3:10000)"
        );
        // A split in one of its own direction.
        let inner = split(10, false, 6000, vec![leaf(2, 1), leaf(3, 2)]);
        assert_eq!(
            restored(vec![session(
                1,
                1,
                split(9, false, 1, vec![leaf(1, 4000), inner])
            )]),
            "1(1=-9:1[1:4000 2:2000 3:4000])"
        );
        // Numbers used twice, or not at all.
        restored(vec![
            session(1, 1, split(9, false, 1, vec![leaf(1, 1), leaf(2, 1)])),
            session(1, 5, leaf(3, 1)),
        ]);
        restored(vec![
            session(1, 1, leaf(1, 1)),
            session(2, 1, leaf(2, 1)),
            session(0, 0, leaf(3, 1)),
        ]);
        restored(vec![
            session(1, 1, split(9, false, 1, vec![leaf(1, 1), leaf(2, 1)])),
            session(2, 2, split(9, false, 1, vec![leaf(3, 1), leaf(4, 1)])),
        ]);
        // Numbers so high that none would be left to give.
        let max = u32::MAX;
        for sessions in [
            vec![session(1, max, leaf(3, 1)), session(2, 2, leaf(4, 1))],
            vec![session(max, 1, leaf(3, 1)), session(2, max - 1, leaf(4, 1))],
            vec![session(
                1,
                1,
                split(max, false, 1, vec![leaf(3, 1), leaf(4, 1)]),
            )],
        ] {
            let saved = pb::ListReply {
                sessions,
                ..Default::default()
            };
            let live = [1, 2, 3, 4];
            let layout = Layout::restore(&saved.encode_to_vec(), &live, 0);
            check(&layout, &BTreeSet::from(live));
            assert!(layout.highest() <= (1 << 31) + 4, "{}", show(&layout));
        }
        // Too deep.
        let mut deep = leaf(1, 1);
        for n in 0..40 {
            deep = split(
                100 + n,
                n % 2 == 0,
                1,
                vec![deep, leaf(if n == 0 { 2 } else { 50 + n }, 1)],
            );
        }
        restored(vec![session(1, 1, deep)]);
    }

    /// xorshift: the same run every time.
    struct Random(u64);

    impl Random {
        fn next(&mut self, below: u32) -> u32 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            (self.0 % u64::from(below)) as u32
        }
    }

    /// What a client holds after hearing of `changes`: a session it has not
    /// seen goes at the end unless an order follows.
    fn hear(client: &mut Vec<pb::Session>, layout: &Layout, changes: &[Change]) {
        for change in changes {
            match *change {
                Change::Session(id) => {
                    let new = layout.session(id).unwrap().clone();
                    match client.iter_mut().find(|s| s.session == id) {
                        Some(old) => *old = new,
                        None => client.push(new),
                    }
                }
                Change::Closed(id) => client.retain(|s| s.session != id),
                Change::Order => {
                    let places: BTreeMap<_, _> = layout
                        .sessions()
                        .iter()
                        .enumerate()
                        .map(|(i, s)| (s.session, i))
                        .collect();
                    client.sort_by_key(|s| places[&s.session]);
                }
            }
        }
    }

    /// Each split and how many children it has.
    fn live_splits(n: &pb::Node, into: &mut Vec<(u32, usize)>) {
        if let Some(Kind::Split(s)) = &n.kind {
            into.push((s.split, s.children.len()));
            for child in &s.children {
                live_splits(child, into);
            }
        }
    }

    #[test]
    fn random_requests_keep_it_valid() {
        use pb::rename::What;
        let mut random = Random(0x9e3779b97f4a7c15);
        let mut t = T::new();
        let mut panes = BTreeSet::new();
        let mut client = Vec::new();
        let (mut done, mut weighed) = (0, 0);
        for _ in 0..20_000 {
            let some = |random: &mut Random, from: Vec<u32>| match from.len() as u32 {
                0 => 0,
                // Now and then one that is not there.
                n => from
                    .get(random.next(n + 1) as usize)
                    .copied()
                    .unwrap_or(999_999),
            };
            let pane = some(&mut random, panes.iter().copied().collect());
            let other = some(&mut random, panes.iter().copied().collect());
            let sessions = t.layout.sessions();
            let session = some(&mut random, sessions.iter().map(|s| s.session).collect());
            let tabs = sessions.iter().flat_map(|s| &s.tabs);
            let tab = some(&mut random, tabs.map(|t| t.tab).collect());
            let mut splits = Vec::new();
            for tab in sessions.iter().flat_map(|s| &s.tabs) {
                live_splits(tab.root.as_ref().unwrap(), &mut splits);
            }
            let to = match random.next(7) {
                0 => None,
                1 => Some(To::Session(session)),
                2 => Some(To::NewSession(true)),
                3 => Some(tab_at(session, random.next(4))),
                _ => Some(beside(other, random.next(2) == 0, random.next(2) == 0)),
            };
            let before = t.layout.encode();
            let result = match random.next(10) {
                0..=2 if panes.len() < 60 => {
                    let new = t.next;
                    t.next += 1;
                    let result = t.add(new, to);
                    if result.is_ok() {
                        panes.insert(new);
                    }
                    result
                }
                0..=3 => {
                    panes.remove(&pane);
                    Ok(t.layout.remove(pane))
                }
                4 | 5 => t.place(pb::Place {
                    what: Some(pb::place::What::Pane(pane)),
                    target: to.and_then(target),
                }),
                6 => t.place(pb::Place {
                    what: Some(pb::place::What::Tab(tab)),
                    target: to.and_then(target),
                }),
                7 => {
                    let (split, children) = match splits.len() as u32 {
                        0 => (999_999, 2),
                        n => splits[random.next(n) as usize],
                    };
                    // Now and then one too many.
                    let count = children + usize::from(random.next(8) == 0);
                    let w: Vec<_> = (0..count).map(|_| 1 + random.next(10000)).collect();
                    let result = t.layout.set_weights(&weights(split, &w));
                    weighed += u32::from(result.is_ok());
                    result
                }
                8 => {
                    let what = match random.next(2) {
                        0 => What::Session(session),
                        _ => What::Tab(tab),
                    };
                    t.layout.rename(&rename(what, "name"))
                }
                _ => t.layout.move_session(&move_to(session, random.next(6))),
            };
            match result {
                Ok(changes) => {
                    done += 1;
                    hear(&mut client, &t.layout, &changes);
                }
                Err(_) => assert_eq!(t.layout.encode(), before),
            }
            check(&t.layout, &panes);
            assert_eq!(client, t.layout.sessions());
        }
        assert!(done > 10_000, "{done}");
        assert!(weighed > 1_000, "{weighed}");
        let all: Vec<_> = panes.iter().copied().collect();
        let restored = Layout::restore(&t.layout.encode(), &all, 0);
        assert_eq!(restored.sessions(), t.layout.sessions());
    }
}
