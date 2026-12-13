//! 网络线路：所有 HTTP 请求都经这里建客户端，不需要玩家手动设置。
//!
//! - 代理：依次使用环境变量（HTTPS_PROXY / ALL_PROXY / HTTP_PROXY，遵守 NO_PROXY）、
//!   Windows 的自动代理（PAC 脚本、自动检测 WPAD）和手动代理（含 `http=…;https=…;socks=…` 写法与例外列表），
//!   都没有或都不可用时直连。代理软件退出后注册表里残留的地址会被探测出来并跳过。
//! - 回退：请求在建立连接阶段失败时，把这条线路标记为暂时不可用（60 秒），换下一条重试。
//! - DNS：系统 DNS 解析失败，或用系统 DNS 的结果直连失败（常见于 DNS 污染）时，
//!   改用加密 DNS（DoH，直接访问 IP，不依赖系统 DNS）。
//!
//! 系统设置由后台线程每 30 秒读一次（PAC 结果缓存 5 分钟），代理闭包本身不阻塞。

use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

const BAD_FOR: Duration = Duration::from_secs(60);
const DOH_FOR: Duration = Duration::from_secs(600);
const PAC_TTL: Duration = Duration::from_secs(300);
const REFRESH_EVERY: Duration = Duration::from_secs(30);
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);

/// 一条代理：`url` 形如 http://127.0.0.1:7890 或 socks5h://127.0.0.1:1080。
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ProxyEntry {
    pub url: String,
    pub source: &'static str,
}

/// Windows「Internet 选项」里的代理设置（或其他系统上的空设置）。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct SystemConfig {
    #[serde(rename = "autoDetect")]
    pub auto_detect: bool,
    #[serde(rename = "pacUrl")]
    pub pac_url: Option<String>,
    pub manual: Option<String>,
    pub bypass: Option<String>,
}

#[derive(Default)]
struct State {
    system: SystemConfig,
    /// 键：scheme://host。值：PAC 给出的代理（空 = 直连）。
    pac: HashMap<String, (Instant, Vec<String>)>,
    /// 键：host:port。代理端口是否能连上。
    alive: HashMap<String, bool>,
    /// 键：host|route。暂时不用这条线路，直到某个时刻。
    bad: HashMap<String, Instant>,
    /// 键：host。最近一次请求使用的线路（"direct" 或代理地址）。
    last: HashMap<String, String>,
    /// 键：host。优先使用加密 DNS，直到某个时刻。
    doh_until: HashMap<String, Instant>,
    doh_cache: HashMap<String, (Instant, Vec<IpAddr>)>,
    /// 请求过的 scheme://host，后台线程为它们计算 PAC。
    wanted: HashSet<String>,
    refreshed: bool,
}

struct Shared {
    state: Mutex<State>,
    wake: Condvar,
}

fn shared() -> &'static Shared {
    static SHARED: OnceLock<Shared> = OnceLock::new();
    SHARED.get_or_init(|| {
        let s = Shared { state: Mutex::new(State::default()), wake: Condvar::new() };
        if !cfg!(test) {
            std::thread::Builder::new().name("djm-net".into()).spawn(worker).ok();
        }
        s
    })
}

/// 启动时调用：提前读取系统代理设置。
pub fn init(hosts: &[&str]) {
    let s = shared();
    let mut st = s.state.lock().unwrap();
    for host in hosts {
        st.wanted.insert(format!("https://{host}"));
    }
    s.wake.notify_all();
}

