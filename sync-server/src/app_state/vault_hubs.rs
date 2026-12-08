use std::{
    collections::HashMap,
    sync::{Arc, Mutex, MutexGuard, PoisonError, Weak},
};

use tokio::sync::watch;
use uuid::Uuid;

use crate::{
    protocol::websocket::{ClientCursors, CursorPositionFromServer, DocumentWithCursors},
    vault::ids::{DeviceId, UserId, VaultId, VaultUpdateId},
};

#[derive(Debug, Clone)]
pub struct CursorBroadcast {
    pub origin_session: Option<Uuid>,
    pub positions: Arc<CursorPositionFromServer>,
}

#[derive(Debug)]
pub struct VaultSubscriptions {
    pub updates: watch::Receiver<VaultUpdateId>,
    pub cursors: watch::Receiver<CursorBroadcast>,
    pub initial_cursors: Arc<CursorPositionFromServer>,
}

#[derive(Debug)]
struct DevicePresence {
    session: Uuid,
    cursors: Option<Arc<ClientCursors>>,
}

#[derive(Debug, Default)]
struct VaultState {
    active_connections: usize,
    devices: HashMap<DeviceId, DevicePresence>,
}

impl VaultState {
    fn snapshot(&self) -> Arc<CursorPositionFromServer> {
        Arc::new(CursorPositionFromServer {
            clients: self
                .devices
                .values()
                .filter_map(|presence| presence.cursors.clone())
                .collect(),
        })
    }
}

/// Live in-memory coordination for one vault's active WebSocket connections.
#[derive(Debug)]
struct VaultHub {
    updates: watch::Sender<VaultUpdateId>,
    cursors: watch::Sender<CursorBroadcast>,
    state: Mutex<VaultState>,
}

impl VaultHub {
    fn new() -> Self {
        let (updates, _) = watch::channel(0);
        let (cursors, _) = watch::channel(CursorBroadcast {
            origin_session: None,
            positions: Arc::default(),
        });
        Self {
            updates,
            cursors,
            state: Mutex::default(),
        }
    }

    fn lock_state(&self) -> MutexGuard<'_, VaultState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn publish_cursors(
        &self,
        origin_session: Option<Uuid>,
        positions: Arc<CursorPositionFromServer>,
    ) {
        self.cursors.send_replace(CursorBroadcast {
            origin_session,
            positions,
        });
    }
}

/// RAII handle for one admitted, not-yet-authenticated WebSocket connection.
/// Dropping it before [`Self::authenticate`] releases the connection slot.
#[derive(Debug)]
pub struct VaultConnection {
    hub: Option<Arc<VaultHub>>,
}

impl VaultConnection {
    /// Register this connection as the active session for `device_id`, clearing
    /// any stale cursors from a previous connection of the same device.
    pub fn authenticate(
        mut self,
        device_id: DeviceId,
    ) -> (AuthenticatedConnection, VaultSubscriptions) {
        let hub = self
            .hub
            .take()
            .expect("unauthenticated connection always owns a hub reference");
        let session = Uuid::new_v4();
        let (updates, cursors, initial_cursors) = {
            let mut state = hub.lock_state();
            let had_cursors = state
                .devices
                .insert(
                    device_id.clone(),
                    DevicePresence {
                        session,
                        cursors: None,
                    },
                )
                .and_then(|previous| previous.cursors)
                .is_some();

            if had_cursors {
                // Publish while holding `state` so broadcasts follow mutation order.
                hub.publish_cursors(None, state.snapshot());
            }
            (
                hub.updates.subscribe(),
                hub.cursors.subscribe(),
                Arc::clone(&hub.cursors.borrow().positions),
            )
        };

        (
            AuthenticatedConnection {
                hub,
                device_id,
                session,
            },
            VaultSubscriptions {
                updates,
                cursors,
                initial_cursors,
            },
        )
    }
}

impl Drop for VaultConnection {
    fn drop(&mut self) {
        if let Some(hub) = self.hub.take() {
            let mut state = hub.lock_state();
            state.active_connections = state.active_connections.saturating_sub(1);
        }
    }
}

/// RAII handle for one authenticated WebSocket session. Dropping it releases
/// the connection slot and clears owned cursor presence.
#[derive(Debug)]
pub struct AuthenticatedConnection {
    hub: Arc<VaultHub>,
    device_id: DeviceId,
    session: Uuid,
}

impl AuthenticatedConnection {
    pub fn device_id(&self) -> &str {
        &self.device_id
    }

    pub fn session(&self) -> Uuid {
        self.session
    }

    pub fn update_cursors(
        &self,
        user_name: UserId,
        documents_with_cursors: Vec<DocumentWithCursors>,
    ) -> Arc<CursorPositionFromServer> {
        // A reconnect can overlap an old connection's buffered messages and
        // cleanup. Only the most recently authenticated session owns presence.
        let mut state = self.hub.lock_state();
        let next = ClientCursors {
            user_name,
            device_id: self.device_id.clone(),
            documents_with_cursors,
        };
        if let Some(presence) = state.devices.get_mut(&self.device_id)
            && presence.session == self.session
            && presence.cursors.as_deref() != Some(&next)
        {
            presence.cursors = Some(Arc::new(next));
            self.hub
                .publish_cursors(Some(self.session), state.snapshot());
        }
        Arc::clone(&self.hub.cursors.borrow().positions)
    }

