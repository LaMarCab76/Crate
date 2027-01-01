mod exports;
mod matching;
mod title;

use std::io::{self, Read, Write};

fn run() -> Result<(), &'static str> {
    let mut data = Vec::new();
    io::stdin()
        .lock()
        .take(256 * 1024 * 1024 + 1)
        .read_to_end(&mut data)
        .map_err(|_| "input")?;
    if data.len() > 256 * 1024 * 1024 {
        return Err("size");
    }
    let mut output = io::BufWriter::new(io::stdout().lock());
    match std::env::args().nth(1).as_deref() {
        Some("spotify-json") => serde_json::to_writer(&mut output, &exports::spotify(&data)?),
        Some("apple-xml") => serde_json::to_writer(&mut output, &exports::apple(&data)?),
        Some("match") => {
            let request = serde_json::from_slice(&data).map_err(|_| "request")?;
            drop(data);
            serde_json::to_writer(&mut output, &matching::compare(request)?)
        }
        _ => return Err("command"),
    }
    .map_err(|_| "output")?;
    output.flush().map_err(|_| "output")
}

fn main() {
    if let Err(code) = run() {
        eprintln!("{code}");
        std::process::exit(1);
    }
}
