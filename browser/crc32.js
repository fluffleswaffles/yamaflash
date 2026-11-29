const KChunk=1<<20;
const KTable=Uint32Array.from({length: 256}, (_, n)=>{
	for(let i=0; i<8; i++){n=n&1 ? (n>>>1)^0xedb88320 : n>>>1;}
	return n>>>0;
});

function update(crc, bytes){
	for(let i=0; i<bytes.length; i++){crc=(crc>>>8)^KTable[(crc^bytes[i])&255];}
	return crc;
}

export async function crc32(blob, {signal}={}){
	let crc=0xffffffff;
	for(let at=0; at<blob.size; at+=KChunk){
		signal?.throwIfAborted();
		crc=update(crc, new Uint8Array(await blob.slice(at, at+KChunk).arrayBuffer()));
	}
	return (crc^0xffffffff)>>>0;
}

const times=(mat, vec)=>{
	let out=0;
	for(let i=0; vec; i++, vec>>>=1){if(vec&1){out^=mat[i];}}
	return out>>>0;
};
const square=(mat)=>mat.map((col)=>times(mat, col));

function effects(n){
	const eff=Array.from({length: 32}, (_, bit)=>{
		const bytes=new Uint8Array(4);
		bytes[bit>>3]=1<<(bit&7);
		return update(0, bytes)>>>0;
	});
	let zero=Uint32Array.from({length: 32}, (_, i)=>((1<<i)>>>8^KTable[(1<<i)&255])>>>0);
	for(; n; n=Math.floor(n/2), zero=square(zero)){
		if(n%2){for(let b=0; b<32; b++){eff[b]=times(zero, eff[b]);}}
	}
	return eff;
}

export async function forceCrc32(blob, target, {offset=17, signal}={}){
	if(offset<0 || offset+4>blob.size){throw new RangeError("crc patch offset outside the file");}
	const zeroed=new Blob([blob.slice(0, offset), new Uint8Array(4), blob.slice(offset+4)]);
	const delta=(await crc32(zeroed, {signal})^target)>>>0;
	const eff=effects(blob.size-offset-4);
	
	const rows=Array.from({length: 32}, (_, r)=>{
		let row=BigInt((delta>>>r)&1)<<32n;
		for(let c=0; c<32; c++){if((eff[c]>>>r)&1){row|=1n<<BigInt(c);}}
		return row;
	});
	const where=new Array(32).fill(-1);
	let pr=0;
	for(let c=0; c<32; c++){
		const bit=1n<<BigInt(c);
		const p=rows.findIndex((row, r)=>r>=pr && (row&bit));
		if(p<0){continue;}
		[rows[pr], rows[p]]=[rows[p], rows[pr]];
		for(let r=0; r<32; r++){if(r!==pr && (rows[r]&bit)){rows[r]^=rows[pr];}}
		where[c]=pr++;
	}
	if(rows.slice(pr).some((row)=>row===1n<<32n)){throw new Error("crc32 target not reachable at this offset");}
	let x=0;
	for(let c=0; c<32; c++){if(where[c]>=0 && (rows[where[c]]>>32n)&1n){x|=1<<c;}}
	const patch=new Uint8Array(4);
	new DataView(patch.buffer).setUint32(0, x>>>0, true);
	const out=new Blob([blob.slice(0, offset), patch, blob.slice(offset+4)]);
	if(await crc32(out, {signal})!==target>>>0){throw new Error("crc32 patch did not converge");}
	return out;
}
