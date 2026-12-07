const test=require("node:test");
const assert=require("node:assert/strict");
const {parseStatement,infer,classify}=require("../reasoning");
test("parses category fact",()=>{const x=parseStatement("Akira es una perrita");assert.equal(x.subject,"akira");assert.equal(x.object,"perrita");assert.equal(x.kind,"fact")});
test("parses universal rule",()=>{const x=parseStatement("Todos los perros son animales");assert.equal(x.kind,"rule");assert.equal(x.subject,"perro");assert.equal(x.object,"animal")});
test("learning command is recognized",()=>assert.equal(classify("Aprende que el agua moja").type,"learn"));
test("unverified premises remain hypotheses",()=>{const x=infer([{id:1,kind:"fact",subject:"akira",predicate:"is_a",object:"perro",status:"hypothesis"},{id:2,kind:"rule",subject:"perro",predicate:"is_a",object:"animal",status:"hypothesis"}]);assert.ok(x.some(v=>v.subject==="akira"&&v.object==="animal"&&v.status==="hypothesis"))});
test("verified premises yield a marked inference, not a new verified fact",()=>{const x=infer([{id:1,kind:"fact",subject:"a",predicate:"is_a",object:"b",status:"verified"},{id:2,kind:"fact",subject:"b",predicate:"is_a",object:"c",status:"verified"}]);assert.ok(x.some(v=>v.subject==="a"&&v.object==="c"&&v.status==="inferred"))});