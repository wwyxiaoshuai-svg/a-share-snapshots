function requireOk(ok,message){if(!ok)throw Error(message)}

function validDate(s){return typeof s==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s))&&new Date(s+"T00:00:00Z").toISOString().slice(0,10)===s}

function numberOrNull(value){if(value===null||value===undefined||String(value).trim()==="")return null;const n=Number(value);return Number.isFinite(n)?n:null}

function validateRegistry(reg){requireOk(reg.schema_version===1&&Array.isArray(reg.funds)&&reg.funds.length===24,"Expected 24 fund definitions");const codes=new Set();for(const f of reg.funds){requireOk(/^\d{6}$/.test(f.code)&&!codes.has(f.code)&&Array.isArray(f.name_tokens)&&f.name_tokens.length>=2&&typeof f.qdii==="boolean","Invalid or duplicate registry code");codes.add(f.code)}return reg.funds}

function parseCatalog(raw){const m=raw.match(/^\s*var\s+r\s*=\s*(\[[\s\S]*\])\s*;?\s*$/);requireOk(m,"Unexpected public fund catalog format");const entries=JSON.parse(m[1]);return new Map(entries.map(r=>[String(r[0]),String(r[2])]))}

const PROVIDER_ALIASES=Object.freeze({"016186":["广发电力ETF联接C"],"020640":["广发半导体设备ETF联接C"]});
function typedError(code,message){const e=new Error(message);e.code=code;return e}
function verifyIdentity(f,catalog){
  const name=catalog.get(f.code);
  if(!name)throw typedError("IDENTITY_ERROR","Missing code in provider catalog: "+f.code);
  const normalized=name.replace(/\s/g,"").toUpperCase();
  const alias=(PROVIDER_ALIASES[f.code]??[]).includes(normalized);
  for(const t of f.name_tokens){
    if(t==="A"||t==="C"){
      if(!new RegExp(t+"(?:类|份额)?(?:\\(人民币\\)|（人民币）|人民币)?$").test(normalized))throw typedError("IDENTITY_ERROR","Share class mismatch: "+f.code+" "+name);
    }else if(!alias&&!normalized.includes(t.toUpperCase()))throw typedError("IDENTITY_ERROR","Name mismatch: "+f.code+" "+name);
  }
  return name;
}
function classifyQuality(f,q,dates){
  if(q.ready)return "READY";
  if(q.issues.length||!q.baseline_date)return "REVIEW_REQUIRED";
  const missing=q.missing_dates;
  const trailing=missing.length>0&&missing.length<=2&&missing.every((d,i)=>d===dates[dates.length-missing.length+i]);
  if(f.qdii&&trailing)return "PENDING_NAV";
  return "MISSING_HISTORY";
}
function distributionDetails(rows){return rows.filter(r=>r.dividend_event||r.dividend_per_share!==null).map(r=>({nav_date:r.nav_date,event:r.dividend_event,dividend_per_share:r.dividend_per_share,parsed:r.dividend_per_share!==null}));}
function errorDetails(e){return {code:e.code??e.cause?.code??e.name??"ERROR",message:String(e.message??e).slice(0,500),cause_code:e.cause?.code??null,cause_message:e.cause?.message?String(e.cause.message).slice(0,300):null,http_status:e.http_status??null,attempts:e.attempts??null,url:e.url??null};}
function commonCoverage(funds,observations,dates){
  const counts=dates.map(date=>({date,covered_funds:funds.filter(f=>observations.get(f.code)?.has(date)).length}));
  const common=counts.filter(r=>r.covered_funds===funds.length).map(r=>r.date);
  return {common_observed_count:common.length,common_observed_dates:common,latest_common_observed_date:common.at(-1)??null,covered_fund_dates:counts.reduce((a,x)=>a+x.covered_funds,0),expected_fund_dates:dates.length*funds.length,coverage_by_date:counts};
}

