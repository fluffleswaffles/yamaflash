// the e6cfw as a module
import {sha256} from "@noble/hashes/sha2.js";
import {crc32, forceCrc32} from "./crc32.js";
import {inspectFirmware} from "./firmware.js";
import {extractCookerImage, inspectCooker, repackCookerImage} from "./fwcooker.js";
import {buildRofs, listRofs, openRofs, putRofsFile} from "./rofs.js";

const KFormat=1;
const KTextMax=1<<20;
const KVersion="/resource/e6cfw.version";
const KMark="/sys/bin/e6boot_0xe1000090.exe";
const KRofs1=0x2b01000;
const fold=(s)=>s.replace(/[A-Z]/g, (c)=>c.toLowerCase());
const hex=(b)=>Array.from(b, (x)=>x.toString(16).padStart(2, "0")).join("");
const bytes=async (blob)=>new Uint8Array(await blob.arrayBuffer());
const fail=(msg)=>{throw new Error("e6cfw module: "+msg);};

export async function loadModule(files, {signal}={}){
	const txt=files.get("module.txt");
	if(!(txt instanceof Blob) || txt.size>KTextMax){fail("module.txt missing or too large");}
	const lines=(await txt.text()).split(/\r?\n/).filter(Boolean);
	if(lines[0]!=="e6cfw-module "+KFormat){fail("not a format "+KFormat+" module");}
	const mod={version: null, core: null, add: new Map(), replace: new Map(), optional: new Map()};
	for(const line of lines.slice(1)){
		signal?.throwIfAborted();
		const w=line.split(" ");
		if((w[0]==="version" || w[0]==="core") && w.length===2){mod[w[0]]=w[1]; continue;}
		const [verb, digest, path, tag]=w;
		if(!["add", "replace"].includes(verb) || ![3, 4].includes(w.length) || !/^[0-9a-f]{64}$/.test(digest) ||
			!path.startsWith("/") || path.includes("\\")){fail("bad line: "+line);}
		if(mod.add.has(path) || mod.replace.has(path)){fail("listed twice: "+path);}
		const data=files.get("files"+path);
		if(!(data instanceof Blob)){fail("file missing: "+path);}
		if(hex(sha256(await bytes(data)))!==digest){fail("file doesn't match module.txt: "+path);}
		mod[verb].set(path, data);
		if(tag){mod.optional.set(path, tag);}
	}
	if(!mod.version || !mod.core){fail("module.txt has no version or core");}
	return mod;
}

export function moduleFromFiles(list){
	const files=new Map();
	for(const f of list){
		const rel=(f.webkitRelativePath || f.name).split("/");
		files.set(rel.length>1 ? rel.slice(1).join("/") : rel[0], f);
	}
	return files;
}

export async function fetchModule(base, {fetch=globalThis.fetch, signal}={}){
	const get=async (rel)=>{
		const r=await fetch(new URL(rel, base), {signal});
		if(!r.ok){fail("can't fetch "+rel+": "+r.status);}
		return r.blob();
	};
	const files=new Map([["module.txt", await get("module.txt")]]);
	for(const line of (await files.get("module.txt").text()).split(/\r?\n/)){
		const w=line.split(" ");
		if(w[0]!=="add" && w[0]!=="replace"){continue;}
		if(!w[2]?.startsWith("/") || w[2].split("/").includes("..")){fail("bad line: "+line);}
		files.set("files"+w[2], await get("files"+w[2]));
	}
	return loadModule(files, {signal});
}

