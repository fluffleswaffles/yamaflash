// the e6cfw as a module
import {sha256} from "@noble/hashes/sha2.js";
import {crc32, forceCrc32} from "./crc32.js";
import {inspectFirmware} from "./firmware.js";
import {eraseEndForRecord, extractCookerImage, inspectCooker, repackCookerImage} from "./fwcooker.js";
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
		if(!entryAt(tree, p) && !mod.optional.has(p)){fail("not in the base: "+p);}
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
	const wanted=[...mod.add.keys(), ...replace.keys()].filter((p)=>!dataAt(base, p)).sort((a, b)=>fold(a)<fold(b) ? -1 : 1);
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

const KLockByte=0x2c;
const KTocTokens=["SOS+CORE", "SOS*ENO", "SOS+ROFS", "SOS,ROFS"];
const KExtendedTags=new Set([0xe1, 0xe4, 0xe5, 0xea, 0xee, 0xf3]);
const KExtended4Tags=new Set([0xfa]);

export async function crcPatchOffset(file, {signal}={}){
	if(file.size<9){return 17;}
	const prefix=await bytes(file.slice(0, 9));
	signal?.throwIfAborted();
	if(![0xb0, 0xb1, 0xb2].includes(prefix[0])){return 17;}
	const dv=new DataView(prefix.buffer);
	const bodyOffset=5+dv.getUint32(1, false), count=dv.getUint32(5, false);
	if(bodyOffset<9 || bodyOffset>file.size){return 17;}
	const hdr=await bytes(file.slice(0, Math.min(bodyOffset, 65536)));
	signal?.throwIfAborted();
	let pos=9;
	for(let i=0; i<count && pos<hdr.length; i++){
		const tag=hdr[pos++];
		if(KExtended4Tags.has(tag)){
			if(pos+5>hdr.length){break;}
			const len=new DataView(hdr.buffer, hdr.byteOffset+pos+1, 4).getUint32(0, false);
			pos+=5+len;
			continue;
		}
		const ext=KExtendedTags.has(tag);
		if(pos+(ext ? 2 : 1)>hdr.length){break;}
		const len=ext ? (hdr[pos]<<8)|hdr[pos+1] : hdr[pos];
		pos+=ext ? 2 : 1;
		if(pos+len>bodyOffset){break;}
		if(tag===0xf4 && len>=4){return pos;}
		pos+=len;
	}
	return 17;
}

function parsePasubtoc(payload){
	if(!payload.length || payload.length%32){return null;}
	const view=new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
	const sections=[];
	for(let off=0; off<payload.length; off+=32){
		let ff=true;
		for(let i=0; i<32; i++){if(payload[off+i]!==0xff){ff=false; break;}}
		if(ff){break;}
		let end=off+20;
		while(end<off+32 && payload[end]!==0){end++;}
		const name=String.fromCharCode(...payload.subarray(off+20, end));
		if(!name){continue;}
		sections.push({
			offset: off,
			start: view.getUint32(off, true),
			length: view.getUint32(off+4, true),
			name,
			flag: payload[off+23],
		});
	}
	return sections.some(({name})=>KTocTokens.some((tok)=>name.startsWith(tok))) ? sections : null;
}

async function findPasubtoc(file, fw, {signal}={}){
	for(const rec of fw.flash_records){
		if(rec.kind!==0x17 || !rec.size || rec.size>65536 || rec.size%32){continue;}
		signal?.throwIfAborted();
		const payload=await bytes(file.slice(rec.data_offset, rec.data_offset+rec.size));
		const sections=parsePasubtoc(payload);
		if(sections){return {record: rec, payload, sections};}
	}
	return null;
}

export async function unlockCoreRofs2(file, {fw, signal, onUnlock}={}){
	const info=fw ?? await inspectFirmware(file, {signal});
	const toc=await findPasubtoc(file, info, {signal});
	if(!toc){return {fpsx: file, unlocked: false, crc32: null, range: null};}
	const sec=toc.sections.find(({name})=>/^SOS.ROFS2$/.test(name));
	if(!sec){return {fpsx: file, unlocked: false, crc32: null, range: null};}
	const range={start: toc.record.address+sec.start, end: toc.record.address+sec.start+sec.length};
	if(sec.flag===0x2c || sec.flag===0x2d){
		return {fpsx: file, unlocked: false, crc32: null, range, flag: sec.flag};
	}
	if(sec.flag!==0x2a && sec.flag!==0x2b){
		fail("unexpected core ROFS2 flag 0x"+sec.flag.toString(16));
	}
	onUnlock?.();
	const payload=toc.payload.slice();
	payload[sec.offset+23]=KLockByte;
	const header=await bytes(file.slice(toc.record.offset, toc.record.data_offset));
	let checksum=0;
	for(let i=0; i<payload.length; i+=2){checksum^=(payload[i]<<8)|payload[i+1];}
	new DataView(header.buffer).setUint16(7, checksum, false);
	const last=header.length-1;
	header[last]=255-(header.subarray(1, last).reduce((sum, b)=>sum+b, 0)&255);
	const patched=new Blob([
		file.slice(0, toc.record.offset),
		header,
		payload,
		file.slice(toc.record.data_offset+toc.record.size),
	]);
	const want=await crc32(file, {signal});
	const offset=await crcPatchOffset(patched, {signal});
	const out=await forceCrc32(patched, want, {offset, signal});
	return {fpsx: out, unlocked: true, crc32: want, range, oldFlag: sec.flag, flag: KLockByte};
}

