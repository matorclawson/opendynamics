// Read-only local simulations. No database handles, model code or payment authority.
use crate::{Result, hash};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::io::Read;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Allocation {
    lines: Vec<i64>,
    settled_minor: i64,
}
impl Allocation {
    fn allocate(&self) -> Result<Vec<i64>> {
        let sign = i128::from(self.settled_minor.signum());
        if self.lines.is_empty()
            || sign == 0
            || self
                .lines
                .iter()
                .any(|v| *v != 0 && i128::from(v.signum()) != sign)
        {
            return Err("one nonzero settlement and same-sign lines required".into());
        }
        let total = self
            .lines
            .iter()
            .try_fold(0i128, |s, v| s.checked_add(i128::from(*v).abs()))
            .ok_or("total overflow")?;
        if total == 0 {
            return Err("no principal".into());
        }
        let target = i128::from(self.settled_minor).abs();
        let mut left = target;
        let mut ranked = Vec::new();
        let mut amounts = Vec::new();
        for (i, x) in self.lines.iter().enumerate() {
            let n = i128::from(*x).abs() * target;
            amounts.push(n / total);
            left -= n / total;
            ranked.push((std::cmp::Reverse(n % total), i));
        }
        ranked.sort_unstable();
        for (_, idx) in ranked.into_iter().take(usize::try_from(left)?) {
            amounts[idx] += 1
        }
        if amounts.iter().sum::<i128>() != target {
            return Err("allocation mismatch".into());
        }
        amounts
            .into_iter()
            .map(|v| Ok(i64::try_from(sign * v)?))
            .collect()
    }
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Rule {
    company: String,
    currency: String,
    descriptor: String,
    account: String,
    max_bps: u16,
    max_fee_minor: i64,
    gross_cap_minor: i64,
    revision: u64,
}
#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
struct Item {
    id: String,
    version: u64,
    company: String,
    currency: String,
    descriptor: String,
    principal: i64,
    fee: i64,
    settled: i64,
    evidence_sha256: String,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Batch {
    rule: Rule,
    items: Vec<Item>,
}
impl Batch {
    fn evaluate(&self) -> Result<Value> {
        let r = &self.rule;
        if self.items.is_empty()
            || r.company.trim().is_empty()
            || r.descriptor.trim().is_empty()
            || r.account.trim().is_empty()
            || r.revision == 0
            || r.max_bps > 10000
            || r.max_fee_minor <= 0
            || r.gross_cap_minor <= 0
            || !matches!(r.currency.as_str(), "EUR" | "USD" | "GBP" | "MXN" | "SGD")
        {
            return Err("invalid rule or empty batch".into());
        }
        let mut seen = std::collections::BTreeSet::new();
        let mut rejected = Vec::new();
        let mut gross = 0i128;
        let mut peak = 0i64;
        for x in &self.items {
            if x.id.trim().is_empty() || !seen.insert(&x.id) {
                return Err("missing or duplicate item identifier".into());
            }
            let fee = i128::from(x.fee);
            let principal = i128::from(x.principal);
            let reason = if x.version == 0
                || x.evidence_sha256.len() != 64
                || !x
                    .evidence_sha256
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            {
                "invalid evidence reference"
            } else if x.company != r.company
                || x.currency != r.currency
                || x.descriptor != r.descriptor
            {
                "outside rule"
            } else if principal <= 0 || fee < 0 {
                "unsupported sign"
            } else if principal + fee != i128::from(x.settled) {
                "unexplained residual"
            } else if x.fee > r.max_fee_minor || fee * 10000 > principal * i128::from(r.max_bps) {
                "fee cap"
            } else {
                gross = gross.checked_add(fee).ok_or("exposure overflow")?;
                peak = peak.max(x.fee);
                continue;
            };
            rejected.push(json!({"id":x.id,"reason":reason}));
        }
        let summary = json!({"checked":self.items.len(),"matched":self.items.len()-rejected.len(),"exceptions":rejected,
       "within_gross_cap":gross<=i128::from(r.gross_cap_minor),"matched_gross_fee_minor":gross.to_string(),"matched_max_fee_minor":peak.to_string(),
       "all_checks_pass":rejected.is_empty()&&gross<=i128::from(r.gross_cap_minor)});
        let digest = hash(&serde_json::to_vec(&(
            "ac.zeo.opendynamics.fee-preview.v1",
            self,
            &summary,
        ))?);
        Ok(json!({"preview_only":true,"digest":digest,"summary":summary}))
    }
}
pub fn run(kind: &str) -> Result<()> {
    let mut data = Vec::new();
    std::io::stdin().take(8388609).read_to_end(&mut data)?;
    if data.len() > 8388608 {
        return Err("input exceeds 8 MiB".into());
    }
    let response = match kind {
        "fees" => serde_json::from_slice::<Batch>(&data)?.evaluate()?,
        "fx" => {
            let x = serde_json::from_slice::<Allocation>(&data)?;
            json!({"preview_only":true,"allocated_minor":x.allocate()?.iter().map(ToString::to_string).collect::<Vec<_>>()})
        }
        _ => return Err("expected fees or fx".into()),
    };
    println!("{response}");
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_residuals() {
        let f = |lines: Vec<i64>, settled_minor| {
            Allocation {
                lines,
                settled_minor,
            }
            .allocate()
        };
        assert_eq!(f(vec![1433, 2917, 5650], 7894).unwrap(), [1131, 2303, 4460]);
        assert_eq!(f(vec![1, 1, 1], 2).unwrap(), [1, 1, 0]);
        assert_eq!(f(vec![-1, -1, -1], -2).unwrap(), [-1, -1, 0]);
        assert_eq!(f(vec![i64::MIN], i64::MIN).unwrap(), [i64::MIN]);
        assert!(f(vec![1, -1], 1).is_err() && f(vec![0], 1).is_err());
        for n in 1..500 {
            let v = f(vec![0, n, 2 * n, 4 * n], n * 13).unwrap();
            assert_eq!(v.iter().sum::<i64>(), n * 13)
        }
    }
    #[test]
    fn every_fee_and_version_is_bound() {
        let rule = Rule {
            company: "a".into(),
            currency: "GBP".into(),
            account: "fees".into(),
            descriptor: "F".into(),
            revision: 1,
            max_bps: 50,
            max_fee_minor: 50,
            gross_cap_minor: 100000,
        };
        let items = (0..2000)
            .map(|i| Item {
                id: i.to_string(),
                version: 1,
                company: "a".into(),
                currency: "GBP".into(),
                descriptor: "F".into(),
                principal: 10000,
                fee: 50,
                settled: 10050,
                evidence_sha256: hash(i.to_string().as_bytes()),
            })
            .collect();
        let mut b = Batch { rule, items };
        let first = b.evaluate().unwrap();
        assert_eq!(first["summary"]["all_checks_pass"], true);
        b.items[999].version += 1;
        assert_ne!(first["digest"], b.evaluate().unwrap()["digest"]);
        b.rule.gross_cap_minor -= 1;
        assert_eq!(b.evaluate().unwrap()["summary"]["all_checks_pass"], false);
        b.items[1999].settled += 1;
        b.items[0].currency = "EUR".into();
        b.items[1].principal -= 1;
        b.items[1].settled -= 1;
        let result = b.evaluate().unwrap();
        assert_eq!(result["summary"]["matched"], 1997);
        assert_eq!(result["summary"]["all_checks_pass"], false);
        b.items.push(b.items[0].clone());
        assert!(b.evaluate().is_err());
    }
}
