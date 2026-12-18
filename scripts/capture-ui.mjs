import { chromium } from 'playwright-core';
import { execFileSync } from 'node:child_process';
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
const b64=(buffer,mime='image/png')=>`data:${mime};base64,${buffer.toString('base64')}`;
const BACKDROP=b64(readFileSync(resolve('scripts/assets/example-backdrop.jpg')),'image/jpeg');
const APP_ICON=b64(readFileSync(resolve('icons/icon128.png')),'image/png');
const SAMPLE_ADDRESS='서울특별시 종로구 사직로 161';

// Chrome 웹 스토어 규격(24비트 PNG, 알파 채널 비포함)으로 변환한다.
function toRgbPng(filePath){
  execFileSync('python3',['-c','import sys; from PIL import Image; p=sys.argv[1]; Image.open(p).convert("RGB").save(p,"PNG",optimize=True)',filePath]);
}

// 익명 합성 픽스처: 실제 이름·주소·번호판은 0건. 6종 처분·미종결·추정 법규를 전부 포함한다.
function synthetic(){
  const first=structuredClone(fx('search-vehicle-active-first-page'));
  first.reports.items.forEach((item,i)=>{
    item.vehicle_number=i%2?'34나5678':'12가3456';
    item.address=SAMPLE_ADDRESS;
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

async function panels(viewport,theme,name,folded=false,scale=1){
  const page=await browser.newPage({viewport,deviceScaleFactor:scale});
  await page.addInitScript(({base,data,theme})=>{
    const attach=Element.prototype.attachShadow;
    Element.prototype.attachShadow=function(options){return attach.call(this,{...options,mode:'open'});};
    window.chrome={runtime:{getURL:n=>base+n,lastError:null,onMessage:{addListener(){}},sendMessage:(_m,cb)=>cb({data:data.first})},
      storage:{sync:{get:(_k,cb)=>cb({theme}),onChanged:{addListener(){}}},onChanged:{addListener(){}}}};
  },{base,data,theme});
  await page.goto(url('tests/fixture.html'));
  await page.addScriptTag({url:url('shared-ui.js')});await page.addScriptTag({url:url('content.js')});
  await page.locator('#add1').evaluate((el,addr)=>{el.textContent=addr;},SAMPLE_ADDRESS);
  await page.locator('#sr-address-panel-host .sr-record-key').first().waitFor();
  await page.locator('#VHRNO').fill('12가3456');await page.locator('#VHRNO').click();
  await page.locator('#sr-vehicle-panel-host .sr-record-key').first().waitFor();
  if(folded)await page.locator('#sr-address-panel-host').evaluate(host=>host.shadowRoot.querySelector('[data-action="toggle-collapse"]').click());
  await page.waitForTimeout(120);
  await page.screenshot({path:resolve(output,`${name}-${theme}.png`)});
  return page;
}

async function popup(theme,tab,scale=1){
  const page=await browser.newPage({viewport:{width:384,height:540},deviceScaleFactor:scale});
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

// 실사용 Chrome 창 구도(1280×800, 24비트 RGB PNG) 예시. 실제 안전신문고 신고서 작성 화면(광화문 사직로 161) 바탕 위에 실제 v1.4 코드 세 박스를 올린다.
async function generateExample(theme='light'){
  const suffix=theme==='dark'?'-dark':'';
  const dark=theme==='dark';
  const vehicle=await panels({width:1366,height:768},theme,'example-vehicle',false,2);
  const vehicleShot=await vehicle.locator('#sr-vehicle-panel-host').screenshot();
  await vehicle.close();
  const address=await panels({width:1366,height:768},theme,'example-address',false,2);
  const addressShot=await address.locator('#sr-address-panel-host').screenshot();
  await address.close();
  const act=await popup(theme,'recent',2);
  const popupShot=await act.locator('.sr-popup').screenshot();
  await act.close();

  const outPath=resolve(`example${suffix}.png`);
  const page=await browser.newPage({viewport:{width:1280,height:800}});
  await page.setContent(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><style>
    *{box-sizing:border-box}
    html,body{margin:0;width:1280px;height:800px;overflow:hidden;position:relative;background:#fff;
      font-family:-apple-system,BlinkMacSystemFont,'Apple SD Gothic Neo','Noto Sans KR',sans-serif}
    .scene{position:absolute;inset:0;width:1280px;height:800px;background:#ffffff;${dark?'filter:brightness(.76) contrast(1.06);':''}}
    .backdrop{position:absolute;left:0;top:0;width:1280px;height:688px;display:block}
    .bottom-ext{position:absolute;left:0;top:688px;width:1280px;height:112px;background:#ffffff}
    .bottom-ext .col{position:absolute;left:256px;top:0;width:768px;height:112px;background:#fbfbfb;border-top:1px solid #ececec;display:flex;align-items:flex-start;padding:18px 0 0 14px;gap:28px;color:#444;font-size:11px}
    .bottom-ext .lbl{width:162px;font-weight:700;color:#222}
    .bottom-ext .note{color:#767676;line-height:1.5}
    .plate-fill{position:absolute;left:449px;top:593px;width:154px;height:22px;background:#ffffff;
      color:#222;font-size:10.5px;line-height:22px;padding:0 4px;display:flex;align-items:center}
    .float{position:absolute;border-radius:10px;box-shadow:0 10px 26px rgba(0,0,0,${dark?'.55':'.22'})}
    .float img{display:block;border-radius:10px}
  </style></head><body>
    <div class="scene">
      <img class="backdrop" src="${BACKDROP}" alt="">
      <div class="bottom-ext"><div class="col"><span class="lbl">신고인 정보</span><span class="note">안전신문고 공식 페이지에서 신고를 제출할 수 있습니다.</span></div></div>
      <div class="plate-fill">12가3456</div>
    </div>
    <div class="float" style="left:12px;top:82px;width:288px"><img src="${b64(vehicleShot)}" width="288" alt="차량 조회 패널"></div>
    <div class="float" style="right:12px;top:82px;width:268px"><img src="${b64(addressShot)}" width="268" alt="주소 조회 패널"></div>
    <div class="float" style="left:656px;top:325px;width:326px;height:459px"><img src="${b64(popupShot)}" width="326" height="459" alt="확장 팝업"></div>
  </body></html>`);
  await page.waitForTimeout(150);
  await page.screenshot({path:outPath});
  await page.close();
  toRgbPng(outPath);
  console.log(`example${suffix}.png: 1280x800 (24-bit RGB PNG)`);
}

// Chrome 웹 스토어 프로모션 타일 (작은 타일 440×280, 마키 타일 1400×560, 모두 24비트 RGB PNG·알파 비포함).
async function generateStorePromos(){
  const dir=resolve('docs/store');
  await mkdir(dir,{recursive:true});

  const vehicle=await panels({width:1366,height:768},'light','promo-vehicle',false,2);
  const vehicleShot=await vehicle.locator('#sr-vehicle-panel-host').screenshot();
  await vehicle.close();
  const address=await panels({width:1366,height:768},'light','promo-address',false,2);
  const addressShot=await address.locator('#sr-address-panel-host').screenshot();
  await address.close();
  const actLight=await popup('light','recent',2);
  const popupLightShot=await actLight.locator('.sr-popup').screenshot();
  await actLight.close();
  const actDark=await popup('dark','recent',2);
  const popupDarkShot=await actDark.locator('.sr-popup').screenshot();
  await actDark.close();

  // 1) 작은 프로모션 타일 (440×280)
  const smallPath=resolve(dir,'promo-small-440x280.png');
  const pSmall=await browser.newPage({viewport:{width:440,height:280}});
  await pSmall.setContent(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><style>
    *{box-sizing:border-box}
    html,body{margin:0;width:440px;height:280px;overflow:hidden;position:relative;
      background:linear-gradient(135deg,#0d1b3e 0%,#16326d 55%,#1d4ed8 100%);
      color:#ffffff;font-family:-apple-system,BlinkMacSystemFont,'Apple SD Gothic Neo','Noto Sans KR',sans-serif}
    .glow1{position:absolute;left:-40px;top:-40px;width:220px;height:220px;border-radius:50%;background:radial-gradient(circle,rgba(96,165,250,.32),transparent 70%)}
    .glow2{position:absolute;right:-30px;bottom:-50px;width:240px;height:240px;border-radius:50%;background:radial-gradient(circle,rgba(56,189,248,.24),transparent 70%)}
    .left{position:absolute;left:22px;top:24px;width:214px;display:flex;flex-direction:column;gap:10px;z-index:2}
    .icon-wrap{width:54px;height:54px;border-radius:14px;overflow:hidden;box-shadow:0 8px 20px rgba(0,0,0,.35)}
    .icon-wrap img{width:54px;height:54px;display:block}
    h1{margin:2px 0 0;font-size:21px;line-height:1.25;font-weight:800;letter-spacing:-.02em}
    p{margin:0;font-size:12.5px;line-height:1.45;color:#dbeafe;font-weight:500}
    .pills{display:flex;flex-wrap:wrap;gap:5px;margin-top:4px}
    .pill{padding:3px 8px;border-radius:999px;background:rgba(255,255,255,.14);border:1px solid rgba(255,255,255,.22);font-size:10.5px;font-weight:600;color:#f8fafc}
    .card{position:absolute;right:12px;top:16px;width:184px;border-radius:10px;overflow:hidden;
      box-shadow:0 14px 32px rgba(3,10,28,.5),0 0 0 1px rgba(255,255,255,.16);z-index:1}
    .card img{width:184px;display:block}
  </style></head><body>
    <div class="glow1"></div><div class="glow2"></div>
    <div class="left">
      <div class="icon-wrap"><img src="${APP_ICON}" alt=""></div>
      <h1>나만의 안전신문고</h1>
      <p>처리 중부터 과태료 결과까지<br>안전신문고 화면에서 한눈에</p>
      <div class="pills"><span class="pill">차량·주소 조회</span><span class="pill">6종 처분</span><span class="pill">다크 모드</span></div>
    </div>
    <div class="card"><img src="${b64(popupLightShot)}" alt=""></div>
  </body></html>`);
  await pSmall.waitForTimeout(120);
  await pSmall.screenshot({path:smallPath});
  await pSmall.close();
  toRgbPng(smallPath);
  console.log('docs/store/promo-small-440x280.png: 440x280 (24-bit RGB PNG)');

  // 2) 마키 프로모션 타일 (1400×560)
  const marqueePath=resolve(dir,'promo-marquee-1400x560.png');
  const pMarquee=await browser.newPage({viewport:{width:1400,height:560}});
  await pMarquee.setContent(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><style>
    *{box-sizing:border-box}
    html,body{margin:0;width:1400px;height:560px;overflow:hidden;position:relative;
      background:linear-gradient(125deg,#0b1530 0%,#13295b 48%,#1e40af 100%);
      color:#ffffff;font-family:-apple-system,BlinkMacSystemFont,'Apple SD Gothic Neo','Noto Sans KR',sans-serif}
    .glow1{position:absolute;left:-80px;top:-100px;width:520px;height:520px;border-radius:50%;background:radial-gradient(circle,rgba(59,130,246,.32),transparent 70%)}
    .glow2{position:absolute;right:80px;bottom:-140px;width:560px;height:560px;border-radius:50%;background:radial-gradient(circle,rgba(14,165,233,.25),transparent 70%)}
    .left{position:absolute;left:68px;top:64px;width:510px;display:flex;flex-direction:column;gap:18px;z-index:3}
    .brand{display:flex;align-items:center;gap:18px}
    .icon-wrap{width:84px;height:84px;border-radius:20px;overflow:hidden;box-shadow:0 12px 28px rgba(0,0,0,.38);flex:none}
    .icon-wrap img{width:84px;height:84px;display:block}
    .kicker{font-size:13px;font-weight:700;letter-spacing:.04em;color:#93c5fd;text-transform:uppercase;margin-bottom:4px}
    h1{margin:0;font-size:38px;line-height:1.18;font-weight:800;letter-spacing:-.025em}
    .lead{margin:0;font-size:19px;line-height:1.55;color:#dbeafe;font-weight:500}
    .features{display:flex;flex-wrap:wrap;gap:10px;margin-top:6px}
    .feat{padding:8px 15px;border-radius:999px;background:rgba(255,255,255,.12);border:1px solid rgba(255,255,255,.22);font-size:14px;font-weight:600;color:#f8fafc}
    .subnote{margin-top:6px;font-size:13px;color:#93c5fd}
    .stage{position:absolute;right:40px;top:24px;width:770px;height:512px;z-index:2}
    .shot{position:absolute;border-radius:14px;overflow:hidden;box-shadow:0 22px 48px rgba(2,8,24,.55),0 0 0 1px rgba(255,255,255,.14)}
    .shot img{display:block}
  </style></head><body>
    <div class="glow1"></div><div class="glow2"></div>
    <div class="left">
      <div class="brand">
        <div class="icon-wrap"><img src="${APP_ICON}" alt=""></div>
        <div><div class="kicker">CHROME EXTENSION</div><h1>나만의 안전신문고</h1></div>
      </div>
      <p class="lead">안전신문고 화면 옆에서 차량·주소별 내 신고 이력과<br>처리 중·처분 결과를 바로 확인하세요.</p>
      <div class="features">
        <span class="feat">처리 중·완료 통합 조회</span>
        <span class="feat">6종 처분 · 과태료율</span>
        <span class="feat">중복 신고 주의 안내</span>
        <span class="feat">라이트 · 다크 즉시 전환</span>
      </div>
      <div class="subnote">비공식 개인 도구 · 최소 권한 · 실명 비노출</div>
    </div>
    <div class="stage">
      <div class="shot" style="left:0;top:36px;width:248px;transform:rotate(-2deg)"><img src="${b64(vehicleShot)}" width="248" alt=""></div>
      <div class="shot" style="right:0;top:44px;width:234px;transform:rotate(2deg)"><img src="${b64(addressShot)}" width="234" alt=""></div>
      <div class="shot" style="left:216px;top:8px;width:342px;z-index:4"><img src="${b64(popupDarkShot)}" width="342" alt=""></div>
    </div>
  </body></html>`);
  await pMarquee.waitForTimeout(120);
  await pMarquee.screenshot({path:marqueePath});
  await pMarquee.close();
  toRgbPng(marqueePath);
  console.log('docs/store/promo-marquee-1400x560.png: 1400x560 (24-bit RGB PNG)');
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
  if(process.env.SR_GENERATE_STORE==='1')await generateStorePromos();
  console.log(output);
}finally{await browser.close();}
