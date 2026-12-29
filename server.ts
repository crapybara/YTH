import {createServer,type IncomingMessage,type ServerResponse} from "node:http";
import {createReadStream,existsSync} from "node:fs";
import {mkdir,mkdtemp,readFile,readdir,rename,rm,stat,writeFile} from "node:fs/promises";
import {execFile,spawn} from "node:child_process";
import {randomUUID} from "node:crypto";
import {promisify} from "node:util";
import {createInterface} from "node:readline";
import {gzipSync,crc32} from "node:zlib";
import {homedir,networkInterfaces} from "node:os";
import {join,resolve} from "node:path";

const run=promisify(execFile);
const root=import.meta.dirname;
const pub=join(root,"public");
const dlRoot=resolve(process.env.YTH_DATA_DIR||join(root,"downloads"));
await mkdir(dlRoot,{recursive:true});

const serverStartedAt=Date.now();
const port=Number(process.env.PORT||7350);
const bind=process.env.HOST||"0.0.0.0";
const loopback=["127.0.0.1","localhost","::1"].includes(bind);
const localBin=join(homedir(),".local","bin","yt-dlp");
const ytdlpBin=process.env.YTH_YTDLP||(existsSync(localBin)?localBin:"yt-dlp");
const CURL_BIN=existsSync("/usr/bin/curl")?"/usr/bin/curl":"curl";

const envNum=(k:string,fb:number)=>{const n=Number(process.env[k]);return process.env[k]&&Number.isFinite(n)?n:fb;};
const clampInt=(v:unknown,min:number,max:number,fb:number)=>{const n=Number(v);return Number.isFinite(n)?Math.min(max,Math.max(min,Math.floor(n))):fb;};

type ProxyMode="failover"|"direct"|"proxy-only";
const PROXY_MODES=new Set<ProxyMode>(["failover","direct","proxy-only"]);
const parseProxyMode=(v:unknown,fb:ProxyMode)=>PROXY_MODES.has(String(v||"").toLowerCase() as ProxyMode)?String(v).toLowerCase() as ProxyMode:fb;

const customYtdlp=Boolean(process.env.YTH_YTDLP);
const explicitInterval=Boolean(process.env.YTH_INTERVAL_SECONDS);
const explicitWorkers=Boolean(process.env.YTH_WORKERS||process.env.YTH_CONCURRENCY);
const intervalMs=Math.max(5,envNum("YTH_INTERVAL_SECONDS",5))*1000;
const workerCount=clampInt(envNum("YTH_WORKERS",envNum("YTH_CONCURRENCY",1)),1,32,1);
const defaultConcurrency=explicitWorkers?clampInt(workerCount,1,16,6):6;
const retryDelayMs=Math.max(0,envNum("YTH_RETRY_DELAY_SECONDS",intervalMs/1000))*1000;
const proxyCooldownMs=Math.max(0,envNum("YTH_PROXY_COOLDOWN_SECONDS",60))*1000;
const defaultMaxWords=clampInt(envNum("YTH_MAX_WORDS_PER_PART",500_000),100,10_000_000,500_000);
const defaultProxyMode:ProxyMode=(process.env.YTH_PROXY_ONLY==="1"||Boolean(process.env.YTH_PROXIES))?"proxy-only":"failover";

// ---- Error classification ----
type ErrKind="rate_limit"|"bot"|"transient"|"skip"|"no_caps"|"hard_skip"|"other";
class ClassifiedError extends Error{
  kind:ErrKind;
  retryAfterMs?:number;
  videoMeta?:VideoMeta;
  constructor(kind:ErrKind,msg:string,retryAfterMs?:number){
    super(msg);this.kind=kind;
    if(retryAfterMs!==undefined)this.retryAfterMs=retryAfterMs;
  }
}
function parseRetryAfter(val:string|null):number|undefined{
  if(!val)return undefined;
  const s=val.trim();
  if(/^\d+(?:\.\d+)?$/.test(s))return Math.min(120_000,Math.max(1_000,Math.ceil(Number(s)*1000)));
  const diff=Date.parse(s)-Date.now();
  return Number.isFinite(diff)&&diff>0?Math.min(120_000,Math.max(1_000,diff)):undefined;
}
function cleanSkipReason(s:string){
  if(/members-only|join this channel|subscriber/i.test(s))return "Members-only video";
  if(/private/i.test(s))return "Private video";
  if(/premiere|live event will begin|upcoming/i.test(s))return "Upcoming premiere";
  if(/is live/i.test(s))return "Currently live";
  if(/age-restricted|confirm your age/i.test(s))return "Age-restricted";
  if(/removed|unavailable|terminated/i.test(s))return "Video unavailable";
  return s.replace(/\s+/g," ").trim().slice(0,120)||"No captions available";
}
function classifyErr(err:unknown):ClassifiedError{
  if(err instanceof ClassifiedError)return err;
  const e=err as {code?:string;killed?:boolean;stderr?:string;message?:string;name?:string};
  if(e.code==="ENOENT")return new ClassifiedError("other","yt-dlp is not installed on this machine.");
  const s=String(e.stderr||e.message||"");
  if(/sign in to confirm|not a bot|captcha|verification required|HTTP Error 403|HTTP 403|403 Forbidden/i.test(s))
    return new ClassifiedError("bot","YouTube requested verification.");
  if(/429|too many requests|rate.limit|request limit/i.test(s))
    return new ClassifiedError("rate_limit","YouTube rate-limited requests (HTTP 429).");
  if(/members-only|join this channel|subscriber_only|private video|removed by the uploader|account associated with this video has been terminated|premiere|live event will begin/i.test(s))
    return new ClassifiedError("hard_skip",cleanSkipReason(s));
  if(/video unavailable|is live|age-restricted|confirm your age|sign in to view/i.test(s))
    return new ClassifiedError("skip",cleanSkipReason(s));
  if(/no captions|no subtitles|no suitable subtitles|there are no subtitles/i.test(s))
    return new ClassifiedError("no_caps","No captions available (reported by YouTube)");
  if(e.killed||e.name==="TimeoutError"||/timed out|abort|page needs to be reloaded|temporarily unavailable|connection reset|fetch failed|econnreset|etimedout|eai_again|connection refused|remote end closed connection|502|503|504/i.test(s))
    return new ClassifiedError("transient","Temporary network/YouTube hiccup.");
  const line=(s.split(/\r?\n/).find(x=>/^ERROR:/i.test(x.trim()))||s.split(/\r?\n/)[0]||"Request failed.")
    .replace(/^ERROR:\s*(\[[^\]]+\]\s*[\w-]+:\s*)?/i,"").trim().slice(0,160);
  return new ClassifiedError("other",line||"Subtitle fetch failed.");
}

// ---- Subtitle parsers (json3, WebVTT) ----
type Cue={ms:number;text:string};
type VideoMeta={title?:string;channel?:string;duration?:number|null};
type SubResult=VideoMeta&{cues:Cue[];lang:string;source:string;note?:string};

const ENT_MAP:Record<string,string>={amp:"&",lt:"<",gt:">",quot:'"',apos:"'",nbsp:" "};
const decodeHtml=(s:string)=>s.includes("&")
  ?s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi,(m,g)=>g[0]==="#"?String.fromCodePoint(g[1].toLowerCase()==="x"?parseInt(g.slice(2),16):parseInt(g.slice(1),10)):ENT_MAP[g.toLowerCase()]??m)
  :s;
const NOISE_RE=/^\[(?:music|applause|laughter|cheering|silence|inaudible|sighs|groans|blank_audio)\]$/i;
const VTT_TIME_RE=/^(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})/;

function fmtStamp(sec:number){
  const h=(sec/3600)|0,m=((sec%3600)/60)|0,s=sec%60;
  return h>0?`${h}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`:`${m}:${String(s).padStart(2,"0")}`;
}
function parseJson3(raw:string):Cue[]{
  const events=(JSON.parse(raw) as {events?:{tStartMs?:number;segs?:{utf8?:string}[]}[]}).events||[];
  const out:Cue[]=[];
  let prev="";
  for(const ev of events){
    if(!ev.segs?.length)continue;
    const text=decodeHtml(ev.segs.map(s=>s.utf8||"").join("")).replace(/\s+/g," ").trim();
    if(text&&text!==prev){prev=text;out.push({ms:Number(ev.tStartMs||0),text});}
  }
  return out;
}
function parseVtt(raw:string):Cue[]{
  const out:Cue[]=[];
  for(const block of raw.replace(/\r/g,"").split(/\n{2,}/)){
    const lines=block.split("\n");
    const ti=lines.findIndex(l=>l.includes("-->"));
    if(ti<0)continue;
    const m=VTT_TIME_RE.exec(lines[ti].trim());
    const ms=m?(Number(m[1]||0)*3600+Number(m[2])*60+Number(m[3]))*1000+Number(m[4]):0;
    const text=decodeHtml(lines.slice(ti+1).map(l=>l.trim()).filter(Boolean).join(" ").replace(/<[^>]+>/g,"")).replace(/\s+/g," ").trim();
    if(!text)continue;
    const prev=out.at(-1);
    if(prev&&(text===prev.text||prev.text.endsWith(text)))continue;
    if(prev&&text.startsWith(prev.text)){prev.text=text;continue;}
    out.push({ms,text});
  }
  return out;
}
const parseAnySubs=(body:string)=>{const t=body.trim();return !t?[]:(t.charCodeAt(0)===123?parseJson3(t):parseVtt(t));};

function formatTranscript(cues:Cue[],timestamps:boolean){
  const blocks:string[]=[];
  let curSec=0,buf="";
  const flush=()=>{if(buf){blocks.push(timestamps?`[${fmtStamp(curSec)}] ${buf}`:buf);buf="";}};
  for(const c of cues){
    if(!c.text||NOISE_RE.test(c.text))continue;
    const sec=Math.max(0,(c.ms/1000)|0);
    if(!buf){curSec=sec;buf=c.text;}
    else if(sec-curSec<30)buf+=" "+c.text;
    else{flush();curSec=sec;buf=c.text;}
  }
  flush();
  return blocks.join(timestamps?"\n":"\n\n");
}

// ---- InnerTube Android client ----
const INNERTUBE_URL="https://www.youtube.com/youtubei/v1/player?prettyPrint=false";
const GUIDE_URL="https://www.youtube.com/youtubei/v1/guide?prettyPrint=false";
const ANDROID_CLIENT={name:"ANDROID",version:"20.10.38",ua:"com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip"};
let visitorCache={token:"",at:0,uses:0};
let visitorFlight:Promise<string>|null=null;

async function getVisitorData(force=false):Promise<string>{
  if(!force&&visitorCache.token&&Date.now()-visitorCache.at<600_000&&visitorCache.uses<40){
    visitorCache.uses++;return visitorCache.token;
  }
  if(visitorFlight)return visitorFlight;
  visitorFlight=(async()=>{
    try{
      const r=await fetch(GUIDE_URL,{
        method:"POST",headers:{"Content-Type":"application/json","User-Agent":ANDROID_CLIENT.ua},
        body:JSON.stringify({context:{client:{clientName:ANDROID_CLIENT.name,clientVersion:ANDROID_CLIENT.version,hl:"en",gl:"US"}}}),
        signal:AbortSignal.timeout(8_000)
      });
      if(!r.ok)return visitorCache.token;
      const d=await r.json() as {responseContext?:{visitorData?:string}};
      const tok=String(d.responseContext?.visitorData||"");
      if(tok)visitorCache={token:tok,at:Date.now(),uses:1};
      return visitorCache.token;
    }catch{return visitorCache.token;}
    finally{visitorFlight=null;}
  })();
  return visitorFlight;
}

