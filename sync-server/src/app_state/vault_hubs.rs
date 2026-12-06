use std::{
    collections::HashMap,
    sync::{Arc, Mutex, PoisonError, Weak},
};

use serde::{Deserialize, Serialize};
use tokio::sync::watch;
use uuid::Uuid;

use crate::{
    app_state::database::models::{DeviceId, DocumentId, VaultUpdateId},
    ids::{UserId, VaultId},
};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocumentWithCursors {
    // None when the document is locally dirty; clients still render presence
    // and interpolate cursors, while the exact offset is provisional.
    #[cfg_attr(test, ts(as = "Option<f64>"))]
    pub vault_update_id: Option<VaultUpdateId>,

    #[serde(deserialize_with = "crate::ids::deserialize_uuid")]
    pub document_id: DocumentId,
    pub relative_path: String,
    pub cursors: Vec<CursorSpan>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CursorSpan {
    pub start: u64,
    pub end: u64,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ClientCursors {
    pub user_name: UserId,
    pub device_id: DeviceId,
    pub documents_with_cursors: Vec<DocumentWithCursors>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct CursorPositionFromServer {
    pub clients: Vec<Arc<ClientCursors>>,
}

#[derive(Debug, Clone)]
pub struct CursorBroadcast {
    pub origin_session: Option<Uuid>,
    pub positions: Arc<CursorPositionFromServer>,
}

#[derive(Debug)]
pub struct AuthenticatedSession {
    pub session: Uuid,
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

/// RAII handle for one admitted WebSocket connection. Releasing it always
/// frees the connection slot and clears owned cursor presence.
#[derive(Debug)]
pub struct VaultConnection {
    hub: Arc<VaultHub>,
    session: Option<(DeviceId, Uuid)>,
}

impl VaultConnection {
    /// Register this connection as the active session for `device_id`, clearing
    /// any stale cursors from a previous connection of the same device.
    pub fn authenticate(&mut self, device_id: DeviceId) -> AuthenticatedSession {
        let session = Uuid::new_v4();
        let (updates, cursors, initial_cursors) = {
            let mut state = self
                .hub
                .state
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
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
                self.hub.publish_cursors(None, state.snapshot());
            }
            (
                self.hub.updates.subscribe(),
                self.hub.cursors.subscribe(),
                Arc::clone(&self.hub.cursors.borrow().positions),
            )
        };
        self.session = Some((device_id, session));
        AuthenticatedSession {
            session,
            updates,
            cursors,
            initial_cursors,
        }
    }

    pub fn update_cursors(
        &self,
        user_name: UserId,
        documents_with_cursors: Vec<DocumentWithCursors>,
    ) -> Arc<CursorPositionFromServer> {
        let Some((device_id, session)) = &self.session else {
            return Arc::default();
        };

        // A reconnect can overlap an old connection's buffered messages and
        // cleanup. Only the most recently authenticated session owns presence.
        let mut state = self
            .hub
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let next = ClientCursors {
            user_name,
            device_id: device_id.clone(),
            documents_with_cursors,
        };
        if let Some(presence) = state.devices.get_mut(device_id)
            && presence.session == *session
            && presence.cursors.as_deref() != Some(&next)
        {
            presence.cursors = Some(Arc::new(next));
            self.hub.publish_cursors(Some(*session), state.snapshot());
        }
        Arc::clone(&self.hub.cursors.borrow().positions)
    }

    pub fn expire_cursors(&self) {
        let Some((device_id, session)) = &self.session else {
            return;
        };

        let mut state = self
            .hub
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(presence) = state.devices.get_mut(device_id)
            && presence.session == *session
            && presence.cursors.take().is_some()
        {
            self.hub.publish_cursors(None, state.snapshot());
        }
    }
}

impl Drop for VaultConnection {
    fn drop(&mut self) {
        let mut state = self
            .hub
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        state.active_connections = state.active_connections.saturating_sub(1);

        if let Some((device_id, session)) = self.session.take()
            && state.devices.get(&device_id).map(|p| p.session) == Some(session)
            && state
                .devices
                .remove(&device_id)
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

    pub fn try_admit(&self, vault: &VaultId) -> Option<VaultConnection> {
        let hub = {
            let mut hubs = self.hubs.lock().unwrap_or_else(PoisonError::into_inner);
            hubs.retain(|_, weak| weak.strong_count() > 0);
            if let Some(existing) = hubs.get(vault).and_then(Weak::upgrade) {
                existing
            } else {
                let hub = Arc::new(VaultHub::new());
                hubs.insert(vault.clone(), Arc::downgrade(&hub));
                hub
            }
        };

        let mut state = hub.state.lock().unwrap_or_else(PoisonError::into_inner);
        if state.active_connections >= self.max_clients_per_vault {
            return None;
        }
        state.active_connections += 1;
        drop(state);

        Some(VaultConnection { hub, session: None })
    }

    pub fn notify_about_vault_update(&self, vault: &VaultId, head_event_id: VaultUpdateId) {
        let hub = {
            let mut hubs = self.hubs.lock().unwrap_or_else(PoisonError::into_inner);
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

        let mut first = hubs.try_admit(&active).unwrap();
        let mut second = hubs.try_admit(&active).unwrap();
        assert!(hubs.try_admit(&active).is_none());
        assert!(Arc::ptr_eq(&first.hub, &second.hub));

        let mut updates = first.authenticate("one".to_owned()).updates;
        second.authenticate("two".to_owned());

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

        let mut one = hubs.try_admit(&v).unwrap();
        let mut two = hubs.try_admit(&v).unwrap();
        let mut observer = hubs.try_admit(&v).unwrap();
        let mut other = hubs.try_admit(&other_v).unwrap();

        one.authenticate("one".to_owned());
        two.authenticate("two".to_owned());
        let mut rx = observer.authenticate("observer".to_owned()).cursors;
        let other_rx = other.authenticate("other".to_owned()).cursors;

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

        let mut active = hubs.try_admit(&v).unwrap();
        active.authenticate("active".to_owned());
        active.update_cursors(UserId::from("alice"), vec![]);

        let mut observer = hubs.try_admit(&v).unwrap();
        let auth = observer.authenticate("observer".to_owned());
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

        let mut one = hubs.try_admit(&v).unwrap();
        let mut two = hubs.try_admit(&v).unwrap();
        one.authenticate("one".to_owned());
        let mut rx = two.authenticate("two".to_owned()).cursors;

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

        let mut old = hubs.try_admit(&v).unwrap();
        let mut new = hubs.try_admit(&v).unwrap();
        let mut observer = hubs.try_admit(&v).unwrap();

        old.authenticate("device".to_owned());
        old.update_cursors(UserId::from("old"), vec![]);

        let new_session = new.authenticate("device".to_owned()).session;
        let mut rx = observer.authenticate("observer".to_owned()).cursors;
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
    fn document_with_cursors_uses_camel_case_wire_fields() {
        let document_id = Uuid::nil();
        let document = DocumentWithCursors {
            vault_update_id: Some(7),
            document_id,
            relative_path: "note.md".to_owned(),
            cursors: vec![CursorSpan { start: 1, end: 3 }],
        };

        let serialized = serde_json::to_value(&document).unwrap();
        assert_eq!(
            serialized,
            serde_json::json!({
                "vaultUpdateId": 7,
                "documentId": document_id,
                "relativePath": "note.md",
                "cursors": [{ "start": 1, "end": 3 }],
            })
        );

        let deserialized: DocumentWithCursors = serde_json::from_value(serialized).unwrap();
        assert_eq!(deserialized, document);

        let snake_case = serde_json::json!({
            "vault_update_id": 7,
            "document_id": document_id,
            "relative_path": "note.md",
            "cursors": [],
        });
        assert!(serde_json::from_value::<DocumentWithCursors>(snake_case).is_err());

        let extra_doc_field = serde_json::json!({
            "vaultUpdateId": 7,
            "documentId": document_id,
            "relativePath": "note.md",
            "cursors": [],
            "extra": true,
        });
        assert!(serde_json::from_value::<DocumentWithCursors>(extra_doc_field).is_err());

        let extra_span_field = serde_json::json!({
            "vaultUpdateId": 7,
            "documentId": document_id,
            "relativePath": "note.md",
            "cursors": [{ "start": 1, "end": 2, "extra": 3 }],
        });
        assert!(serde_json::from_value::<DocumentWithCursors>(extra_span_field).is_err());
    }

    #[test]
    fn non_advancing_vault_update_does_not_wake_subscribers() {
        let hubs = VaultHubs::new(4);
        let v = vault("dedup");
        let mut conn = hubs.try_admit(&v).unwrap();
        let mut updates = conn.authenticate("dev".to_owned()).updates;

        hubs.notify_about_vault_update(&v, 5);
        assert!(updates.has_changed().unwrap());
        assert_eq!(*updates.borrow_and_update(), 5);

        hubs.notify_about_vault_update(&v, 5);
        hubs.notify_about_vault_update(&v, 3);
        assert!(!updates.has_changed().unwrap());
    }
}
