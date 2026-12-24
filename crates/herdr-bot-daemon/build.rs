//! Embeds the skills that come with the app: every folder of `library/` that
//! has a `pack.json`. Paths are relative to the package, and the files are
//! included through the compiling crate's `CARGO_MANIFEST_DIR`, because
//! worktrees may share one target dir (see the app's build script).

use std::path::Path;

fn walk(dir: &Path, base: &Path, out: &mut Vec<String>) {
    let mut entries: Vec<_> = std::fs::read_dir(dir).unwrap().flatten().map(|e| e.path()).collect();
    entries.sort();
    for path in entries {
        if path.is_dir() {
            walk(&path, base, out);
        } else if path.file_name().is_some_and(|file| !file.to_string_lossy().starts_with('.')) {
            let name = path.strip_prefix(base).unwrap().to_string_lossy().replace('\\', "/");
            out.push(format!("    ({name:?}, include_str!(concat!(env!(\"CARGO_MANIFEST_DIR\"), \"/library/{name}\"))),"));
        }
    }
}

fn main() {
    // With all that is in it.
    println!("cargo:rerun-if-changed=library");
    let base = Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("library");
    let mut packs: Vec<_> = std::fs::read_dir(&base).unwrap().flatten().map(|e| e.path()).collect();
    packs.retain(|path| path.join("pack.json").is_file());
    packs.sort();
    let mut files = Vec::new();
    for pack in packs {
        walk(&pack, &base, &mut files);
    }
    let code = format!("const FILES: &[(&str, &str)] = &[\n{}\n];\n", files.join("\n"));
    std::fs::write(Path::new(&std::env::var("OUT_DIR").unwrap()).join("library.rs"), code).unwrap();
}
