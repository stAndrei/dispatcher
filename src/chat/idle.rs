//! A working turn may span hours. Silence is timed only while the CLI is
//! expected to make progress. A human question can remain open indefinitely.
use tokio::{
    sync::watch,
    time::{Duration, Instant, sleep_until},
};

const LIMIT: Duration = Duration::from_secs(30 * 60);

#[derive(Clone)]
pub(super) struct Clock(watch::Sender<Option<Instant>>);

impl Clock {
    pub fn new() -> Self {
        Self(watch::channel(Some(Instant::now())).0)
    }

    pub fn update(&self, waiting: bool) {
        self.0.send_replace((!waiting).then(Instant::now));
    }

    // Tool output may continue to arrive while a different tool is waiting
    // for permission. Only a change in the actual question can resume the clock.
    pub fn pulse(&self) {
        self.0.send_if_modified(|time| {
            if time.is_none() {
                return false;
            }
            *time = Some(Instant::now());
            true
        });
    }

    pub async fn expired(&self) {
        let mut updates = self.0.subscribe();
        loop {
            let start = *updates.borrow_and_update();
            if let Some(at) = start {
                // Don't recreate the timer on every streamed token.
                sleep_until(at + LIMIT).await;
                if !updates.has_changed().unwrap_or_default() {
                    return;
                }
            } else if updates.changed().await.is_err() {
                return;
            }
        }
    }
}

#[tokio::test(start_paused = true)]
async fn active_work_and_user_wait_do_not_expire_but_silence_does() {
    use tokio::time::advance;
    let clock = Clock::new();
    let timer = {
        let clock = clock.clone();
        tokio::spawn(async move {
            clock.expired().await;
            Instant::now()
        })
    };
    tokio::task::yield_now().await;
    for _ in 0..40 {
        advance(Duration::from_secs(29 * 60)).await;
        assert!(!timer.is_finished());
        clock.pulse();
    }
    clock.update(true);
    for _ in 0..3 {
        advance(Duration::from_secs(2 * 60 * 60)).await;
        clock.pulse();
        assert!(!timer.is_finished());
    }
    let answered = Instant::now();
    clock.update(false);
    advance(LIMIT - Duration::from_secs(1)).await;
    assert!(!timer.is_finished());
    assert_eq!(timer.await.unwrap() - answered, LIMIT);
}
