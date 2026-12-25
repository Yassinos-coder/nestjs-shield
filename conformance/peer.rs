//! Standalone reference peer for the v2 contract. Only connects to disposable loopback Redis.
use std::io::{BufRead, BufReader, Write};
use std::net::{IpAddr, Ipv6Addr, TcpStream};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn main() {
    let args: Vec<_> = std::env::args().collect();
    let port = args[1].parse::<u16>().unwrap();
    let prefix = &args[2];
    assert!(prefix.starts_with("shield-test:"));
    let tracker = match args[3].parse::<IpAddr>().unwrap() {
        IpAddr::V4(ip) => ip.to_string(),
        IpAddr::V6(ip) => match ip.to_ipv4_mapped() {
            Some(v4) => v4.to_string(),
            None => Ipv6Addr::from(u128::from(ip) & (u128::MAX << 64)).to_string(),
        },
    };
    let key = format!("{prefix}:shield:ban:{tracker}");
    let mut socket = TcpStream::connect(("127.0.0.1", port)).unwrap();
    socket.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis();
    let mut line = String::new();
    if args[4] == "write" {
        write!(socket, "SET {key} {} PX 60000\r\n", now + 60000).unwrap();
        BufReader::new(socket).read_line(&mut line).unwrap();
        assert_eq!(line, "+OK\r\n");
        return;
    }
    write!(socket, "GET {key}\r\n").unwrap();
    let mut reader = BufReader::new(socket);
    reader.read_line(&mut line).unwrap();
    assert!(line.starts_with('$') && !line.starts_with("$-"));
    line.clear();
    reader.read_line(&mut line).unwrap();
    assert!(line.trim().parse::<u128>().unwrap() > now);
}
