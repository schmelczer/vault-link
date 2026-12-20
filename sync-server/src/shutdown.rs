use tokio::sync::watch;

#[derive(Debug)]
pub struct ShutdownCoordinator {
    signal: watch::Sender<bool>,
}

impl ShutdownCoordinator {
    pub fn new() -> Self {
        Self {
            signal: watch::Sender::new(false),
        }
    }

    pub fn subscribe(&self) -> watch::Receiver<bool> {
        self.signal.subscribe()
    }

    pub fn begin(&self) {
        self.signal.send_replace(true);
    }

    pub async fn drain(&self) {
        self.begin();
        self.signal.closed().await;
    }
}

#[cfg(test)]
mod tests {
    use super::ShutdownCoordinator;
    use futures_util::FutureExt as _;

    #[tokio::test]
    async fn drain_waits_for_registered_work() {
        let shutdown = ShutdownCoordinator::new();
        let guard = shutdown.subscribe();
        let mut draining = std::pin::pin!(shutdown.drain());

        assert!(draining.as_mut().now_or_never().is_none());
        assert!(*guard.borrow());

        drop(guard);
        draining.await;
    }

    #[test]
    fn late_subscribers_see_shutdown_even_if_no_receiver_was_listening() {
        let shutdown = ShutdownCoordinator::new();
        shutdown.begin();

        assert!(*shutdown.subscribe().borrow());
    }
}
