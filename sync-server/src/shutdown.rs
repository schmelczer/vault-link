use std::sync::{Mutex, MutexGuard, PoisonError};

use tokio::sync::{mpsc, watch};

#[derive(Debug)]
pub struct ShutdownCoordinator {
    signal: watch::Sender<bool>,
    active_tasks: Mutex<Option<mpsc::Sender<()>>>,
    drain_rx: tokio::sync::Mutex<Option<mpsc::Receiver<()>>>,
}

impl ShutdownCoordinator {
    pub fn new() -> Self {
        let (signal, _) = watch::channel(false);
        let (drain_tx, drain_rx) = mpsc::channel(1);
        Self {
            signal,
            active_tasks: Mutex::new(Some(drain_tx)),
            drain_rx: tokio::sync::Mutex::new(Some(drain_rx)),
        }
    }

    fn lock_active_tasks(&self) -> MutexGuard<'_, Option<mpsc::Sender<()>>> {
        self.active_tasks
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    pub fn subscribe(&self) -> watch::Receiver<bool> {
        self.signal.subscribe()
    }

    pub fn track_task(&self) -> Option<mpsc::Sender<()>> {
        self.lock_active_tasks().clone()
    }

    pub fn begin(&self) {
        // An upgraded connection may still be waiting to subscribe.
        self.signal.send_replace(true);
    }

    pub async fn drain(&self) {
        self.begin();
        self.lock_active_tasks().take();
        let rx = self.drain_rx.lock().await.take();
        if let Some(mut rx) = rx {
            let _ = rx.recv().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::ShutdownCoordinator;

    #[test]
    fn late_subscribers_see_shutdown_even_if_no_receiver_was_listening() {
        let shutdown = ShutdownCoordinator::new();
        shutdown.begin();
        assert!(*shutdown.subscribe().borrow());
    }
}
