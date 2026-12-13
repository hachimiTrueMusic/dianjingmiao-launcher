//! 设置 → 网络 → 一键检测。用启动器自己的网络栈逐项检查，给出一句话结论和可复制的报告。

use crate::net::{self, ProxyEntry, SendExt};
use serde_json::{json, Value};
use std::time::{Duration, Instant};

struct Report {
    items: Vec<Value>,
    hints: Vec<String>,
}

impl Report {
    fn add(&mut self, name: &str, status: &str, detail: impl Into<String>) {
        self.items.push(json!({ "name": name, "status": status, "detail": detail.into() }));
    }
    fn hint(&mut self, text: impl Into<String>) {
        let text = text.into();
        if !self.hints.contains(&text) {
            self.hints.push(text);
        }
    }
}

fn route_name(route: &Option<ProxyEntry>) -> String {
    match route {
        Some(p) => format!("{} {}", p.source, p.url.split("://").nth(1).unwrap_or(&p.url)),
        None => "直连".into(),
    }
}

/// 把 reqwest 错误翻译成玩家能看懂的原因。
pub fn describe(error: &reqwest::Error) -> String {
    let mut chain = error.to_string();
    let mut source = std::error::Error::source(error);
    while let Some(s) = source {
        chain.push_str(" / ");
        chain.push_str(&s.to_string());
        source = s.source();
    }
    let lower = chain.to_lowercase();
    let reason = if lower.contains("certificate") || lower.contains("unknownissuer") || lower.contains("invalid peer") {
        "证书校验失败（安全软件的 HTTPS 扫描、公司或校园网关可能在拦截，电脑时间不准也会这样）"
    } else if lower.contains("无法解析") || lower.contains("dns") || lower.contains("resolve") {
        "域名解析失败"
    } else if lower.contains("refused") || lower.contains("10061") {
        "连接被拒绝"
    } else if lower.contains("reset") || lower.contains("10054") || lower.contains("eof") || lower.contains("closed") {
        "连接被中断"
    } else if error.is_timeout() || lower.contains("timed out") {
        "连接超时"
    } else if lower.contains("proxy") || lower.contains("tunnel") || lower.contains("socks") {
        "代理服务器拒绝或无法转发"
    } else if error.is_connect() {
        "无法建立连接"
    } else {
        "请求失败"
    };
    format!("{reason}（{}）", chain.chars().take(160).collect::<String>())
}

