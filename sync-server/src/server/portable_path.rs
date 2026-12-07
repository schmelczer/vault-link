use anyhow::{Result, ensure};
use unicode_normalization::{UnicodeNormalization, is_nfc};

const INTERNAL_DIRECTORY_KEY: &str = ".VAULT-LINK-SYNC";

// Match the client's comparison key. Lowercase first so both ẞ and ß expand to SS.
fn get_path_key(path: &str) -> String {
    path.nfd()
        .flat_map(char::to_lowercase)
        .flat_map(char::to_uppercase)
        .nfc()
        .collect()
}

/// Validate a single standalone path without checking inter-path conflicts.
pub fn validate_path(path: &str) -> Result<()> {
    ensure!(is_nfc(path), "Paths must be NFC normalized");
    for (index, part) in path.split('/').enumerate() {
        validate_component(part)?;
        if index == 0 {
            ensure!(
                get_path_key(part) != INTERNAL_DIRECTORY_KEY,
                "Reserved sync directory"
            );
        }
    }
    Ok(())
}

// The separator sorts before every permitted component character. Sorting these
// keys groups an entire directory subtree immediately after its directory.
pub fn manifest_sort_key(path: &str) -> String {
    get_path_key(path).replace('/', "\x01")
}

// All file paths sharing a portable prefix are contiguous in the namespace index.
// In a valid namespace, either immediate neighbor witnesses a conflicting prefix.
pub fn validate_neighbor(path: &str, other: &str) -> Result<()> {
    let mut parts = path.split('/');
    let mut others = other.split('/');
    loop {
        match (parts.next(), others.next()) {
            (Some(a), Some(b)) if a == b => {}
            (Some(a), Some(b)) => {
                ensure!(
                    get_path_key(a) != get_path_key(b),
                    "Conflicting path: {path}"
                );
                return Ok(());
            }
            _ => anyhow::bail!("Conflicting path: {path}"),
        }
    }
}

/// Validate one filename independently of the vault's path relationships.
fn validate_component(part: &str) -> Result<()> {
    ensure!(!part.is_empty(), "Invalid path component");
    ensure!(part.len() <= 255, "Path component exceeds 255 UTF-8 bytes");
    // Also rejects "." and "..".
    ensure!(!part.ends_with(['.', ' ']), "Trailing dot or space in path");
    ensure!(
        !part
            .chars()
            .any(|c| c.is_control() || c == '\\' || "<>:\"|?*".contains(c)),
        "Non-portable filename"
    );

    let stem = part
        .split_once('.')
        .map_or(part, |(stem, _)| stem)
        .trim_end_matches(' ');

    ensure!(
        !is_reserved_windows_name(&get_path_key(stem)),
        "Reserved filename"
    );
    Ok(())
}

fn is_reserved_windows_name(stem: &str) -> bool {
    matches!(stem, "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        || ((stem.starts_with("COM") || stem.starts_with("LPT"))
            && matches!(
                &stem[3..],
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            ))
}

#[cfg(test)]
mod tests {
    use super::{get_path_key, manifest_sort_key, validate_neighbor, validate_path};

    fn validate_file_paths(paths: &[&str]) -> anyhow::Result<()> {
        let mut sorted: Vec<_> = paths.to_vec();
        sorted.sort_by_cached_key(|path| manifest_sort_key(path));
        for path in &sorted {
            validate_path(path)?;
        }
        for pair in sorted.windows(2) {
            validate_neighbor(pair[0], pair[1])?;
        }
        Ok(())
    }

    #[test]
    fn path_keys_normalize_unicode_and_case_aliases() {
        for (path, expected) in [
            ("Notes/Café.md", "NOTES/CAFÉ.MD"),
            ("notes/Cafe\u{301}.md", "NOTES/CAFÉ.MD"),
            ("Straße.md", "STRASSE.MD"),
            ("Maẞe.md", "MASSE.MD"),
            ("\u{0277}.md", "\u{A7DD}.MD"),
            ("σς.md", "ΣΣ.MD"),
            ("ΐ.md", "Ϊ\u{301}.MD"),
        ] {
            assert_eq!(get_path_key(path), expected, "path: {path:?}");
        }
    }

    #[test]
    fn accepts_empty_vaults_and_portable_paths_with_shared_directories() {
        validate_file_paths(&[]).unwrap();
        validate_file_paths(&[
            "Notes/Café.md",
            "Notes/日記.md",
            "Notes/Archive/old.md",
            ".gitkeep",
            "COM10.txt",
            "LPT0.txt",
            ".vault-link-sync-backup/state.json",
            "Notes/.vault-link-sync/state.json",
        ])
        .unwrap();
    }

    #[test]
    fn does_not_impose_a_cross_platform_total_path_limit() {
        let path = format!("{}/{}", "a".repeat(255), "é".repeat(127));
        validate_file_paths(&[&path]).unwrap();
        for part in ["a".repeat(256), "é".repeat(128)] {
            assert!(validate_file_paths(&[&part]).is_err());
        }
    }

    #[test]
    fn rejects_invalid_components_characters_and_non_normalized_paths() {
        for path in [
            "",
            "/notes.md",
            "notes.md/",
            "notes//a.md",
            "./notes.md",
            "notes/../a.md",
            "notes./a.md",
            "notes /a.md",
            "Cafe\u{301}.md",
        ] {
            assert!(
                validate_file_paths(&[path]).is_err(),
                "accepted invalid path: {path:?}"
            );
        }

        for character in ['\\', '<', '>', ':', '"', '|', '?', '*', '\0', '\u{85}'] {
            let path = format!("notes/a{character}b.md");
            assert!(
                validate_file_paths(&[&path]).is_err(),
                "accepted non-portable character in path: {path:?}"
            );
        }
    }

    #[test]
    fn rejects_reserved_sync_and_windows_names() {
        for path in [
            ".vault-link-sync",
            ".VAULT-LINK-SYNC/state.json",
            "con",
            "prn.txt",
            "AUX.md",
            "nul .txt",
            "CONIN$",
            "conout$.log",
            "com1.txt",
            "LPT9",
            "COM¹.txt",
            "lpt²/file.md",
            "COM³.txt",
        ] {
            assert!(
                validate_file_paths(&[path]).is_err(),
                "accepted reserved path: {path:?}"
            );
        }
    }

    #[test]
    fn rejects_path_conflicts_in_either_entry_order() {
        for [first, second] in [
            ["notes.md", "notes.md"],
            ["Notes.md", "notes.md"],
            ["Straße.md", "STRASSE.md"],
            ["Maße.md", "Maẞe.md"],
            ["Maße/a.md", "Maẞe/b.md"],
            ["ς.md", "σ.md"],
            ["Notes/a.md", "notes/b.md"],
            ["notes", "notes/a.md"],
        ] {
            for paths in [[first, second], [second, first]] {
                assert!(
                    validate_file_paths(&paths).is_err(),
                    "accepted conflicting paths: {paths:?}"
                );
            }
        }
    }
}
