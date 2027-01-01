import test from "node:test";
import assert from "node:assert/strict";
import { parseCsv, readRevolutCsv } from "../src/revolut-csv.ts";

const H = "ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency";
const csv = (...rows: string[]) => Buffer.from([H, ...rows].join("\r\n") + "\r\n");

test("quoted fields, BOM and exact signed minor units", () => {
  assert.deepEqual(parseCsv('a,"b,""c""\nd",\n'), [["a", 'b,"c"\nd', ""]]);
  const [leg] = readRevolutCsv(Buffer.from(`\uFEFF${H}\nx,2026-03-01 10:00:00,COMPLETED,"Hetzner, DE",-92233720368547758.07,0.5,EUR\n`));
  assert.equal(leg!.amount, -(2n ** 63n - 1n));
  assert.equal(leg!.fee, 50n);
  assert.equal(leg!.bookedDate, "2026-03-01");
});
test("anything unexpected fails the whole file", () => {
  const good = "x,2026-03-01,COMPLETED,d,-1.00,0,SGD";
  for (const bad of [
    "y,2026-03-01,COMPLETED,d,-1.005,0,SGD", "y,2026-03-01,COMPLETED,d,1e3,0,SGD", "y,2026-03-01,COMPLETED,d,-1,0,JPY",
    "y,,COMPLETED,d,-1,0,SGD", "y,2026-02-30,COMPLETED,d,-1,0,SGD", "y,01/03/2026,COMPLETED,d,-1,0,SGD", "y,2026-03-01,COMPLETED,d,-1,0", good,
    'y,2026-03-01,COMPLETED,"d,-1,0,SGD', 'y,2026-03-01,COMPLETED,d"e,-1,0,SGD',
  ]) assert.throws(() => readRevolutCsv(csv(good, bad)), RangeError, bad);
  assert.throws(() => readRevolutCsv(Buffer.from("ID,Amount\n1,2\n")), /missing columns/);
  assert.throws(() => readRevolutCsv(Buffer.from([0xff, 0xfe])), TypeError);
  assert.equal(readRevolutCsv(csv(good, "x,2026-03-01,COMPLETED,d,1.00,0,EUR")).length, 2, "two legs of one exchange");
});

test("absence, explicit zero and a nonzero fee remain distinct",()=>{
 const values=readRevolutCsv(csv(...["","0.00","0.15"].map((v,i)=>i+",2026-01-01,COMPLETED,Vendor,-200.15,"+v+",GBP")));
 assert.deepEqual(values.map(v=>v.fee),[null,0n,15n]);
});