function normalizeRow(raw,code,sourceUrl,capturedAt,asOf){const date=raw.FSRQ;const unit=numberOrNull(raw.DWJZ),acc=numberOrNull(raw.LJJZ),ret=numberOrNull(raw.JZZZL);requireOk(validDate(date)&&date<=asOf,"Invalid/future NAV date: "+code+" "+date);requireOk(unit!==null&&unit>0,"Invalid unit NAV: "+code+" "+date);requireOk(acc===null||acc>0,"Invalid cumulative NAV: "+code+" "+date);requireOk(ret===null||ret>-100,"Invalid return: "+code+" "+date);const event=String(raw.FHSP??"").trim();let dividend=null;const m=event.match(/每\s*(?:(\d+(?:\.\d+)?)\s*)?份(?:基金份额)?\s*(?:派(?:发)?(?:现金|红利)?|分红)\s*(\d+(?:\.\d+)?)\s*元/);if(m&&Number(m[1]??1)>0)dividend=Number(m[2])/Number(m[1]??1);return {fund_code:code,nav_date:date,unit_nav:unit,accumulated_nav:acc,daily_return_pct:ret,dividend_event:event||null,dividend_per_share:dividend,source:"eastmoney_disclosed_nav",source_url:sourceUrl,captured_at:capturedAt}}

function sameQuote(a,b){return ["fund_code","nav_date","unit_nav","accumulated_nav","daily_return_pct","dividend_event","dividend_per_share"].every(k=>a[k]===b[k])}

function mergeRows(oldRows,incoming){const m=new Map();for(const row of [...oldRows,...incoming]){const prev=m.get(row.nav_date);requireOk(!prev||sameQuote(prev,row),"Conflicting NAV revision on "+row.fund_code+" "+row.nav_date+"; manual review required");if(!prev)m.set(row.nav_date,row)}return [...m.values()].sort((a,b)=>a.nav_date.localeCompare(b.nav_date))}

function calendarFromDaily(d){
  requireOk(d?.status==="OK"&&d.bar_status==="COMPLETED_SESSION"&&validDate(d.as_of_trade_date),"A-share daily calendar is not completed or not OK");
  const series=d.series?.["上证指数"];
  requireOk(Array.isArray(series?.bars),"Missing reference trading calendar");
  const dates=series.bars.map(b=>b?.date);
  requireOk(dates.length>=120&&dates.every(validDate)&&dates.every((date,i)=>i===0||date>dates[i-1])&&dates.at(-1)===d.as_of_trade_date,"Need 120 unique, ordered completed trading dates");
  requireOk(series.bar_count===dates.length&&d.history_sessions===dates.length,"A-share calendar count metadata mismatch");
  return dates.slice(-120);
}

function qualityFor(rows,dates){const byDate=new Map(rows.map(x=>[x.nav_date,x]));const first=dates[0],last=dates.at(-1);const baseline=rows.filter(x=>x.nav_date<first).at(-1)?.nav_date??null;const missing=dates.filter(d=>!byDate.has(d));const scope=rows.filter(x=>x.nav_date>=(baseline??first)&&x.nav_date<=last);let issues=[];let index=100,chain=true;const computed=scope.map((r,i)=>{let flags=[];let factor=null,method=null;if(i===0){if(!baseline)chain=false}else{const prev=scope[i-1];if(r.dividend_event&&r.dividend_per_share===null){flags.push("unparsed_distribution");}else{factor=(r.unit_nav+(r.dividend_per_share??0))/prev.unit_nav;method=r.dividend_per_share!==null?"nav_plus_parsed_cash_dividend":"unit_nav_ratio";if(r.daily_return_pct===null)flags.push("missing_disclosed_return");else if(Math.abs((factor-1)*100-r.daily_return_pct)>.06)flags.push("return_mismatch");}if(flags.length||factor===null||!(factor>0)){chain=false}else if(chain){index*=factor}}if(flags.length)issues.push({date:r.nav_date,flags});return {...r,return_factor:flags.length?null:factor,return_method:flags.length?null:method,adjusted_nav:chain?Number(index.toFixed(10)):null,quality_status:flags.length?"review_required":"structural_ok"}});
return {baseline_date:baseline,expected_dates:dates.length,covered_dates:dates.length-missing.length,missing_dates:missing,latest_nav_date:rows.at(-1)?.nav_date??null,issues,ready:Boolean(baseline)&&missing.length===0&&issues.length===0,computed}}

