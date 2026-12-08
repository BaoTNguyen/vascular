use vascular_quality::{Language, analyze_source, compute_summary};

const RUST_EXAMPLES: &str = r#"
pub struct Order {
    pub paid: bool,
    pub in_stock: bool,
    pub express: bool,
}

pub struct Item {
    pub fragile: bool,
    pub name: String,
}

pub struct Cart {
    pub items: Vec<Item>,
}

pub struct User {
    pub active: bool,
    pub name: String,
}

#[derive(PartialEq, Eq)]
pub enum Status {
    Open,
    Paused,
    Closed,
}

// 1. Cognitive complexity: 9 vs 4
pub fn cost_bad(o: &Order) -> i32 {
    if o.paid {
        if o.in_stock {
            if o.express {
                20
            } else {
                5
            }
        } else {
            0
        }
    } else {
        0
    }
}

pub fn cost_good(o: &Order) -> i32 {
    if !o.paid || !o.in_stock {
        return 0;
    }
    if o.express {
        20
    } else {
        5
    }
}

// 2. Cyclomatic complexity: 5 vs 2
pub fn days_bad(month: &str) -> i32 {
    if month == "jan" {
        31
    } else if month == "feb" {
        28
    } else if month == "mar" {
        31
    } else if month == "apr" {
        30
    } else {
        0
    }
}

pub fn days_good(month: &str) -> i32 {
    if let Some((_, d)) = [("jan", 31), ("feb", 28), ("mar", 31), ("apr", 30)]
        .iter()
        .find(|(m, _)| *m == month)
    {
        *d
    } else {
        0
    }
}

// 3. NPath complexity: 8 vs 1
pub fn badges_bad(o: &Order) -> Vec<&'static str> {
    let mut badges = Vec::new();
    if o.paid {
        badges.push("paid");
    }
    if o.in_stock {
        badges.push("in stock");
    }
    if o.express {
        badges.push("express");
    }
    badges
}

pub fn badges_good(o: &Order) -> Vec<&'static str> {
    [("paid", o.paid), ("in stock", o.in_stock), ("express", o.express)]
        .into_iter()
        .filter(|(_, on)| *on)
        .map(|(name, _)| name)
        .collect()
}

// 4. Max nesting depth: 3 vs 1
pub fn fragile_bad(carts: &[Cart]) -> Vec<&str> {
    let mut names = Vec::new();
    for cart in carts {
        for item in &cart.items {
            if item.fragile {
                names.push(item.name.as_str());
            }
        }
    }
    names
}

pub fn fragile_good(carts: &[Cart]) -> Vec<&str> {
    carts
        .iter()
        .flat_map(|cart| cart.items.iter())
        .filter(|item| item.fragile)
        .map(|item| item.name.as_str())
        .collect()
}

// 5. Exits: 4 vs 1 (and Rust `?` excluded from exits)
pub fn label_bad(status: Status) -> &'static str {
    if status == Status::Open {
        return "open";
    }
    if status == Status::Paused {
        return "paused";
    }
    return "closed";
}

pub fn label_good(status: Status) -> &'static str {
    match status {
        Status::Open => "open",
        Status::Paused => "paused",
        Status::Closed => "closed",
    }
}

pub fn try_op_chain(a: Option<i32>, b: Option<i32>) -> Option<i32> {
    let x = a?;
    let y = b?;
    Some(x + y)
}

// 6. Active names functional vs imperative
pub fn active_names_bad(users: &[User]) -> Vec<&str> {
    let mut out = Vec::new();
    for u in users {
        if u.active {
            out.push(u.name.as_str());
        }
    }
    out
}

pub fn active_names_good(users: &[User]) -> Vec<&str> {
    users
        .iter()
        .filter(|u| u.active)
        .map(|u| u.name.as_str())
        .collect()
}

// Dead function & single-caller tiny helper
fn dead_helper() -> i32 {
    42
}

fn tiny_one_caller(x: i32) -> i32 {
    x + 1
}