pub async fn run(server: &str, secret: String) -> Value {
    let mut r = Report { items: Vec::new(), hints: Vec::new() };
    let started = chrono_like_now();
    let catalog = format!("{server}/v1/catalog");
    let url = url::Url::parse(&catalog).expect("server url");
    let host = url.host_str().unwrap_or_default().to_string();
    let _ = tokio::task::spawn_blocking(|| net::wait_refreshed(Duration::from_secs(5))).await;

    // 1. 代理设置
    let (system, routes) = net::snapshot(&url);
    let mut found = Vec::new();
    if let Some(m) = &system.manual {
        found.push(format!("手动代理 {m}"));
    }
    if let Some(p) = &system.pac_url {
        found.push(format!("PAC 脚本 {p}"));
    }
    if system.auto_detect {
        found.push("自动检测设置".into());
    }
    if routes.iter().any(|(e, _)| e.as_ref().is_some_and(|p| p.source == "环境变量")) {
        found.push("代理环境变量".into());
    }
    let dead: Vec<String> = routes.iter().filter(|(_, alive)| *alive == Some(false)).map(|(e, _)| route_name(e)).collect();
    if dead.is_empty() {
        r.add("代理设置", "ok", if found.is_empty() { "未设置代理".to_string() } else { found.join("；") });
    } else {
        r.add("代理设置", "warn", format!("{}；{} 连不上，已自动跳过", found.join("；"), dead.join("、")));
        r.hint("代理设置指向的代理软件好像没在运行（常见于代理软件异常退出）。启动器已自动改为直连；如果其他软件也上不了网，请重新打开代理软件，或在代理软件里关闭「系统代理」。");
    }

    // 2. DNS
    let (sys_ips, doh_ips) = tokio::join!(net::system_lookup(&host), net::doh_lookup(&host));
    let fmt = |ips: &[std::net::IpAddr]| if ips.is_empty() { "无结果".to_string() } else { ips.iter().map(|i| i.to_string()).collect::<Vec<_>>().join(", ") };
    if sys_ips.is_empty() && doh_ips.is_empty() {
        r.add("域名解析", "fail", format!("{host}：系统 DNS 和加密 DNS 都没有结果"));
        r.hint("域名解析失败：请确认电脑已连上网络。");
    } else if sys_ips.is_empty() {
        r.add("域名解析", "warn", format!("系统 DNS 无结果，已改用加密 DNS：{}", fmt(&doh_ips)));
    } else if !doh_ips.is_empty() && !sys_ips.iter().any(|ip| doh_ips.contains(ip)) {
        r.add("域名解析", "warn", format!("系统 DNS：{}；加密 DNS：{}。结果不同，可能被污染，直连失败时会自动改用加密 DNS", fmt(&sys_ips), fmt(&doh_ips)));
    } else {
        r.add("域名解析", "ok", format!("{host} → {}", fmt(&sys_ips)));
    }

    // 3. 每条线路各试一次
    let mut any_route_ok = false;
    for (route, alive) in &routes {
        let name = route_name(route);
        if *alive == Some(false) {
            r.add(&format!("线路：{name}"), "fail", "代理端口连不上");
            continue;
        }
        let t = Instant::now();
        let result = net::client_via(route).get(&catalog).header("X-DJM-Launcher", env!("CARGO_PKG_VERSION")).send().await;
        match result {
            Ok(res) if res.status().is_success() => {
                any_route_ok = true;
                r.add(&format!("线路：{name}"), "ok", format!("{} ms", t.elapsed().as_millis()));
            }
            Ok(res) => r.add(&format!("线路：{name}"), "fail", format!("服务器返回 HTTP {}", res.status().as_u16())),
            Err(e) => r.add(&format!("线路：{name}"), "fail", describe(&e)),
        }
    }

    // 4. 启动器实际访问（自动选线路、自动回退）
    let http = net::client_builder().timeout(Duration::from_secs(20)).build().expect("http client");
    let t = Instant::now();
    let main = http.get(&catalog).header("X-DJM-Launcher", env!("CARGO_PKG_VERSION")).send_smart().await;
    let route_now = route_name(&net::current_route(&url));
    let mut connected = false;
    match main {
        Ok(res) if res.status().is_success() => {
            connected = true;
            r.add("连接服务器", "ok", format!("{} ms，使用{}", t.elapsed().as_millis(), route_now));
            if let Some(date) = res.headers().get("date").and_then(|v| v.to_str().ok()).and_then(parse_http_date) {
                let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
                let skew = now - date;
                if skew.abs() > 300 {
                    r.add("电脑时间", "warn", format!("与服务器相差 {} 分钟", skew / 60));
                    r.hint("电脑时间不准：打开 设置 → 时间和语言 → 日期和时间，点「立即同步」。时间不准会导致登录和下载失败。");
                } else {
                    r.add("电脑时间", "ok", format!("与服务器相差 {} 秒", skew.abs()));
                }
            }
        }
        Ok(res) => {
            r.add("连接服务器", "fail", format!("服务器返回 HTTP {}", res.status().as_u16()));
            r.hint("服务器暂时出了问题，请稍后再试，或把报告发给开发者。");
        }
        Err(e) => {
            let why = describe(&e);
            if why.starts_with("证书") {
                r.hint("HTTPS 证书校验失败：先检查电脑时间是否准确；再关闭安全软件里的「HTTPS 扫描 / 网页防护」后重试；在公司或学校网络下可换手机热点试试。");
            }
            r.add("连接服务器", "fail", why);
        }
    }
    if !connected && !any_route_ok {
        r.hint("所有线路都连不上服务器：请确认电脑能正常上网，换个网络（比如手机热点）试试；开着代理软件时，确认它能正常使用。");
    }

    // 5. 下载速度
    if connected {
        let update = http.get(format!("{server}/v1/launcher/update/windows/x86_64/0.0.0")).send_smart().await;
        let file = match update {
            Ok(res) => res.json::<Value>().await.ok().and_then(|v| v["url"].as_str().map(String::from)),
            Err(_) => None,
        };
        if let Some(file) = file {
            let t = Instant::now();
            let mut got: u64 = 0;
            if let Ok(mut res) = http.get(&file).header("range", "bytes=0-4194303").send_smart().await {
                while t.elapsed() < Duration::from_secs(15) {
                    match res.chunk().await {
                        Ok(Some(c)) => got += c.len() as u64,
                        _ => break,
                    }
                }
            }
            let secs = t.elapsed().as_secs_f64().max(0.001);
            let speed = got as f64 / 1048576.0 / secs;
            if got == 0 {
                r.add("下载速度", "fail", "下载测试失败");
            } else if speed < 0.3 {
                r.add("下载速度", "warn", format!("{speed:.2} MB/s（较慢）"));
                r.hint("下载较慢：晚上国际线路容易拥堵，可以换个时间或换个网络试试。");
            } else {
                r.add("下载速度", "ok", format!("{speed:.2} MB/s"));
            }
        }
    }

    // 6. 账号
    if connected {
        if secret.is_empty() {
            r.add("账号", "ok", "本机还没有账号（会自动创建）");
        } else {
            let res = http
                .get(format!("{server}/v1/me"))
                .header("X-DJM-Launcher", env!("CARGO_PKG_VERSION"))
                .bearer_auth(&secret)
                .send_smart()
                .await;
            match res.map(|r| r.status().as_u16()) {
                Ok(200) => r.add("账号", "ok", "已登录"),
                Ok(401) | Ok(403) => {
                    r.add("账号", "fail", "登录口令无效");
                    r.hint("登录口令已失效：到账号页用备份的口令重新登录。");
                }
                Ok(426) => {
                    r.add("账号", "warn", "启动器版本过旧");
                    r.hint("启动器版本过旧：请先更新启动器。");
                }
                Ok(code) => r.add("账号", "fail", format!("服务器返回 HTTP {code}")),
                Err(e) => r.add("账号", "fail", describe(&e)),
            }
        }
    }

    let failed = r.items.iter().any(|i| i["status"] == "fail" && i["name"] != "下载速度" && !i["name"].as_str().unwrap_or("").starts_with("线路"));
    let summary = if !connected {
        "连不上服务器".to_string()
    } else if failed {
        "能连上服务器，但有项目异常".to_string()
    } else if r.hints.is_empty() {
        format!("网络正常（{route_now}）")
    } else {
        format!("能正常使用（{route_now}），有需要注意的地方")
    };
    let mut text = vec![
        "电警喵启动器网络检测".to_string(),
        format!("时间：{started}  启动器：{}  系统：{}", env!("CARGO_PKG_VERSION"), std::env::consts::OS),
        format!("结论：{summary}"),
        String::new(),
    ];
    for i in &r.items {
        let mark = match i["status"].as_str() {
            Some("ok") => "正常",
            Some("warn") => "注意",
            _ => "失败",
        };
        text.push(format!("[{mark}] {}：{}", i["name"].as_str().unwrap_or(""), i["detail"].as_str().unwrap_or("")));
    }
    if !r.hints.is_empty() {
        text.push(String::new());
        text.push("建议：".into());
        text.extend(r.hints.iter().map(|h| format!("· {h}")));
    }
    json!({
        "ok": connected && !failed,
        "connected": connected,
        "summary": summary,
        "items": r.items,
        "hints": r.hints,
        "report": text.join("\n"),
    })
}