type CaptionTrack={baseUrl?:string;languageCode?:string;kind?:string;vssId?:string};
type InnertubePlayer={
  playabilityStatus?:{status?:string;reason?:string};
  videoDetails?:{title?:string;author?:string;lengthSeconds?:string};
  captions?:{playerCaptionsTracklistRenderer?:{captionTracks?:CaptionTrack[]}};
};
function pickInnertubeTracks(tracks:CaptionTrack[],lang:string){
  const usable=tracks.filter(t=>t.baseUrl&&!/[?&]tlang=/.test(t.baseUrl));
  if(!usable.length)return [];
  const manual=usable.filter(t=>t.kind!=="asr"),auto=usable.filter(t=>t.kind==="asr");
  const match=(list:CaptionTrack[],lg:string)=>list.filter(t=>{const c=(t.languageCode||"").toLowerCase(),l=lg.toLowerCase();return c===l||c.startsWith(l+"-")||c.startsWith(l+"_");});
  const out:{track:CaptionTrack;source:string;note?:string}[]=[];
  const seen=new Set<string>();
  const push=(t:CaptionTrack,source:string,note?:string)=>{if(!seen.has(t.baseUrl!)){seen.add(t.baseUrl!);out.push({track:t,source,...(note?{note}:{})});}};
  if(lang==="auto"){for(const t of manual)push(t,"manual");for(const t of auto)push(t,"auto-orig");}
  else{
    for(const t of match(manual,lang))push(t,"manual");
    for(const t of match(auto,lang))push(t,"auto-orig");
    const fb=`No direct "${lang}" captions; saved original track.`;
    for(const t of manual)push(t,"manual",fb);
    for(const t of auto)push(t,t.kind==="asr"?"auto-orig":"manual",fb);
  }
  return out;
}
function parseInnertubePlayer(data:InnertubePlayer,lang:string,viaProxy:boolean){
  const ps=data.playabilityStatus?.status||"",reason=data.playabilityStatus?.reason||"";
  if(ps==="LOGIN_REQUIRED"){
    if(/not a bot|sign in to confirm/i.test(reason))throw new ClassifiedError("bot",viaProxy?"Proxy challenged by YouTube.":"YouTube requested verification.");
    if(/inappropriate|confirm your age|age/i.test(reason))throw new ClassifiedError("hard_skip","Age-restricted");
    if(!viaProxy&&/members-only|private/i.test(reason))throw new ClassifiedError("hard_skip",cleanSkipReason(reason));
    throw new ClassifiedError("bot",viaProxy?"Proxy requires sign-in.":(reason?`Sign-in required: ${reason.slice(0,100)}`:"Sign-in required (intermittent)"));
  }
  if(ps==="UNPLAYABLE"||ps==="ERROR"){
    if(/members-only|join this channel|private|removed|terminated|premiere|live event will begin/i.test(reason))throw new ClassifiedError("hard_skip",cleanSkipReason(reason));
    if(!viaProxy&&/unavailable|not available/i.test(reason)&&!/this app|try again/i.test(reason))throw new ClassifiedError("skip",reason.slice(0,120));
    throw new ClassifiedError("transient",reason?`${ps}: ${reason.slice(0,120)}`:`${ps} (retryable)`);
  }
  if(!viaProxy&&ps&&ps!=="OK")throw new ClassifiedError("transient",reason?`${ps}: ${reason.slice(0,120)}`:`Unexpected status: ${ps}`);
  const vd=data.videoDetails;
  const meta:VideoMeta={
    title:vd?.title?String(vd.title):undefined,
    channel:vd?.author?String(vd.author):undefined,
    duration:vd?.lengthSeconds&&Number.isFinite(Number(vd.lengthSeconds))?Number(vd.lengthSeconds):null
  };
  const cands=pickInnertubeTracks(data.captions?.playerCaptionsTracklistRenderer?.captionTracks||[],lang);
  if(!cands.length){const err=new ClassifiedError("no_caps","No captions on YouTube");err.videoMeta=meta;throw err;}
  return {meta,cands};
}
async function resolveInnertubeTracks(cands:{track:CaptionTrack;source:string;note?:string}[],meta:VideoMeta,prefix:string,fetchTrack:(url:string)=>Promise<string>):Promise<SubResult>{
  let lastSubErr:ClassifiedError|null=null;
  for(const c of cands){
    let url:URL;
    try{url=new URL(c.track.baseUrl!);}catch{continue;}
    url.searchParams.set("fmt","json3");
    let body="";
    try{body=await fetchTrack(url.toString());}
    catch(e){
      const ce=classifyErr(e);
      if(ce.kind==="rate_limit")throw ce;
      if(ce.kind==="transient")lastSubErr=ce;
      continue;
    }
    let cues:Cue[]=[];
    try{cues=parseAnySubs(body);}catch{cues=[];}
    if(cues.length){
      const lg=c.track.languageCode||(c.track.vssId||"").replace(/^a\./,"")||"unknown";
      return {cues,lang:lg,source:`${prefix}${c.source}`,...(c.note?{note:c.note}:{}),...meta};
    }
  }
  if(lastSubErr)throw lastSubErr;
  const err=new ClassifiedError("no_caps","No captions on YouTube");err.videoMeta=meta;throw err;
}
async function fetchViaInnertubeProxy(id:string,lang:string,proxyUrl:string):Promise<SubResult>{
  const payload=JSON.stringify({videoId:id,context:{client:{clientName:ANDROID_CLIENT.name,clientVersion:ANDROID_CLIENT.version,hl:"en",gl:"US"}}});
  const {stdout}=await run(CURL_BIN,["-sS","-x",proxyUrl,"--max-time","6","--connect-timeout","3","-H","Content-Type: application/json","-H",`User-Agent: ${ANDROID_CLIENT.ua}`,"-d",payload,INNERTUBE_URL],{timeout:8_000,encoding:"utf8",maxBuffer:4*1024*1024});
  let data:InnertubePlayer;
  try{data=JSON.parse(stdout);}catch{throw new ClassifiedError("transient","Proxy returned invalid response.");}
  const {meta,cands}=parseInnertubePlayer(data,lang,true);
  return resolveInnertubeTracks(cands,meta,"proxy:",async url=>{
    const {stdout:body}=await run(CURL_BIN,["-sS","-x",proxyUrl,"--max-time","7","--connect-timeout","3","-H",`User-Agent: ${ANDROID_CLIENT.ua}`,url],{timeout:9_000,encoding:"utf8",maxBuffer:8*1024*1024});
    return body;
  });
}
async function fetchViaInnertube(id:string,lang:string):Promise<SubResult>{
  const vd=await getVisitorData();
  const headers:Record<string,string>={"Content-Type":"application/json","User-Agent":ANDROID_CLIENT.ua};
  if(vd)headers["X-Goog-Visitor-Id"]=vd;
  const clientCtx:Record<string,string>={clientName:ANDROID_CLIENT.name,clientVersion:ANDROID_CLIENT.version,hl:"en",gl:"US"};
  if(vd)clientCtx.visitorData=vd;
  const r=await fetch(INNERTUBE_URL,{method:"POST",headers,body:JSON.stringify({videoId:id,context:{client:clientCtx}}),signal:AbortSignal.timeout(12_000)});
  if(r.status===429)throw new ClassifiedError("rate_limit","YouTube rate-limited requests (HTTP 429).",parseRetryAfter(r.headers.get("retry-after")));
  if(r.status>=500)throw new ClassifiedError("transient",`YouTube HTTP ${r.status}`);
  if(!r.ok)throw new ClassifiedError("other",`YouTube returned HTTP ${r.status}`);
  const {meta,cands}=parseInnertubePlayer(await r.json() as InnertubePlayer,lang,false);
  return resolveInnertubeTracks(cands,meta,"",async url=>{
    const cr=await fetch(url,{headers:{"User-Agent":ANDROID_CLIENT.ua},signal:AbortSignal.timeout(12_000)});
    if(cr.status===429)throw new ClassifiedError("rate_limit","YouTube rate-limited subtitle download (HTTP 429).",parseRetryAfter(cr.headers.get("retry-after")));
    if(cr.status>=500)throw new ClassifiedError("transient",`Timedtext HTTP ${cr.status}`);
    if(!cr.ok)throw new ClassifiedError("other",`Timedtext HTTP ${cr.status}`);
    return await cr.text();
  });
}

// ---- Proxy pool ----
const ALLOWED_PROXY_PROTOCOLS=new Set(["http:","https:","socks4:","socks4a:","socks5h:"]);
const PROXY_MAX_TOTAL=8000;