fn worker() {
    let s = shared();
    loop {
        let system = sys::read_config();
        let (wanted, stale): (Vec<String>, Vec<String>) = {
            let st = s.state.lock().unwrap();
            let wanted: Vec<String> = st.wanted.iter().cloned().collect();
            let stale = wanted
                .iter()
                .filter(|k| st.pac.get(*k).map_or(true, |(at, _)| at.elapsed() > PAC_TTL) || st.system != system)
                .cloned()
                .collect();
            (wanted, stale)
        };
        let mut pac_results = Vec::new();
        if system.auto_detect || system.pac_url.is_some() {
            for key in stale {
                if let Some(list) = sys::pac_for(&format!("{key}/"), &system) {
                    pac_results.push((key, list));
                }
            }
        }
        // 探测所有可能用到的代理端口。
        let mut endpoints: HashSet<String> = HashSet::new();
        {
            let st = s.state.lock().unwrap();
            let pac_lists = st.pac.values().map(|(_, l)| l).chain(pac_results.iter().map(|(_, l)| l));
            for list in pac_lists {
                endpoints.extend(list.iter().filter_map(|u| host_port(u)));
            }
        }
        for url in env_proxies("https").iter().chain(env_proxies("http").iter()) {
            endpoints.extend(host_port(&url.url));
        }
        if let Some(manual) = &system.manual {
            for scheme in ["https", "http"] {
                endpoints.extend(parse_manual(manual, scheme).and_then(|u| host_port(&u)));
            }
        }
        let alive: HashMap<String, bool> = endpoints.into_iter().map(|ep| {
            let ok = probe(&ep);
            (ep, ok)
        }).collect();
        {
            let mut st = s.state.lock().unwrap();
            if st.system != system {
                st.pac.clear();
            }
            st.system = system;
            let now = Instant::now();
            for (key, list) in pac_results {
                st.pac.insert(key, (now, list));
            }
            st.alive = alive;
            st.refreshed = true;
            let _ = wanted;
            let _unused = s.wake.wait_timeout(st, REFRESH_EVERY);
        }
    }
}

fn probe(endpoint: &str) -> bool {
    endpoint
        .to_socket_addrs()
        .ok()
        .and_then(|mut it| it.next())
        .is_some_and(|addr| TcpStream::connect_timeout(&addr, Duration::from_millis(1500)).is_ok())
}

fn host_port(url: &str) -> Option<String> {
    let u = url::Url::parse(url).ok()?;
    Some(format!("{}:{}", u.host_str()?, u.port_or_known_default()?))
}

// ---------- 候选线路 ----------

fn env_var(names: &[&str]) -> Option<String> {
    names.iter().find_map(|n| std::env::var(n).ok().filter(|v| !v.trim().is_empty()))
}

fn normalize_proxy(raw: &str, default_scheme: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    let text = if raw.contains("://") { raw.to_string() } else { format!("{default_scheme}://{raw}") };
    let text = text.replacen("socks5://", "socks5h://", 1).replacen("socks://", "socks5h://", 1);
    let u = url::Url::parse(&text).ok()?;
    u.host_str()?;
    Some(text.trim_end_matches('/').to_string())
}

fn env_proxies(scheme: &str) -> Vec<ProxyEntry> {
    let names: &[&str] = if scheme == "https" {
        &["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"]
    } else {
        &["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]
    };
    env_var(names)
        .and_then(|v| normalize_proxy(&v, "http"))
        .map(|url| vec![ProxyEntry { url, source: "环境变量" }])
        .unwrap_or_default()
}

fn env_bypassed(host: &str) -> bool {
    env_var(&["NO_PROXY", "no_proxy"]).is_some_and(|list| {
        list.split(',').map(str::trim).filter(|p| !p.is_empty()).any(|p| {
            p == "*" || {
                let p = p.trim_start_matches("*.").trim_start_matches('.');
                host == p || host.ends_with(&format!(".{p}"))
            }
        })
    })
}

/// 解析 Windows 手动代理：`h:p`、`http=h:p;https=h:p;socks=h:p`。
pub fn parse_manual(text: &str, scheme: &str) -> Option<String> {
    let mut plain = None;
    let mut by_scheme: HashMap<String, String> = HashMap::new();
    for part in text.split([';', ' ']).map(str::trim).filter(|p| !p.is_empty()) {
        match part.split_once('=') {
            Some((k, v)) => {
                by_scheme.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
            }
            None => plain = plain.or(Some(part.to_string())),
        }
    }
    if let Some(p) = plain {
        return normalize_proxy(&p, "http");
    }
    let pick = if scheme == "https" { ["https", "http"] } else { ["http", "https"] };
    for key in pick {
        if let Some(v) = by_scheme.get(key) {
            return normalize_proxy(v, "http");
        }
    }
    by_scheme.get("socks").and_then(|v| normalize_proxy(v, "socks5h"))
}

/// Windows 例外列表：`<local>`、`*.example.com`、`192.168.*`，分号分隔。
pub fn manual_bypassed(bypass: &str, host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    if host == "localhost" || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback()) {
        return true;
    }
    bypass.split([';', ' ', ',']).map(|p| p.trim().to_ascii_lowercase()).filter(|p| !p.is_empty()).any(|p| {
        if p == "<local>" {
            return !host.contains('.');
        }
        wildcard(&p, &host)
    })
}

