import assert from "node:assert/strict";
import {readdir, readFile} from "node:fs/promises";
import {join} from "node:path";
import {test} from "node:test";
import {sha256} from "@noble/hashes/sha2.js";
import {applyModule, buildCfwRofs2, cookFolder, coreVersion, fetchModule, loadModule, moduleFromFiles, unlockCoreRofs2} from "../cfwmod.js";
import {crc32, forceCrc32} from "../crc32.js";
import {inspectFirmware} from "../firmware.js";
import {extractCookerImage, inspectCooker} from "../fwcooker.js";
import {buildRofs, listRofs, openRofs, putRofsFile} from "../rofs.js";

const hex=(b)=>Array.from(b, (x)=>x.toString(16).padStart(2, "0")).join("");
const text=(s)=>new TextEncoder().encode(s);

function emptyRofs(){
	const b=new Uint8Array(64), d=new DataView(b.buffer);
	b.set([82, 79, 70, 83, 48]);
	d.setUint16(6, 0x200, true);
	d.setUint32(8, 48, true);
	d.setUint32(12, 16, true);
	d.setUint32(16, 64, true);
	d.setUint32(36, 64, true);
	d.setUint32(44, 1<<20, true);
	d.setUint16(48, 12, true);
	b[50]=0xff;
	b[51]=12;
	return b;
}

async function base(files){
	const tree=await openRofs(new Blob([emptyRofs()]));
	for(const [p, v] of Object.entries(files)){await putRofsFile(tree, p, new Blob([v]));}
	return buildRofs(tree);
}

function module({add={}, replace={}, tags={}, version="7", corrupt}={}){
	const files=new Map(), lines=["e6cfw-module 1", "version "+version, "core 111.140.0058"];
	for(const [verb, list] of [["add", add], ["replace", replace]]){
		for(const [p, v] of Object.entries(list)){
			files.set("files"+p, new Blob([p===corrupt ? text(v+"!") : text(v)]));
			lines.push(verb+" "+hex(sha256(text(v)))+" "+p+(tags[p] ? " "+tags[p] : ""));
		}
	}
	files.set("module.txt", new Blob([lines.join("\n")+"\n"]));
	return files;
}

const cfw={
	add: {"/sys/bin/e6boot_0xe1000090.exe": "menu", "/resource/e6cfw.version": "7\n"},
	replace: {"/resource/apps/Startup.mbm": "logo"},
	tags: {"/resource/apps/Startup.mbm": "splash"},
};
const stock={"/resource/apps/Startup.mbm": "hands", "/sys/bin/other.dll": "other"};
async function read(tree, path){
	let e=tree.root;
	for(const part of path.slice(1).split("/")){e=e?.children?.get(part.toLowerCase());}
	return e?.data ? e.data.text() : undefined;
}