function normalizeProxy(raw:string):string{
  let s=raw.trim();
  if(!s||s.startsWith("#"))return "";
  if(!/^[a-z][a-z0-9+.-]*:\/\//i.test(s))s="http://"+s;
  else s=s.replace(/^socks5:\/\//i,"socks5h://");
  try{
    const u=new URL(s);
    const proto=u.protocol.toLowerCase();
    const pn=Number(u.port);
    if(!ALLOWED_PROXY_PROTOCOLS.has(proto)||!u.hostname||!Number.isInteger(pn)||pn<1||pn>65535)return "";
    if(u.hostname==="0.0.0.0"||/^\d+$/.test(u.hostname))return "";
    const auth=u.username?`${u.username}${u.password?":"+u.password:""}@`:"";
    return `${proto}//${auth}${u.hostname}:${pn}`;
  }catch{return "";}
}
function parseProxyFeed(raw:string,cap=PROXY_MAX_TOTAL):string[]{
  const trimmed=raw.trim();
  if(!trimmed)return [];
  const seen=new Set<string>(),out:string[]=[];
  const add=(u:string)=>{const n=normalizeProxy(u);if(n&&!seen.has(n)&&out.length<cap){seen.add(n);out.push(n);}};
  if(trimmed.startsWith("[")||trimmed.startsWith("{")){
    try{
      const p=JSON.parse(trimmed) as {protocol?:string;protocols?:string[];ip?:string;host?:string;port?:number|string}[]|{data?:unknown[];proxies?:unknown[]};
      const rows=(Array.isArray(p)?p:(p.data||p.proxies||[])) as {protocol?:string;protocols?:string[];ip?:string;host?:string;port?:number|string}[];
      for(const x of rows){
        if(!x||(!x.ip&&!x.host)||!x.port)continue;
        const proto=String(x.protocol||x.protocols?.[0]||"http").toLowerCase();
        add(`${proto==="socks5"?"socks5h":proto}://${x.ip||x.host}:${x.port}`);
      }
      return out;
    }catch{}
  }
  for(const line of trimmed.split(/[\r\n,;]+/))add(line);
  return out;
}

const proxyFile=process.env.YTH_PROXY_FILE||join(root,"proxies.txt");
const customProxyFile=process.env.YTH_CUSTOM_PROXY_FILE||join(root,"custom-proxies.txt");
const loadDefaultProxyFile=!customYtdlp||Boolean(process.env.YTH_PROXY_FILE);
const loadCustomProxyFile=loadDefaultProxyFile||Boolean(process.env.YTH_CUSTOM_PROXY_FILE);
const envProxyUrls=parseProxyFeed(process.env.YTH_PROXIES||"");
let customProxyUrls=loadCustomProxyFile?parseProxyFeed(await readFile(customProxyFile,"utf8").catch(()=>"")):[];
let savedFeedProxyUrls=loadDefaultProxyFile?parseProxyFeed(await readFile(proxyFile,"utf8").catch(()=>"")):[];

const PROXY_LIST_URLS=process.env.YTH_PROXY_LIST_URL
  ?process.env.YTH_PROXY_LIST_URL.split(/[\r\n,;]+/).map(s=>s.trim()).filter(Boolean)
  :[
    "https://cdn.jsdelivr.net/gh/proxyscrape/free-proxy-list@main/proxies/all/data.json",
    "https://raw.githubusercontent.com/iplocate/free-proxy-list/refs/heads/main/all-proxies.txt"
  ];
const shouldFetchProxies=!customYtdlp&&process.env.YTH_DISABLE_AUTO_PROXIES!=="1";
let proxyUpdatedAt:string|null=null;
let proxyRefreshFlight:Promise<void>|null=null;

type ProxyEntry={url:string;failures:number;successes:number;cooldownUntil:number;lastUsed:number;avgLatencyMs:number};
class ProxyPool{
  private entries:ProxyEntry[]=[];
  private cursor=0;
  private cooldownMs:number;
  constructor(urls:string[],cooldownMs:number){this.cooldownMs=cooldownMs;this.setUrls(urls);}
  get size(){return this.entries.length;}
  healthyCount(){const now=Date.now();return this.entries.filter(e=>e.cooldownUntil<=now).length;}
  provenCount(){return this.entries.filter(e=>e.successes>0).length;}
  resetCooldowns(){for(const e of this.entries)e.cooldownUntil=0;}
  setUrls(urls:string[]){
    const old=new Map(this.entries.map(e=>[e.url,e]));
    this.entries=[...new Set(urls.filter(Boolean))].map(url=>old.get(url)||{url,failures:0,successes:0,cooldownUntil:0,lastUsed:0,avgLatencyMs:0});
    if(this.cursor>=this.entries.length)this.cursor=0;
  }
  pick(exclude?:Set<string>):ProxyEntry|null{
    const len=this.entries.length;
    if(!len)return null;
    const now=Date.now();
    let best:ProxyEntry|null=null;
    for(const e of this.entries){
      if(e.successes>0&&e.cooldownUntil<=now&&!exclude?.has(e.url)){
        if(!best||(e.avgLatencyMs||99999)+400<(best.avgLatencyMs||99999))best=e;
      }
    }
    if(best){best.lastUsed=now;return best;}
    for(let i=0;i<len;i++){
      const idx=(this.cursor+i)%len,e=this.entries[idx];
      if(e.cooldownUntil<=now&&!exclude?.has(e.url)){this.cursor=(idx+1)%len;e.lastUsed=now;return e;}
    }
    return null;
  }
  markOk(e:ProxyEntry,latencyMs?:number){
    e.failures=0;e.successes++;e.cooldownUntil=0;
    if(latencyMs&&latencyMs>0)e.avgLatencyMs=e.avgLatencyMs>0?Math.round(e.avgLatencyMs*0.6+latencyMs*0.4):Math.round(latencyMs);
  }
  markFailure(e:ProxyEntry,kind:ErrKind,retryAfterMs?:number){
    e.failures++;
    const wait=(kind==="rate_limit"||kind==="bot")?Math.max(this.cooldownMs,retryAfterMs||0)
      :kind==="transient"?Math.max(Math.min(this.cooldownMs,15_000),[15_000,45_000,120_000,300_000][Math.min(e.failures-1,3)])
      :Math.min(this.cooldownMs,15_000);
    e.cooldownUntil=Math.max(e.cooldownUntil,Date.now()+Math.max(0,wait));
  }
  summary(){
    return {total:this.size,healthy:this.healthyCount(),proven:this.provenCount(),cooling:this.size-this.healthyCount(),updatedAt:proxyUpdatedAt,customCount:customProxyUrls.length};
  }
}
const mergeProxies=(feeds:string[])=>[...new Set([...customProxyUrls,...envProxyUrls,...feeds])].slice(0,PROXY_MAX_TOTAL);
const proxyPool=new ProxyPool(mergeProxies(savedFeedProxyUrls),proxyCooldownMs);

async function downloadFreshProxies():Promise<void>{
  if(proxyRefreshFlight)return proxyRefreshFlight;
  proxyRefreshFlight=(async()=>{
    const lists=await Promise.all(PROXY_LIST_URLS.map(async url=>{
      try{
        const r=await fetch(url,{signal:AbortSignal.timeout(15_000)});
        return r.ok?parseProxyFeed(await r.text(),2500):[];
      }catch{return [];}
    }));
    const merged=[...new Set(lists.flat())];
    if(merged.length){
      savedFeedProxyUrls=merged.slice(0,PROXY_MAX_TOTAL);
      proxyUpdatedAt=new Date().toISOString();
      await atomicWrite(proxyFile,savedFeedProxyUrls.join("\n")+"\n").catch(()=>{});
      proxyPool.setUrls(mergeProxies(savedFeedProxyUrls));
    }
  })().finally(()=>{proxyRefreshFlight=null;});
  return proxyRefreshFlight;
}
if(shouldFetchProxies){
  await downloadFreshProxies();
  const refreshMin=Math.max(0,envNum("YTH_PROXY_REFRESH_MINUTES",30));
  if(refreshMin>0)setInterval(()=>{void downloadFreshProxies();},refreshMin*60_000).unref();
}

async function atomicWrite(path:string,data:string){
  const tmp=path+".tmp-"+randomUUID();
  try{await writeFile(tmp,data,"utf8");await rename(tmp,path);}
  finally{await rm(tmp,{force:true}).catch(()=>{});}
}
const blockedMessage=(reason:string)=>reason+" Progress is saved. Resolve the verification or rate limit on YouTube, then choose Resume / retry.";

// ---- Constants & types ----
const ID_RE=/^[\w-]{11}$/;
const LANG_RE=/^(?:auto|[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?)$/;
const SCOPES=new Set(["all","videos","shorts","streams"]);
const YT_HOSTS=new Set(["youtube.com","www.youtube.com","m.youtube.com","music.youtube.com","youtu.be"]);

type VideoStatus="pending"|"fetching"|"done"|"skipped"|"error";
type VideoComment={id:string;author:string;text:string;likes:number;time:string;parent:string;pinned?:boolean;uploader?:boolean};
type CommentsFile={videoId:string;title:string;fetchedAt:string;sort:"top"|"new";limit:number|"all";total:number;comments:VideoComment[]};
type VideoItem={
  index:number;id:string;title:string;duration:number|null;status:VideoStatus;
  lang?:string;source?:string;cues?:number;words?:number;file?:string;note?:string;error?:string;
  commentsCount?:number;commentsFile?:string;
};
type JobKind="channel"|"playlist"|"video"|"manual";
type JobState="listing"|"running"|"paused"|"stopping"|"stopped"|"complete"|"error";
type Job={
  id:string;url:string;kind?:JobKind;channel:string;dirName:string;lang:string;scope:string;timestamps:boolean;
  fetchComments?:boolean;concurrency?:number;proxyMode?:ProxyMode;startedAt?:string|null;
  state:JobState;message:string;createdAt:string;updatedAt:string;
  pass?:number;rate?:number;totalWords?:number;partsCount?:number;error?:string;videos:VideoItem[];
};

const jobs=new Map<string,Job>();
const stops=new Set<string>();
const combinedDirty=new Set<string>();
const runningProcs=new Map<string,Set<ReturnType<typeof spawn>>>();
let caps={done:false,js:false,inf:false,ver:""};
let activeJobId="";

function trackProc(jobId:string,proc:ReturnType<typeof spawn>){
  let set=runningProcs.get(jobId);
  if(!set){set=new Set();runningProcs.set(jobId,set);}
  set.add(proc);
  proc.once("close",()=>{const s=runningProcs.get(jobId);if(s){s.delete(proc);if(!s.size)runningProcs.delete(jobId);}});
  return proc;
}
function killJobProcs(jobId:string){
  for(const p of runningProcs.get(jobId)||[])try{p.kill("SIGTERM");}catch{}
}

// ---- Host / LAN guard ----
const localAddrs=new Set(["127.0.0.1","localhost","[::1]","::1"]);
const extraHosts=new Set((process.env.ALLOWED_HOSTS||"").split(",").map(s=>s.trim().toLowerCase()).filter(Boolean));
const lanIpsList:string[]=[];
for(const list of Object.values(networkInterfaces()))for(const i of list||[]){
  localAddrs.add(i.address.toLowerCase());
  if(i.family==="IPv6")localAddrs.add(`[${i.address.toLowerCase()}]`);
  if(!i.internal&&i.family==="IPv4"&&!lanIpsList.includes(i.address))lanIpsList.push(i.address);
}
let activePort=port;
const isPriv=(h:string)=>localAddrs.has(h)||h.endsWith(".local")||/^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)||/^\[(fc|fd|fe80)[0-9a-f:]*\]$/i.test(h);
function allowedHost(raw:string){
  const h=raw.trim().toLowerCase();
  if(!h)return false;
  if(extraHosts.has(h))return true;
  const m=h.startsWith("[")?/^(\[[^\]]+\])(?::(\d+))?$/.exec(h):/^([^:]+)(?::(\d+))?$/.exec(h);
  if(!m||(m[2]&&Number(m[2])!==activePort))return false;
  return extraHosts.has(m[1])||(loopback?["127.0.0.1","localhost","[::1]"].includes(m[1]):isPriv(m[1]));
}
function allowedReq(req:IncomingMessage){
  if(!allowedHost(req.headers.host||"")||req.headers["sec-fetch-site"]==="cross-site")return false;
  if(req.headers.origin)try{const u=new URL(req.headers.origin);return ["http:","https:"].includes(u.protocol)&&allowedHost(u.host);}catch{return false;}
  return true;
}

// ---- Static assets ----
const staticAssets=new Map<string,{raw:Buffer;mime:string}>();
for(const [route,file,mime] of [
  ["/","index.html","text/html; charset=utf-8"],
  ["/style.css","style.css","text/css; charset=utf-8"],
  ["/app.js","app.js","text/javascript; charset=utf-8"],
  ["/logo.svg","logo.svg","image/svg+xml"],
  ["/favicon.svg","favicon.svg","image/svg+xml"]
] as const){
  const raw=await readFile(join(pub,file)).catch(()=>null);
  if(raw)staticAssets.set(route,{raw,mime});
}

// ---- Helpers ----
const sleep=(ms:number)=>new Promise<void>(r=>setTimeout(r,ms));
const safeName=(s:string,max=52)=>Array.from(s.normalize("NFC").replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g,"_").replace(/\s+/g," ").trim().replace(/^[.]+|[. ]+$/g,"")).slice(0,max).join("")||"item";
const ytWatch=(id:string)=>`https://www.youtube.com/watch?v=${id}`;

