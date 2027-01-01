import test from "node:test";
import assert from "node:assert/strict";
import {minor,decodeAccounting} from "../public/shell/dom.js";
test("browser preserves i64 and rejects unsafe or ambiguous minor units",()=>{
 for(const x of ["9223372036854775807","-9223372036854775808",0,15]){
   const v={items:[{amount_minor:x}]};
   decodeAccounting("/api/fixture",v);
   assert.equal(v.items[0].amount_minor,BigInt(x));
 }
 for(const bad of [null,false,"","01","-0","1e4",0.1,-0,2**53,"9223372036854775808","-9223372036854775809"])assert.throws(()=>minor(bad));
});
test("accounting responses reject malformed rows and retain display decimals",()=>{
 const row={id:"a",state:"COMPLETED",description:"x",currency:"GBP",amount:"-123.45",revision:"9007199254740993",fee:null};
 assert.deepEqual(decodeAccounting("/api/bank",[row]),[row]);
 for(const bad of [{amount:15},{revision:0},{fee:""},{description:null}])assert.throws(()=>decodeAccounting("/api/bank",[{...row,...bad}]));
 assert.throws(()=>decodeAccounting("/api/documents",{}));
});
