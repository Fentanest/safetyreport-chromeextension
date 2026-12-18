import { chromium } from 'playwright-core';
import { mkdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const url=file=>pathToFileURL(resolve(file)).href;
const base=`${url('.')}/`;
const output=resolve(process.env.SR_UI_OUTPUT || 'artifacts/ui-review');
await mkdir(output,{recursive:true});
const fx=name=>JSON.parse(readFileSync(resolve(`contracts/my-reports/fixtures/${name}.json`),'utf8'));
const CHROME=process.env.SR_CHROMIUM_PATH||process.env.CHROME_PATH||'/usr/bin/google-chrome';
const b64=buffer=>`data:image/png;base64,${buffer.toString('base64')}`;
const EXT_ICON=b64(readFileSync(resolve('icons/icon32.png')));

// 익명 합성 픽스처: 실제 이름·주소·번호판은 0건. 6종 처분·미종결·추정 법규를 전부 포함한다.
function synthetic(){
  const first=structuredClone(fx('search-vehicle-active-first-page'));
  first.reports.items.forEach((item,i)=>{
    item.vehicle_number=i%2?'34나5678':'12가3456';
    item.address='서울특별시 종로구 예시로 1';
    item.manager_name=i%2?'김담당':'박담당';
    item.agency_name_current='예시 종로경찰서'; item.agency_name_original='예시 종로경찰서';
  });
  const template=first.reports.items[4];
  first.reports.items.push(
    {...template,report_number:'SPP-2612-00010007',source_report_id:'9100001007',
      official_url:'https://www.safetyreport.go.kr/#mypage/mysafereport/9100001007',
      status:'accepted',status_label:'수용',disposition:'unknown',disposition_kind:'field_remedy',disposition_subkind:null,
      violation_law:null,inferred_law:'도로교통법 제43조',law_source:'inferred',fine_estimate_won:null,
      completed_date:'2026-12-14',report_date:'2026-12-11',manager_name:'김담당'},
    {...template,report_number:'SPP-2612-00010008',source_report_id:'9100001008',
      official_url:'https://www.safetyreport.go.kr/#mypage/mysafereport/9100001008',
      status:'processing',status_label:'처리 중',disposition:'unknown',disposition_kind:'in_progress',disposition_subkind:'investigation',
      violation_law:null,inferred_law:null,law_source:'none',completed_date:null,report_date:'2026-12-15',manager_name:'박담당'},
  );
  const items=first.reports.items;
  first.reports.total=items.length;

  // 실제 카드 8건에서 완료·미종결·처분·중복 건수를 다시 계산해 KPI·막대·칩·배너가 어긋나지 않게 한다.
  const completed=items.filter(i=>['accepted','partial','rejected','completed_unknown'].includes(i.status));
  const active=items.filter(i=>['processing','supplement','transferred'].includes(i.status));
  const withdrawn=items.filter(i=>i.status==='withdrawn');
  const status={accepted:0,partial:0,rejected:0,completed_unknown:0};
  const disposition={fine:0,warning:0,penalty:0,none:0,unknown:0};
  const disposition_6={fine:0,penalty:0,warning:0,admin_order:0,field_remedy:0,no_punish:0,no_punish_closed:0,investigation:0,unknown:0};
  const category={traffic:0,parking:0,safety:0,living:0,other:0};
  let fineCount=0,confirmedCount=0,confirmedSum=0;
  for(const i of items){
    if(Object.hasOwn(category,i.category))category[i.category]++;
    if(!completed.includes(i))continue;
    status[i.status]++;
    if(['fine','warning','penalty'].includes(i.disposition))disposition[i.disposition]++;
    else if(i.disposition==='none')disposition.none++;
    else disposition.unknown++;
    if(Object.hasOwn(disposition_6,i.disposition_kind))disposition_6[i.disposition_kind]++;
    if(i.disposition_kind==='no_punish'&&i.disposition_subkind==='no_punish_closed')disposition_6.no_punish_closed++;
    if(i.disposition_kind==='fine'&&i.amount_kind==='fine'&&Number.isFinite(i.confirmed_amount_won)){
      fineCount++;confirmedCount++;confirmedSum+=i.confirmed_amount_won;
    }
  }
  const rate=n=>completed.length?Math.round(n*1000/completed.length)/10:null;
  const countStatus=name=>items.filter(i=>i.status===name).length;
  const s=first.summary;
  s.total=completed.length;
  s.status=status;
  s.accept_rate=rate(status.accepted);
  s.disposition=disposition;
  s.disposition_6=disposition_6;
  s.fine_rate=rate(disposition_6.fine);
  s.fine_amount={fine_count:fineCount,confirmed_count:confirmedCount,confirmed_sum_won:confirmedCount?confirmedSum:null,
    unconfirmed_count:fineCount-confirmedCount,other_count:0};
  s.category=category;
  s.active_counts={total:active.length+withdrawn.length,in_progress:active.length,processing:countStatus('processing'),
    supplement:countStatus('supplement'),transferred:countStatus('transferred'),withdrawn:withdrawn.length};
  s.completed_date_missing=completed.filter(i=>!i.completed_date).length;
  s.report_number_missing=items.filter(i=>!i.report_number).length;
  const plate=first.plate_stats;
  plate.total_all=items.length;plate.completed=completed.length;plate.in_progress=active.length;plate.withdrawn=withdrawn.length;
  plate.latest_report_date=items.map(i=>i.report_date).filter(Boolean).sort().at(-1)||null;
  plate.recent_7d_count=items.filter(i=>i.report_date&&i.report_date>='2026-12-11').length;
  const manager=first.managers.items[0];
  manager.manager_name='박담당';manager.agency_name_current='예시 종로경찰서';manager.agency_name_original='예시 종로경찰서';
  manager.total=s.total;manager.status={...status};manager.accept_rate=s.accept_rate;
  manager.disposition={...disposition};manager.disposition_6={...disposition_6};
  manager.fine_rate=s.fine_rate;manager.fine_amount={...s.fine_amount};manager.active_count=active.length;
  first.managers.total_managers=1;first.managers.unassigned_count=0;first.managers.next_cursor=null;
  first.status_scope='all';

  const summary=structuredClone(fx('summary-first-page'));
  summary.account={contributor:'active'};
  summary.last_synced_at=new Date().toISOString();
  summary.recent_start='2026-12-16'; summary.recent_end='2026-12-18';
  summary.watchlist_count=2; summary.duplicate_plate_count=3;
  // 계정 전체 요약도 같은 미종결 건수·처분 구성을 쓰도록 맞춘다(합계는 summary.total 12건 유지).
  summary.summary.active_counts={...s.active_counts};
  summary.summary.disposition_6={fine:3,penalty:1,warning:1,admin_order:1,field_remedy:1,no_punish:4,
    no_punish_closed:1,investigation:0,unknown:1};
  summary.summary.fine_rate=Math.round(summary.summary.disposition_6.fine*1000/summary.summary.total)/10;
  summary.active_preview={items:active,total:active.length,page_size:20,offset:0,next_cursor:null};
  summary.recent={...summary.recent,items:completed,total:completed.length,next_cursor:null};
  return {first,summary};
}
const data=synthetic();
const browser=await chromium.launch({executablePath:CHROME,headless:true,args:['--no-sandbox']});

async function panels(viewport,theme,name,folded=false){
  const page=await browser.newPage({viewport});
  await page.addInitScript(({base,data,theme})=>{
    const attach=Element.prototype.attachShadow;
    Element.prototype.attachShadow=function(options){return attach.call(this,{...options,mode:'open'});};
    window.chrome={runtime:{getURL:n=>base+n,lastError:null,onMessage:{addListener(){}},sendMessage:(_m,cb)=>cb({data:data.first})},
      storage:{sync:{get:(_k,cb)=>cb({theme}),onChanged:{addListener(){}}},onChanged:{addListener(){}}}};
  },{base,data,theme});
  await page.goto(url('tests/fixture.html'));
  await page.addScriptTag({url:url('shared-ui.js')});await page.addScriptTag({url:url('content.js')});
  await page.locator('#add1').evaluate(el=>{el.textContent='서울특별시 종로구 예시로 1';});
  await page.locator('#sr-address-panel-host .sr-record-key').first().waitFor();
  await page.locator('#VHRNO').fill('12가3456');await page.locator('#VHRNO').click();
  await page.locator('#sr-vehicle-panel-host .sr-record-key').first().waitFor();
  if(folded)await page.locator('#sr-address-panel-host').evaluate(host=>host.shadowRoot.querySelector('[data-action="toggle-collapse"]').click());
  await page.waitForTimeout(120);
  await page.screenshot({path:resolve(output,`${name}-${theme}.png`)});
  return page;
}

async function popup(theme,tab){
  const page=await browser.newPage({viewport:{width:384,height:540}});
  await page.addInitScript(({base,summary,theme})=>{
    window.chrome={runtime:{getURL:n=>base+n,lastError:null,onMessage:{addListener(){}},openOptionsPage(){},
      sendMessage:(m,cb)=>cb({data:m.type==='STATUS'?{connected:true,signedIn:true,userId:'a1b2c3d4e5f6a7b89f0e'}:summary})},
      storage:{sync:{get:(_k,cb)=>cb({theme}),onChanged:{addListener(){}}},onChanged:{addListener(){}}}};
  },{base,summary:data.summary,theme});
  await page.goto(url('popup.html'));
  await page.locator('.sr-kpi-value').first().waitFor();
  if(tab==='active')await page.locator('[data-tab="active"]').click();
  await page.waitForTimeout(120);
  await page.locator('.sr-popup').screenshot({path:resolve(output,`action-${tab}-${theme}.png`)});
  return page;
}

async function optionsPage(theme){
  const page=await browser.newPage({viewport:{width:800,height:900}});
  await page.addInitScript(({base,theme})=>{
    window.chrome={runtime:{getURL:n=>base+n,lastError:null,onMessage:{addListener(){}},
      sendMessage:(m,cb)=>cb({data:m.type==='STATUS'?{connected:true,signedIn:true,userId:'a1b2c3d4e5f6a7b89f0e'}:{connected:true}})},
      storage:{sync:{get:(_k,cb)=>cb({theme}),set:async()=>{}},onChanged:{addListener(){}}}};
  },{base,theme});
  await page.goto(url('options.html'));
  await page.waitForFunction(()=>document.getElementById('accountIdRow')?.hidden===false);
  await page.screenshot({path:resolve(output,`options-${theme}.png`),fullPage:true});
  return page;
}

// 실사용 Chrome 창 구도(1440×900) 예시. 바탕은 익명 합성 신고서 폼이고, 세 박스는 실제 v1.4.0 코드 캡처다.
async function generateExample(theme='light'){
  const suffix=theme==='dark'?'-dark':'';
  const dark=theme==='dark';
  const vehicle=await panels({width:1366,height:768},theme,'example-vehicle');
  const vehicleShot=await vehicle.locator('#sr-vehicle-panel-host').screenshot();
  await vehicle.close();
  const address=await panels({width:1366,height:768},theme,'example-address');
  const addressShot=await address.locator('#sr-address-panel-host').screenshot();
  await address.close();
  const act=await popup(theme,'recent');
  const popupShot=await act.locator('.sr-popup').screenshot();
  await act.close();

  const tabBg=dark?'#202124':'#dee1e6';
  const toolBg=dark?'#35363a':'#f1f3f4';
  const pageBg=dark?'#1f2021':'#ffffff';
  const fg=dark?'#e8eaed':'#202124';
  const sub=dark?'#9aa0a6':'#5f6368';
  const inputBg=dark?'#2d2f31':'#ffffff';
  const line=dark?'#3c4043':'#dadce0';
  const mapBg=dark?'#292a2d':'#eef1f4';
  const road=dark?'#4a4d51':'#ffffff';
  const block=dark?'#323337':'#e2e6ea';
  const water=dark?'#173651':'#cfe3f2';
  const park=dark?'#20402f':'#d9ecd9';
  const pin=dark?'#8ab4f8':'#1a73e8';
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  await page.setContent(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><style>
    *{box-sizing:border-box}html,body{margin:0;width:1440px;height:900px;overflow:hidden;background:${pageBg};color:${fg};
      font-family:-apple-system,BlinkMacSystemFont,'Apple SD Gothic Neo','Noto Sans KR',sans-serif}
    .tabbar{height:36px;background:${tabBg};display:flex;align-items:flex-end;padding-left:8px}
    .tab{width:252px;height:34px;background:${pageBg};border-radius:9px 9px 0 0;display:flex;align-items:center;gap:8px;padding:0 11px;font-size:12px;color:${fg}}
    .tab .favicon{width:16px;height:16px;display:inline-flex;flex:none}
    .tab .tabtitle{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1}
    .tab .tabclose{color:${sub};font-size:15px}
    .newtab{align-self:center;margin-left:8px;color:${sub};font-size:19px;line-height:1}
    .winbtns{margin-left:auto;align-self:center;display:flex;align-items:center;gap:24px;padding:0 16px;color:${sub};font-size:16px;line-height:1}
    .winbtns .x{font-size:19px}
    .toolbar{height:44px;background:${toolBg};display:flex;align-items:center;padding:0 10px;gap:10px;color:${sub}}
    .nav{width:20px;height:20px;display:inline-flex;flex:none}
    .nav svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}
    .addr{flex:1;height:28px;background:${inputBg};border:1px solid ${dark?'#3c4043':'#c6c9ce'};border-radius:14px;display:flex;align-items:center;padding:0 12px;gap:8px;font-size:12.5px;color:${fg}}
    .addr .url{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .addr .star{color:#f9ab00;font-size:15px}
    .tools{display:flex;align-items:center;gap:14px}
    .tools .ext{width:30px;height:30px;border-radius:6px;background:rgba(26,115,232,.18);display:inline-flex;align-items:center;justify-content:center;border:1px solid rgba(26,115,232,.45)}
    .tools .ext img{width:20px;height:20px;display:block}
    .tools svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round;display:block}
    .canvas{position:relative;width:1440px;height:820px;background:${pageBg}}
    .flabel{position:absolute;left:420px;font-size:14px;font-weight:700}
    .req{color:#d93025}
    .guide{position:absolute;left:420px;font-size:11.5px;line-height:16px;color:${sub}}
    .searchrow{position:absolute;left:420px;display:flex;align-items:center;gap:6px;font-size:11.5px}
    .sbtn{padding:4px 9px;border-radius:3px;color:#fff;font-weight:700}
    .sbtn.blue{background:#1a73e8}.sbtn.gray{background:${dark?'#5f6368':'#80868b'}}.sbtn.green{background:#1e8e3e}.sbtn.orange{background:#f9ab00}
    .found{margin-left:6px;color:${fg}}.goldstar{color:#f9ab00;font-size:16px}
    .map{position:absolute;left:420px;width:680px;height:200px;border:1px solid ${line};border-radius:4px;overflow:hidden;background:${mapBg}}
    .map svg.base{display:block;width:680px;height:200px}
    .map .mlabel{position:absolute;font-size:9px;color:${dark?'#c6c9ce':'#3c4043'};white-space:nowrap}
    .map .pin{position:absolute;width:24px;height:32px}
    .map .toggle{position:absolute;right:8px;top:8px;display:flex;border:1px solid ${line};border-radius:3px;overflow:hidden;font-size:10px}
    .map .toggle span{padding:3px 7px;background:${inputBg};color:${sub}}
    .map .toggle span.on{background:#1a73e8;color:#fff}
    .map .zoom{position:absolute;left:8px;bottom:8px;display:flex;flex-direction:column;border:1px solid ${line};border-radius:3px;overflow:hidden}
    .map .zoom span{width:20px;height:20px;line-height:18px;text-align:center;background:${inputBg};color:${fg};font-size:13px}
    .map .zoom span+span{border-top:1px solid ${line}}
    .input{position:absolute;left:420px;width:260px;height:34px;border:1px solid ${line};border-radius:3px;background:${inputBg};color:${fg};font-size:12.5px;padding:0 10px;line-height:32px;white-space:nowrap;overflow:hidden}
    .input.ph{color:${sub}}
    .input .cal{float:right;color:${sub}} .input .cal svg{width:14px;height:14px;vertical-align:middle;fill:none;stroke:currentColor;stroke-width:1.6}
    .textarea{position:absolute;left:420px;width:260px;height:90px;border:1px solid ${line};border-radius:3px;background:${inputBg};color:${sub};font-size:11.5px;padding:8px 10px}
    .textarea .counter{position:absolute;right:9px;bottom:7px;color:${sub}}
    .recommend{position:absolute;left:420px;font-size:11.5px;color:${fg}}
    .checkbox{position:absolute;left:420px;font-size:11.5px;color:${fg}}
    .float{position:absolute;border-radius:12px;box-shadow:0 8px 26px rgba(0,0,0,${dark?'.48':'.18'});background:${inputBg}}
    .float img{display:block;border-radius:12px}
  </style></head><body>
  <div class="tabbar"><div class="tab"><span class="favicon"><svg viewBox="0 0 24 24"><path d="M12 2 4 5v6c0 5 3.4 9.4 8 11 4.6-1.6 8-6 8-11V5l-8-3z" fill="#1a73e8"/><path d="m9 12 2 2 4-4" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></span><span class="tabtitle">안전신문고&gt;신고서 작성</span><span class="tabclose">×</span></div><span class="newtab">+</span><div class="winbtns"><span>−</span><span>□</span><span class="x">×</span></div></div>
  <div class="toolbar"><span class="nav"><svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg></span><span class="nav"><svg viewBox="0 0 24 24"><path d="M9 5l7 7-7 7"/></svg></span><span class="nav"><svg viewBox="0 0 24 24"><path d="M20 11a8 8 0 0 0-13.7-4.7L4 8.6"/><path d="M4 4v4.6h4.6"/><path d="M4 13a8 8 0 0 0 13.7 4.7L20 15.4"/><path d="M20 20v-4.6h-4.6"/></svg></span><div class="addr"><span class="url">safetyreport.go.kr/#safereport/safereport3</span><span class="star">★</span></div><div class="tools"><span class="ext"><img src="${EXT_ICON}" alt="확장 프로그램"></span><span><svg viewBox="0 0 24 24"><path d="M10 4h4v2a2 2 0 1 0 4 0V4h2v6h-2a2 2 0 1 0 0 4h2v6h-4v-2a2 2 0 1 0-4 0v2h-4v-4a2 2 0 1 1 0-4H6V4h4z"/></svg></span><span><svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="3.2"/><path d="M5.5 20c0-3.4 2.9-5.8 6.5-5.8s6.5 2.4 6.5 5.8"/></svg></span><span><svg viewBox="0 0 24 24" fill="currentColor" stroke="none"><circle cx="12" cy="5" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="12" cy="19" r="1.4"/></svg></span></div></div>
  <div class="canvas">
    <div class="flabel" style="top:106px">발생 지역 <span class="req">✓</span></div>
    <div class="guide" style="top:130px">도로명주소나 지번으로 신고 위치를 찾을 수 있습니다.<br>지도에서 정확한 위치를 확인해 주세요.</div>
    <div class="searchrow" style="top:168px"><span class="sbtn blue">도로명검색</span><span class="sbtn gray">지번검색</span><span class="sbtn green">키워드 검색</span><span class="sbtn orange">즐겨 찾기</span><span class="found">서울특별시 종로구 예시로 1</span><span class="goldstar">★</span></div>
    <div class="map" style="top:202px">
      <svg class="base" viewBox="0 0 680 200"><rect width="680" height="200" fill="${mapBg}"/>
        <rect x="20" y="120" width="150" height="66" rx="4" fill="${park}"/><polygon points="560,0 680,0 680,70 600,58" fill="${water}"/>
        <g fill="${block}"><rect x="30" y="20" width="70" height="34" rx="3"/><rect x="115" y="22" width="56" height="30" rx="3"/><rect x="200" y="12" width="74" height="38" rx="3"/><rect x="320" y="20" width="60" height="32" rx="3"/><rect x="420" y="18" width="76" height="36" rx="3"/><rect x="250" y="130" width="70" height="46" rx="3"/><rect x="360" y="128" width="80" height="48" rx="3"/><rect x="470" y="132" width="70" height="44" rx="3"/><rect x="580" y="118" width="70" height="58" rx="3"/></g>
        <path d="M0 108h680" stroke="${road}" stroke-width="20"/><path d="M300 0v200" stroke="${road}" stroke-width="16"/><path d="M0 60h680" stroke="${road}" stroke-width="8" opacity=".8"/><path d="M540 0v200" stroke="${road}" stroke-width="8" opacity=".8"/>
        <path d="M0 108h680" stroke="${dark?'#5f6368':'#f1c75b'}" stroke-width="2" stroke-dasharray="8 7"/><path d="M300 0v200" stroke="${dark?'#5f6368':'#f1c75b'}" stroke-width="2" stroke-dasharray="8 7"/>
      </svg>
      <span class="mlabel" style="left:14px;top:40px">종로예시역</span><span class="mlabel" style="left:120px;top:40px">예시중앙공원</span><span class="mlabel" style="left:178px;top:120px">예시구청</span><span class="mlabel" style="left:40px;top:94px">예시대로</span><span class="mlabel" style="left:86px;top:150px">예시로 1길</span>
      <span class="pin" style="left:218px;top:78px"><svg viewBox="0 0 24 32"><path d="M12 0C5.4 0 0 5.4 0 12c0 8.4 12 20 12 20s12-11.6 12-20C24 5.4 18.6 0 12 0z" fill="${pin}"/><circle cx="12" cy="12" r="4.5" fill="#fff"/></svg></span>
      <div class="toggle"><span class="on">지도</span><span>스카이뷰</span></div><div class="zoom"><span>+</span><span>−</span></div>
    </div>
    <div class="flabel" style="top:418px">제목 <span class="req">✓</span></div>
    <div class="input ph" style="top:442px">최소 2자, 최대 150자 작성 가능</div>
    <div class="flabel" style="top:490px">내용 <span class="req">✓</span></div>
    <div class="textarea" style="top:514px">교통 위반 사항을 신고해 주세요.<span class="counter">(0/1600)</span></div>
    <div class="recommend" style="top:612px">☑ 추천 단어</div>
    <div class="flabel" style="top:640px">차량 번호 <span class="req">✓</span></div>
    <div class="input" style="top:664px">12가3456</div>
    <div class="checkbox" style="top:706px">☐ 차량 번호 없음</div>
    <div class="flabel" style="top:734px">발생 일자 <span class="req">✓</span></div>
    <div class="input" style="top:758px">2026. 12. 18.<span class="cal"><svg viewBox="0 0 24 24"><rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 9.5h17M8 3v3M16 3v3"/></svg></span></div>
    <div class="float" style="left:16px;top:16px;width:340px"><img src="${b64(vehicleShot)}" width="340" alt="차량 조회 패널"></div>
    <div class="float" style="right:16px;top:16px;width:312px"><img src="${b64(addressShot)}" width="312" alt="주소 조회 패널"></div>
    <div class="float" style="left:706px;top:256px;width:384px;height:540px"><img src="${b64(popupShot)}" width="384" height="540" alt="확장 팝업"></div>
  </div></body></html>`);
  await page.waitForTimeout(150);
  await page.screenshot({path:resolve(`example${suffix}.png`)});
  await page.close();
  console.log(`example${suffix}.png: 1440x900`);
}

// README 화면 미리보기용 개별 이미지. 모두 위의 익명 합성 데이터에서만 캡처한다.
async function generateDocsImages(){
  const dir=resolve('docs/images');
  await mkdir(dir,{recursive:true});
  const vehicle=await panels({width:1366,height:768},'light','docs-vehicle');
  await vehicle.locator('#sr-vehicle-panel-host').screenshot({path:resolve(dir,'vehicle-panel.png')});
  await vehicle.close();
  const address=await panels({width:1366,height:768},'light','docs-address');
  await address.locator('#sr-address-panel-host').screenshot({path:resolve(dir,'address-panel.png')});
  await address.close();
  for(const theme of ['light','dark']){
    const p=await popup(theme,'recent');
    await p.locator('.sr-popup').screenshot({path:resolve(dir,`popup-${theme}.png`)});
    await p.close();
  }
  const options=await optionsPage('light');
  await options.screenshot({path:resolve(dir,'options.png'),fullPage:true});
  await options.close();
  console.log('docs/images: vehicle-panel.png, address-panel.png, popup-light.png, popup-dark.png, options.png');
}

async function generatePopupDocs(){
  const dir=resolve('docs/images');
  await mkdir(dir,{recursive:true});
  for(const theme of ['light','dark']){
    const p=await popup(theme,'recent');
    await p.locator('.sr-popup').screenshot({path:resolve(dir,`popup-${theme}.png`)});
    await p.close();
  }
  console.log('docs/images: popup-light.png, popup-dark.png');
}

try{
  for(const theme of ['light','dark']){
    for(const [size,name,folded] of [['1920x1080','panels-1920',false],['1366x768','panels-1366',false],['600x700','panels-600',true]]){
      const [width,height]=size.split('x').map(Number);
      await (await panels({width,height},theme,name,folded)).close();
    }
    await (await popup(theme,'recent')).close();
    await (await popup(theme,'active')).close();
    await (await optionsPage(theme)).close();
  }
  if(process.env.SR_GENERATE_EXAMPLE==='1'){
    await generateExample('light');
    await generateExample('dark');
  }
  if(process.env.SR_GENERATE_DOCS==='1')await generateDocsImages();
  if(process.env.SR_GENERATE_POPUP_DOCS==='1')await generatePopupDocs();
  console.log(output);
}finally{await browser.close();}
