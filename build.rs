use std::{
    fs,
    hash::{DefaultHasher, Hash, Hasher},
    path::Path,
};
fn add(path: &Path, h: &mut DefaultHasher) {
    if path.is_dir() {
        let mut paths: Vec<_> = fs::read_dir(path)
            .unwrap()
            .map(|p| p.unwrap().path())
            .collect();
        paths.sort();
        for p in paths {
            if !p.is_symlink() && !p.file_name().unwrap().to_string_lossy().starts_with('.') {
                add(&p, h);
            }
        }
    } else {
        path.hash(h);
        fs::read(path).unwrap().hash(h);
    }
}
fn main() {
    let mut h = DefaultHasher::new();
    for name in [
        "Cargo.toml",
        "Cargo.lock",
        "build.rs",
        "src",
        "web",
        "docs/guide.html",
        "docs/guide",
        "windows/desktop.rs",
        "windows/launch.sh",
        "windows/update.rs",
        "windows/wsl.rs",
    ] {
        println!("cargo:rerun-if-changed={name}");
        add(Path::new(name), &mut h);
    }
    println!("cargo:rustc-env=DISPATCHER_BUILD={:016x}", h.finish());
}