function normalizeTargetUrl(input:string,scope:string):{url:string;kind:JobKind;videoId?:string;error?:string}{
  let s=input.trim();
  if(!s)return {url:"",kind:"channel",error:"Paste a YouTube channel, playlist, or video link."};
  if(ID_RE.test(s))return {url:ytWatch(s),kind:"video",videoId:s};
  if(/^@[\w.-]{2,80}$/.test(s))s=`https://www.youtube.com/${s}`;
  else if(/^(?:(?:www\.|m\.|music\.)?youtube\.com|youtu\.be)\//i.test(s))s=`https://${s}`;
  let u:URL;
  try{u=new URL(s);}catch{return {url:"",kind:"channel",error:"Invalid URL, @handle, or video ID."};}
  const host=u.hostname.toLowerCase();
  if(!["http:","https:"].includes(u.protocol)||!YT_HOSTS.has(host))return {url:"",kind:"channel",error:"Paste a YouTube video, channel, or playlist link."};
  u.hash="";
  const p=u.pathname.replace(/\/+$/,"");
  if(host==="youtu.be"){
    const vid=p.slice(1).split("/")[0];
    return ID_RE.test(vid)?{url:ytWatch(vid),kind:"video",videoId:vid}:{url:"",kind:"video",error:"Invalid youtu.be video link."};
  }
  if(p==="/watch"){
    const vid=u.searchParams.get("v")||"";
    return ID_RE.test(vid)?{url:ytWatch(vid),kind:"video",videoId:vid}:{url:"",kind:"video",error:"Missing valid video ID in /watch URL."};
  }
  const pathVid=/^\/(?:shorts|live|embed)\/([\w-]{11})$/.exec(p);
  if(pathVid)return {url:ytWatch(pathVid[1]),kind:"video",videoId:pathVid[1]};
  if(p==="/playlist"&&u.searchParams.get("list"))return {url:`https://www.youtube.com/playlist?list=${encodeURIComponent(u.searchParams.get("list")!)}`,kind:"playlist"};
  if(!/^\/(?:@[^/]+|channel\/[\w-]+|c\/[^/]+|user\/[^/]+)(?:\/(videos|shorts|streams|playlists|featured|community|about))?$/i.test(p))
    return {url:"",kind:"channel",error:"Paste a YouTube video, channel (/@handle, /channel/UC…), or playlist URL."};
  const base=p.replace(/\/(videos|shorts|streams|playlists|featured|community|about)$/i,"");
  return {url:`https://www.youtube.com${base}${scope==="all"?"":`/${scope}`}`,kind:"channel"};
}

// ---- yt-dlp integration ----
async function getCaps(force=false){
  if(caps.done&&!force)return caps;
  const [v,h]=await Promise.all([
    run(ytdlpBin,["--version"],{timeout:5000,encoding:"utf8"}).catch(()=>({stdout:""})),
    run(ytdlpBin,["--help"],{timeout:5000,encoding:"utf8"}).catch(()=>({stdout:""}))
  ]);
  caps={done:true,js:h.stdout.includes("--js-runtimes"),inf:h.stdout.includes("--ignore-no-formats-error"),ver:v.stdout.trim()};
  return caps;
}
function baseArgs(useJs=false,proxy?:string){
  const a=["--ignore-config","--no-progress","--socket-timeout","20","--retries","0","--extractor-retries","0","--fragment-retries","0","--sleep-requests","1","--sleep-subtitles","1"];
  if(proxy)a.push("--proxy",proxy);
  if(useJs&&caps.js)a.push("--js-runtimes","node");
  return a;
}
async function fetchViaYtdlp(id:string,wantLang:string,useJs=true,proxy?:string):Promise<SubResult>{
  await getCaps();
  const ex=caps.inf?["--ignore-no-formats-error"]:[];
  const tmp=await mkdtemp(join(dlRoot,".tmp-"));
  let lastErr:ClassifiedError|null=null,warningErr:ClassifiedError|null=null;
  try{
    const subLangs=wantLang==="auto"?"en-orig,.*-orig,en":`${wantLang},${wantLang}-orig,${wantLang}.*,.*-orig`;
    try{
      const r=await run(ytdlpBin,[...baseArgs(useJs,proxy),...ex,"--no-playlist","--skip-download","--write-info-json","--write-subs","--write-auto-subs","--sub-langs",subLangs,"--sub-format","json3/vtt","-o",join(tmp,"cap.%(ext)s"),"--",ytWatch(id)],{timeout:90_000,encoding:"utf8",maxBuffer:12*1024*1024});
      const w=classifyErr({stderr:r.stderr});
      if(w.kind==="bot"||w.kind==="rate_limit")warningErr=w;
    }catch(e){lastErr=classifyErr(e);}
    let meta:VideoMeta={};
    try{
      const raw=await readFile(join(tmp,"cap.info.json"),"utf8").catch(()=>"");
      if(raw){
        const info=JSON.parse(raw) as {title?:string;channel?:string;uploader?:string;duration?:number};
        meta={title:info.title?String(info.title):undefined,channel:info.channel||info.uploader?String(info.channel||info.uploader):undefined,duration:typeof info.duration==="number"?info.duration:null};
      }
    }catch{}
    const files=(await readdir(tmp)).filter(f=>/\.(json3|vtt)$/.test(f));
    const langOf=(f:string)=>/^cap\.([^.]+)\.(?:json3|vtt)$/.exec(f)?.[1]||"unknown";
    const score=(f:string)=>{const l=langOf(f).toLowerCase(),w=wantLang.toLowerCase();return (w==="auto"?(l.endsWith("-orig")?0:20):(l===w?0:l===w+"-orig"?1:l.startsWith(w+"-")?2:20))+(f.endsWith(".json3")?0:0.1);};
    files.sort((a,b)=>score(a)-score(b)||a.localeCompare(b));
    for(const f of files){
      try{
        const cues=parseAnySubs(await readFile(join(tmp,f),"utf8"));
        if(cues.length)return {cues,lang:langOf(f),source:"yt-dlp",...meta};
      }catch{}
    }
    if(lastErr)throw lastErr;
    if(warningErr)throw warningErr;
    throw new ClassifiedError("other",files.length?"Caption files returned, but could not be parsed.":"No usable captions returned.");
  }finally{await rm(tmp,{recursive:true,force:true}).catch(()=>{});}
}

// ---- Channel listing ----
async function listChannelOnce(job:Job,proxy:ProxyEntry|null):Promise<{channel:string;videos:VideoItem[]}>{
  return await new Promise((resolveP,rejectP)=>{
    const proc=trackProc(job.id,spawn(ytdlpBin,[...baseArgs(false,proxy?.url),"--flat-playlist","--dump-json","--skip-download","--",job.url],{stdio:["ignore","pipe","pipe"]}));
    const seen=new Set<string>(),videos:VideoItem[]=[];
    let channel="",stderr="";
    createInterface({input:proc.stdout}).on("line",line=>{
      if(!line.trim())return;
      try{
        const x=JSON.parse(line) as Record<string,unknown>,id=String(x.id||"");
        if(!ID_RE.test(id)||seen.has(id))return;
        seen.add(id);
        if(!channel)channel=String(x.playlist_channel||x.playlist_uploader||x.channel||x.uploader||x.playlist_title||"").replace(/\s*-\s*(Videos|Shorts|Live|Streams)$/i,"").trim();
        const avail=String(x.availability||""),live=String(x.live_status||"");
        let status:VideoStatus="pending",note:string|undefined;
        if(live==="is_upcoming"){status="skipped";note="Upcoming premiere";}
        else if(live==="is_live"){status="skipped";note="Currently live";}
        else if(["private","needs_auth","subscriber_only","premium_only"].includes(avail)){status="skipped";note=avail==="subscriber_only"?"Members-only":avail==="private"?"Private video":"Restricted video";}
        videos.push({index:videos.length+1,id,title:String(x.title||id),duration:typeof x.duration==="number"?x.duration:null,status,...(note?{note}:{})});
        job.message=`Scanning channel… found ${videos.length} video${videos.length===1?"":"s"}`;
      }catch{}
    });
    proc.stderr.on("data",d=>{if(stderr.length<8000)stderr+=String(d);});
    proc.on("error",err=>rejectP(classifyErr(err)));
    proc.on("close",code=>{
      if(stops.has(job.id))return resolveP({channel:channel||"Channel",videos});
      const ce=classifyErr({stderr});
      if(ce.kind==="bot"||ce.kind==="rate_limit"||code!==0)return rejectP(ce);
      if(videos.length>0)return resolveP({channel:channel||"Channel",videos});
      rejectP(new ClassifiedError("other","No videos found at that link."));
    });
  });
}

async function listChannel(job:Job,mode:ProxyMode):Promise<{channel:string;videos:VideoItem[]}>{
  await getCaps();
  let lastErr:ClassifiedError|null=null;
  if((customYtdlp&&proxyPool.size===0)||(!customYtdlp&&mode!=="proxy-only")){
    try{return await listChannelOnce(job,null);}
    catch(e){
      const ce=classifyErr(e);lastErr=ce;
      if(stops.has(job.id))return {channel:"Channel",videos:[]};
      if(ce.kind!=="bot"&&ce.kind!=="rate_limit"&&ce.kind!=="transient")throw ce;
      if(mode==="direct"||customYtdlp){
        if(ce.kind!=="transient")throw ce;
        if(retryDelayMs>0)await waitUntil(job,Date.now()+retryDelayMs);
        if(stops.has(job.id))return {channel:"Channel",videos:[]};
        return await listChannelOnce(job,null);
      }
    }
  }
  if(proxyPool.size===0)throw lastErr||new ClassifiedError("rate_limit","Proxy-only mode selected, but no proxies are loaded.");
  const used=new Set<string>();
  const maxAttempts=customYtdlp?proxyPool.size+1:(mode==="proxy-only"?8:6);
  let transientRetries=0;
  for(let i=0;i<maxAttempts&&!stops.has(job.id);i++){
    let proxy=proxyPool.pick(used);
    if(!proxy&&lastErr?.kind==="transient"&&transientRetries===0&&proxyPool.healthyCount()>0){proxy=proxyPool.pick();if(proxy)transientRetries++;}
    if(!proxy)break;
    used.add(proxy.url);
    const t0=Date.now();
    try{const res=await listChannelOnce(job,proxy);proxyPool.markOk(proxy,Date.now()-t0);return res;}
    catch(e){
      const ce=classifyErr(e);lastErr=ce;proxyPool.markFailure(proxy,ce.kind,ce.retryAfterMs);
      if(stops.has(job.id))return {channel:"Channel",videos:[]};
      if(ce.kind!=="bot"&&ce.kind!=="rate_limit"&&ce.kind!=="transient")throw ce;
      if(customYtdlp&&retryDelayMs>0)await waitUntil(job,Date.now()+retryDelayMs);
    }
  }
  throw lastErr||new ClassifiedError("rate_limit","No proxy is currently available.");
}

// ---- Disk persistence & word-count splitting ----
const jobDir=(j:Job)=>join(dlRoot,j.dirName);
const metaQueues=new Map<string,Promise<void>>();
function saveMeta(j:Job):Promise<void>{
  if(!j.dirName)return Promise.resolve();
  const prev=metaQueues.get(j.id)||Promise.resolve();
  const next=prev.catch(()=>{}).then(async()=>{
    if(!j.dirName)return;
    j.updatedAt=new Date().toISOString();
    await mkdir(jobDir(j),{recursive:true});
    await atomicWrite(join(jobDir(j),"meta.json"),JSON.stringify(j));
  });
  metaQueues.set(j.id,next);
  void next.finally(()=>{if(metaQueues.get(j.id)===next)metaQueues.delete(j.id);}).catch(()=>{});
  return next;
}

async function readFilesBatched(dir:string,items:VideoItem[],batchSize=32):Promise<{video:VideoItem;text:string}[]>{
  const out:{video:VideoItem;text:string}[]=[];
  for(let i=0;i<items.length;i+=batchSize){
    const slice=items.slice(i,i+batchSize);
    const texts=await Promise.all(slice.map(v=>readFile(join(dir,v.file!),"utf8").catch(()=>"")));
    for(let k=0;k<slice.length;k++)if(texts[k])out.push({video:slice[k],text:texts[k].trim()});
  }
  return out;
}

const SEP_LINE="=".repeat(64);
function countWords(s:string):number{
  let n=0,inWord=false;
  for(let i=0;i<s.length;i++){
    const c=s.charCodeAt(i);
    if(c===32||c===10||c===13||c===9||c===160){if(inWord)inWord=false;}
    else if(!inWord){inWord=true;n++;}
  }
  return n;
}
function splitOversizedSection(text:string,maxWords:number):string[]{
  const out:string[]=[];
  let cur:string[]=[],curWords=0;
  for(const line of text.split("\n")){
    const lw=countWords(line);
    if(lw>maxWords){
      if(cur.length){out.push(cur.join("\n"));cur=[];curWords=0;}
      const words=line.trim().split(/\s+/);
      for(let i=0;i<words.length;i+=maxWords)out.push(words.slice(i,i+maxWords).join(" "));
      continue;
    }
    if(cur.length&&curWords+lw>maxWords){out.push(cur.join("\n"));cur=[];curWords=0;}
    cur.push(line);curWords+=lw;
  }
  if(cur.length)out.push(cur.join("\n"));
  return out.length?out:[text];
}
async function combinedParts(j:Job,markdown=false,maxWords=defaultMaxWords):Promise<{parts:string[];totalWords:number}>{
  const doneVideos=j.videos.filter(v=>v.status==="done"&&v.file);
  const items=await readFilesBatched(jobDir(j),doneVideos);
  const sep=markdown?"\n\n---\n\n":`\n\n${SEP_LINE}\n\n`;
  const sectionCap=Math.max(10,maxWords-35);
  const rawGroups:string[][]=[];
  let curGroup:string[]=[],curWords=0,totalWords=0;

  for(const {video:v,text} of items){
    const section=markdown
      ?`## ${v.title.replace(/[\r\n]/g," ")}\n\n[${v.id}](${ytWatch(v.id)})\n\nLanguage: ${v.lang||"unknown"}\n\n${text.includes("\n\n")?text.slice(text.indexOf("\n\n")+2):text}`
      :text;
    const w=countWords(section);
    v.words=countWords(text);
    totalWords+=w;
    const pieces=w>sectionCap?splitOversizedSection(section,sectionCap):[section];
    for(const piece of pieces){
      const pw=pieces.length===1?w:countWords(piece);
      if(curGroup.length&&curWords+pw>sectionCap){rawGroups.push(curGroup);curGroup=[];curWords=0;}
      curGroup.push(piece);curWords+=pw;
    }
  }
  if(curGroup.length)rawGroups.push(curGroup);
  if(!rawGroups.length)return {parts:[],totalWords:0};

  const totalParts=rawGroups.length;
  const parts=rawGroups.map((group,idx)=>{
    const label=totalParts>1?` (Part ${idx+1} of ${totalParts})`:"";
    const header=markdown
      ?`# ${j.channel} — subtitles${label}\n\nSource: ${j.url}\n\nSaved: ${items.length} of ${j.videos.length} videos\n\n`
      :`YTH Channel Subtitles${label}\nChannel: ${j.channel}\nURL: ${j.url}\nVideos with subtitles: ${items.length} / ${j.videos.length}\nUpdated: ${new Date().toISOString()}\n\n${SEP_LINE}\n\n`;
    return header+group.join(sep)+"\n";
  });
  if(maxWords===defaultMaxWords){j.totalWords=totalWords;j.partsCount=parts.length;}
  return {parts,totalWords};
}

async function rebuildCombined(j:Job,force=false):Promise<void>{
  if(!j.dirName)return;
  const dir=jobDir(j),outPath=join(dir,"ALL_SUBTITLES.txt"),part1Path=join(dir,"ALL_SUBTITLES-part-1.txt");
  if(!force&&!combinedDirty.has(j.id)&&(existsSync(outPath)||existsSync(part1Path)))return;
  const {parts}=await combinedParts(j,false);
  const existing=await readdir(dir).catch(()=>[]);
  if(parts.length<=1){
    await atomicWrite(outPath,parts[0]||"");
    for(const f of existing)if(/^ALL_SUBTITLES-part-\d+\.txt$/.test(f))await rm(join(dir,f),{force:true}).catch(()=>{});
  }else{
    await rm(outPath,{force:true}).catch(()=>{});
    for(let i=0;i<parts.length;i++)await atomicWrite(join(dir,`ALL_SUBTITLES-part-${i+1}.txt`),parts[i]);
    for(const f of existing){const m=/^ALL_SUBTITLES-part-(\d+)\.txt$/.exec(f);if(m&&Number(m[1])>parts.length)await rm(join(dir,f),{force:true}).catch(()=>{});}
  }
  combinedDirty.delete(j.id);
}

async function loadSavedJobs(){
  for(const d of await readdir(dlRoot,{withFileTypes:true}).catch(()=>[])){
    if(!d.isDirectory()||d.name.startsWith(".")||d.name.startsWith("pending-"))continue;
    const raw=await readFile(join(dlRoot,d.name,"meta.json"),"utf8").catch(()=>"");
    if(!raw)continue;
    try{
      const j=JSON.parse(raw) as Job;
      if(!j?.id||!j.dirName)continue;
      if(j.state==="listing"||j.state==="running"||j.state==="stopping"){j.state="stopped";j.message="Interrupted when server stopped. Click Resume / retry to continue.";}
      const files=new Set(await readdir(jobDir(j)).catch(()=>[]));
      let needBackfill=false;
      for(const v of j.videos){
        if(v.status==="done"&&(!v.file||!files.has(v.file))){v.status="pending";v.file=undefined;}
        if(v.status==="done"&&v.words===undefined)needBackfill=true;
        if(v.status==="fetching")v.status="pending";
      }
      if(needBackfill){
        const done=j.videos.filter(v=>v.status==="done"&&v.file);
        let tw=0;
        for(const {video:v,text} of await readFilesBatched(jobDir(j),done)){const w=countWords(text);v.words=w;tw+=w;}
        j.totalWords=tw;
        j.partsCount=tw>defaultMaxWords?Math.max(2,Math.ceil(tw/Math.max(10,defaultMaxWords-35))):(done.length?1:0);
      }
      if((!files.has("ALL_SUBTITLES.txt")&&!files.has("ALL_SUBTITLES-part-1.txt")&&j.videos.some(v=>v.status==="done"&&v.file))||(files.has("ALL_SUBTITLES.txt")&&((j.partsCount||0)>1||(j.totalWords||0)>defaultMaxWords)))
        combinedDirty.add(j.id);
      jobs.set(j.id,j);
    }catch{}
  }
}
await loadSavedJobs();

// ---- Single-allocation pure-Node ZIP builder ----
function buildZip(entries:{name:string;data:Buffer}[]):Buffer{
  const names=entries.map(e=>Buffer.from(e.name,"utf8"));
  const crcs=new Uint32Array(entries.length);
  let cdSize=0,offset=0;
  for(let i=0;i<entries.length;i++){crcs[i]=crc32(entries[i].data)>>>0;offset+=30+names[i].length+entries[i].data.length;cdSize+=46+names[i].length;}
  const out=Buffer.allocUnsafe(offset+cdSize+22);
  let pos=0,cdPos=offset;
  for(let i=0;i<entries.length;i++){
    const name=names[i],data=entries[i].data,crc=crcs[i],localOffset=pos;
    out.writeUInt32LE(0x04034b50,pos);out.writeUInt16LE(20,pos+4);out.writeUInt16LE(0x0800,pos+6);out.writeUInt16LE(0,pos+8);out.writeUInt32LE(0,pos+10);
    out.writeUInt32LE(crc,pos+14);out.writeUInt32LE(data.length,pos+18);out.writeUInt32LE(data.length,pos+22);out.writeUInt16LE(name.length,pos+26);out.writeUInt16LE(0,pos+28);
    pos+=30;name.copy(out,pos);pos+=name.length;data.copy(out,pos);pos+=data.length;
    out.writeUInt32LE(0x02014b50,cdPos);out.writeUInt16LE(20,cdPos+4);out.writeUInt16LE(20,cdPos+6);out.writeUInt16LE(0x0800,cdPos+8);out.writeUInt16LE(0,cdPos+10);out.writeUInt32LE(0,cdPos+12);
    out.writeUInt32LE(crc,cdPos+16);out.writeUInt32LE(data.length,cdPos+20);out.writeUInt32LE(data.length,cdPos+24);out.writeUInt16LE(name.length,cdPos+28);
    out.writeUInt32LE(0,cdPos+30);out.writeUInt16LE(0,cdPos+34);out.writeUInt16LE(0,cdPos+36);out.writeUInt32LE(0,cdPos+38);out.writeUInt32LE(localOffset,cdPos+42);
    cdPos+=46;name.copy(out,cdPos);cdPos+=name.length;
  }
  out.writeUInt32LE(0x06054b50,cdPos);out.writeUInt32LE(0,cdPos+4);out.writeUInt16LE(entries.length,cdPos+8);out.writeUInt16LE(entries.length,cdPos+10);
  out.writeUInt32LE(cdSize,cdPos+12);out.writeUInt32LE(offset,cdPos+16);out.writeUInt16LE(0,cdPos+20);
  return out;
}

function counts(j:Job){
  let done=0,skipped=0,error=0,pending=0;
  for(const v of j.videos){if(v.status==="done")done++;else if(v.status==="skipped")skipped++;else if(v.status==="error")error++;else pending++;}
  return {total:j.videos.length,done,skipped,error,pending,processed:done+skipped+error};
}
const isHardSkipNote=(note="")=>/^(Upcoming premiere|Currently live|Members-only|Private video|Restricted video|Age-restricted|No spoken captions|No captions available \(reported by YouTube\)|No captions on YouTube)/i.test(note);

function applyVideoMeta(j:Job,v:VideoItem,meta?:VideoMeta){
  if(!meta)return;
  if(meta.title&&(!v.title||v.title===v.id))v.title=meta.title;
  if(meta.duration!==undefined&&meta.duration!==null&&v.duration===null)v.duration=meta.duration;
  if(j.kind==="video"){const ch=meta.channel||meta.title;if(ch&&(!j.channel||j.channel==="Single video"))j.channel=ch;}
}
async function applyVideoOutcome(j:Job,v:VideoItem,got:SubResult|null,lastErr:ClassifiedError|null,padWidth:number){
  if(got){
    applyVideoMeta(j,v,got);
    const body=formatTranscript(got.cues,j.timestamps);
    if(!body){v.status="skipped";v.note="No spoken captions (music/sound only)";v.error=undefined;return;}
    const fname=`${String(v.index).padStart(padWidth,"0")} - ${safeName(v.title)} [${v.id}].txt`;
    const content=`${v.title}\n${ytWatch(v.id)}\nChannel: ${j.channel}\nLanguage: ${got.lang} (${got.source})${got.note?`\nNote: ${got.note}`:""}\n\n${body}\n`;
    await atomicWrite(join(jobDir(j),fname),content);
    v.status="done";v.lang=got.lang;v.source=got.source;v.cues=got.cues.length;v.words=countWords(content);
    v.file=fname;v.note=got.note;v.error=undefined;
    combinedDirty.add(j.id);
    return;
  }
  if(lastErr?.videoMeta)applyVideoMeta(j,v,lastErr.videoMeta);
  if(lastErr?.kind==="hard_skip"||lastErr?.kind==="skip"||lastErr?.kind==="no_caps"){v.status="skipped";v.note=lastErr.message;v.error=undefined;}
  else{v.status="error";v.error=lastErr?.message||"Could not fetch subtitles.";v.note=undefined;}
}

// ---- Video comments (yt-dlp, default all) ----
type RawComment={id?:string;author?:string;text?:string;like_count?:number;_time_text?:string;timestamp?:number;parent?:string;is_pinned?:boolean;author_is_uploader?:boolean};
function formatCommentsText(cf:CommentsFile):string{
  const lines=[cf.title,ytWatch(cf.videoId),`Comments: ${cf.total} (sort: ${cf.sort}, fetched: ${cf.fetchedAt})`,"",SEP_LINE,""];
  for(const c of cf.comments){
    const indent=c.parent!=="root"?"  ↳ ":"";
    const badges=[c.pinned?"[Pinned]":"",c.uploader?"[Creator]":""].filter(Boolean).join(" ");
    const meta=[c.time,c.likes?`${c.likes} likes`:""].filter(Boolean).join(" · ");
    lines.push(`${indent}${c.author}${badges?` ${badges}`:""}${meta?` (${meta})`:""}`,`${indent}${c.text.replace(/\r?\n/g,`\n${indent}`)}`,"");
  }
  return lines.join("\n");
}
async function fetchCommentsOnce(videoId:string,sort:"top"|"new",limit:number|"all",proxy?:string){
  await getCaps();
  const ex=caps.inf?["--ignore-no-formats-error"]:[];
  const maxArg=limit==="all"?"all,all,all,all":`${limit},all,all,all`;
  const {stdout}=await run(ytdlpBin,[
    ...baseArgs(true,proxy),...ex,"--no-playlist","--skip-download","--write-comments","--no-write-subs","--dump-single-json",
    "--extractor-args",`youtube:max_comments=${maxArg};comment_sort=${sort}`,"--",ytWatch(videoId)
  ],{timeout:300_000,encoding:"utf8",maxBuffer:64*1024*1024});
  let info:{title?:string;channel?:string;uploader?:string;comments?:RawComment[]};
  try{info=JSON.parse(stdout);}catch{throw new ClassifiedError("transient","Could not parse comments response.");}
  const comments:VideoComment[]=(Array.isArray(info.comments)?info.comments:[]).map(c=>({
    id:String(c.id||""),author:String(c.author||"Unknown"),text:String(c.text||""),likes:Number(c.like_count||0),
    time:String(c._time_text||(c.timestamp?new Date(c.timestamp*1000).toISOString().slice(0,10):"")),parent:String(c.parent||"root"),
    ...(c.is_pinned?{pinned:true}:{}),...(c.author_is_uploader?{uploader:true}:{})
  }));
  return {title:String(info.title||videoId),channel:String(info.channel||info.uploader||""),comments};
}
const commentsInFlight=new Map<string,Promise<CommentsFile>>();
function fetchVideoComments(j:Job,v:VideoItem,opts:{sort?:"top"|"new";limit?:number|"all";proxyMode?:ProxyMode}={}):Promise<CommentsFile>{
  const key=`${j.id}:${v.id}`;
  const hit=commentsInFlight.get(key);
  if(hit)return hit;
  const p=(async()=>{
    const sort=opts.sort==="new"?"new":"top";
    const limit=opts.limit===undefined||opts.limit==="all"?"all":clampInt(opts.limit,10,50000,1000);
    const mode=parseProxyMode(opts.proxyMode,j.proxyMode??defaultProxyMode);
    let res:{title:string;channel:string;comments:VideoComment[]}|null=null,lastErr:ClassifiedError|null=null;
    if(mode!=="proxy-only"){
      try{res=await fetchCommentsOnce(v.id,sort,limit);}
      catch(e){lastErr=classifyErr(e);if(mode==="direct"||(lastErr.kind!=="bot"&&lastErr.kind!=="rate_limit"&&lastErr.kind!=="transient"))throw lastErr;}
    }
    if(!res){
      if(proxyPool.size===0)throw lastErr||new ClassifiedError("rate_limit","No proxies available for comments fetch.");
      const used=new Set<string>();
      for(let i=0;i<6;i++){
        const px=proxyPool.pick(used);if(!px)break;used.add(px.url);
        const t0=Date.now();
        try{res=await fetchCommentsOnce(v.id,sort,limit,px.url);proxyPool.markOk(px,Date.now()-t0);break;}
        catch(e){lastErr=classifyErr(e);proxyPool.markFailure(px,lastErr.kind,lastErr.retryAfterMs);if(lastErr.kind!=="bot"&&lastErr.kind!=="rate_limit"&&lastErr.kind!=="transient")throw lastErr;}
      }
    }
    if(!res)throw lastErr||new ClassifiedError("other","Could not fetch comments.");
    applyVideoMeta(j,v,{title:res.title,channel:res.channel});
    if(!j.dirName)j.dirName="job-"+j.id;
    await mkdir(jobDir(j),{recursive:true});
    const cf:CommentsFile={videoId:v.id,title:v.title||res.title,fetchedAt:new Date().toISOString(),sort,limit,total:res.comments.length,comments:res.comments};
    const fname=`${v.id}.comments.json`;
    await atomicWrite(join(jobDir(j),fname),JSON.stringify(cf));
    v.commentsCount=cf.total;v.commentsFile=fname;
    await saveMeta(j);
    return cf;
  })().finally(()=>{commentsInFlight.delete(key);});
  commentsInFlight.set(key,p);
  return p;
}

// ---- Job runner ----
async function waitUntil(j:Job,when:number,aborted?:()=>boolean){
  while(!stops.has(j.id)&&!aborted?.()&&Date.now()<when)await sleep(Math.min(250,when-Date.now()));
}
async function pauseJob(j:Job,reason:string){
  j.state="paused";j.error=reason;j.message=reason;j.rate=0;
  await saveMeta(j);
  if(j.videos.length)await rebuildCombined(j);
}
async function tryProxyInnertube(videoId:string,lang:string,attempts:number,jobId:string){
  const usedPx=new Set<string>();
  let lastErr:ClassifiedError|null=null;
  for(let i=0;i<attempts&&!stops.has(jobId);i++){
    const px=proxyPool.pick(usedPx);if(!px)break;usedPx.add(px.url);
    const t0=Date.now();
    try{const got=await fetchViaInnertubeProxy(videoId,lang,px.url);proxyPool.markOk(px,Date.now()-t0);return {got,lastErr:null};}
    catch(e){lastErr=classifyErr(e);proxyPool.markFailure(px,lastErr.kind,lastErr.retryAfterMs);if(lastErr.kind==="no_caps"||lastErr.kind==="hard_skip")return {got:null,lastErr};}
  }
  return {got:null,lastErr};
}

async function runJob(j:Job,isResume=false){
  activeJobId=j.id;stops.delete(j.id);
  const tStart=Date.now();
  j.startedAt=new Date(tStart).toISOString();
  j.concurrency=clampInt(j.concurrency,1,16,defaultConcurrency);
  j.proxyMode=parseProxyMode(j.proxyMode,defaultProxyMode);
  try{
    j.error=undefined;
    if(!j.dirName)j.dirName="job-"+j.id;
    await saveMeta(j);
    if(!j.videos.length){
      if(j.kind==="video"){
        const vid=normalizeTargetUrl(j.url,j.scope).videoId||"";
        if(!ID_RE.test(vid))throw new ClassifiedError("other","Invalid single video ID.");
        j.channel="Single video";j.videos=[{index:1,id:vid,title:vid,duration:null,status:"pending"}];
        await saveMeta(j);
      }else{
        j.state="listing";j.pass=0;j.rate=0;j.message="Scanning channel for all videos…";
        await saveMeta(j);
        const {channel,videos}=await listChannel(j,j.proxyMode);
        if(stops.has(j.id)){j.state="stopped";j.message="Stopped during scan.";await saveMeta(j);return;}
        j.channel=channel||"Channel";j.videos=videos;
        await saveMeta(j);
      }
    }
    j.state="running";j.pass=1;
    const targets=j.videos.filter(v=>v.status==="pending"||v.status==="fetching"||v.status==="error"||(isResume&&v.status==="skipped"&&!isHardSkipNote(v.note)));
    const padWidth=Math.max(3,String(j.videos.length).length);
    let completed=0;

    const diskById=new Map<string,string>();
    for(const f of await readdir(jobDir(j)).catch(()=>[])){const m=/ \[([\w-]{11})\]\.txt$/.exec(f);if(m)diskById.set(m[1],f);}
    const cached=new Map<string,{job:Job;video:VideoItem}>();
    for(const old of jobs.values()){
      if(old.id===j.id||old.lang!==j.lang||old.timestamps!==j.timestamps)continue;
      for(const v of old.videos)if(v.status==="done"&&v.file)cached.set(v.id,{job:old,video:v});
    }
    const work:VideoItem[]=[];
    for(const v of targets){
      if(stops.has(j.id))break;
      const saved=diskById.get(v.id);
      if(saved){
        const old=await readFile(join(jobDir(j),saved),"utf8").catch(()=>"");
        if(old.includes("\n"+ytWatch(v.id)+"\n")&&old.split("\n\n").slice(1).join("").trim()){
          v.status="done";v.file=saved;v.words=countWords(old);v.error=undefined;v.note=undefined;
          combinedDirty.add(j.id);completed++;continue;
        }
      }
      const hit=cached.get(v.id);
      if(hit){
        const old=await readFile(join(jobDir(hit.job),hit.video.file!),"utf8").catch(()=>"");
        if(old.includes("\n"+ytWatch(v.id)+"\n")&&old.split("\n\n").slice(1).join("").trim()){
          const fname=`${String(v.index).padStart(padWidth,"0")} - ${safeName(v.title)} [${v.id}].txt`;
          await atomicWrite(join(jobDir(j),fname),old);
          Object.assign(v,{status:"done",file:fname,lang:hit.video.lang,source:hit.video.source,cues:hit.video.cues,words:countWords(old),note:hit.video.note,error:undefined});
          combinedDirty.add(j.id);completed++;continue;
        }
      }
      work.push(v);
    }
    if(completed)await saveMeta(j);

    if(work.length&&!stops.has(j.id)){
      if(!customYtdlp&&!explicitInterval){
        if(j.proxyMode==="proxy-only"&&proxyPool.size===0){
          await pauseJob(j,"Proxy-only mode selected, but no proxies are loaded. Add custom proxies or switch to Auto failover.");
          return;
        }
        const started=Date.now(),totalTargets=targets.length,maxCap=j.concurrency;
        let maxActive=Math.min(maxCap,work.length),inFlight=0,paceMs=150,dirty=0,lastMetaAt=Date.now();
        let cooldownUntil=0,lastRefreshAt=0,consecutiveOk=0,consecutiveBot=0,botWaves=0,botBlocked=false;
        const queue=[...work],tries=new Map<string,number>();
        const worker=async()=>{
          while(!stops.has(j.id)&&!botBlocked){
            const now=Date.now();
            if(cooldownUntil>now){await sleep(Math.min(400,cooldownUntil-now));continue;}
            if(inFlight>=maxActive){await sleep(30);continue;}
            const v=queue.shift();if(!v)return;
            if(v.status==="done")continue;
            if(paceMs>0)await sleep(paceMs+Math.floor(Math.random()*160));
            if(stops.has(j.id)||botBlocked){queue.unshift(v);return;}
            inFlight++;v.status="fetching";v.error=undefined;v.note=undefined;
            const attempt=(tries.get(v.id)||0)+1;tries.set(v.id,attempt);
            let got:SubResult|null=null,lastErr:ClassifiedError|null=null,requeue=false;
            try{
              if(j.proxyMode==="proxy-only"){
                ({got,lastErr}=await tryProxyInnertube(v.id,j.lang,5,j.id));
                if(got){consecutiveBot=0;botWaves=0;consecutiveOk++;}
                else if(lastErr&&(lastErr.kind==="bot"||lastErr.kind==="rate_limit"||lastErr.kind==="transient")){
                  consecutiveOk=0;if(lastErr.kind!=="transient")consecutiveBot++;
                  if(proxyPool.healthyCount()===0){
                    botWaves++;const wait=Math.max(lastErr.retryAfterMs||0,[5_000,10_000,18_000,30_000][Math.min(botWaves-1,3)]);
                    cooldownUntil=Date.now()+wait;j.message=`All proxies cooling down — waiting ${Math.ceil(wait/1000)}s…`;
                  }
                  if(attempt<4&&botWaves<=6)requeue=true;
                  else if(consecutiveBot>=10&&botWaves>=4){botBlocked=true;v.status="pending";queue.unshift(v);}
                }
              }else{
                try{
                  got=await fetchViaInnertube(v.id,j.lang);
                  consecutiveBot=0;botWaves=0;consecutiveOk++;
                  if(consecutiveOk>=20&&(maxActive<maxCap||paceMs>150)){consecutiveOk=0;maxActive=Math.min(maxCap,maxActive+1);paceMs=Math.max(150,Math.floor(paceMs/2));}
                }catch(e){
                  lastErr=classifyErr(e);consecutiveOk=0;
                  if(lastErr.kind==="bot"||lastErr.kind==="rate_limit"){
                    if(j.proxyMode==="failover"&&proxyPool.size>0&&!stops.has(j.id)){
                      const res=await tryProxyInnertube(v.id,j.lang,4,j.id);
                      if(res.got){got=res.got;lastErr=null;consecutiveBot=0;}
                      else if(res.lastErr&&(res.lastErr.kind==="no_caps"||res.lastErr.kind==="hard_skip"))lastErr=res.lastErr;
                    }
                    if(!got&&lastErr&&(lastErr.kind==="bot"||lastErr.kind==="rate_limit")){
                      consecutiveBot++;maxActive=Math.max(1,Math.floor(maxActive/2));paceMs=Math.min(1800,paceMs<300?450:paceMs*2);
                      if(Date.now()>cooldownUntil){
                        botWaves++;const wait=Math.max(lastErr.retryAfterMs||0,[5_000,10_000,18_000,30_000][Math.min(botWaves-1,3)]);
                        cooldownUntil=Date.now()+wait;
                        if(Date.now()-lastRefreshAt>8_000){lastRefreshAt=Date.now();void getVisitorData(true);}
                        j.message=`Rate check — ${j.proxyMode==="failover"&&proxyPool.size>0?"rotated proxies, ":""}cooling ${Math.ceil(wait/1000)}s (speed ${maxActive}x)…`;
                      }
                      if(attempt<4&&botWaves<=8)requeue=true;
                      else if(consecutiveBot>=12&&botWaves>=4){botBlocked=true;v.status="pending";queue.unshift(v);}
                    }
                  }else if(lastErr.kind==="transient"&&attempt<3)requeue=true;
                }
              }
            }finally{inFlight--;}
            if(stops.has(j.id)||botBlocked){if(v.status==="fetching")v.status="pending";break;}
            if(requeue){v.status="pending";queue.push(v);continue;}
            await applyVideoOutcome(j,v,got,lastErr,padWidth);
            completed++;dirty++;
            j.rate=Number((completed/Math.max(0.25,(Date.now()-started)/1000)).toFixed(1));
            if(Date.now()>=cooldownUntil)j.message=`Fetching ${completed}/${totalTargets} (${j.rate} vid/s, ${maxActive}x)`;
            if(dirty>=16||Date.now()-lastMetaAt>1500){dirty=0;lastMetaAt=Date.now();void saveMeta(j).catch(()=>{});}
          }
        };
        await Promise.all(Array.from({length:Math.min(maxCap,work.length)},()=>worker()));
        await saveMeta(j);
        if(botBlocked){
          for(const v of j.videos)if(v.status==="fetching")v.status="pending";
          await pauseJob(j,blockedMessage(j.proxyMode==="proxy-only"?"All available proxies were challenged or rate-limited.":"YouTube repeatedly challenged this IP even after cooldowns."));
          return;
        }
      }else{
        const totalTargets=targets.length,blockState:{blocked:ClassifiedError|null}={blocked:null};
        const aborted=()=>Boolean(blockState.blocked)||stops.has(j.id);
        const workerN=Math.min(workerCount,work.length);
        let cursor=0;
        await Promise.all(Array.from({length:workerN},async(_,wi)=>{
          let nextAt=Date.now()+(workerN>1?Math.floor(wi*intervalMs/workerN):0);
          while(!aborted()){
            const v=work[cursor++];if(!v)break;
            await waitUntil(j,nextAt,()=>Boolean(blockState.blocked));
            if(aborted())break;
            v.status="fetching";v.error=undefined;v.note=undefined;j.rate=0;
            j.message=`Fetching ${completed+1}/${totalTargets}: ${v.title}`;
            await saveMeta(j);
            let got:SubResult|null=null,lastErr:ClassifiedError|null=null,transientRetries=0,first=true;
            const useProxies=proxyPool.size>0&&j.proxyMode!=="direct",used=new Set<string>();
            while(!aborted()){
              let proxy:ProxyEntry|null=null;
              if(useProxies){
                proxy=proxyPool.pick(used);
                if(!proxy&&lastErr?.kind==="transient"&&transientRetries===0&&proxyPool.healthyCount()>0){proxy=proxyPool.pick();if(proxy)transientRetries++;}
                if(!proxy)break;used.add(proxy.url);
              }
              if(!first){
                nextAt=Date.now()+retryDelayMs;
                j.message=`${proxy?"Switching proxy · ":lastErr?.kind==="transient"?"Temporary network error · ":""}retrying ${v.title}…`;
                await waitUntil(j,nextAt,()=>Boolean(blockState.blocked));
                if(aborted())break;
              }
              first=false;
              j.message=proxy?`Fetching ${completed+1}/${totalTargets} via proxy: ${v.title}`:`Fetching ${completed+1}/${totalTargets}: ${v.title}`;
              const t0=Date.now();
              try{got=await fetchViaYtdlp(v.id,j.lang,true,proxy?.url);lastErr=null;if(proxy)proxyPool.markOk(proxy,Date.now()-t0);break;}
              catch(e){lastErr=classifyErr(e);if(proxy)proxyPool.markFailure(proxy,lastErr.kind,lastErr.retryAfterMs);}
              if(aborted()||(lastErr.kind!=="transient"&&lastErr.kind!=="rate_limit"&&lastErr.kind!=="bot"))break;
              if(!useProxies){if(lastErr.kind!=="transient"||transientRetries>0)break;transientRetries++;}
              else if(!proxyPool.pick(used)&&!(lastErr.kind==="transient"&&transientRetries===0&&proxyPool.healthyCount()>0))break;
            }
            if(blockState.blocked&&!got){v.status="pending";v.note=blockState.blocked.message;await saveMeta(j);break;}
            if(stops.has(j.id)){v.status="pending";await saveMeta(j);break;}
            if(lastErr&&(lastErr.kind==="bot"||lastErr.kind==="rate_limit")){
              v.status="pending";v.note=lastErr.message;blockState.blocked=lastErr;
              j.message=blockedMessage(lastErr.message);killJobProcs(j.id);await saveMeta(j);break;
            }
            await applyVideoOutcome(j,v,got,lastErr,padWidth);
            completed++;nextAt=Date.now()+intervalMs;j.rate=0;
            j.message=`Saved progress · ${completed}/${totalTargets} processed`;
            await saveMeta(j);
          }
        }));
        if(blockState.blocked){
          for(const v of j.videos)if(v.status==="fetching"){v.status="pending";v.note=blockState.blocked.message;}
          await pauseJob(j,blockedMessage(blockState.blocked.message));
          return;
        }
      }
    }
    if(j.fetchComments&&!stops.has(j.id)){
      for(const v of targets){
        if(stops.has(j.id))break;
        if(v.commentsFile)continue;
        j.message=`Fetching comments for ${v.title}…`;
        await saveMeta(j);
        await fetchVideoComments(j,v,{proxyMode:j.proxyMode}).catch(()=>{});
      }
    }
    await rebuildCombined(j);
    const c=counts(j),secs=((Date.now()-tStart)/1000).toFixed(1);
    j.rate=0;
    if(stops.has(j.id)){j.state="stopped";j.message=`Stopped. ${c.done} saved in ${secs}s.`;}
    else{j.state="complete";j.message=`Done — ${c.done} saved, ${c.skipped} skipped, ${c.error} failed.`;}
    await saveMeta(j);
  }catch(e){
    const ce=classifyErr(e);
    if(ce.kind==="bot"||ce.kind==="rate_limit"){
      for(const v of j.videos)if(v.status==="fetching")v.status="pending";
      await pauseJob(j,blockedMessage(ce.message));
    }else{
      j.state="error";j.error=ce.message;j.message=ce.message;j.rate=0;
      for(const v of j.videos)if(v.status==="fetching")v.status="pending";
      await saveMeta(j).catch(()=>{});
    }
  }finally{stops.delete(j.id);if(activeJobId===j.id)activeJobId="";}
}

// ---- HTTP server ----
function json(req:IncomingMessage,res:ServerResponse,body:unknown,code=200){
  const raw=Buffer.from(JSON.stringify(body));
  const gz=(req.headers["accept-encoding"]||"").includes("gzip")&&raw.length>1024;
  const buf=gz?gzipSync(raw,{level:5}):raw;
  const h:Record<string,string|number>={"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","Content-Length":buf.length};
  if(gz){h["Content-Encoding"]="gzip";h.Vary="Accept-Encoding";}
  res.writeHead(code,h).end(buf);
}
class HttpError extends Error{status:number;constructor(status:number,msg:string){super(msg);this.status=status;}}
function readJson(req:IncomingMessage,maxBytes=16_384):Promise<Record<string,unknown>>{
  return new Promise((res,rej)=>{
    let size=0,done=false;const chunks:Buffer[]=[];
    req.on("data",(c:Buffer)=>{if(done)return;size+=c.length;if(size>maxBytes){done=true;chunks.length=0;req.resume();rej(new HttpError(413,"Body too large"));}else chunks.push(c);});
    req.on("end",()=>{
      if(done)return;
      const txt=chunks.length?Buffer.concat(chunks).toString("utf8").trim():"";
      if(!txt)return res({});
      try{const p=JSON.parse(txt);if(!p||typeof p!=="object"||Array.isArray(p))return rej(new HttpError(400,"Expected JSON object"));res(p as Record<string,unknown>);}
      catch{rej(new HttpError(400,"Invalid JSON"));}
    });
    req.on("error",e=>{if(!done)rej(e);});
  });
}
function summary(j:Job){
  const c=counts(j);
  let totalWords=0,hasWords=false;
  for(const v of j.videos)if(v.status==="done"&&typeof v.words==="number"){totalWords+=v.words;hasWords=true;}
  if(!hasWords&&typeof j.totalWords==="number")totalWords=j.totalWords;
  const cap=Math.max(10,defaultMaxWords-35);
  const partsCount=j.partsCount&&!hasWords?j.partsCount:(totalWords>cap?Math.max(2,Math.ceil(totalWords/cap)):(c.done?1:0));
  const etaSec=j.state==="running"&&j.rate&&j.rate>0&&c.pending>0?Math.max(0,Math.round(c.pending/j.rate)):null;
  return {
    id:j.id,channel:j.channel||"Scanning…",url:j.url,lang:j.lang,scope:j.scope,
    state:j.state,message:j.message,pass:j.pass||0,rate:j.rate||0,
    concurrency:clampInt(j.concurrency,1,16,defaultConcurrency),
    proxyMode:parseProxyMode(j.proxyMode,defaultProxyMode),
    etaSec,totalWords,partsCount,maxWordsPerPart:defaultMaxWords,
    createdAt:j.createdAt,updatedAt:j.updatedAt,error:j.error,counts:c
  };
}

// ---- YouTube Manual Search (InnerTube WEB search) ----
const SEARCH_URL="https://www.youtube.com/youtubei/v1/search?prettyPrint=false";
const WEB_CLIENT={clientName:"WEB",clientVersion:"2.20241218.01.00",hl:"en",gl:"US"};
const WEB_UA="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

type SearchMode="relevance"|"broad"|"newest"|"oldest"|"popular";
const SEARCH_MODES=new Set<SearchMode>(["relevance","broad","newest","oldest","popular"]);
type SearchResult={
  id:string;title:string;channel:string;duration:string;published:string;views:string;thumb:string;isShort?:boolean;ageSec:number;
};

function parseAgeSec(pub:string):number{
  const m=/(\d+)\s+(second|minute|hour|day|week|month|year)s?\s+ago/i.exec(pub);
  if(!m)return Number.MAX_SAFE_INTEGER;
  const mul:Record<string,number>={second:1,minute:60,hour:3600,day:86400,week:604800,month:2592000,year:31536000};
  return Number(m[1])*(mul[m[2].toLowerCase()]||1);
}

function extractSearchItems(data:unknown):{items:SearchResult[];continuation:string}{
  const items:SearchResult[]=[];
  const seen=new Set<string>();
  let continuation="";
  const pushItem=(it:SearchResult)=>{
    if(!ID_RE.test(it.id)||seen.has(it.id))return;
    seen.add(it.id);items.push(it);
  };
  const textOf=(x:{runs?:{text?:string}[];simpleText?:string}|undefined)=>x?.runs?.map(r=>r.text||"").join("")||x?.simpleText||"";
  function walk(o:unknown){
    if(!o||typeof o!=="object")return;
    if(Array.isArray(o)){for(const x of o)walk(x);return;}
    const rec=o as Record<string,unknown>;
    const vr=(rec.videoRenderer||rec.gridVideoRenderer||rec.compactVideoRenderer) as Record<string,unknown>|undefined;
    if(vr&&typeof vr.videoId==="string"){
      const id=vr.videoId,published=textOf(vr.publishedTimeText as never);
      pushItem({
        id,title:textOf(vr.title as never)||id,
        channel:textOf((vr.ownerText||vr.longBylineText||vr.shortBylineText) as never),
        duration:textOf(vr.lengthText as never),published,
        views:textOf((vr.shortViewCountText||vr.viewCountText) as never),
        thumb:`https://i.ytimg.com/vi/${id}/mqdefault.jpg`,ageSec:parseAgeSec(published)
      });
      return;
    }
    const sl=rec.shortsLockupViewModel as {onTap?:{innertubeCommand?:{reelWatchEndpoint?:{videoId?:string}}};overlayMetadata?:{primaryText?:{content?:string};secondaryText?:{content?:string}}} | undefined;
    const shortId=sl?.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId;
    if(shortId){
      pushItem({
        id:shortId,title:sl.overlayMetadata?.primaryText?.content||shortId,
        channel:"",duration:"Short",published:"",views:sl.overlayMetadata?.secondaryText?.content||"",
        thumb:`https://i.ytimg.com/vi/${shortId}/mqdefault.jpg`,isShort:true,ageSec:Number.MAX_SAFE_INTEGER
      });
      return;
    }
    const cont=(rec.continuationItemRenderer as {continuationEndpoint?:{continuationCommand?:{token?:string}}} | undefined)?.continuationEndpoint?.continuationCommand?.token;
    if(cont&&!continuation)continuation=cont;
    for(const k of Object.keys(rec))walk(rec[k]);
  }
  walk(data);
  return {items,continuation};
}

async function queryInnertubeSearch(body:Record<string,unknown>){
  const r=await fetch(SEARCH_URL,{
    method:"POST",
    headers:{"Content-Type":"application/json","User-Agent":WEB_UA},
    body:JSON.stringify({context:{client:WEB_CLIENT},...body}),
    signal:AbortSignal.timeout(12_000)
  });
  if(!r.ok)throw new ClassifiedError(r.status===429?"rate_limit":"transient",`YouTube search HTTP ${r.status}`);
  return extractSearchItems(await r.json());
}

async function searchYouTube(query:string,mode:SearchMode,continuation=""):Promise<{items:SearchResult[];continuation:string}>{
  if(customYtdlp){
    const {stdout}=await run(ytdlpBin,["--search",mode,query,continuation],{timeout:15_000,encoding:"utf8"}).catch(()=>({stdout:""}));
    if(stdout.trim())try{return JSON.parse(stdout);}catch{}
  }
  if(continuation)return queryInnertubeSearch({continuation});
  const paramMap:Record<SearchMode,string>={
    relevance:"EgIQAQ==",
    broad:"",
    newest:"CAISBAgCEAE=",
    oldest:"EgIQAQ==",
    popular:"CAMSAhAB"
  };
  let res=await queryInnertubeSearch({query,...(paramMap[mode]?{params:paramMap[mode]}:{})});
  if(mode==="newest"&&res.items.length<6){
    const fallback=await queryInnertubeSearch({query,params:"CAISAhAB"});
    const seen=new Set(res.items.map(x=>x.id));
    for(const it of fallback.items)if(!seen.has(it.id)){seen.add(it.id);res.items.push(it);}
    if(!res.continuation)res.continuation=fallback.continuation;
  }
  if(mode==="newest")res.items.sort((a,b)=>a.ageSec-b.ageSec);
  if(mode==="oldest"){
    if(res.continuation){
      try{
        const p2=await queryInnertubeSearch({continuation:res.continuation});
        const seen=new Set(res.items.map(x=>x.id));
        for(const it of p2.items)if(!seen.has(it.id)){seen.add(it.id);res.items.push(it);}
        res.continuation=p2.continuation;
      }catch{}
    }
    res.items.sort((a,b)=>(b.ageSec===Number.MAX_SAFE_INTEGER?-1:b.ageSec)-(a.ageSec===Number.MAX_SAFE_INTEGER?-1:a.ageSec));
  }
  return res;
}

const CSP="default-src 'self'; img-src 'self' data: https://i.ytimg.com; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'";
const server=createServer(async(req,res)=>{
  const {pathname:p,searchParams:q}=new URL(req.url||"/","http://localhost");
  res.setHeader("X-Content-Type-Options","nosniff");
  res.setHeader("Referrer-Policy","no-referrer");
  res.setHeader("Content-Security-Policy",CSP);
  if(!allowedReq(req))return json(req,res,{error:"Access restricted to local network."},403);

  try{
    if(req.method==="GET"){
      const a=staticAssets.get(p);
      if(a)return void res.writeHead(200,{"Content-Type":a.mime,"Cache-Control":"no-cache","Content-Length":a.raw.length}).end(a.raw);
      if(p==="/api/status"){
        const c=await getCaps();
        let totalSavedVideos=0;
        for(const j of jobs.values())for(const v of j.videos)if(v.status==="done")totalSavedVideos++;
        return json(req,res,{
          ytdlp:Boolean(c.ver),ytdlpVersion:c.ver,workers:workerCount,defaultConcurrency,
          proxyMode:defaultProxyMode,proxies:proxyPool.size,healthyProxies:proxyPool.healthyCount(),provenProxies:proxyPool.provenCount(),
          proxyUpdatedAt,totalSavedVideos,activeJobId,
          lanUrls:loopback?[]:lanIpsList.map(ip=>`http://${ip}:${activePort}`),dlRoot,
          uptimeSec:Math.floor((Date.now()-serverStartedAt)/1000)
        });
      }
      if(p==="/api/proxies")return json(req,res,proxyPool.summary());
      if(p==="/api/jobs")return json(req,res,[...jobs.values()].sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)).map(summary));
      if(p==="/api/search"){
        const query=(q.get("q")||"").trim();
        if(!query)return json(req,res,{error:"Enter a search query."},400);
        const modeRaw=(q.get("mode")||"relevance").toLowerCase() as SearchMode;
        const mode=SEARCH_MODES.has(modeRaw)?modeRaw:"relevance";
        const cont=q.get("continuation")||"";
        return json(req,res,await searchYouTube(query,mode,cont));
      }
      if(p==="/api/job"){
        const j=jobs.get(q.get("id")||"");
        return j?json(req,res,{...summary(j),timestamps:j.timestamps,startedAt:j.startedAt??null,videos:j.videos}):json(req,res,{error:"Job not found."},404);
      }
      if(p==="/api/job/video"){
        const j=jobs.get(q.get("id")||""),v=j?.videos.find(x=>x.id===(q.get("vid")||""));
        if(!j||!v?.file)return json(req,res,{error:"Subtitle file not found."},404);
        const text=await readFile(join(jobDir(j),v.file),"utf8").catch(()=>null);
        return text===null?json(req,res,{error:"File missing on disk."},404):json(req,res,{title:v.title,id:v.id,lang:v.lang,source:v.source,note:v.note,text});
      }
      if(p==="/api/job/parts"){
        const j=jobs.get(q.get("id")||"");
        if(!j)return json(req,res,{error:"Job not found."},404);
        const fmt=q.get("format")==="md"?"md":"txt";
        const maxWords=q.has("maxWords")?clampInt(q.get("maxWords"),10,10_000_000,defaultMaxWords):defaultMaxWords;
        const {parts:splitParts,totalWords}=await combinedParts(j,fmt==="md",maxWords);
        const baseFn=`${safeName(j.channel,40)}-subtitles`;
        const files=splitParts.map((txt,i)=>{
          const part=i+1,qs=new URLSearchParams();
          if(splitParts.length>1)qs.set("part",String(part));
          if(maxWords!==defaultMaxWords)qs.set("maxWords",String(maxWords));
          const qStr=qs.toString();
          return {part,words:countWords(txt),filename:splitParts.length>1?`${baseFn}-part-${part}.${fmt}`:`${baseFn}.${fmt}`,url:`/files/${encodeURIComponent(j.id)}/all.${fmt}${qStr?`?${qStr}`:""}`};
        });
        return json(req,res,{totalWords,maxWordsPerPart:maxWords,partsCount:files.length,files});
      }
      if(p==="/api/job/comments"){
        const j=jobs.get(q.get("id")||""),v=j?.videos.find(x=>x.id===(q.get("vid")||""));
        if(!j||!v)return json(req,res,{error:"Video not found."},404);
        const raw=await readFile(join(jobDir(j),v.commentsFile||`${v.id}.comments.json`),"utf8").catch(()=>null);
        if(raw===null)return json(req,res,{error:"Comments not fetched yet."},404);
        try{return json(req,res,JSON.parse(raw));}catch{return json(req,res,{error:"Saved comments file is invalid."},500);}
      }
      if(p.startsWith("/files/")){
        const [jobId,target=""]=p.slice(7).split("/");
        const j=jobs.get(jobId||"");
        if(!j)return json(req,res,{error:"Job not found."},404);
        if(target==="all.txt"||target==="all.md"){
          const md=target==="all.md",ext=md?"md":"txt",baseFn=`${safeName(j.channel,40)}-subtitles`;
          if(!j.videos.some(v=>v.status==="done"&&v.file))return json(req,res,{error:"No subtitles saved yet."},404);
          const maxWords=q.has("maxWords")?clampInt(q.get("maxWords"),10,10_000_000,defaultMaxWords):defaultMaxWords;
          const partReq=q.has("part")?clampInt(q.get("part"),1,1000,0):0;
          if(!md&&!partReq&&maxWords===defaultMaxWords&&!combinedDirty.has(j.id)){
            const cachedPath=join(jobDir(j),"ALL_SUBTITLES.txt"),sz=await stat(cachedPath).then(s=>s.size,()=>null);
            if(sz!==null){
              res.writeHead(200,{"Content-Type":"text/plain; charset=utf-8","Content-Length":sz,"Content-Disposition":`attachment; filename*=UTF-8''${encodeURIComponent(`${baseFn}.txt`)}`});
              const st=createReadStream(cachedPath);res.on("close",()=>st.destroy());return void st.pipe(res);
            }
          }
          const {parts:splitParts}=await combinedParts(j,md,maxWords);
          if(!splitParts.length)return json(req,res,{error:"No subtitles saved yet."},404);
          if(partReq>splitParts.length)return json(req,res,{error:"Part not found."},404);
          if(splitParts.length>1&&partReq===0){
            const zip=buildZip(splitParts.map((txt,i)=>({name:`${baseFn}-part-${i+1}.${ext}`,data:Buffer.from(txt)})));
            return void res.writeHead(200,{"Content-Type":"application/zip","Content-Length":zip.length,"Content-Disposition":`attachment; filename*=UTF-8''${encodeURIComponent(`${baseFn}-${ext}-parts.zip`)}`}).end(zip);
          }
          const txt=partReq>0?splitParts[partReq-1]:splitParts[0];
          const fn=splitParts.length>1?`${baseFn}-part-${partReq}.${ext}`:`${baseFn}.${ext}`;
          const data=Buffer.from(txt);
          return void res.writeHead(200,{"Content-Type":md?"text/markdown; charset=utf-8":"text/plain; charset=utf-8","Content-Length":data.length,"Content-Disposition":`attachment; filename*=UTF-8''${encodeURIComponent(fn)}`}).end(data);
        }
        if(target==="archive.zip"){
          const doneVideos=j.videos.filter(v=>v.status==="done"&&v.file),commentVideos=j.videos.filter(v=>v.commentsFile);
          if(!doneVideos.length&&!commentVideos.length)return json(req,res,{error:"No subtitles or comments to zip yet."},404);
          const entries:{name:string;data:Buffer}[]=[],dir=jobDir(j);
          if(doneVideos.length){
            const {parts:txtParts}=await combinedParts(j,false);
            txtParts.forEach((txt,i)=>entries.push({name:txtParts.length===1?"ALL_SUBTITLES.txt":`ALL_SUBTITLES-part-${i+1}.txt`,data:Buffer.from(txt)}));
            for(let i=0;i<doneVideos.length;i+=32){
              const slice=doneVideos.slice(i,i+32);
              const bufs=await Promise.all(slice.map(v=>readFile(join(dir,v.file!)).catch(()=>null)));
              bufs.forEach((d,k)=>{if(d)entries.push({name:slice[k].file!,data:d});});
            }
          }
          for(const v of commentVideos){
            const raw=await readFile(join(dir,v.commentsFile!),"utf8").catch(()=>null);
            if(raw)try{entries.push({name:`comments/${safeName(v.title,40)} [${v.id}]-comments.txt`,data:Buffer.from(formatCommentsText(JSON.parse(raw) as CommentsFile))});}catch{}
          }
          if(!entries.length)return json(req,res,{error:"No subtitles or comments to zip yet."},404);
          const zip=buildZip(entries);
          return void res.writeHead(200,{"Content-Type":"application/zip","Content-Length":zip.length,"Content-Disposition":`attachment; filename*=UTF-8''${encodeURIComponent(`${safeName(j.channel,40)}-archive.zip`)}`}).end(zip);
        }
        if(target.endsWith("-comments.txt")||target.endsWith("-comments.json")){
          const isJson=target.endsWith("-comments.json"),vid=target.replace(/-comments\.(?:txt|json)$/,""),v=j.videos.find(x=>x.id===vid);
          if(!v)return json(req,res,{error:"Video not found."},404);
          const raw=await readFile(join(jobDir(j),v.commentsFile||`${v.id}.comments.json`),"utf8").catch(()=>null);
          if(raw===null)return json(req,res,{error:"Comments not fetched yet."},404);
          let cf:CommentsFile;
          try{cf=JSON.parse(raw) as CommentsFile;}catch{return json(req,res,{error:"Saved comments file is invalid."},500);}
          const data=isJson?Buffer.from(raw):Buffer.from(formatCommentsText(cf));
          return void res.writeHead(200,{"Content-Type":isJson?"application/json; charset=utf-8":"text/plain; charset=utf-8","Content-Length":data.length,"Content-Disposition":`attachment; filename*=UTF-8''${encodeURIComponent(`${safeName(v.title,40)} [${v.id}]-comments.${isJson?"json":"txt"}`)}`}).end(data);
        }
        const v=j.videos.find(x=>x.id===target.replace(/\.txt$/,"")&&x.file);
        if(!v?.file)return json(req,res,{error:"File not found."},404);
        const fp=join(jobDir(j),v.file),sz=await stat(fp).then(s=>s.size,()=>null);
        if(sz===null)return json(req,res,{error:"File not found."},404);
        res.writeHead(200,{"Content-Type":"text/plain; charset=utf-8","Content-Length":sz,"Content-Disposition":`attachment; filename*=UTF-8''${encodeURIComponent(v.file)}`});
        const st=createReadStream(fp);res.on("close",()=>st.destroy());return void st.pipe(res);
      }
    }

    if(p==="/api/proxies/refresh"&&req.method==="POST"){await downloadFreshProxies();return json(req,res,proxyPool.summary());}
    if(p==="/api/proxies"&&req.method==="POST"){
      const body=await readJson(req,262_144);
      const existing=new Set(customProxyUrls);let added=0;
      for(const u of parseProxyFeed(typeof body.text==="string"?body.text:"")){if(!existing.has(u)){existing.add(u);customProxyUrls.push(u);added++;}}
      if(added>0){await atomicWrite(customProxyFile,customProxyUrls.join("\n")+"\n");proxyPool.setUrls(mergeProxies(savedFeedProxyUrls));}
      return json(req,res,{...proxyPool.summary(),added});
    }
    if(p==="/api/job/comments"&&req.method==="POST"){
      const j=jobs.get(q.get("id")||""),v=j?.videos.find(x=>x.id===(q.get("vid")||""));
      if(!j||!v)return json(req,res,{error:"Video not found."},404);
      const body=await readJson(req);
      const sort=body.sort==="new"?"new":"top";
      const limit=body.limit===undefined||body.limit==="all"?"all":clampInt(body.limit,10,50000,1000);
      const proxyMode=body.proxyMode!==undefined?parseProxyMode(body.proxyMode,j.proxyMode??defaultProxyMode):undefined;
      return json(req,res,await fetchVideoComments(j,v,{sort,limit,proxyMode}));
    }
    if(p==="/api/start"&&req.method==="POST"){
      if(activeJobId)return json(req,res,{error:"A fetch is already running. Stop it or wait for it to finish."},409);
      const body=await readJson(req,262_144);
      const lang=LANG_RE.test(String(body.lang||"auto"))?String(body.lang||"auto"):"auto";
      const id=randomUUID(),now=new Date().toISOString();
      if(Array.isArray(body.videos)){
        const seen=new Set<string>(),videos:VideoItem[]=[];
        for(const raw of body.videos){
          const rec=raw&&typeof raw==="object"?raw as Record<string,unknown>:null;
          const vid=String(rec?.id||"");
          if(!ID_RE.test(vid)||seen.has(vid))continue;
          seen.add(vid);
          videos.push({index:videos.length+1,id:vid,title:String(rec?.title||vid).slice(0,200),duration:typeof rec?.duration==="number"?rec.duration:null,status:"pending"});
        }
        if(!videos.length)return json(req,res,{error:"Select at least one valid video."},400);
        const label=String(body.title||"").trim()||`Manual search (${videos.length} video${videos.length===1?"":"s"})`;
        const job:Job={
          id,url:ytWatch(videos[0].id),kind:"manual",channel:label,dirName:"",lang,scope:"manual",timestamps:body.timestamps!==false,
          fetchComments:body.fetchComments===true,concurrency:clampInt(body.concurrency,1,16,defaultConcurrency),
          proxyMode:parseProxyMode(body.proxyMode,defaultProxyMode),startedAt:now,
          state:"running",message:"Starting…",createdAt:now,updatedAt:now,videos
        };
        jobs.set(id,job);void runJob(job,false);
        return json(req,res,{id},202);
      }
      const scope=SCOPES.has(String(body.scope||"all"))?String(body.scope||"all"):"all";
      const norm=normalizeTargetUrl(String(body.url||""),scope);
      if(norm.error)return json(req,res,{error:norm.error},400);
      const job:Job={
        id,url:norm.url,kind:norm.kind,channel:"",dirName:"",lang,scope,timestamps:body.timestamps!==false,
        fetchComments:body.fetchComments===true,concurrency:clampInt(body.concurrency,1,16,defaultConcurrency),
        proxyMode:parseProxyMode(body.proxyMode,defaultProxyMode),startedAt:now,
        state:norm.kind==="video"?"running":"listing",message:"Starting…",createdAt:now,updatedAt:now,videos:[]
      };
      jobs.set(id,job);void runJob(job,false);
      return json(req,res,{id},202);
    }
    if(p==="/api/job/stop"&&req.method==="POST"){
      const j=jobs.get(q.get("id")||"");
      if(!j)return json(req,res,{error:"Job not found."},404);
      if(activeJobId===j.id){stops.add(j.id);j.state="stopping";j.message="Stopping cleanly…";killJobProcs(j.id);}
      return json(req,res,{ok:true});
    }
    if(p==="/api/job/retry"&&req.method==="POST"){
      if(activeJobId)return json(req,res,{error:"Another fetch is currently running."},409);
      const j=jobs.get(q.get("id")||"");
      if(!j)return json(req,res,{error:"Job not found."},404);
      const body=await readJson(req);
      if(body.concurrency!==undefined)j.concurrency=clampInt(body.concurrency,1,16,j.concurrency??defaultConcurrency);
      if(body.proxyMode!==undefined)j.proxyMode=parseProxyMode(body.proxyMode,j.proxyMode??defaultProxyMode);
      for(const v of j.videos)if(v.status==="error"||v.status==="fetching"||(v.status==="skipped"&&!isHardSkipNote(v.note)))v.status="pending";
      j.error=undefined;j.state="running";j.message="Resuming fetch…";
      proxyPool.resetCooldowns();void runJob(j,true);
      return json(req,res,{id:j.id},202);
    }
    if(p==="/api/job"&&req.method==="DELETE"){
      const id=q.get("id")||"";
      if(activeJobId===id)return json(req,res,{error:"Stop this job before deleting it."},409);
      const j=jobs.get(id);
      if(!j)return json(req,res,{error:"Job not found."},404);
      jobs.delete(id);combinedDirty.delete(id);
      if(j.dirName)await rm(jobDir(j),{recursive:true,force:true}).catch(()=>{});
      return json(req,res,{ok:true});
    }
    return json(req,res,{error:"Not found."},404);
  }catch(e){
    if(!res.headersSent)json(req,res,{error:(e as Error).message||"Request failed."},e instanceof HttpError?e.status:500);
  }
});

server.listen(port,bind,()=>{
  const a=server.address();activePort=typeof a==="object"&&a?a.port:port;
  console.log(`YTH running at http://127.0.0.1:${activePort} (proxies: ${proxyPool.size}, mode: ${defaultProxyMode}, concurrency: ${defaultConcurrency}, yt-dlp: ${ytdlpBin})`);
  if(!loopback)for(const ip of lanIpsList)console.log(`  LAN: http://${ip}:${activePort}`);
});
const shutdown=()=>{killJobProcs(activeJobId);server.close(()=>process.exit(0));setTimeout(()=>process.exit(0),2000).unref();};
process.on("SIGTERM",shutdown);
process.on("SIGINT",shutdown);