test("loads a module and checks every file against module.txt", async ()=>{
	const mod=await loadModule(module(cfw));
	assert.equal(mod.version, "7");
	assert.equal(mod.core, "111.140.0058");
	assert.deepEqual([...mod.add.keys()], Object.keys(cfw.add));
	assert.equal(mod.optional.get("/resource/apps/Startup.mbm"), "splash");
	await assert.rejects(loadModule(module({...cfw, corrupt: "/resource/e6cfw.version"})), /doesn't match module.txt/);
	const missing=module(cfw);
	missing.delete("files/sys/bin/e6boot_0xe1000090.exe");
	await assert.rejects(loadModule(missing), /file missing/);
	const other=module(cfw);
	other.set("module.txt", new Blob(["e6cfw-module 2\n"]));
	await assert.rejects(loadModule(other), /not a format 1 module/);
	const escape=module(cfw);
	escape.set("module.txt", new Blob(["e6cfw-module 1\nadd "+"0".repeat(64)+" sys/bin/x\n"]));
	await assert.rejects(loadModule(escape), /bad line/);
});

test("adds and replaces only the module's files", async ()=>{
	const {image, report}=await applyModule(await base(stock), await loadModule(module(cfw)));
	const tree=await openRofs(image);
	assert.equal(await read(tree, "/sys/bin/e6boot_0xe1000090.exe"), "menu");
	assert.equal(await read(tree, "/resource/apps/Startup.mbm"), "logo");
	assert.equal(await read(tree, "/sys/bin/other.dll"), "other");
	assert.equal(report.previous, null);
	assert.deepEqual(report.added, ["/resource/e6cfw.version", "/sys/bin/e6boot_0xe1000090.exe"]);
	assert.deepEqual(report.replaced, ["/resource/apps/Startup.mbm"]);
	assert.equal(report.built.files, report.base.files+2);
});

test("keeps the base's splash when asked", async ()=>{
	const {image, report}=await applyModule(await base(stock), await loadModule(module(cfw)), {keep: ["splash"]});
	assert.equal(await read(await openRofs(image), "/resource/apps/Startup.mbm"), "hands");
	assert.deepEqual(report.kept, ["/resource/apps/Startup.mbm"]);
});

test("refuses a base that clashes, replaces an earlier cfw's files", async ()=>{
	const mod=await loadModule(module(cfw));
	await assert.rejects(applyModule(new Blob([new Uint8Array(64)]), mod), /unsupported image signature/);
	const ldd=await loadModule(module({...cfw, add: {...cfw.add, "/sys/bin/e6bfix.ldd": "driver"}}));
	await assert.rejects(applyModule(await base({...stock, "/sys/bin/E6BFIX.LDD": "theirs"}), ldd), /already in the base: \/sys\/bin\/e6bfix.ldd/);
	const reqReplace=await loadModule(module({...cfw, tags: {}}));
	await assert.rejects(applyModule(await base({"/sys/bin/other.dll": "other"}), reqReplace), /not in the base: \/resource\/apps\/Startup.mbm/);
	const optAdded=await applyModule(await base({"/sys/bin/other.dll": "other"}), mod);
	assert.equal(await read(await openRofs(optAdded.image), "/resource/apps/Startup.mbm"), "logo");
	assert.deepEqual(optAdded.report.added, ["/resource/apps/Startup.mbm", "/resource/e6cfw.version", "/sys/bin/e6boot_0xe1000090.exe"]);
	const again=await applyModule(await base({...stock, "/sys/bin/e6boot_0xe1000090.exe": "old menu"}), mod);
	assert.equal(again.report.previous, "4 or older");
	assert.deepEqual(again.report.added, ["/resource/e6cfw.version"]);
	assert.equal(await read(await openRofs(again.image), "/sys/bin/e6boot_0xe1000090.exe"), "menu");
	const twice=await applyModule(again.image, await loadModule(module({...cfw, version: "8"})));
	assert.equal(twice.report.previous, "7");
	assert.deepEqual(twice.report.added, []);
	assert.deepEqual(listRofs(await openRofs(twice.image)), listRofs(await openRofs(again.image)));
});

test("crc32 matches the standard check value and gets forced to any target", async ()=>{
	assert.equal(await crc32(new Blob(["123456789"])), 0xcbf43926);
	const data=new Uint8Array(3<<20).map((_, i)=>i*7+(i>>9));
	for(const target of [0, 0xffffffff, 0xcbf43926, 0x80000001]){
		const out=await forceCrc32(new Blob([data]), target);
		assert.equal(await crc32(out), target);
		const b=new Uint8Array(await out.arrayBuffer());
		assert.deepEqual(b.subarray(0, 17), data.subarray(0, 17));
		assert.deepEqual(b.subarray(21), data.subarray(21));
	}
	await assert.rejects(forceCrc32(new Blob(["short"]), 0), /outside the file/);
});

test("takes a module from a picked folder or from the page's server", async ()=>{
	const files=module(cfw);
	const picked=[...files].map(([rel, blob])=>Object.assign(new File([blob], rel.split("/").at(-1)), {webkitRelativePath: "e6cfw-module-7/"+rel}));
	assert.equal((await loadModule(moduleFromFiles(picked))).version, "7");
	const asked=[];
	const fetch=async (u)=>{
		const rel=decodeURIComponent(new URL(u).pathname.replace(/^\/m\//, ""));
		asked.push(rel);
		return files.has(rel) ? new Response(files.get(rel)) : new Response("", {status: 404});
	};
	const mod=await fetchModule("http://x/m/", {fetch});
	assert.equal(mod.add.size, 2);
	assert.deepEqual(asked.sort(), [...files.keys()].sort());
	files.delete("files/resource/e6cfw.version");
	await assert.rejects(fetchModule("http://x/m/", {fetch}), /can't fetch files\/resource\/e6cfw.version: 404/);
	files.set("module.txt", new Blob(["e6cfw-module 1\nadd "+"0".repeat(64)+" /../../etc/passwd\n"]));
	await assert.rejects(fetchModule("http://x/m/", {fetch}), /bad line/);
});

test("unlocks SOS+ROFS2 -> SOS,ROFS2 in stock core and leaves 2C core unchanged", async ()=>{
	function makeRecord(payload, {address=0x140000, marker=0x54, kind=0x17}={}){
		const prefix=Uint8Array.of(marker, 1, kind, 14);
		const header=new Uint8Array(14), v=new DataView(header.buffer);
		let sum16=0;
		for(let i=0; i<payload.length; i+=2){sum16^=(payload[i]<<8)|payload[i+1];}
		v.setUint16(3, sum16, false);
		v.setUint32(6, payload.length, false);
		v.setUint32(10, address, false);
		const s=[...prefix.subarray(1), ...header].reduce((a, b)=>a+b, 0);
		return new Blob([prefix, header, Uint8Array.of(255-(s&255)), payload]);
	}
	function makeCore(rofs2Name){
		const toc=new Uint8Array(96).fill(0xff), v=new DataView(toc.buffer);
		const put=(idx, start, len, name)=>{
			const off=idx*32;
			toc.fill(0, off, off+32);
			v.setUint32(off, start, true);
			v.setUint32(off+4, len, true);
			for(let i=0; i<name.length; i++){toc[off+20+i]=name.charCodeAt(i);}
		};
		put(0, 0x01280000, 0x0170e000, "SOS+CORE");
		put(1, 0x0cb40000, 0x03b40000, rofs2Name);
		// FPSX header with 20-byte TLV 0xf4 so offset 17..20 sits safely inside it
		const hdr=new Uint8Array(5+4+2+20);
		const hv=new DataView(hdr.buffer);
		hdr[0]=0xb2;
		hv.setUint32(1, hdr.length-5, false);
		hv.setUint32(5, 1, false);
		hdr[9]=0xf4;
		hdr[10]=20;
		return new Blob([hdr, makeRecord(toc, {address: 0x140000})]);
	}
	const stockCore=makeCore("SOS+ROFS2");
	const want=await crc32(stockCore);
	const res=await unlockCoreRofs2(stockCore);
	assert.equal(res.unlocked, true);
	assert.equal(res.oldFlag, 0x2b);
	assert.equal(res.flag, 0x2c);
	assert.deepEqual(res.range, {start: 0x0cc80000, end: 0x107c0000});
	assert.equal(await crc32(res.fpsx), want);
	const parsed=await inspectFirmware(res.fpsx);
	const rec=parsed.flash_records[0];
	const tocBytes=new Uint8Array(await res.fpsx.slice(rec.data_offset, rec.data_offset+rec.size).arrayBuffer());
	assert.equal(String.fromCharCode(...tocBytes.subarray(52, 61)), "SOS,ROFS2");
	// Non-standard TLV order before 0xf4: CRC compensation still lands inside TLV 0xf4, not clobbering earlier TLVs
	const toc2=new Uint8Array(96).fill(0xff), v2=new DataView(toc2.buffer);
	toc2.fill(0, 0, 64);
	v2.setUint32(0, 0x01280000, true); v2.setUint32(4, 0x0170e000, true);
	for(let i=0; i<8; i++){toc2[20+i]="SOS+CORE".charCodeAt(i);}
	v2.setUint32(32, 0x0cb40000, true); v2.setUint32(36, 0x03b40000, true);
	for(let i=0; i<9; i++){toc2[52+i]="SOS+ROFS2".charCodeAt(i);}
	const hdr2=new Uint8Array(5+4+2+12+2+16);
	const hv2=new DataView(hdr2.buffer);
	hdr2[0]=0xb2; hv2.setUint32(1, hdr2.length-5, false); hv2.setUint32(5, 2, false);
	hdr2[9]=0xc2; hdr2[10]=12; hdr2.fill(0x55, 11, 23);
	hdr2[23]=0xf4; hdr2[24]=16; hdr2.fill(0x41, 25, 41);
	const shiftedCore=new Blob([hdr2, makeRecord(toc2, {address: 0x140000})]);
	const shiftedWant=await crc32(shiftedCore);
	const shiftedOut=await unlockCoreRofs2(shiftedCore);
	assert.equal(await crc32(shiftedOut.fpsx), shiftedWant);
	const shiftedHdr=new Uint8Array(await shiftedOut.fpsx.slice(0, hdr2.length).arrayBuffer());
	assert.deepEqual(shiftedHdr.subarray(9, 25), hdr2.subarray(9, 25));
	// Already unlocked core is left untouched
	const again=await unlockCoreRofs2(res.fpsx);
	assert.equal(again.unlocked, false);
	assert.equal(again.fpsx, res.fpsx);
	assert.deepEqual(again.range, {start: 0x0cc80000, end: 0x107c0000});
});

test("grows a tight rofs2 fpsx into C8 partition space when applying a module", async ()=>{
	const img=new Uint8Array(await (await base(stock)).arrayBuffer());
	const chunk=1024;
	const padLen=(chunk-(img.length%chunk))%chunk;
	const firstRecPayload=new Uint8Array(img.length+padLen).fill(0xff);
	firstRecPayload.set(img);
	const prefix=Uint8Array.of(0x54, 1, 0x17, 14);
	const rh=new Uint8Array(14), rv=new DataView(rh.buffer);
	rh[1]=3;
	let sum16=0;
	for(let i=0; i<firstRecPayload.length; i+=2){sum16^=(firstRecPayload[i]<<8)|firstRecPayload[i+1];}
	rv.setUint16(3, sum16, false);
	rv.setUint32(6, firstRecPayload.length, false);
	rv.setUint32(10, 0x0cc80400, false);
	const s=[...prefix.subarray(1), ...rh].reduce((a, b)=>a+b, 0);
	const c8=Uint8Array.of(0x01, 0x12, 0x0b, 0x00, 0x03, 0x00, 0x0c, 0xc8, 0x00, 0x00, 0x0c, 0xc9, 0xff, 0xff);
	const hdr=new Uint8Array(5+4+2+20+2+c8.length);
	const hv=new DataView(hdr.buffer);
	hdr[0]=0xb2;
	hv.setUint32(1, hdr.length-5, false);
	hv.setUint32(5, 2, false);
	hdr[9]=0xf4; hdr[10]=20;
	hdr[31]=0xc8; hdr[32]=c8.length; hdr.set(c8, 33);
	const tightFpsx=new Blob([hdr, prefix, rh, Uint8Array.of(255-(s&255)), firstRecPayload]);
	const bigMod=await loadModule(module({...cfw, add: {...cfw.add, "/sys/bin/big.bin": "A".repeat(4096)}}));
	const want=await crc32(tightFpsx);
	const {fpsx}=await buildCfwRofs2(tightFpsx, bigMod);
	assert.ok(fpsx.size>tightFpsx.size);
	assert.equal(await crc32(fpsx), want);
	const g=(await inspectCooker(fpsx)).groups.find(({repack_error})=>!repack_error);
	const tree=await openRofs(await extractCookerImage(fpsx, g.index));
	assert.equal(await read(tree, "/sys/bin/big.bin"), "A".repeat(4096));
});

const dir=process.env.ROFS_FIRMWARE_DIR;
const sets=async (re)=>(await readdir(dir, {recursive: true, withFileTypes: true}))
	.filter((f)=>f.isFile() && re.test(f.name)).map((f)=>join(f.parentPath, f.name));

test("reads the core version of local Nokia firmware", {skip: !dir}, async (t)=>{
	const cores=await sets(/\.core\.fpsx$/i);
	if(!cores.length){t.skip("no core in ROFS_FIRMWARE_DIR"); return;}
	for(const f of cores){assert.match(await coreVersion(new Blob([await readFile(f)])), /^\d+\.\d+\.\d+$/, f);}
});

test("builds a cfw rofs2 fpsx that keeps the vpl crc", {skip: !dir}, async (t)=>{
	const list=await sets(/\.rofs2\.fpsx$/i);
	if(!list.length){t.skip("no rofs2 in ROFS_FIRMWARE_DIR"); return;}
	const mod=await loadModule(module({...cfw, replace: {}, tags: {}}));
	for(const f of list){
		const src=new Blob([await readFile(f)]);
		const {fpsx, crc32: want}=await buildCfwRofs2(src, mod);
		assert.equal(await crc32(fpsx), want, f);
		assert.ok(fpsx.size>=src.size);
		const g=(await inspectCooker(fpsx)).groups.find(({repack_error})=>!repack_error);
		const tree=await openRofs(await extractCookerImage(fpsx, g.index));
		assert.equal(await read(tree, "/sys/bin/e6boot_0xe1000090.exe"), "menu");
	}
});

test("cooks a whole local flash set, refusing another core", {skip: !dir}, async ()=>{
	const entries=await Promise.all((await sets(/\.fpsx$/i)).map(async (f)=>({name: f.split("/").at(-1), blob: new Blob([await readFile(f)])})));
	const mod=await loadModule(module({...cfw, replace: {}, tags: {}}));
	const said=[];
	const c=await cookFolder(entries, mod, {onStatus: (s)=>said.push(s)});
	assert.equal(c.core, "111.140.0058");
	assert.equal(c.entries.length, entries.length);
	const swapped=c.entries.filter((e, i)=>e.blob!==entries[i].blob);
	const expectedSwapped=c.coreUnlocked ? [c.coreFile.name, c.rofs2.name].sort() : [c.rofs2.name];
	assert.deepEqual(swapped.map(({name})=>name).sort(), expectedSwapped);
	assert.match(c.rofs2.name, /\.rofs2\.fpsx$/i);
	assert.equal(await crc32(c.rofs2.blob), await crc32(entries.find(({name})=>name===c.rofs2.name).blob));
	if(c.coreUnlocked){
		assert.equal(await crc32(c.coreFile.blob), await crc32(entries.find(({name})=>name===c.coreFile.name).blob));
	}
	assert.equal(said.length, c.coreUnlocked ? 3 : 2);
	await assert.rejects(cookFolder(entries, {...mod, core: "111.040.1511"}), /core 111.140.0058, the cfw needs 111.040.1511/);
	await assert.rejects(cookFolder(entries.filter(({name})=>!/core/.test(name)), mod), /expected one \*.core.fpsx/);
});
