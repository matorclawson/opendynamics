// Embed the compatibility host and the browser. No source checkout or second product CLI required.
use std::{fs, path::Path};
fn collect(dir: &Path, out: &mut String) {
    println!("cargo:rerun-if-changed={}", dir.display());
    assert!(!dir.is_symlink());
    if dir.ends_with("upgrade-cli.ts") {
        return;
    }
    if dir.is_dir() {
        let mut children = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect::<Vec<_>>();
        children.sort();
        for p in children {
            collect(&p, out)
        }
    } else {
        let rel = dir.strip_prefix("..").unwrap().to_str().unwrap();
        assert!(!dir.is_symlink());
        out.push_str(&format!(
            "({rel:?}, include_bytes!({:?})),\n",
            fs::canonicalize(dir).unwrap()
        ));
    }
}
fn main() {
    let mut code = String::from("const HOST:&[(&str,&[u8])]=&[\n");
    for path in [
        "apps/api/src",
        "apps/api/package.json",
        "apps/web/public",
        "packages/store/src",
        "packages/store/migrations",
        "packages/ledger/src",
        "packages/connectors/src",
        "packages/extractor/src",
        "package.json",
        "docs/commands.json",
    ] {
        collect(&Path::new("..").join(path), &mut code)
    }
    code.push_str("];");
    fs::write(
        Path::new(&std::env::var("OUT_DIR").unwrap()).join("host.rs"),
        code,
    )
    .unwrap();
    println!("cargo:rerun-if-env-changed=OD_COMMIT");
    println!("cargo:rerun-if-env-changed=OD_RELEASED_AT");
}
