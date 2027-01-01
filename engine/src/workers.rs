#[cfg(test)]
use std::time::Duration;
// Shared admission for the marked native contract fixture.
use super::*;
use std::{
    sync::{
        Arc, Mutex,
        mpsc::{self, SyncSender},
    },
    thread,
};
pub(crate) type Job = Box<dyn FnOnce(&mut Connection) + Send>;

pub(crate) fn pool(
    connections: Vec<Connection>,
    capacity: usize,
) -> (SyncSender<Job>, Vec<thread::JoinHandle<()>>) {
    let (tx, rx) = mpsc::sync_channel::<Job>(capacity);
    let rx = Arc::new(Mutex::new(rx));
    let handles = connections
        .into_iter()
        .map(|mut db| {
            let jobs = rx.clone();
            thread::spawn(move || {
                loop {
                    let next = jobs.lock().unwrap().recv();
                    match next {
                        Ok(job) => job(&mut db),
                        Err(_) => break,
                    }
                }
            })
        })
        .collect();
    (tx, handles)
}

#[test]
fn readers_progress_and_queued_writes_revalidate() -> Result<()> {
    let root = tempfile::tempdir()?;
    let db = Connection::open(root.path().join("books.sqlite"))?;
    db.execute_batch(
        "CREATE TABLE state(version INTEGER, revoked INTEGER, expires INTEGER);
 INSERT INTO state VALUES(1,0,100); CREATE TABLE receipts(id INTEGER PRIMARY KEY)",
    )?;
    let mut connections = Vec::new();
    for _ in 0..4 {
        let reader = read_db(root.path())?;
        reader.busy_timeout(Duration::from_millis(250))?;
        connections.push(reader);
    }
    let (reads, mut handles) = pool(connections, 4);
    let (writes, writer) = pool(vec![db], 128);
    handles.extend(writer);
    let (started, wait) = mpsc::channel();
    let (release, gate) = mpsc::channel();
    let limit = Duration::from_secs(5);
    writes
        .try_send(Box::new(move |db| {
            let tx = db
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .unwrap();
            tx.execute_batch("UPDATE state SET revoked=1").unwrap();
            started.send(()).unwrap();
            gate.recv_timeout(limit).unwrap();
            tx.commit().unwrap();
        }))
        .unwrap();
    wait.recv_timeout(limit)?;
    let (ret, values) = mpsc::channel();
    let mut blocked = Vec::new();
    let mut gates = Vec::new();
    for _ in 0..4 {
        let (open, hold) = mpsc::channel();
        gates.push(open);
        let tx = ret.clone();
        reads
            .try_send(Box::new(move |db| {
                tx.send(
                    db.query_row("SELECT revoked FROM state", [], |r| r.get::<_, i64>(0))
                        .unwrap(),
                )
                .unwrap();
                hold.recv_timeout(limit).unwrap();
            }))
            .unwrap();
    }
    for _ in 0..4 {
        blocked.push(values.recv_timeout(limit)?)
    }
    assert_eq!(blocked, [0; 4]);
    for gate in gates {
        gate.send(())?
    }
    let (reply, out) = mpsc::channel();
    for id in 0..128 {
        let tx = reply.clone();
        writes.try_send(Box::new(move|db|{
       let t=db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).unwrap();
       let applied=t.execute("INSERT INTO receipts SELECT ?1 FROM state WHERE revoked=0 AND expires>?2 AND version=?3 ON CONFLICT(id) DO NOTHING",[id,42,1]).unwrap();
       t.commit().unwrap();
       tx.send(applied).unwrap();
    })).unwrap();
    }
    assert!(matches!(
        writes.try_send(Box::new(|_| panic!())),
        Err(mpsc::TrySendError::Full(_))
    ));
    release.send(())?;
    for _ in 0..128 {
        assert_eq!(out.recv_timeout(limit)?, 0)
    }
    drop(writes);
    drop(reads);
    for handle in handles {
        handle.join().unwrap()
    }
    Ok(())
}

