fn main() {
    println!("cargo:rerun-if-env-changed=DUCKDB_LIB_DIR");
    let lib = std::env::var("DUCKDB_LIB_DIR").expect("Use npm run rust:build");
    println!("cargo:rustc-link-arg=-Wl,-rpath,{lib}");
}