/// 本地时间（北京时间显示即可，不引入时间库）：UTC+8。
fn chrono_like_now() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0) + 8 * 3600;
    let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02}（北京时间）", rem / 3600, rem % 3600 / 60, rem % 60)
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = z.div_euclid(146097);
    let doe = z.rem_euclid(146097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = i64::from(m);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + i64::from(d) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// 解析 HTTP Date（如 `Sun, 13 Dec 2026 12:41:30 GMT`），返回 Unix 秒。
fn parse_http_date(text: &str) -> Option<i64> {
    let parts: Vec<&str> = text.split_whitespace().collect();
    if parts.len() < 5 {
        return None;
    }
    let day: u32 = parts[1].parse().ok()?;
    let month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].iter().position(|m| *m == parts[2])? as u32 + 1;
    let year: i64 = parts[3].parse().ok()?;
    let hms: Vec<i64> = parts[4].split(':').filter_map(|p| p.parse().ok()).collect();
    if hms.len() != 3 {
        return None;
    }
    Some(days_from_civil(year, month, day) * 86400 + hms[0] * 3600 + hms[1] * 60 + hms[2])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn http_date() {
        assert_eq!(parse_http_date("Thu, 01 Jan 1970 00:00:00 GMT"), Some(0));
        assert_eq!(parse_http_date("Sun, 13 Dec 2026 12:41:30 GMT"), Some(1797165690));
        assert_eq!(civil_from_days(0), (1970, 1, 1));
    }
}

#[cfg(test)]
mod live {
    /// 手动运行：cargo test --lib live_report -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn live_report() {
        let v = super::run("https://djm.pheobe.net:9443", String::new()).await;
        println!("{}", v["report"].as_str().unwrap());
    }
}