// Caller must authenticate every submission before admission. Never share an
// HTTP signature: every waiter must bind the outcome to its own request nonce.
use std::{collections::HashMap, time::Instant};
#[derive(Hash, PartialEq, Eq, Clone)]
pub(crate) struct Scope {
    pub(crate) company: String,
    pub(crate) device: String,
    pub(crate) request: String,
}
// Receivers own their lifetime. The queue owns the operation.
#[derive(Debug)]
pub(crate) struct Ticket {
    rx: tokio::sync::mpsc::UnboundedReceiver<u16>,
    _live: Arc<()>,
}
impl Ticket {
    #[cfg(feature = "native-contract")]
    pub(crate) async fn wait(mut self) -> Option<u16> {
        self.rx.recv().await
    }
    #[cfg(test)]
    pub(crate) fn recv(mut self) -> std::result::Result<u16, mpsc::RecvError> {
        self.rx.blocking_recv().ok_or(mpsc::RecvError)
    }
}
struct Waiter {
    deadline: Instant,
    live: std::sync::Weak<()>,
    tx: tokio::sync::mpsc::UnboundedSender<u16>,
}
impl Waiter {
    fn retain(&self, now: Instant) -> bool {
        if self.live.strong_count() == 0 {
            return false;
        }
        if self.deadline <= now {
            let _ = self.tx.send(408);
            return false;
        }
        true
    }
}
struct Flight {
    started: bool,
    fingerprint: [u8; 32],
    waiters: Vec<Waiter>,
}
#[derive(Default, Clone)]
pub(crate) struct Admission(Arc<Mutex<HashMap<Scope, Flight>>>);
impl Admission {
    pub(crate) fn submit(
        &self,
        queue: &SyncSender<Job>,
        scope: Scope,
        fingerprint: [u8; 32],
        deadline: Instant,
        work: impl FnOnce(&mut Connection) -> u16 + Send + 'static,
    ) -> std::result::Result<Ticket, u16> {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let ticket = Ticket {
            rx,
            _live: Arc::new(()),
        };
        let waiter = Waiter {
            deadline,
            live: Arc::downgrade(&ticket._live),
            tx,
        };
        let mut flights = self.0.lock().unwrap();
        if Instant::now() >= deadline {
            return Err(408);
        }
        if let Some(f) = flights.get_mut(&scope) {
            if f.fingerprint != fingerprint {
                return Err(409);
            }
            let now = Instant::now();
            f.waiters.retain(|w| {
                if f.started {
                    w.live.strong_count() > 0
                } else {
                    w.retain(now)
                }
            });
            if f.waiters.len() >= 16 {
                return Err(503);
            }
            f.waiters.push(waiter);
            return Ok(ticket);
        }
        let key = scope.clone();
        flights.insert(
            scope,
            Flight {
                started: false,
                fingerprint,
                waiters: vec![waiter],
            },
        );
        let pending = self.clone();
        let run = key.clone();
        let job: Job = Box::new(move |db| {
            // Serialize the start decision with joins. Keep the slot during
            // execution so late retries cannot enqueue a second mutation.
            {
                let mut map = pending.0.lock().unwrap();
                let group = map.get_mut(&run).unwrap();
                let now = Instant::now();
                group.waiters.retain(|w| w.retain(now));
                group.started = true;
                if group.waiters.is_empty() {
                    map.remove(&run);
                    return;
                }
            }
            // No caller owns cancellation after this point. A late result
            // never becomes a false pre-start timeout. Reconcile via receipt.
            let status = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| work(db)));
            let flight = pending.0.lock().unwrap().remove(&run).unwrap();
            let code = status.as_ref().copied().unwrap_or(500);
            for waiter in flight.waiters {
                let _ = waiter.tx.send(code);
            }
            if let Err(panic) = status {
                std::panic::resume_unwind(panic)
            }
        });
        if queue.try_send(job).is_err() {
            flights.remove(&key);
            return Err(503);
        }
        Ok(ticket)
    }
}
#[test]
fn bounded_coalescing_before_admission() -> Result<()> {
    let admission = Admission::default();
    let (tx, rx) = mpsc::sync_channel::<Job>(1);
    let scope = |device: &str| Scope {
        company: "firm".into(),
        device: device.into(),
        request: "same".into(),
    };
    let late = Instant::now() + Duration::from_secs(5);
    let mut db = Connection::open_in_memory()?;
    db.execute_batch("CREATE TABLE effect(id INTEGER PRIMARY KEY)")?;
    let first = admission
        .submit(&tx, scope("A"), [1; 32], late, |db| {
            db.execute("INSERT INTO effect VALUES(1)", []).unwrap();
            200
        })
        .unwrap();
    let dupe = || admission.submit(&tx, scope("A"), [1; 32], late, |_| panic!());
    let followers: Vec<_> = (0..15).map(|_| dupe().unwrap()).collect();
    assert_eq!(dupe().unwrap_err(), 503);
    assert_eq!(
        admission
            .submit(&tx, scope("A"), [2; 32], late, |_| panic!())
            .unwrap_err(),
        409
    );
    assert_eq!(
        admission
            .submit(&tx, scope("B"), [1; 32], late, |_| panic!())
            .unwrap_err(),
        503
    );
    assert_eq!(
        admission
            .submit(&tx, scope("A"), [1; 32], Instant::now(), |_| panic!())
            .unwrap_err(),
        408
    );
    let mut followers = followers;
    drop(followers.pop());
    rx.recv()?(&mut db);
    assert_eq!(first.recv()?, 200);
    for f in followers {
        assert_eq!(f.recv()?, 200);
    }
    assert!(rx.try_recv().is_err());
    assert!(admission.0.lock().unwrap().is_empty());
    let expiry = Instant::now() + Duration::from_millis(20);
    let stale = admission
        .submit(&tx, scope("B"), [1; 32], expiry, |_| panic!())
        .unwrap();
    thread::sleep(Duration::from_millis(25));
    rx.recv()?(&mut db);
    assert_eq!(stale.recv()?, 408);
    Ok(())
}