    pub fn expire_cursors(&self) {
        let mut state = self.hub.lock_state();
        if let Some(presence) = state.devices.get_mut(&self.device_id)
            && presence.session == self.session
            && presence.cursors.take().is_some()
        {
            self.hub.publish_cursors(None, state.snapshot());
        }
    }
}

impl Drop for AuthenticatedConnection {
    fn drop(&mut self) {
        let mut state = self.hub.lock_state();
        state.active_connections = state.active_connections.saturating_sub(1);

        if state.devices.get(&self.device_id).map(|p| p.session) == Some(self.session)
            && state
                .devices
                .remove(&self.device_id)
                .and_then(|presence| presence.cursors)
                .is_some()
        {
            self.hub.publish_cursors(None, state.snapshot());
        }
    }
}

#[derive(Debug, Clone)]
pub struct VaultHubs {
    max_clients_per_vault: usize,
    hubs: Arc<Mutex<HashMap<VaultId, Weak<VaultHub>>>>,
}

impl VaultHubs {
    pub fn new(max_clients_per_vault: usize) -> Self {
        Self {
            max_clients_per_vault,
            hubs: Arc::default(),
        }
    }

    fn lock_hubs(&self) -> MutexGuard<'_, HashMap<VaultId, Weak<VaultHub>>> {
        self.hubs.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn try_admit(&self, vault: &VaultId) -> Option<VaultConnection> {
        let hub = {
            let mut hubs = self.lock_hubs();
            hubs.retain(|_, weak| weak.strong_count() > 0);
            if let Some(existing) = hubs.get(vault).and_then(Weak::upgrade) {
                existing
            } else {
                let hub = Arc::new(VaultHub::new());
                hubs.insert(vault.clone(), Arc::downgrade(&hub));
                hub
            }
        };

        let mut state = hub.lock_state();
        if state.active_connections >= self.max_clients_per_vault {
            return None;
        }
        state.active_connections += 1;
        drop(state);

        Some(VaultConnection { hub: Some(hub) })
    }