fn wildcard(pattern: &str, text: &str) -> bool {
    let parts: Vec<&str> = pattern.split('*').collect();
    if parts.len() == 1 {
        return pattern == text;
    }
    let mut rest = text;
    for (i, part) in parts.iter().enumerate() {
        if i == 0 {
            let Some(r) = rest.strip_prefix(part) else { return false };
            rest = r;
        } else if i == parts.len() - 1 {
            return rest.ends_with(part);
        } else if let Some(pos) = rest.find(part) {
            rest = &rest[pos + part.len()..];
        } else {
            return false;
        }
    }
    true
}

/// 某个地址的全部候选线路，按优先级排列；`None` 表示直连，总在最后。
fn candidates(st: &State, url: &url::Url) -> Vec<Option<ProxyEntry>> {
    let host = url.host_str().unwrap_or_default();
    let scheme = url.scheme();
    let mut list: Vec<Option<ProxyEntry>> = Vec::new();
    if host == "localhost" || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback()) {
        return vec![None];
    }
    if !env_bypassed(host) {
        list.extend(env_proxies(scheme).into_iter().map(Some));
    }
    let sys = &st.system;
    if let Some((_, pac)) = st.pac.get(&format!("{scheme}://{host}")) {
        list.extend(pac.iter().map(|u| Some(ProxyEntry { url: u.clone(), source: "自动代理（PAC）" })));
    }
    if let Some(manual) = &sys.manual {
        if !sys.bypass.as_deref().is_some_and(|b| manual_bypassed(b, host)) {
            if let Some(u) = parse_manual(manual, scheme) {
                list.push(Some(ProxyEntry { url: u, source: "系统代理" }));
            }
        }
    }
    let mut seen = HashSet::new();
    list.retain(|e| seen.insert(e.as_ref().map(|p| p.url.clone())));
    list.push(None);
    list
}

fn route_key(e: &Option<ProxyEntry>) -> String {
    e.as_ref().map_or_else(|| "direct".to_string(), |p| p.url.clone())
}

/// 为这个地址选线路：跳过连不上的代理和暂时标记为失败的线路。
fn choose(url: &url::Url) -> Option<ProxyEntry> {
    let s = shared();
    let mut st = s.state.lock().unwrap();
    let host = url.host_str().unwrap_or_default().to_string();
    let key = format!("{}://{}", url.scheme(), host);
    if st.wanted.insert(key) {
        s.wake.notify_all();
    }
    let all = candidates(&st, url);
    let now = Instant::now();
    let usable = |e: &&Option<ProxyEntry>| {
        let dead = e.as_ref().and_then(|p| host_port(&p.url)).is_some_and(|hp| st.alive.get(&hp) == Some(&false));
        let bad = st.bad.get(&format!("{host}|{}", route_key(e))).is_some_and(|until| *until > now);
        !dead && !bad
    };
    let chosen = all.iter().find(usable).cloned().unwrap_or_else(|| {
        // 每条都失败过：清掉这个地址的失败记录，从头再来。
        st.bad.retain(|k, _| !k.starts_with(&format!("{host}|")));
        all.iter()
            .find(|e| !e.as_ref().and_then(|p| host_port(&p.url)).is_some_and(|hp| st.alive.get(&hp) == Some(&false)))
            .cloned()
            .unwrap_or(None)
    });
    st.last.insert(host, route_key(&chosen));
    chosen
}