function entryAt(tree, path){
	let e=tree.root;
	for(const part of path.replace(/^\//, "").split("/")){e=e?.children?.get(fold(part));}
	return e;
}

function dataAt(tree, path){
	const e=entryAt(tree, path);
	return e && !e.children ? e.data ?? null : null;
}

async function same(a, b){
	if(!a || !b || a.size!==b.size){return a===b;}
	const [x, y]=await Promise.all([bytes(a), bytes(b)]);
	return x.every((v, i)=>v===y[i]);
}

export async function applyModule(image, mod, {keep=[], signal}={}){
	const [base, tree]=await Promise.all([openRofs(image, {signal}), openRofs(image, {signal})]);
	const again=Boolean(dataAt(base, KVersion) || dataAt(base, KMark));
	const replace=new Map([...mod.replace].filter(([p])=>!keep.includes(mod.optional.get(p))));
	for(const [p, data] of mod.add){
		if(entryAt(tree, p) && !again){fail("already in the base: "+p);}
		await putRofsFile(tree, p, data, {signal});
	}
	for(const [p, data] of replace){
		if(!entryAt(tree, p)){fail("not in the base: "+p);}
		await putRofsFile(tree, p, data, {signal});
	}
	const built=buildRofs(tree);
	const res=await openRofs(built, {signal});

	const files=(t)=>listRofs(t).filter(({kind})=>kind==="file").map(({path})=>path);
	const others=(t)=>listRofs(t).filter(({kind})=>kind!=="file" && kind!=="directory")
		.map(({path, kind})=>fold(path)+" "+kind+" "+(entryAt(t, path).copies ?? 1)).sort();
	const oldFiles=files(base), newFiles=files(res);
	const ours=new Set([...mod.add.keys(), ...replace.keys()].map(fold));
	for(const p of oldFiles){
		signal?.throwIfAborted();
		if(!ours.has(fold(p)) && !await same(dataAt(base, p), dataAt(res, p))){fail("base file changed: "+p);}
	}
	const had=new Set(oldFiles.map(fold));
	const added=newFiles.filter((p)=>!had.has(fold(p))).map(fold).sort();
	const wanted=[...mod.add.keys()].filter((p)=>!dataAt(base, p)).sort((a, b)=>fold(a)<fold(b) ? -1 : 1);
	if(added.join("\n")!==wanted.map(fold).join("\n")){fail("unexpected file set: "+added.join(", "));}
	if(others(base).join("\n")!==others(res).join("\n")){fail("hidden/reference entries changed");}
	for(const [p, data] of [...mod.add, ...replace]){
		if(!await same(dataAt(res, p), data)){fail("added file reads back wrong: "+p);}
	}

	const prev=dataAt(base, KVersion);
	return {image: built, report: {
		base: {files: oldFiles.length, size: base.imageSize},
		built: {files: newFiles.length, size: res.imageSize},
		previous: again ? (prev ? (await prev.text()).trim() : "4 or older") : null,
		added: wanted,
		replaced: [...mod.add.keys(), ...replace.keys()].filter((p)=>!wanted.includes(p)),
		kept: [...mod.replace.keys()].filter((p)=>!replace.has(p)),
	}};
}

export async function buildCfwRofs2(fpsx, mod, {keep=[], signal}={}){
	const cooker=await inspectCooker(fpsx, {signal});
	const g=cooker.groups.find(({repack_error})=>!repack_error);
	if(cooker.firmware_type==="CORE" || !g || g.image_type==="UDA"){fail("not a rofs2 image");}
	const {image, report}=await applyModule(await extractCookerImage(fpsx, g.index, {signal}), mod, {keep, signal});
	if(image.size>g.image_size){fail("the cfw's rofs2 is "+(image.size-g.image_size)+" bytes too big for this image");}
	const want=await crc32(fpsx, {signal});
	const out=await forceCrc32(await repackCookerImage(fpsx, g.index, image, {signal}), want, {signal});
	return {fpsx: out, crc32: want, report};
}

export async function cookFolder(entries, mod, {keep=[], signal, onStatus=()=>{}}={}){
	const one=(re, what)=>{
		const hits=entries.filter(({name})=>re.test(name));
		if(hits.length!==1){fail("expected one "+what+" in the folder, found "+hits.length);}
		return hits[0];
	};
	const core=one(/\.core\.fpsx$/i, "*.core.fpsx"), rofs2=one(/\.rofs2\.fpsx$/i, "*.rofs2.fpsx");
	onStatus("reading the core version");
	const have=await coreVersion(core.blob, {signal});
	if(have!==mod.core){fail("core "+(have ?? "unknown")+", the cfw needs "+mod.core+" (e6bfix.ldd is built for that kernel)");}
	onStatus("putting e6cfw "+mod.version+" on "+rofs2.name);
	const {fpsx, crc32: crc, report}=await buildCfwRofs2(rofs2.blob, mod, {keep, signal});
	return {
		entries: entries.map((e)=>e===rofs2 ? {name: e.name, blob: fpsx} : e),
		rofs2: {name: rofs2.name, blob: fpsx, crc32: crc},
		core: have, report,
	};
}

export async function coreVersion(file, {signal}={}){
	const fw=await inspectFirmware(file, {signal});
	const recs=fw.flash_records.filter(({kind, address, size})=>kind===0x17 && address+size>KRofs1)
		.sort((a, b)=>a.address-b.address);
	if(!recs.length || recs[0].address>KRofs1){return null;}
	const parts=[];
	let at=KRofs1;
	for(const {address, size, data_offset} of recs){
		if(address>at){parts.push(new Uint8Array(address-at).fill(0xff));}
		const from=Math.max(at, address);
		if(address+size>from){parts.push(file.slice(data_offset+from-address, data_offset+size));}
		at=Math.max(at, address+size);
	}
	let tree;
	try{tree=await openRofs(new Blob(parts), {signal});}
	catch{return null;}
	const sw=dataAt(tree, "/resource/versions/sw.txt");
	if(!sw){return null;}
	const b=await bytes(sw);
	const s=b[0]===0xff && b[1]===0xfe ? new TextDecoder("utf-16le").decode(b.subarray(2)) : new TextDecoder().decode(b);
	return s.split(/\\n|\r?\n/)[0].trim();
}