pub fn calls_tiny(x: i32) -> i32 {
    tiny_one_caller(x)
}
"#;

const TS_EXAMPLES: &str = r#"
interface Order { paid: boolean; inStock: boolean; express: boolean; }
interface Item { fragile: boolean; name: string; }
interface Cart { items: Item[]; }
interface User { active: boolean; name: string; }

export function cost_bad(o: Order): number {
    if (o.paid) {
        if (o.inStock) {
            if (o.express) {
                return 20;
            } else {
                return 5;
            }
        } else {
            return 0;
        }
    } else {
        return 0;
    }
}

export function cost_good(o: Order): number {
    if (!o.paid || !o.inStock) {
        return 0;
    }
    if (o.express) {
        return 20;
    } else {
        return 5;
    }
}

export function days_bad(month: string): number {
    if (month === "jan") {
        return 31;
    } else if (month === "feb") {
        return 28;
    } else if (month === "mar") {
        return 31;
    } else if (month === "apr") {
        return 30;
    } else {
        return 0;
    }
}

const DAYS = new Map<string, number>([["jan", 31], ["feb", 28], ["mar", 31], ["apr", 30]]);
export function days_good(month: string): number {
    return DAYS.get(month) ?? 0;
}

export function badges_bad(o: Order): string[] {
    const badges: string[] = [];
    if (o.paid) {
        badges.push("paid");
    }
    if (o.inStock) {
        badges.push("in stock");
    }
    if (o.express) {
        badges.push("express");
    }
    return badges;
}

export function badges_good(o: Order): string[] {
    return [
        { name: "paid", on: o.paid },
        { name: "in stock", on: o.inStock },
        { name: "express", on: o.express },
    ]
        .filter((b) => b.on)
        .map((b) => b.name);
}

export function fragile_bad(carts: Cart[]): string[] {
    const names: string[] = [];
    for (const cart of carts) {
        for (const item of cart.items) {
            if (item.fragile) {
                names.push(item.name);
            }
        }
    }
    return names;
}

export function fragile_good(carts: Cart[]): string[] {
    return carts
        .flatMap((cart) => cart.items)
        .filter((item) => item.fragile)
        .map((item) => item.name);
}

export function label_bad(status: string): string {
    if (status === "open") {
        return "open";
    }
    if (status === "paused") {
        return "paused";
    }
    return "closed";
}

export function label_good(status: string): void {
    switch (status) {
        case "open": break;
        case "paused": break;
        default: break;
    }
}

export function active_names_bad(users: User[]): string[] {
    const out: string[] = [];
    for (const u of users) {
        if (u.active) {
            out.push(u.name);
        }
    }
    return out;
}

export function active_names_good(users: User[]): string[] {
    return users.filter((u) => u.active).map((u) => u.name);
}
"#;

fn find<'a>(
    fns: &'a [vascular_quality::FunctionMetrics],
    name: &str,
) -> &'a vascular_quality::FunctionMetrics {
    fns.iter()
        .find(|f| f.name == name)
        .unwrap_or_else(|| panic!("missing function {name}"))
}