/// 请求在建立连接时失败：把刚才用的线路暂时标记为失败。返回是否还有别的线路（或 DNS）可以试。
pub fn note_failure(url: &url::Url) -> bool {
    let s = shared();
    let mut st = s.state.lock().unwrap();
    let host = url.host_str().unwrap_or_default().to_string();
    let Some(route) = st.last.get(&host).cloned() else { return false };
    let now = Instant::now();
    st.bad.insert(format!("{host}|{route}"), now + BAD_FOR);
    let mut more = false;
    if route == "direct" && st.doh_until.get(&host).map_or(true, |t| *t <= now) && host.parse::<IpAddr>().is_err() {
        st.doh_until.insert(host.clone(), now + DOH_FOR);
        st.bad.remove(&format!("{host}|direct"));
        more = true;
    }
    let all = candidates(&st, url);
    more |= all.iter().any(|e| {
        let k = format!("{host}|{}", route_key(e));
        st.bad.get(&k).map_or(true, |t| *t <= now)
            && !e.as_ref().and_then(|p| host_port(&p.url)).is_some_and(|hp| st.alive.get(&hp) == Some(&false))
    });
    s.wake.notify_all();
    more
}

/// 目前访问这个地址会走哪条线路（用于检测报告）。
pub fn current_route(url: &url::Url) -> Option<ProxyEntry> {
    choose(url)
}

// ---------- DNS ----------

struct SmartDns;

impl reqwest::dns::Resolve for SmartDns {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        Box::pin(async move {
            let addrs = resolve(&host).await;
            if addrs.is_empty() {
                return Err(format!("无法解析域名 {host}").into());
            }
            let iter: reqwest::dns::Addrs = Box::new(addrs.into_iter().map(|ip| SocketAddr::new(ip, 0)));
            Ok(iter)
        })
    }
}

fn prefers_doh(host: &str) -> bool {
    let st = shared().state.lock().unwrap();
    st.doh_until.get(host).is_some_and(|t| *t > Instant::now())
}

pub async fn system_lookup(host: &str) -> Vec<IpAddr> {
    let looked = tokio::time::timeout(Duration::from_secs(5), tokio::net::lookup_host((host, 0))).await;
    let mut out: Vec<IpAddr> = Vec::new();
    if let Ok(Ok(iter)) = looked {
        for a in iter {
            let ip = a.ip();
            if !ip.is_unspecified() && !out.contains(&ip) {
                out.push(ip);
            }
        }
    }
    out
}

async fn resolve(host: &str) -> Vec<IpAddr> {
    if let Ok(ip) = host.parse::<IpAddr>() {
        return vec![ip];
    }
    if prefers_doh(host) {
        let mut out = doh_lookup(host).await;
        for ip in system_lookup(host).await {
            if !out.contains(&ip) {
                out.push(ip);
            }
        }
        return out;
    }
    let sys = system_lookup(host).await;
    // 普通公网域名被解析到本机地址，几乎只可能是被劫持。
    let hijacked = host != "localhost" && !sys.is_empty() && sys.iter().all(|ip| ip.is_loopback());
    if sys.is_empty() || hijacked {
        return doh_lookup(host).await;
    }
    sys
}

fn doh_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(Duration::from_secs(4))
            .timeout(Duration::from_secs(6))
            .build()
            .expect("doh client")
    })
}

