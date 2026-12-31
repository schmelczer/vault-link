pub mod http;
pub mod websocket;

#[cfg(test)]
mod tests {
    use serde::Deserialize;
    use serde_json::Value;

    use super::{
        http::DocumentUpdateResponse,
        websocket::{WebSocketClientMessage, parse_client_message},
    };

    #[derive(Deserialize)]
    struct Case {
        name: String,
        valid: bool,
        message: Value,
    }

    #[test]
    fn shared_websocket_examples() {
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("protocol/websocket-cases.json")).unwrap();

        for case in cases {
            let result =
                parse_client_message(&case.message.to_string()).and_then(|message| match message {
                    WebSocketClientMessage::CursorPositions(update) => update.validate(),
                    _ => Ok(()),
                });

            assert_eq!(result.is_ok(), case.valid, "{}", case.name);
        }
    }

    #[test]
    fn shared_update_examples() {
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("protocol/update-cases.json")).unwrap();

        for case in cases {
            let result = serde_json::from_value::<DocumentUpdateResponse>(case.message.clone());

            assert_eq!(result.is_ok(), case.valid, "{}", case.name);

            if let Ok(reply) = result {
                assert_eq!(
                    serde_json::to_value(reply).unwrap(),
                    case.message,
                    "{}",
                    case.name
                );
            }
        }
    }
}
