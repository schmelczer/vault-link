use std::{fs, io::ErrorKind, os::unix::fs::MetadataExt as _, path::Path};

use anyhow::{Context as _, Result};

pub fn flush_directory(directory: &Path) -> Result<()> {
    match fs::File::open(directory).and_then(|dir| dir.sync_all()) {
        Ok(()) => Ok(()),
        Err(error)
            if matches!(
                error.kind(),
                ErrorKind::InvalidInput | ErrorKind::Unsupported
            ) =>
        {
            Ok(())
        }
        Err(error) => {
            Err(error).with_context(|| format!("Cannot flush directory {}", directory.display()))
        }
    }
}

/// A previous startup may have created the entire tree and stopped before
/// flushing any of its names. Repeat the child-to-parent flush on every start,
/// stopping once we leave the filesystem or hit an unopenable/read-only parent.
pub fn flush_storage_ancestors(target: &Path) -> Result<()> {
    let canonical = fs::canonicalize(target)
        .with_context(|| format!("Cannot resolve directory {}", target.display()))?;
    let device = fs::metadata(&canonical)?.dev();

    for (depth, ancestor) in canonical.ancestors().enumerate() {
        if depth > 0 {
            let metadata = match fs::metadata(ancestor) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == ErrorKind::PermissionDenied => break,
                Err(error) => {
                    return Err(error)
                        .with_context(|| format!("Cannot stat directory {}", ancestor.display()));
                }
            };

            if metadata.dev() != device {
                break;
            }
        }

        match fs::File::open(ancestor).and_then(|dir| dir.sync_all()) {
            Ok(()) => {}
            Err(error)
                if depth > 0
                    && matches!(
                        error.kind(),
                        ErrorKind::PermissionDenied
                            | ErrorKind::ReadOnlyFilesystem
                            | ErrorKind::InvalidInput
                            | ErrorKind::Unsupported
                    ) =>
            {
                break;
            }
            Err(error)
                if depth == 0
                    && matches!(
                        error.kind(),
                        ErrorKind::InvalidInput | ErrorKind::Unsupported
                    ) =>
            {
                break;
            }
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("Cannot flush directory {}", ancestor.display()));
            }
        }
    }

    Ok(())
}