/// 加密 DNS：阿里 DNS 与 Cloudflare，直接访问 IP，取最先成功的一个。
pub async fn doh_lookup(host: &str) -> Vec<IpAddr> {
    if let Some((at, ips)) = shared().state.lock().unwrap().doh_cache.get(host) {
        if *at > Instant::now() {
            return ips.clone();
        }
    }
    let encoded: String = url::form_urlencoded::byte_serialize(host.as_bytes()).collect();
    let servers = [
        format!("https://223.5.5.5/resolve?name={encoded}&type=A"),
        format!("https://1.1.1.1/dns-query?name={encoded}&type=A"),
        format!("https://223.6.6.6/resolve?name={encoded}&type=A"),
    ];
    let queries = servers.into_iter().map(|u| {
        Box::pin(async move {
            let res = doh_client().get(&u).header("accept", "application/dns-json").send().await.map_err(|_| ())?;
            let v: serde_json::Value = res.json().await.map_err(|_| ())?;
            let mut ips = Vec::new();
            let mut ttl = 600u64;
            for a in v["Answer"].as_array().into_iter().flatten() {
                if a["type"].as_u64() == Some(1) {
                    if let Some(ip) = a["data"].as_str().and_then(|d| d.parse::<IpAddr>().ok()) {
                        ips.push(ip);
                        ttl = ttl.min(a["TTL"].as_u64().unwrap_or(600));
                    }
                }
            }
            if ips.is_empty() { Err(()) } else { Ok((ips, ttl)) }
        })
    });
    match futures_util::future::select_ok(queries).await {
        Ok(((ips, ttl), _)) => {
            let until = Instant::now() + Duration::from_secs(ttl.clamp(60, 600));
            shared().state.lock().unwrap().doh_cache.insert(host.to_string(), (until, ips.clone()));
            ips
        }
        Err(_) => Vec::new(),
    }
}

// ---------- 客户端 ----------

/// 给任意 ClientBuilder 装上自动线路和 DNS 兜底。
pub fn configure(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    builder
        .proxy(reqwest::Proxy::custom(|url| choose(url).map(|p| p.url)))
        .dns_resolver(Arc::new(SmartDns))
        .connect_timeout(CONNECT_TIMEOUT)
}

pub fn client_builder() -> reqwest::ClientBuilder {
    configure(reqwest::Client::builder())
}

pub fn client() -> reqwest::Client {
    client_builder().build().expect("http client")
}

/// 固定走某条线路（检测用）。
pub fn client_via(route: &Option<ProxyEntry>) -> reqwest::Client {
    let b = reqwest::Client::builder().dns_resolver(Arc::new(SmartDns)).connect_timeout(CONNECT_TIMEOUT).timeout(Duration::from_secs(20));
    let b = match route {
        Some(p) => match reqwest::Proxy::all(&p.url) {
            Ok(proxy) => b.proxy(proxy),
            Err(_) => b.no_proxy(),
        },
        None => b.no_proxy(),
    };
    b.redirect(reqwest::redirect::Policy::none()).build().expect("http client")
}

/// 连接阶段失败（请求还没发出去）才换线路重试，所以 POST 等请求也不会重复提交。
pub fn retryable(error: &reqwest::Error) -> bool {
    error.is_connect()
}

/// 发送请求；连接失败时换线路重试，最多 3 次。请求体是流（不能复制）时只发一次。
pub async fn send(request: reqwest::RequestBuilder) -> reqwest::Result<reqwest::Response> {
    let mut tries = 0;
    let mut request = request;
    loop {
        let Some(next) = request.try_clone() else { return request.send().await };
        match request.send().await {
            Err(error) if tries < 2 && retryable(&error) => {
                if !error.url().is_some_and(note_failure) {
                    return Err(error);
                }
                tries += 1;
                request = next;
            }
            other => return other,
        }
    }
}