#[test]
fn golden_rust_video_examples_match_exact_numbers() {
    let fns = analyze_source("examples.rs", Language::Rust, RUST_EXAMPLES).unwrap();

    // 1. Cognitive: 9 vs 4
    assert_eq!(find(&fns, "cost_bad").cognitive, 9);
    assert_eq!(find(&fns, "cost_good").cognitive, 4);

    // 2. Cyclomatic: 5 vs 2
    assert_eq!(find(&fns, "days_bad").cyclomatic, 5);
    assert_eq!(find(&fns, "days_good").cyclomatic, 2);

    // 3. NPath: 8 vs 1
    assert_eq!(find(&fns, "badges_bad").npath_str, "8");
    assert_eq!(find(&fns, "badges_good").npath_str, "1");

    // 4. Nesting: 3 vs 1
    assert_eq!(find(&fns, "fragile_bad").max_nesting, 3);
    assert_eq!(find(&fns, "fragile_good").max_nesting, 1);

    // 5. Exits: 4 vs 1, and Rust `?` tracked in try_ops (not exits)
    assert_eq!(find(&fns, "label_bad").exits, 4);
    assert_eq!(find(&fns, "label_good").exits, 1);
    let try_fn = find(&fns, "try_op_chain");
    assert_eq!(try_fn.exits, 1);
    assert_eq!(try_fn.try_ops, 2);

    // 6. Active names imperative vs functional
    let an_bad = find(&fns, "active_names_bad");
    assert_eq!(an_bad.cognitive, 3);
    assert_eq!(an_bad.cyclomatic, 3);
    assert_eq!(an_bad.max_nesting, 2);
    assert_eq!(an_bad.npath_str, "3");

    let an_good = find(&fns, "active_names_good");
    assert_eq!(an_good.cognitive, 0);
    assert_eq!(an_good.cyclomatic, 1);
    assert_eq!(an_good.max_nesting, 1);
    assert_eq!(an_good.npath_str, "1");

    // 7. Dead function & single-caller tiny helper anti-fragmentation counters
    assert!(find(&fns, "dead_helper").is_dead);
    let tiny = find(&fns, "tiny_one_caller");
    assert!(!tiny.is_dead);
    assert_eq!(tiny.call_sites, 1);
    let summary = compute_summary(&[], &fns, 0);
    assert_eq!(summary.dead_functions, 1);
    assert_eq!(summary.single_caller_tiny_fns, 1);
}

#[test]
fn golden_typescript_video_examples_match_exact_numbers() {
    let fns = analyze_source("examples.ts", Language::TypeScript, TS_EXAMPLES).unwrap();

    // 1. Cognitive: 9 vs 4
    assert_eq!(find(&fns, "cost_bad").cognitive, 9);
    assert_eq!(find(&fns, "cost_good").cognitive, 4);

    // 2. Cyclomatic: 5 vs 2
    assert_eq!(find(&fns, "days_bad").cyclomatic, 5);
    assert_eq!(find(&fns, "days_good").cyclomatic, 2);

    // 3. NPath: 8 vs 1
    assert_eq!(find(&fns, "badges_bad").npath_str, "8");
    assert_eq!(find(&fns, "badges_good").npath_str, "1");

    // 4. Nesting: 3 vs 1
    assert_eq!(find(&fns, "fragile_bad").max_nesting, 3);
    assert_eq!(find(&fns, "fragile_good").max_nesting, 1);

    // 5. Exits: 4 vs 1
    assert_eq!(find(&fns, "label_bad").exits, 4);
    assert_eq!(find(&fns, "label_good").exits, 1);

    // 6. Active names
    let an_bad = find(&fns, "active_names_bad");
    assert_eq!(an_bad.cognitive, 3);
    assert_eq!(an_bad.cyclomatic, 3);
    assert_eq!(an_bad.max_nesting, 2);
    assert_eq!(an_bad.npath_str, "3");

    let an_good = find(&fns, "active_names_good");
    assert_eq!(an_good.cognitive, 0);
    assert_eq!(an_good.cyclomatic, 1);
    assert_eq!(an_good.max_nesting, 1);
    assert_eq!(an_good.npath_str, "1");
}

#[test]
fn large_npath_exceeding_js_safe_int_serializes_as_exact_decimal_string() {
    // 60 sequential `if` statements => 2^60 = 1152921504606846976 > 2^53.
    let mut body = String::from("pub fn many_branches(x: u64) -> u64 {\n    let mut n = 0;\n");
    for i in 0..60 {
        body.push_str(&format!("    if x & (1 << {i}) != 0 {{ n += 1; }}\n"));
    }
    body.push_str("    n\n}\n");
    let fns = analyze_source("npath60.rs", Language::Rust, &body).unwrap();
    let f = find(&fns, "many_branches");
    assert_eq!(f.npath_str, "1152921504606846976");
    assert!((f.log2_npath - 60.0).abs() < 0.01);
}
