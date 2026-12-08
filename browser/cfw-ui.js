import {cookFolder, fetchModule, loadModule, moduleFromFiles} from "./cfwmod.js";

const KBundled=new URL("./e6cfw/", import.meta.url);
const $=(id)=>document.querySelector("#cfw-"+id);
let bundled=null, picked=null, cooked=null, busy=false, url=null, coreUrl=null, looking=true;

const fpsxEntries=()=>[...document.querySelector("#direct-files").files]
	.filter((f)=>/\.(fpsx|fpx)$/i.test(f.name) && !/emmc|memorycard/i.test(f.name)).map((f)=>({name: f.name, blob: f}));
const keep=()=>$("keep-splash").checked ? ["splash"] : [];
const chosen=()=>picked ?? bundled;

function refresh(){
	const on=$("enable").checked;
	$("options").disabled=!on || busy;
	$("check").disabled=!on || busy || !chosen() || !document.querySelector("#direct-files").files.length;
	$("source").textContent=picked ? "module folder: e6cfw "+picked.version :
		bundled ? "bundled with yamaflash: e6cfw "+bundled.version :
		looking ? "looking for a bundled module" : "no module bundled with this yamaflash, pick a module folder";
}

function forget(){
	cooked=null;
	$("report").textContent="";
	if(url){URL.revokeObjectURL(url); url=null;}
	if(coreUrl){URL.revokeObjectURL(coreUrl); coreUrl=null;}
	$("download").hidden=true;
	if($("download-core")){$("download-core").hidden=true;}
}

function show(c){
	const r=c.report, lines=["core "+c.core+", "+c.rofs2.name, "rofs2 crc "+c.rofs2.crc32.toString(16).padStart(8, "0")+" (kept)"];
	if(c.coreUnlocked){lines.push("core: unlocked SOS+ROFS2 -> SOS,ROFS2 (crc "+c.coreFile.crc32.toString(16).padStart(8, "0")+" kept)");}
	if(r.previous){lines.push("an e6cfw ("+r.previous+") was already on it, its files replaced");}
	for(const p of r.added){lines.push("+ "+p);}
	for(const p of r.replaced){lines.push("~ "+p);}
	for(const p of r.kept){lines.push("= "+p+" (yours kept)");}
	$("report").textContent=lines.join("\n");
	url=URL.createObjectURL(c.rofs2.blob);
	$("download").href=url;
	$("download").download=c.rofs2.name;
	$("download").textContent="Download the cooked "+c.rofs2.name;
	$("download").hidden=false;
	if(c.coreUnlocked && $("download-core")){
		coreUrl=URL.createObjectURL(c.coreFile.blob);
		$("download-core").href=coreUrl;
		$("download-core").download=c.coreFile.name;
		$("download-core").textContent="Download the unlocked "+c.coreFile.name;
		$("download-core").hidden=false;
	}
}

async function cook({signal, onStatus}={}){
	if(cooked && cooked.keep===keep().join() && cooked.mod===chosen()){return cooked;}
	forget();
	const c=await cookFolder(fpsxEntries(), chosen(), {keep: keep(), signal, onStatus});
	cooked={...c, keep: keep().join(), mod: chosen()};
	show(cooked);
	return cooked;
}

export async function cfwEntries(entries, {signal, onStatus=()=>{}}={}){
	if(typeof document==="undefined" || !$("enable")?.checked){return entries;}
	if(!chosen()){throw new Error("e6cfw is ticked but there's no module");}
	if(busy){throw new Error("e6cfw is still being checked");}
	const c=await cook({signal, onStatus});
	const names=new Set(entries.map(({name})=>name));
	if(c.entries.length!==entries.length || c.entries.some(({name})=>!names.has(name))){throw new Error("the firmware folder changed, check e6cfw again");}
	return c.entries;
}

export function initCfwUi(){
	$("enable").addEventListener("change", refresh);
	$("keep-splash").addEventListener("change", ()=>{forget(); refresh();});
	document.querySelector("#direct-files").addEventListener("change", ()=>{forget(); refresh();});
	$("module").addEventListener("change", async ()=>{
		forget();
		picked=null;
		try{
			if($("module").files.length){picked=await loadModule(moduleFromFiles($("module").files));}
			$("status").textContent=picked ? "module folder checked" : "";
		}
		catch(e){$("status").textContent="Error: "+e.message;}
		refresh();
	});
	$("check").addEventListener("click", async ()=>{
		busy=true;
		refresh();
		try{
			forget();
			await cook({onStatus: (s)=>{$("status").textContent=s+"…";}});
			$("status").textContent="ready: flashing uses the cooked rofs2. nothing was written to the phone";
		}
		catch(e){$("status").textContent="Error: "+e.message;}
		finally{busy=false; refresh();}
	});
	fetchModule(KBundled).then((m)=>{bundled=m;}, ()=>{}).finally(()=>{looking=false; refresh();});
	refresh();
}

if(typeof document!=="undefined" && $("enable")){initCfwUi();}