/// `request.send_smart()`：等同于 `net::send(request)`。
pub trait SendExt {
    fn send_smart(self) -> impl std::future::Future<Output = reqwest::Result<reqwest::Response>> + Send;
}

impl SendExt for reqwest::RequestBuilder {
    fn send_smart(self) -> impl std::future::Future<Output = reqwest::Result<reqwest::Response>> + Send {
        send(self)
    }
}

/// 检测报告用：当前读到的系统设置、各代理是否可连。
pub fn snapshot(url: &url::Url) -> (SystemConfig, Vec<(Option<ProxyEntry>, Option<bool>)>) {
    let st = shared().state.lock().unwrap();
    let all = candidates(&st, url);
    let list = all
        .into_iter()
        .map(|e| {
            let alive = e.as_ref().and_then(|p| host_port(&p.url)).and_then(|hp| st.alive.get(&hp).copied());
            (e, alive)
        })
        .collect();
    (st.system.clone(), list)
}

/// 等后台线程至少完成一轮读取（最多 `wait`）。
pub fn wait_refreshed(wait: Duration) {
    let s = shared();
    let start = Instant::now();
    let mut st = s.state.lock().unwrap();
    while !st.refreshed && start.elapsed() < wait {
        st = s.wake.wait_timeout(st, Duration::from_millis(200)).unwrap().0;
    }
}

// ---------- 系统设置 ----------

#[cfg(windows)]
mod sys {
    use super::SystemConfig;
    use windows_sys::Win32::Foundation::GlobalFree;
    use windows_sys::Win32::Networking::WinHttp::*;

    unsafe fn take(p: *mut u16) -> Option<String> {
        if p.is_null() {
            return None;
        }
        let mut len = 0;
        while *p.add(len) != 0 {
            len += 1;
        }
        let s = String::from_utf16_lossy(std::slice::from_raw_parts(p, len));
        GlobalFree(p as _);
        Some(s).filter(|s| !s.trim().is_empty())
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub fn read_config() -> SystemConfig {
        unsafe {
            let mut ie = WINHTTP_CURRENT_USER_IE_PROXY_CONFIG::default();
            if WinHttpGetIEProxyConfigForCurrentUser(&mut ie) == 0 {
                return SystemConfig::default();
            }
            SystemConfig {
                auto_detect: ie.fAutoDetect != 0,
                pac_url: take(ie.lpszAutoConfigUrl),
                manual: take(ie.lpszProxy),
                bypass: take(ie.lpszProxyBypass),
            }
        }
    }

    /// 用 WinHTTP 计算 PAC / WPAD 结果。返回 None 表示没算出来（按没有自动代理处理）。
    pub fn pac_for(url: &str, cfg: &SystemConfig) -> Option<Vec<String>> {
        unsafe {
            let agent = wide("DJMLauncher");
            let session = WinHttpOpen(agent.as_ptr(), WINHTTP_ACCESS_TYPE_NO_PROXY, std::ptr::null(), std::ptr::null(), 0);
            if session.is_null() {
                return None;
            }
            WinHttpSetTimeouts(session, 3000, 3000, 3000, 3000);
            let pac = cfg.pac_url.as_deref().map(wide);
            let mut result = None;
            // 先试 PAC 地址，再试自动检测（WPAD）。
            let mut tries: Vec<(u32, *const u16)> = Vec::new();
            if let Some(p) = &pac {
                tries.push((WINHTTP_AUTOPROXY_CONFIG_URL, p.as_ptr()));
            }
            if cfg.auto_detect {
                tries.push((WINHTTP_AUTOPROXY_AUTO_DETECT, std::ptr::null()));
            }
            let target = wide(url);
            for (flags, pac_ptr) in tries {
                let mut opts = WINHTTP_AUTOPROXY_OPTIONS {
                    dwFlags: flags,
                    dwAutoDetectFlags: if flags == WINHTTP_AUTOPROXY_AUTO_DETECT { WINHTTP_AUTO_DETECT_TYPE_DHCP | WINHTTP_AUTO_DETECT_TYPE_DNS_A } else { 0 },
                    lpszAutoConfigUrl: pac_ptr,
                    lpvReserved: std::ptr::null_mut(),
                    dwReserved: 0,
                    fAutoLogonIfChallenged: 1,
                };
                let mut info = WINHTTP_PROXY_INFO::default();
                if WinHttpGetProxyForUrl(session, target.as_ptr(), &mut opts, &mut info) != 0 {
                    let proxy = take(info.lpszProxy);
                    let _ = take(info.lpszProxyBypass);
                    let list = if info.dwAccessType == WINHTTP_ACCESS_TYPE_NAMED_PROXY {
                        proxy
                            .unwrap_or_default()
                            .split([';', ' '])
                            .filter(|p| !p.trim().is_empty())
                            .filter_map(|p| super::parse_manual(p, "https"))
                            .collect()
                    } else {
                        Vec::new()
                    };
                    result = Some(list);
                    break;
                }
            }
            WinHttpCloseHandle(session);
            result
        }
    }
}

#[cfg(not(windows))]
mod sys {
    use super::SystemConfig;
    pub fn read_config() -> SystemConfig {
        SystemConfig::default()
    }
    pub fn pac_for(_url: &str, _cfg: &SystemConfig) -> Option<Vec<String>> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_manual_proxy_forms() {
        assert_eq!(parse_manual("127.0.0.1:7890", "https").as_deref(), Some("http://127.0.0.1:7890"));
        assert_eq!(parse_manual("http=1.2.3.4:80;https=5.6.7.8:443", "https").as_deref(), Some("http://5.6.7.8:443"));
        assert_eq!(parse_manual("http=1.2.3.4:80", "https").as_deref(), Some("http://1.2.3.4:80"));
        assert_eq!(parse_manual("socks=127.0.0.1:10808", "https").as_deref(), Some("socks5h://127.0.0.1:10808"));
        assert_eq!(parse_manual("socks5://127.0.0.1:1080", "https").as_deref(), Some("socks5h://127.0.0.1:1080"));
        assert_eq!(parse_manual("", "https"), None);
    }