    pub fn notify_about_vault_update(&self, vault: &VaultId, head_event_id: VaultUpdateId) {
        let hub = {
            let mut hubs = self.lock_hubs();
            let Some(weak) = hubs.get(vault) else {
                return;
            };
            if let Some(hub) = weak.upgrade() {
                hub
            } else {
                hubs.remove(vault);
                return;
            }
        };

        hub.updates.send_if_modified(|current| {
            if head_event_id > *current {
                *current = head_event_id;
                true
            } else {
                false
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vault(name: &str) -> VaultId {
        VaultId::parse(name).unwrap()
    }

    #[tokio::test]
    async fn hubs_share_state_enforce_admission_and_drop_when_idle() {
        let hubs = VaultHubs::new(2);
        let active = vault("active");

        hubs.notify_about_vault_update(&vault("never-subscribed"), 1);
        assert!(hubs.hubs.lock().unwrap().is_empty());

        let first = hubs.try_admit(&active).unwrap();
        let second = hubs.try_admit(&active).unwrap();
        assert!(hubs.try_admit(&active).is_none());
        assert!(Arc::ptr_eq(
            first.hub.as_ref().unwrap(),
            second.hub.as_ref().unwrap()
        ));

        let (first, subs) = first.authenticate("one".to_owned());
        let mut updates = subs.updates;
        let (second, _) = second.authenticate("two".to_owned());

        hubs.notify_about_vault_update(&active, 7);
        updates.changed().await.unwrap();
        assert_eq!(*updates.borrow_and_update(), 7);

        drop(first);
        assert!(hubs.try_admit(&active).is_some());
        drop(second);
        assert!(updates.changed().await.is_err());

        hubs.notify_about_vault_update(&active, 8);
        assert!(hubs.hubs.lock().unwrap().is_empty());
    }

    #[test]
    fn disconnect_broadcasts_remaining_clients_and_final_empty_state() {
        let hubs = VaultHubs::new(8);
        let v = vault("vault");
        let other_v = vault("other");

        let (one, _) = hubs.try_admit(&v).unwrap().authenticate("one".to_owned());
        let (two, _) = hubs.try_admit(&v).unwrap().authenticate("two".to_owned());
        let (_observer, observer_subs) = hubs
            .try_admit(&v)
            .unwrap()
            .authenticate("observer".to_owned());
        let mut rx = observer_subs.cursors;
        let (_other, other_subs) = hubs
            .try_admit(&other_v)
            .unwrap()
            .authenticate("other".to_owned());
        let other_rx = other_subs.cursors;

        one.update_cursors(UserId::from("user"), vec![]);
        two.update_cursors(UserId::from("user"), vec![]);
        let _ = rx.borrow_and_update();

        drop(one);
        assert!(rx.has_changed().unwrap());
        let update = rx.borrow_and_update().clone();
        assert_eq!(update.origin_session, None);
        assert_eq!(update.positions.clients.len(), 1);
        assert_eq!(update.positions.clients[0].device_id, "two");

        drop(two);
        assert!(rx.has_changed().unwrap());
        let update = rx.borrow_and_update().clone();
        assert_eq!(update.origin_session, None);
        assert_eq!(update.positions.clients, []);
        assert!(!other_rx.has_changed().unwrap());
    }

    #[test]
    fn passive_observer_receives_existing_cursors_on_authenticate() {
        let hubs = VaultHubs::new(8);
        let v = vault("vault");

        let (active, _) = hubs
            .try_admit(&v)
            .unwrap()
            .authenticate("active".to_owned());
        active.update_cursors(UserId::from("alice"), vec![]);

        let (_observer, auth) = hubs
            .try_admit(&v)
            .unwrap()
            .authenticate("observer".to_owned());
        assert_eq!(auth.initial_cursors.clients.len(), 1);
        assert_eq!(auth.initial_cursors.clients[0].device_id, "active");
        assert!(!auth.cursors.has_changed().unwrap());

        // Identical heartbeat does not trigger redundant peer broadcasts.
        let unchanged = active.update_cursors(UserId::from("alice"), vec![]);
        assert!(Arc::ptr_eq(&unchanged, &auth.initial_cursors));
        assert!(!auth.cursors.has_changed().unwrap());
    }

    #[test]
    fn expiration_clears_only_expired_device_and_broadcasts_empty_state() {
        let hubs = VaultHubs::new(8);
        let v = vault("vault");

        let (one, _) = hubs.try_admit(&v).unwrap().authenticate("one".to_owned());
        let (two, two_subs) = hubs.try_admit(&v).unwrap().authenticate("two".to_owned());
        let mut rx = two_subs.cursors;

        one.update_cursors(UserId::from("alice"), vec![]);
        two.update_cursors(UserId::from("bob"), vec![]);
        let _ = rx.borrow_and_update();

        one.expire_cursors();
        assert!(rx.has_changed().unwrap());
        let update = rx.borrow_and_update().clone();
        assert_eq!(update.origin_session, None);
        assert_eq!(update.positions.clients.len(), 1);
        assert_eq!(update.positions.clients[0].device_id, "two");

        // Re-expiring an already cleared session is a no-op.
        one.expire_cursors();
        assert!(!rx.has_changed().unwrap());

        two.expire_cursors();
        assert!(rx.has_changed().unwrap());
        let update = rx.borrow_and_update().clone();
        assert_eq!(update.positions.clients, []);
    }

    #[test]
    fn replacement_session_fences_old_updates_expiration_and_disconnects() {
        let hubs = VaultHubs::new(8);
        let v = vault("vault");

        let (old, _) = hubs
            .try_admit(&v)
            .unwrap()
            .authenticate("device".to_owned());
        old.update_cursors(UserId::from("old"), vec![]);

        let (new, _) = hubs
            .try_admit(&v)
            .unwrap()
            .authenticate("device".to_owned());
        let new_session = new.session();
        let (_observer, observer_subs) = hubs
            .try_admit(&v)
            .unwrap()
            .authenticate("observer".to_owned());
        let mut rx = observer_subs.cursors;
        new.update_cursors(UserId::from("new"), vec![]);

        let update = rx.borrow_and_update().clone();
        assert_eq!(update.origin_session, Some(new_session));
        assert_eq!(update.positions.clients[0].user_name, UserId::from("new"));

        // Stale session updates, expires, and disconnects must all be ignored.
        old.update_cursors(UserId::from("late old update"), vec![]);
        old.expire_cursors();
        drop(old);
        assert!(!rx.has_changed().unwrap());
        assert_eq!(
            new.hub.state.lock().unwrap().devices["device"]
                .cursors
                .as_ref()
                .unwrap()
                .user_name,
            UserId::from("new")
        );

        drop(new);
        assert!(rx.has_changed().unwrap());
        let update = rx.borrow_and_update().clone();
        assert_eq!(update.origin_session, None);
        assert_eq!(update.positions.clients, []);
    }

    #[test]
    fn non_advancing_vault_update_does_not_wake_subscribers() {
        let hubs = VaultHubs::new(4);
        let v = vault("dedup");
        let (_conn, subs) = hubs.try_admit(&v).unwrap().authenticate("dev".to_owned());
        let mut updates = subs.updates;

        hubs.notify_about_vault_update(&v, 5);
        assert!(updates.has_changed().unwrap());
        assert_eq!(*updates.borrow_and_update(), 5);

        hubs.notify_about_vault_update(&v, 5);
        hubs.notify_about_vault_update(&v, 3);
        assert!(!updates.has_changed().unwrap());
    }
}
