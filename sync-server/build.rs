use std::{env, fs, io::Write as _, path::Path};

use walkdir::WalkDir;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    println!("cargo::rerun-if-changed=src/storage/migrations");

    let release = env::var("PROFILE")? == "release";
    let directory = if release {
        Path::new("../frontend/web-app/dist")
    } else {
        Path::new("src/server/assets")
    };

    println!("cargo::rerun-if-changed={}", directory.display());
    let index = directory.join("index.html");

    assert!(
        index.is_file(),
        "Missing {}. Build the workspace app with `npm run build -w vaultlink-web` in frontend/ before building a release.",
        index.display()
    );

    let output = Path::new(&env::var("OUT_DIR")?).join("website.rs");
    let mut manifest = fs::File::create(output)?;
    writeln!(manifest, "&[")?;

    writeln!(
        manifest,
        r#"("/", "text/html; charset=utf-8", include_bytes!({:?})),"#,
        index
            .canonicalize()?
            .to_str()
            .ok_or("non-UTF-8 index path")?
    )?;

    if release {
        for entry in WalkDir::new(directory).sort_by_file_name() {
            let entry = entry?;

            if entry.file_type().is_file() {
                let path = entry.path();
                let name = path
                    .strip_prefix(directory)?
                    .to_str()
                    .ok_or("non-UTF-8 web asset name")?
                    .replace(std::path::MAIN_SEPARATOR, "/");
                let content_type = mime_guess::from_path(path).first_or_octet_stream();

                writeln!(
                    manifest,
                    "({:?}, {:?}, include_bytes!({:?})),",
                    format!("/{name}"),
                    content_type.essence_str(),
                    path.canonicalize()?
                        .to_str()
                        .ok_or("non-UTF-8 web asset path")?
                )?;
            }
        }
    }

    writeln!(manifest, "]")?;
    Ok(())
}