    #[test]
    fn bypass_rules() {
        assert!(manual_bypassed("<local>", "intranet"));
        assert!(!manual_bypassed("<local>", "djm.pheobe.net"));
        assert!(manual_bypassed("*.pheobe.net;10.*", "djm.pheobe.net"));
        assert!(manual_bypassed("10.*", "10.0.0.1"));
        assert!(!manual_bypassed("*.example.com", "djm.pheobe.net"));
        assert!(manual_bypassed("", "127.0.0.1"));
    }

    #[test]
    fn dead_proxy_falls_back_to_direct_and_failures_rotate() {
        let url = url::Url::parse("https://rotate.test/x").unwrap();
        {
            let mut st = shared().state.lock().unwrap();
            st.system = SystemConfig { manual: Some("127.0.0.1:1".into()), ..Default::default() };
            st.alive.insert("127.0.0.1:1".into(), false);
        }
        assert_eq!(choose(&url), None, "代理端口连不上时直连");
        {
            let mut st = shared().state.lock().unwrap();
            st.alive.insert("127.0.0.1:1".into(), true);
        }
        assert_eq!(choose(&url).map(|p| p.url).as_deref(), Some("http://127.0.0.1:1"));
        assert!(note_failure(&url), "代理失败后还能直连");
        assert_eq!(choose(&url), None);
        assert!(note_failure(&url), "直连失败后改用加密 DNS 再试一次");
        assert_eq!(choose(&url), None);
        // 再失败：代理和直连都标记过，清空后从代理开始。
        note_failure(&url);
        assert!(choose(&url).is_some());
        shared().state.lock().unwrap().system = SystemConfig::default();
    }
}