export async function buildCfwRofs2(fpsx, mod, {keep=[], maxEnd, signal}={}){
	const cooker=await inspectCooker(fpsx, {signal});
	const g=cooker.groups.find(({repack_error})=>!repack_error);
	if(cooker.firmware_type==="CORE" || !g || g.image_type==="UDA"){fail("not a rofs2 image");}
	const {image, report}=await applyModule(await extractCookerImage(fpsx, g.index, {signal}), mod, {keep, signal});
	const first=g.code_records[0];
	const c8End=eraseEndForRecord(cooker.metadata, first);
	const limitEnd=maxEnd!==undefined && maxEnd!==null && c8End!==null ? Math.min(maxEnd, c8End) :
		(maxEnd ?? c8End);
	const maxImageSize=limitEnd!==null ? Math.max(g.image_size, limitEnd-first.address-g.image_offset) : g.image_size;
	if(image.size>maxImageSize){fail("the cfw's rofs2 is "+(image.size-maxImageSize)+" bytes too big for this image");}
	const want=await crc32(fpsx, {signal});
	const repacked=await repackCookerImage(fpsx, g.index, image, {signal, maxEnd: limitEnd});
	const offset=await crcPatchOffset(repacked, {signal});
	const out=await forceCrc32(repacked, want, {offset, signal});
	return {fpsx: out, crc32: want, report};
}

export async function cookFolder(entries, mod, {keep=[], signal, onStatus=()=>{}}={}){
	const one=(re, what)=>{
		const hits=entries.filter(({name})=>re.test(name));
		if(hits.length!==1){fail("expected one "+what+" in the folder, found "+hits.length);}
		return hits[0];
	};
	const core=one(/(?:^|[._-])(?:core|mcu)\.(?:fpsx|fpx)$/i, "*.core.fpsx");
	const rofs2=one(/(?:^|[._-])(?:rofs2|ppm1)\.(?:fpsx|fpx)$/i, "*.rofs2.fpsx");
	onStatus("reading the core version");
	const coreFw=await inspectFirmware(core.blob, {signal});
	const have=await coreVersionFromFirmware(core.blob, coreFw, {signal});
	if(have!==mod.core){fail("core "+(have ?? "unknown")+", the cfw needs "+mod.core+" (e6bfix.ldd is built for that kernel)");}
	const coreInfo=await unlockCoreRofs2(core.blob, {
		fw: coreFw,
		signal,
		onUnlock: ()=>onStatus("unlocking rofs2 in "+core.name),
	});
	onStatus("putting e6cfw "+mod.version+" on "+rofs2.name);
	const {fpsx, crc32: crc, report}=await buildCfwRofs2(rofs2.blob, mod, {keep, maxEnd: coreInfo.range?.end, signal});
	return {
		entries: entries.map((e)=>e===rofs2 ? {name: e.name, blob: fpsx} :
			(e===core && coreInfo.unlocked ? {name: e.name, blob: coreInfo.fpsx} : e)),
		rofs2: {name: rofs2.name, blob: fpsx, crc32: crc},
		core: have,
		coreUnlocked: coreInfo.unlocked,
		coreFile: {name: core.name, blob: coreInfo.fpsx, crc32: coreInfo.crc32, unlocked: coreInfo.unlocked},
		report,
	};
}

async function findRofs1Start(file, fw, {signal}={}){
	const toc=await findPasubtoc(file, fw, {signal});
	const sec=toc?.sections.find(({name})=>/^SOS.ROFS1$/.test(name));
	if(!sec){return KRofs1;}
	const base=toc.record.address+sec.start;
	const end=base+sec.length;
	const recs=fw.flash_records.filter(({kind, address, size})=>kind===0x17 && address+size>base && address<end)
		.sort((a, b)=>a.address-b.address);
	if(!recs.length){return KRofs1;}
	const probeEnd=Math.min(end, base+0x4000);
	const buf=new Uint8Array(probeEnd-base).fill(0xff);
	for(const {address, size, data_offset} of recs){
		if(address>=probeEnd){break;}
		const from=Math.max(base, address), to=Math.min(probeEnd, address+size);
		if(to>from){
			buf.set(await bytes(file.slice(data_offset+from-address, data_offset+to-address)), from-base);
		}
	}
	for(let i=0; i+4<=buf.length; i+=4){
		if(buf[i]===0x52 && buf[i+1]===0x4f && buf[i+2]===0x46 && (buf[i+3]===0x53 || buf[i+3]===0x78 || buf[i+3]===0x58)){
			return base+i;
		}
	}
	return KRofs1;
}

async function coreVersionFromFirmware(file, fw, {signal}={}){
	const rofs1At=await findRofs1Start(file, fw, {signal});
	const recs=fw.flash_records.filter(({kind, address, size})=>kind===0x17 && address+size>rofs1At)
		.sort((a, b)=>a.address-b.address);
	if(!recs.length || recs[0].address>rofs1At){return null;}
	const parts=[];
	let at=rofs1At;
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

export async function coreVersion(file, {signal}={}){
	return coreVersionFromFirmware(file, await inspectFirmware(file, {signal}), {signal});
}
