#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::{WebviewUrl, WebviewWindowBuilder};
use url::Url;

fn resolve_target_url() -> String {
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--url" {
            if let Some(val) = args.next() {
                return val;
            }
        } else if let Some(val) = arg.strip_prefix("--url=") {
            return val.to_owned();
        }
    }
    std::env::var("VASCULAR_PLEXUS_URL").unwrap_or_else(|_| "http://127.0.0.1:8787".to_owned())
}

fn main() {
    let target = resolve_target_url();
    let parsed = Url::parse(&target).unwrap_or_else(|err| {
        eprintln!("[vascular-desktop] invalid URL '{target}': {err}");
        std::process::exit(2);
    });

    tauri::Builder::default()
        .setup(move |app| {
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(parsed))
                .title("Vascular")
                .inner_size(1360.0, 860.0)
                .min_inner_size(960.0, 620.0)
                .center()
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Vascular desktop application");
}