#[test]
fn surviving_waiters_control_start_but_never_cancel_commit() -> Result<()> {
    let a = Admission::default();
    let (tx, rx) = mpsc::sync_channel::<Job>(1);
    let key = Scope {
        company: "c".into(),
        device: "d".into(),
        request: "r".into(),
    };
    let late = Instant::now() + Duration::from_secs(30);
    let mut db = Connection::open_in_memory()?;
    db.execute_batch("CREATE TABLE applied(id INTEGER PRIMARY KEY)")?;
    for i in 1..=2 {
        let leader = a
            .submit(&tx, key.clone(), [1; 32], late, move |db| {
                db.execute("INSERT INTO applied VALUES(?)", [i]).unwrap();
                201
            })
            .unwrap();
        let retry = a
            .submit(&tx, key.clone(), [1; 32], late, |_| panic!())
            .unwrap();
        // Expire deterministically without relying on scheduler timing.
        a.0.lock().unwrap().get_mut(&key).unwrap().waiters[0].deadline = Instant::now();
        if i == 1 {
            drop(leader);
            rx.recv()?(&mut db)
        } else {
            rx.recv()?(&mut db);
            assert_eq!(leader.recv()?, 408)
        }
        assert_eq!(retry.recv()?, 201);
    }
    let first = a
        .submit(&tx, key.clone(), [2; 32], late, |_| panic!("all gone"))
        .unwrap();
    let long = a
        .submit(&tx, key.clone(), [2; 32], late, |_| panic!())
        .unwrap();
    drop(long);
    a.0.lock().unwrap().get_mut(&key).unwrap().waiters[0].deadline = Instant::now();
    rx.recv()?(&mut db);
    assert_eq!(first.recv()?, 408);
    let (begin, started) = mpsc::channel();
    let (go, gate) = mpsc::channel();
    let leader = a
        .submit(&tx, key.clone(), [3; 32], late, move |db| {
            let t = db
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .unwrap();
            begin.send(()).unwrap();
            gate.recv_timeout(Duration::from_secs(5)).unwrap();
            t.execute("INSERT INTO applied VALUES(3)", []).unwrap();
            t.commit().unwrap();
            200
        })
        .unwrap();
    let job = rx.recv()?;
    let actor = thread::spawn(move || {
        job(&mut db);
        db
    });
    started.recv_timeout(Duration::from_secs(5))?;
    a.0.lock().unwrap().get_mut(&key).unwrap().waiters[0].deadline = Instant::now();
    let follower = a.submit(&tx, key, [3; 32], late, |_| panic!()).unwrap();
    drop(follower);
    go.send(())?;
    assert_eq!(leader.recv()?, 200);
    let db = actor.join().unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM applied", [], |r| r.get::<_, i64>(0))?,
        3
    );
    assert!(a.0.lock().unwrap().is_empty());
    assert!(rx.try_recv().is_err());
    Ok(())
}

#[test]
fn full_writer_backlog_still_accepts_duplicate_waiters() -> Result<()> {
    let a = Admission::default();
    let (tx, rx) = mpsc::sync_channel::<Job>(128);
    let deadline = Instant::now() + Duration::from_secs(60);
    let key = |i: usize| Scope {
        company: "c".into(),
        device: "d".into(),
        request: i.to_string(),
    };
    let mut tickets = Vec::new();
    for i in 0..128 {
        tickets.push(a.submit(&tx, key(i), [1; 32], deadline, |_| 200).unwrap());
    }
    assert_eq!(
        a.submit(&tx, key(128), [1; 32], deadline, |_| 200)
            .unwrap_err(),
        503
    );
    for _ in 1..16 {
        tickets.push(
            a.submit(&tx, key(0), [1; 32], deadline, |_| {
                panic!("second execution")
            })
            .unwrap(),
        );
    }
    assert_eq!(
        a.submit(&tx, key(0), [1; 32], deadline, |_| 200)
            .unwrap_err(),
        503
    );
    let mut db = Connection::open_in_memory()?;
    for _ in 0..128 {
        rx.try_recv()?(&mut db)
    }
    assert!(rx.try_recv().is_err());
    for ticket in tickets {
        assert_eq!(ticket.recv()?, 200)
    }
    Ok(())
}
