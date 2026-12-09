use vascular_app::ui::VascularApp;

fn parse_cli() -> (String, String) {
    let mut url =
        std::env::var("VASCULAR_PLEXUS_URL").unwrap_or_else(|_| "http://127.0.0.1:8787".to_owned());
    let mut project = std::env::var("VASCULAR_PROJECT").unwrap_or_else(|_| "vascular".to_owned());
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--url" => {
                if let Some(v) = args.next() {
                    url = v;
                }
            }
            "--project" => {
                if let Some(v) = args.next() {
                    project = v;
                }
            }
            _ => {}
        }
    }
    (url, project)
}

fn main() -> iced::Result {
    let (url, project) = parse_cli();
    iced::application(
        move || VascularApp::boot(url.clone(), project.clone()),
        VascularApp::update,
        VascularApp::view,
    )
    .title(VascularApp::title)
    .theme(VascularApp::theme)
    .subscription(VascularApp::subscription)
    .window_size((1360.0, 860.0))
    .run()
}
