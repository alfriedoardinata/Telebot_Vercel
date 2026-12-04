// EMV TLV QRIS amount injection; never log or expose raw merchant payload.
function crc16(s:string){let c=0xffff;for(const b of Buffer.from(s,'utf8')){c^=b<<8;for(let i=0;i<8;i++)c=(c&0x8000)?((c<<1)^0x1021)&0xffff:(c<<1)&0xffff;}return c.toString(16).toUpperCase().padStart(4,'0');}
export function dynamicQris(raw:string,amount:number){
 if(!Number.isSafeInteger(amount)||amount<=0)throw Error('Invalid amount');
 const source=raw.trim();let i=0;const tags:{id:string;value:string}[]=[];
 while(i<source.length){if(i+4>source.length)throw Error('Invalid QRIS TLV');const id=source.slice(i,i+2),len=Number(source.slice(i+2,i+4));if(!/^\d{2}$/.test(id)||!Number.isInteger(len)||i+4+len>source.length)throw Error('Invalid QRIS length');tags.push({id,value:source.slice(i+4,i+4+len)});i+=4+len;}
 if(tags.at(-1)?.id!=='63'||tags.at(-1)?.value.length!==4)throw Error('Missing CRC');
 const original=tags.map(t=>t.id+t.value.length.toString().padStart(2,'0')+t.value).join('');
 if(crc16(original.slice(0,-4))!==tags.at(-1)!.value.toUpperCase())throw Error('Invalid QRIS CRC');
 const data=tags.filter(t=>t.id!=='54'&&t.id!=='63');const poi=data.find(t=>t.id==='01');if(poi)poi.value='12';else data.splice(1,0,{id:'01',value:'12'});
 const idx=data.findIndex(t=>t.id==='58');if(idx<0)throw Error('Missing country tag');data.splice(idx,0,{id:'54',value:String(amount)});
 const body=data.map(t=>{const n=Buffer.byteLength(t.value);if(n>99)throw Error('Tag too long');return t.id+String(n).padStart(2,'0')+t.value;}).join('')+'6304';return body+crc16(body);
}