function csvOf(rows){const keys=["fund_code","nav_date","unit_nav","accumulated_nav","daily_return_pct","dividend_event","dividend_per_share","source","source_url","captured_at","return_factor","return_method","adjusted_nav","quality_status"];const enc=x=>x===null||x===undefined?"":'"'+String(x).replace(/"/g,'""')+'"';return keys.join(",")+"\n"+rows.map(r=>keys.map(k=>enc(r[k])).join(",")).join("\n")+"\n"}

function selfTest(reg,daily){let passed=0;const test=(n,f)=>{f();passed++;};const throws=(f)=>{let yes=false;try{f()}catch{yes=true}requireOk(yes,"Expected rejection")};const source="https://example.test/nav",at="2026-12-14T15:20:00Z";const mk=(date,unit,ret,event="")=>normalizeRow({FSRQ:date,DWJZ:unit,LJJZ:"",JZZZL:ret,FHSP:event},"070009",source,at,"2026-12-14");const d0="2026-12-10",d1="2026-12-11",d2="2026-12-14";test("registry",()=>requireOk(validateRegistry(reg).length===24,"registry"));test("identity",()=>{let c=parseCatalog('var r = [["070009","x","嘉实超短债债券C"]];');verifyIdentity(reg.funds.find(x=>x.code==="070009"),c);throws(()=>verifyIdentity(reg.funds.find(x=>x.code==="070009"),new Map([["070009","嘉实超短债债券A"]])))});test("zero and future",()=>{throws(()=>mk(d1,0,0));throws(()=>mk("2026-12-15",1,0));throws(()=>mk("2026-02-30",1,0))});test("missing data stays null",()=>requireOk(mk(d1,1,"").daily_return_pct===null,"null"));test("duplicate and revisions",()=>{const a=mk(d1,1,0);requireOk(mergeRows([a],[a]).length===1,"dedupe");throws(()=>mergeRows([a],[mk(d1,1.1,10)]))});test("cash dividend",()=>{const q=qualityFor([mk(d0,1,0),mk(d1,.99,0,"每份派现金0.01元"),mk(d2,1,1.01)],[d1,d2]);requireOk(q.ready&&q.computed[1].adjusted_nav===100,"dividend adjusted")});test("gap blocks readiness",()=>requireOk(!qualityFor([mk(d0,1,0),mk(d2,1,0)],[d1,d2]).ready,"gap"));test("unknown event blocks",()=>requireOk(!qualityFor([mk(d0,1,0),mk(d1,1,0,"拆分")],[d1]).ready,"event"));test("missing predecessor blocks",()=>requireOk(!qualityFor([mk(d1,1,0)],[d1]).ready,"baseline"));test("inconsistent growth blocks",()=>requireOk(!qualityFor([mk(d0,1,0),mk(d1,1.1,1)],[d1]).ready,"growth"));test("CSV escaping",()=>requireOk(csvOf([{fund_code:"007467",dividend_event:'a,"b"'}]).includes('"a,""b"""'),"csv"));test("real daily schema and 120 dates",()=>{const dates=calendarFromDaily(daily);requireOk(dates.length===120&&dates[0]===daily.series["上证指数"].bars.at(-120).date&&dates.at(-1)===daily.as_of_trade_date,"real calendar");});
const mutated=(fn)=>{const d=JSON.parse(JSON.stringify(daily));fn(d);return d;};
test("reject incomplete or unhealthy calendar",()=>{throws(()=>calendarFromDaily(mutated(d=>d.bar_status="TRADING")));throws(()=>calendarFromDaily(mutated(d=>d.bar_status="COMPLETED")));throws(()=>calendarFromDaily(mutated(d=>d.status="ERROR")));});
test("reject short or missing calendar",()=>{throws(()=>calendarFromDaily(mutated(d=>{d.series["上证指数"].bars=d.series["上证指数"].bars.slice(-119);d.series["上证指数"].bar_count=119;d.history_sessions=119;})));throws(()=>calendarFromDaily(mutated(d=>delete d.series["上证指数"])));});
test("reject duplicate or unordered dates",()=>{throws(()=>calendarFromDaily(mutated(d=>{const b=d.series["上证指数"].bars;b[1].date=b[0].date;})));throws(()=>calendarFromDaily(mutated(d=>{const b=d.series["上证指数"].bars;[b[0],b[1]]=[b[1],b[0]];})));});
test("reject invalid dates and endpoint",()=>{throws(()=>calendarFromDaily(mutated(d=>d.series["上证指数"].bars[0].date="2026-02-30")));throws(()=>calendarFromDaily(mutated(d=>d.as_of_trade_date=d.series["上证指数"].bars.at(-2).date)));});
test("reject count metadata mismatch",()=>{throws(()=>calendarFromDaily(mutated(d=>d.history_sessions=119)));throws(()=>calendarFromDaily(mutated(d=>d.series["上证指数"].bar_count=119)));});
test("exact provider aliases are code scoped",()=>{const a=reg.funds.find(f=>f.code==="016186"),b=reg.funds.find(f=>f.code==="020640");verifyIdentity(a,new Map([[a.code,"广发电力ETF联接C"]]));verifyIdentity(b,new Map([[b.code,"广发半导体设备ETF联接C"]]));throws(()=>verifyIdentity(a,new Map([[a.code,"广发电力ETF联接A"]])));throws(()=>verifyIdentity(b,new Map([[b.code,"广发电力ETF联接C"]])));});
test("QDII trailing missing remains not ready",()=>{const q=qualityFor([mk(d0,1,0),mk(d1,1,0)],[d1,d2]);requireOk(!q.ready&&classifyQuality({qdii:true},q,[d1,d2])==="PENDING_NAV"&&classifyQuality({qdii:false},q,[d1,d2])==="MISSING_HISTORY","pending distinction");});
test("internal gap not pending",()=>{const q=qualityFor([mk(d0,1,0),mk(d2,1,0)],[d1,d2]);requireOk(classifyQuality({qdii:true},q,[d1,d2])==="MISSING_HISTORY","internal gap");});
test("dividend report preserves cash events",()=>{const a=distributionDetails([mk(d0,1,0),mk(d1,.99,0,"每份派现金0.01元")]);requireOk(a.length===1&&a[0].dividend_per_share===.01&&a[0].parsed,"dividend report");});
test("common observed coverage with missing fund",()=>{const f=[{code:"a"},{code:"b"}],m=new Map([["a",new Set([d1,d2])],["b",new Set([d1])]]);const c=commonCoverage(f,m,[d1,d2]);requireOk(c.common_observed_count===1&&c.covered_fund_dates===3&&c.latest_common_observed_date===d1,"common dates");m.delete("b");requireOk(commonCoverage(f,m,[d1,d2]).common_observed_count===0,"failed fund");});
test("network diagnostics preserve cause",()=>{const e=typedError("FETCH_ERROR","fetch failed");e.cause={code:"ETIMEDOUT",message:"timeout"};e.attempts=4;const x=errorDetails(e);requireOk(x.code==="FETCH_ERROR"&&x.cause_code==="ETIMEDOUT"&&x.attempts===4,"network diagnostic");});
return passed}


import fs from "node:fs/promises";
import path from "node:path";
const ROOT=process.cwd(), DIR=path.join(ROOT,"data/funds");
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function readJson(file, fallback){try{return JSON.parse(await fs.readFile(file,"utf8"))}catch(e){if(e.code==="ENOENT"&&fallback!==undefined)return fallback;throw e}}
async function write(file,data){await fs.mkdir(path.dirname(file),{recursive:true});const temp=file+".tmp";await fs.writeFile(temp,data,"utf8");await fs.rename(temp,file)}
async function writeJson(file,data){await write(file,JSON.stringify(data,null,2)+"\n")}
async function request(url,referer){
  let last;
  for(let i=0;i<4;i++){
    let retry=true,delay=1500*2**i;
    try{
      const r=await fetch(url,{headers:{"User-Agent":"Mozilla/5.0 (compatible; FundNAVResearch/1.0)","Referer":referer,"Accept":"application/json,text/javascript,*/*"},signal:AbortSignal.timeout(20000)});
      if(!r.ok){
        const e=typedError("FETCH_ERROR","HTTP "+r.status);
        e.http_status=r.status;
        const retryAfter=r.headers.get("retry-after");
        retry=[408,429,500,502,503,504].includes(r.status);
        if(retryAfter){const seconds=Number(retryAfter);const wait=Number.isFinite(seconds)?seconds*1000:Date.parse(retryAfter)-Date.now();if(Number.isFinite(wait)&&wait>0){if(wait>60000)retry=false;else delay=Math.max(delay,wait);}}
        throw e;
      }
      return await r.text();
    }catch(e){
      last=e.code==="FETCH_ERROR"?e:typedError("FETCH_ERROR",String(e.message??e));
      if(last!==e)last.cause=e.cause??e;
      last.url=url;last.attempts=i+1;
      console.warn("request_failure "+JSON.stringify(errorDetails(last)));
      if(!retry||i===3)throw last;
      await sleep(delay);
    }
  }
  throw last;
}
async function collectFund(f,firstDate,lastDate,catalog,captured){const providerName=verifyIdentity(f,catalog);const start=new Date(firstDate+"T00:00:00Z");start.setUTCDate(start.getUTCDate()-45);const startDate=start.toISOString().slice(0,10);let all=[];const pageSize=20;let complete=false;for(let page=1;page<=30;page++){const url=new URL("https://api.fund.eastmoney.com/f10/lsjz");url.search=new URLSearchParams({fundCode:f.code,pageIndex:String(page),pageSize:String(pageSize),startDate,endDate:lastDate});const raw=JSON.parse(await request(url.href,"https://fundf10.eastmoney.com/jjjz_"+f.code+".html"));requireOk(raw.ErrCode===undefined||Number(raw.ErrCode)===0,"Provider error for "+f.code);const list=raw.Data?.LSJZList;requireOk(Array.isArray(list),"Unexpected NAV response for "+f.code);all.push(...list.map(r=>normalizeRow(r,f.code,url.href,captured,lastDate)));const total=Number(raw.TotalCount??raw.Data?.TotalCount);if(list.length<pageSize||(Number.isFinite(total)&&page*pageSize>=total)){complete=true;break}await sleep(350)}requireOk(complete&&all.length>0,"Empty/incomplete history for "+f.code);return {providerName,rows:mergeRows([],all)}}
async function main(){
  const reg=await readJson(path.join(DIR,"registry.json"));
  const funds=validateRegistry(reg);
  const daily=await readJson(path.join(ROOT,"data/daily/latest.json"));
  const dates=calendarFromDaily(daily);
  if(process.argv.includes("--self-test")){
    console.log("PASS "+selfTest(reg,daily)+" fixture and real calendar tests");
    console.log("Verified real calendar: "+dates.length+" sessions "+dates[0]+" to "+dates.at(-1));return;
  }
  const captured=new Date().toISOString(),last=dates.at(-1);
  const dry=process.argv.includes("--dry-run"),exportValidation=process.argv.includes("--export-validation");
  requireOk(!exportValidation||dry,"--export-validation requires --dry-run");
  const out=exportValidation?path.join(ROOT,".fund-nav-validation"):DIR;
  let catalog=null,catalogError=null;
  try{catalog=parseCatalog(await request("https://fund.eastmoney.com/js/fundcode_search.js","https://fund.eastmoney.com/"));}
  catch(e){catalogError=e;}
  const quality=[],latest={},observations=new Map();
  const persist=!dry||exportValidation;
  for(const f of funds){
    const jsonPath=path.join(DIR,"history",f.code+".json");
    let old=[];
    try{
      if(catalogError)throw catalogError;
      old=await readJson(jsonPath,[]);
      requireOk(Array.isArray(old)&&old.every(r=>r.fund_code===f.code&&validDate(r.nav_date)&&r.unit_nav>0),"Invalid existing history");
      const oldDates=new Set(old.map(x=>x.nav_date));
      const firstMissing=dates.find(d=>!oldDates.has(d));
      const overlap=dates[Math.max(0,dates.length-15)];
      const hasBaseline=old.some(x=>x.nav_date<dates[0]);
      const fetchFrom=process.argv.includes("--full")||!hasBaseline?dates[0]:(firstMissing&&firstMissing<overlap?firstMissing:overlap);
      let data;
      try{data=await collectFund(f,fetchFrom,last,catalog,captured);}
      catch(e){
        // One whole-fund retry for transient transport errors only. No retry of explicit HTTP access denials.
        if(e.code!=="FETCH_ERROR"||e.http_status)throw e;
        console.warn("fund_retry "+f.code+" "+JSON.stringify(errorDetails(e)));
        await sleep(5000);
        data=await collectFund(f,fetchFrom,last,catalog,captured);
      }
      const rows=mergeRows(old,data.rows);
      const q=qualityFor(rows,dates);
      const {computed,...report}=q;
      const status=classifyQuality(f,q,dates);
      const distributions=distributionDetails(rows);
      const detail={code:f.code,label:f.label,provider_name:data.providerName,qdii:f.qdii,status,...report,record_count:rows.length,first_nav_date:rows[0]?.nav_date??null,distribution_count:distributions.length,distributions};
      quality.push(detail);
      observations.set(f.code,new Set(rows.map(x=>x.nav_date)));
      latest[f.code]={status,latest_disclosed:rows.at(-1),provider_name:data.providerName};
      if(persist){
        const computedByDate=new Map(computed.map(x=>[x.nav_date,x]));
        await writeJson(path.join(out,"history",f.code+".json"),rows);
        await write(path.join(out,"history",f.code+".csv"),csvOf(rows.map(r=>computedByDate.get(r.nav_date)??{...r,quality_status:"outside_current_window"})));
      }
    }catch(e){
      const error=errorDetails(e);
      const status=e.code==="IDENTITY_ERROR"?"IDENTITY_ERROR":e.code==="FETCH_ERROR"?"FETCH_ERROR":"REVIEW_REQUIRED";
      quality.push({code:f.code,label:f.label,qdii:f.qdii,status,ready:false,record_count:null,first_nav_date:null,latest_nav_date:null,baseline_date:null,expected_dates:dates.length,covered_dates:null,missing_dates:null,distribution_count:null,distributions:null,issues:null,error});
      latest[f.code]={status,latest_disclosed:null};
      console.error("fund_failure "+f.code+" "+JSON.stringify(error));
    }
    await sleep(500);
  }
  const ready=quality.length===funds.length&&quality.every(q=>q.ready);
  const coverage=commonCoverage(funds,observations,dates);
  const report={schema_version:2,captured_at:captured,calendar_as_of:last,expected_dates:dates,source:"Eastmoney published NAV aggregator; independent official-source cross-check not performed",all_structurally_ready:ready,independent_crosscheck:false,collection_errors:quality.filter(q=>!["READY","PENDING_NAV"].includes(q.status)).length,...coverage,funds:quality};
  const summary={schema_version:2,captured_at:captured,calendar_as_of:last,source:"eastmoney_disclosed_nav",all_structurally_ready:ready,funds:latest};
  if(persist){
    await writeJson(path.join(out,"quality.json"),report);
    await writeJson(path.join(out,"latest.json"),summary);
    if(!dry)await writeJson(path.join(out,"archive",last+".json"),summary);
  }
  console.log("FUND_NAV_REPORT "+JSON.stringify(report));
  console.log(JSON.stringify({calendar_as_of:last,ready_count:quality.filter(q=>q.ready).length,total:funds.length,common_observed_count:coverage.common_observed_count,covered_fund_dates:coverage.covered_fund_dates,funds:quality.map(q=>({code:q.code,status:q.status,record_count:q.record_count,first_nav_date:q.first_nav_date,latest_nav_date:q.latest_nav_date,baseline_date:q.baseline_date,covered_dates:q.covered_dates,missing_dates:q.missing_dates,distribution_count:q.distribution_count,distributions:q.distributions,issues:q.issues,error:q.error}))},null,2));
  if(dry||process.argv.includes("--require-ready"))process.exitCode=ready?0:1;
}
main().catch(e=>{console.error(e.message);process.exitCode=1});
