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
  first.reports.total=first.reports.items.length;
  first.managers.items.forEach((m,i)=>{
    m.manager_name=i%2?'김담당':'박담당';
    m.agency_name_current='예시 종로경찰서'; m.agency_name_original='예시 종로경찰서';
  });
  const summary=structuredClone(fx('summary-first-page'));
  summary.account={contributor:'active'};
  summary.last_synced_at=new Date().toISOString();
  summary.watchlist_count=2; summary.duplicate_plate_count=3;
  summary.active_counts={total:3,in_progress:2,processing:1,supplement:1,transferred:0,withdrawn:1};
  summary.fine_rate=62.5;
  summary.active_preview={items:first.reports.items.filter(i=>i.status==='processing'||i.status==='supplement'),
    total:2,page_size:20,offset:0,next_cursor:null};
  summary.recent={...summary.recent,items:first.reports.items.slice(0,4),total:4,next_cursor:null};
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

async function generateExample(){
  const vehicle=await panels({width:1366,height:768},'light','example-vehicle');
  const vehicleShot=await vehicle.locator('#sr-vehicle-panel-host').screenshot();
  await vehicle.close();
  const address=await panels({width:1366,height:768},'light','example-address');
  const addressShot=await address.locator('#sr-address-panel-host').screenshot();
  await address.close();
  const act=await popup('light','active');
  const popupShot=await act.locator('.sr-popup').screenshot();
  await act.close();
  const b64=buffer=>`data:image/png;base64,${buffer.toString('base64')}`;
  const page=await browser.newPage({viewport:{width:1280,height:800}});
  await page.setContent(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><style>
    *{box-sizing:border-box}html,body{margin:0;width:1280px;height:800px;background:#eef2f7;color:#15213b;
      font-family:-apple-system,BlinkMacSystemFont,'Apple SD Gothic Neo','Noto Sans KR',sans-serif}
    h1{margin:0 0 4px;font-size:22px}p{margin:0 0 14px;font-size:13px;color:#5a6a85}
    .row{display:flex;gap:18px;align-items:flex-start;padding:0 28px}
    .box{display:flex;flex-direction:column;gap:8px}
    .box span{font-size:12px;color:#5a6a85;font-weight:700}
    img{display:block;box-shadow:0 6px 20px rgba(21,33,59,.14);border-radius:12px;background:#fff}
  </style></head><body><div style="padding:24px 28px 12px"><h1>나만의 안전신문고</h1><p>처리 중인 신고부터 처분 결과까지, 안전신문고 화면과 확장에서 한눈에 확인하세요.</p></div>
  <div class="row"><div class="box"><span>차량 조회</span><img src="${b64(vehicleShot)}" width="340"></div>
  <div class="box"><span>주소 조회</span><img src="${b64(addressShot)}" width="312"></div>
  <div class="box"><span>확장 팝업</span><img src="${b64(popupShot)}" width="384"></div></div></body></html>`);
  await page.waitForTimeout(150);
  await page.screenshot({path:resolve('example.png')});
  await page.close();
  console.log('example.png: 1280x800');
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
  if(process.env.SR_GENERATE_EXAMPLE==='1')await generateExample();
  console.log(output);
}finally{await browser.close();}
