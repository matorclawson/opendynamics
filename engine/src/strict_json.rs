// Validate before typed deserialization. Never round an integer through f64.
// Strings use serde_json's scalar-validating String decoder, including keys.
use std::collections::BTreeSet;
type Check<T = ()> = Result<T, &'static str>;

pub fn validate(bytes: &[u8]) -> Check {
    if bytes.len() > 65536 {
        return Err("input too large");
    }
    std::str::from_utf8(bytes).map_err(|_| "invalid UTF-8")?;
    let mut p = Parser(bytes);
    p.value(0)?;
    p.ws();
    if !p.0.is_empty() {
        return Err("trailing input");
    }
    Ok(())
}
struct Parser<'a>(&'a [u8]);
impl Parser<'_> {
    fn ws(&mut self) {
        while matches!(self.0.first(), Some(b' ' | b'\n' | b'\r' | b'\t')) {
            self.0 = &self.0[1..]
        }
    }
    fn eat(&mut self, c: u8) -> bool {
        if self.0.first() == Some(&c) {
            self.0 = &self.0[1..];
            true
        } else {
            false
        }
    }
    fn string(&mut self) -> Check<String> {
        if self.0.first() != Some(&b'"') {
            return Err("expected string");
        }
        let mut iter = serde_json::Deserializer::from_slice(self.0).into_iter::<String>();
        let s = iter
            .next()
            .ok_or("missing string")?
            .map_err(|_| "invalid string")?;
        self.0 = &self.0[iter.byte_offset()..];
        Ok(s)
    }
    fn value(&mut self, depth: usize) -> Check {
        self.ws();
        match self.0.first() {
            Some(b'{' | b'[') => {
                if depth >= 4 {
                    return Err("too deep");
                }
                let object = self.eat(b'{');
                let end = if object {
                    b'}'
                } else {
                    self.eat(b'[');
                    b']'
                };
                self.ws();
                if self.eat(end) {
                    return Ok(());
                }
                let mut keys = BTreeSet::new();
                loop {
                    self.ws();
                    if object {
                        if !keys.insert(self.string()?) {
                            return Err("duplicate key");
                        }
                        self.ws();
                        if !self.eat(b':') {
                            return Err("expected colon");
                        }
                    }
                    self.value(depth + 1)?;
                    self.ws();
                    if self.eat(end) {
                        break;
                    }
                    if !self.eat(b',') {
                        return Err("expected comma");
                    }
                }
            }
            Some(b'"') => {
                self.string()?;
            }
            Some(b'-' | b'0'..=b'9') => {
                if self.eat(b'-') && self.0.first() == Some(&b'0') {
                    return Err("negative zero");
                }
                if !self.eat(b'0') {
                    let start = self.0.len();
                    while self.0.first().is_some_and(u8::is_ascii_digit) {
                        self.0 = &self.0[1..]
                    }
                    if self.0.len() == start {
                        return Err("invalid integer");
                    }
                }
            }
            _ => {
                self.0 = self
                    .0
                    .strip_prefix(b"true")
                    .or_else(|| self.0.strip_prefix(b"false"))
                    .or_else(|| self.0.strip_prefix(b"null"))
                    .ok_or("invalid value")?;
            }
        }
        Ok(())
    }
}
#[test]
fn shared_vectors() {
    let vectors: Vec<(String, bool)> = serde_json::from_str(include_str!(
        "../../packages/ledger/test/strict-vectors.json"
    ))
    .unwrap();
    for (input, ok) in vectors {
        assert_eq!(validate(input.as_bytes()).is_ok(), ok, "{input}")
    }
    assert!(validate(&[0xff]).is_err());
    let mut bytes = vec![b' '; 65536];
    bytes[0] = b'1';
    validate(&bytes).unwrap();
    bytes.push(b' ');
    assert!(validate(&bytes).is_err());
}
