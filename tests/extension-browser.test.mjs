import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const root=resolve('.');
const url=file=>pathToFileURL(resolve(root,file)).href;
import { readFileSync } from 'node:fs';
const CHROME=process.env.CHROME_PATH||'/usr/bin/google-chrome';
// real my-reports-v1 responses (contracts/my-reports/fixtures, captured from the map repo's local stack)
const fx=name=>JSON.parse(readFileSync(resolve(root,`contracts/my-reports/fixtures/${name}.json`),'utf8'));
const FIXTURES={first:fx('search-vehicle-first-page'),next:fx('search-vehicle-next-page'),managers:fx('search-managers-page'),
  summary:fx('summary-first-page'),summaryNext:fx('summary-next-page'),numbers1:fx('numbers-first-page'),numbers2:fx('numbers-last-page'),
  empty:fx('search-empty'),active:fx('search-vehicle-active-first-page')};

async function setup(page) {
  await page.addInitScript(({base,data})=>{
    const attachShadow=Element.prototype.attachShadow;
    Element.prototype.attachShadow=function(options){return attachShadow.call(this,{...options,mode:'open'});};
    const calls=[];
    window.__calls=calls;
    window.__clip=null;
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{window.__clip=text;}}});
    window.__searchDelay=30;
    window.__searchFirst={}; // optional per-kind override of the first SEARCH page, e.g. {address:data.empty}
    const pick=message=>message.type==='SUMMARY'?(message.cursor?data.summaryNext:data.summary)
      :message.type==='NUMBERS'?(message.cursor?(window.__numbers2||data.numbers2):(window.__numbers1||data.numbers1))
      :message.part==='managers'?data.managers:message.cursor?data.next:(window.__searchFirst[message.kind]||data.first);
    const runtime={id:'abcdefghijklmnopabcdefghijklmnop',lastError:null,
      getURL:name=>`${base}${name}`,onMessage:{addListener(){}},
      sendMessage(message,respond){calls.push(message);if(message.type==='STATUS')respond({data:{signedIn:true,name:'시험 사용자'}});
        else setTimeout(()=>respond({data:pick(message)}),message.type==='SEARCH'?window.__searchDelay:0);},
      openOptionsPage(){}};
    window.chrome.runtime=runtime;
    window.chrome.storage={sync:{get(_key,cb){cb({theme:'light'});},onChanged:{addListener(){}},set:async()=>{}},
      onChanged:{addListener(){}}};
  },{base:`${url('')}/`,data:FIXTURES});
}

test('vehicle search opens automatically at four characters and survives 20 DOM replacements',async()=>{
  const browser=await chromium.launch({executablePath:CHROME,headless:true,args:['--no-sandbox']});
  try{
    const page=await browser.newPage({viewport:{width:800,height:600}});
    await setup(page);await page.goto(url('tests/fixture.html'));
    await page.addScriptTag({url:url('shared-ui.js')});await page.addScriptTag({url:url('content.js')});
    const input=page.locator('#VHRNO');
    await input.fill('590');await page.waitForTimeout(700);
    assert.equal(await page.evaluate(()=>window.__calls.filter(x=>x.type==='SEARCH').length),0);
    await input.fill('5902');
    await page.locator('#sr-vehicle-panel-host .sr-record-key').first().waitFor();
    for(let i=0;i<20;i++){
      await page.evaluate(()=>{const old=document.getElementById('VHRNO');const fresh=old.cloneNode();fresh.value='12가3456';old.replaceWith(fresh);});
      await page.waitForTimeout(40);
      assert.equal(await page.locator('#sr-vehicle-panel-host').evaluate(el=>el.hidden),false);
    }
    await page.locator('#VHRNO').fill('590');
    assert.equal(await page.locator('#sr-vehicle-panel-host').evaluate(el=>el.hidden),true);
    const calls=await page.evaluate(()=>window.__calls.filter(x=>x.type==='SEARCH'));
    assert.ok(calls.length>=1);assert.ok(calls.every(x=>[...x.query].length>=4));
    await page.evaluate(()=>{window.__searchDelay=250;});
    await page.locator('#VHRNO').fill('12가3456');
    await page.waitForTimeout(650);
    await page.locator('#VHRNO').fill('590');
    await page.waitForTimeout(300);
    assert.equal(await page.locator('#sr-vehicle-panel-host').evaluate(el=>el.hidden),true);
    await page.locator('#VHRNO').fill('12가3456');
    await page.locator('#VHRNO').click();
    await page.locator('#sr-vehicle-panel-host .sr-record-key').first().waitFor();
    await page.locator('body').click({position:{x:400,y:50}});
    assert.equal(await page.locator('#sr-vehicle-panel-host').evaluate(el=>el.hidden),true);
    await page.locator('#VHRNO').click();
    assert.equal(await page.locator('#sr-vehicle-panel-host').evaluate(el=>el.hidden),false);
    await page.close();
  }finally{await browser.close();}
});

test('address input picker silently changes value after close and both panels reopen on changed values',async()=>{
  const browser=await chromium.launch({executablePath:CHROME,headless:true,args:['--no-sandbox']});
  try{
    const page=await browser.newPage();await setup(page);await page.goto(url('tests/fixture.html'));
    await page.evaluate(()=>document.getElementById('add1').replaceWith(Object.assign(document.createElement('input'),{id:'add1'})));
    await page.addScriptTag({url:url('shared-ui.js')});await page.addScriptTag({url:url('content.js')});
    await page.locator('#add1').fill('서울 종로구 예시로 1');
    await page.locator('#sr-address-panel-host .sr-record-key').first().waitFor();
    await page.locator('#sr-address-panel-host [data-action="close"]').click();
    await page.waitForTimeout(900);assert.equal(await page.locator('#sr-address-panel-host').isVisible(),false);
    await page.locator('#add1').evaluate(el=>{el.value='서울 종로구 예시로 2';});
    await page.locator('#sr-address-panel-host .sr-record-key').first().waitFor();
    await page.locator('#VHRNO').fill('5902');
    await page.locator('#sr-vehicle-panel-host .sr-record-key').first().waitFor();
    await page.locator('#sr-vehicle-panel-host [data-action="close"]').click();
    await page.locator('#VHRNO').evaluate(el=>{el.value='5903';el.dispatchEvent(new Event('input',{bubbles:true}));});
    await page.locator('#sr-vehicle-panel-host .sr-record-key').first().waitFor();
    assert.equal(await page.locator('#sr-address-panel-host').isVisible(),true);
    assert.deepEqual(await page.evaluate(()=>window.__calls.filter(c=>c.type==='SEARCH').map(c=>c.query)),['서울 종로구 예시로 1','서울 종로구 예시로 2','5902','5903']);
  }finally{await browser.close();}
});

test('address panel stays in viewport at narrow width with readable ShadowRoot typography',async()=>{
  const browser=await chromium.launch({executablePath:CHROME,headless:true,args:['--no-sandbox']});
  try{
    const page=await browser.newPage({viewport:{width:390,height:600}});
    await setup(page);await page.goto(url('tests/fixture.html'));
    await page.addScriptTag({url:url('shared-ui.js')});await page.addScriptTag({url:url('content.js')});
    await page.locator('#add1').evaluate(el=>{el.textContent='서울특별시 종로구 예시로 1';});
    await page.locator('#sr-address-panel-host .sr-record-key').first().waitFor();
    const info=await page.locator('#sr-address-panel-host').evaluate(host=>{
      const rect=host.getBoundingClientRect(),shell=host.shadowRoot.querySelector('.sr-panel'),root=host.shadowRoot;
      return {right:rect.right,width:rect.width,scrollWidth:shell.scrollWidth,clientWidth:shell.clientWidth,
        metaFont:getComputedStyle(root.querySelector('.sr-record-meta-inline')).fontSize,
        lawFont:getComputedStyle(root.querySelector('.sr-record-law')).fontSize};
    });
    assert.ok(info.right<=391&&info.width<=314&&info.scrollWidth<=info.clientWidth+1,JSON.stringify(info));
    assert.equal(info.metaFont,'11px');
    assert.equal(info.lawFont,'12px');
  }finally{await browser.close();}
});

test('popup uses a single scroll body and hides excluded fields in light and dark',async()=>{
  const browser=await chromium.launch({executablePath:CHROME,headless:true,args:['--no-sandbox']});
  try{
    const page=await browser.newPage({viewport:{width:384,height:540}});
    await setup(page);await page.goto(url('popup.html'));
    await page.locator('.sr-record-key').first().waitFor();
    for(const theme of ['light','dark']){
      await page.evaluate(value=>{document.documentElement.dataset.srTheme=value;},theme);
      const sizes=await page.evaluate(()=>({root:document.documentElement.scrollWidth,body:document.body.scrollWidth,
        content:document.getElementById('content').scrollWidth,client:document.getElementById('content').clientWidth,
        footer:document.querySelector('footer').getBoundingClientRect().bottom}));
      assert.ok(sizes.root<=384&&sizes.body<=384&&sizes.content<=sizes.client+1,JSON.stringify(sizes));
      assert.ok(sizes.footer<=541,JSON.stringify(sizes));
      assert.equal(await page.getByText('신고 본문').count(),0);
      assert.equal(await page.getByText('조사·확인 중').count(),0);
    }
  }finally{await browser.close();}
});

test('popup and vehicle panel fit a 390px viewport',async()=>{
  const browser=await chromium.launch({executablePath:CHROME,headless:true,args:['--no-sandbox']});
  try{
    const popup=await browser.newPage({viewport:{width:390,height:600}});
    await setup(popup);await popup.goto(url('popup.html'));await popup.locator('.sr-record-key').first().waitFor();
    const popupSizes=await popup.evaluate(()=>({root:document.documentElement.scrollWidth,body:document.body.scrollWidth,
      content:document.getElementById('content').scrollWidth,client:document.getElementById('content').clientWidth}));
    assert.ok(popupSizes.root<=390&&popupSizes.body<=390&&popupSizes.content<=popupSizes.client+1,JSON.stringify(popupSizes));
    const page=await browser.newPage({viewport:{width:390,height:600}});
    await setup(page);await page.goto(url('tests/fixture.html'));
    await page.addScriptTag({url:url('shared-ui.js')});await page.addScriptTag({url:url('content.js')});
    await page.locator('#VHRNO').fill('12가3456');await page.locator('#VHRNO').click();
    await page.locator('#sr-vehicle-panel-host .sr-record-key').first().waitFor();
    const panel=await page.locator('#sr-vehicle-panel-host').evaluate(host=>({rect:host.getBoundingClientRect().toJSON(),
      scroll:host.shadowRoot.querySelector('.sr-panel').scrollWidth,
      client:host.shadowRoot.querySelector('.sr-panel').clientWidth}));
    assert.ok(panel.rect.left>=0&&panel.rect.right<=390&&panel.scroll<=panel.client+1,JSON.stringify(panel));
  }finally{await browser.close();}
});

test('status and disposition badges meet text contrast in both themes',async()=>{
  const browser=await chromium.launch({executablePath:CHROME,headless:true,args:['--no-sandbox']});
  const luminance=color=>{
    let channels;
    if(color.startsWith('#')){
      const hex=color.slice(1),full=hex.length===3?hex.split('').map(c=>c+c).join(''):hex;
      channels=[0,2,4].map(i=>parseInt(full.slice(i,i+2),16)/255);
    }else channels=color.match(/[\d.]+/g).slice(0,3).map(Number).map(value=>value/255);
    channels=channels.map(value=>value<=0.04045?value/12.92:((value+0.055)/1.055)**2.4);
    return channels[0]*0.2126+channels[1]*0.7152+channels[2]*0.0722;
  };
  try{
    const page=await browser.newPage({viewport:{width:384,height:540}});
    await setup(page);await page.goto(url('popup.html'));await page.locator('.sr-record-key').first().waitFor();
    for(const theme of ['light','dark']){
      const colors=await page.evaluate(value=>{
        document.documentElement.dataset.srTheme=value;
        const surface=getComputedStyle(document.body).getPropertyValue('--sr-surface').trim()||'#ffffff';
        return ['accept','partial','reject','fine','penalty','progress','order','remedy','unknown','category','inferred'].map(tone=>{
          const sample=document.createElement('span');sample.className=`sr-badge sr-badge--${tone}`;document.body.append(sample);
          const style=getComputedStyle(sample);
          const background=tone==='inferred'?surface:style.backgroundColor; //推定 배지는 투명이라 카드 배경과 대비
          const pair=[style.color,background];sample.remove();return {tone,pair};
        });
      },theme);
      for(const {tone,pair} of colors){
        const [a,b]=pair.map(luminance),ratio=(Math.max(a,b)+0.05)/(Math.min(a,b)+0.05);
        assert.ok(ratio>=4.5,`${theme} ${tone}: ${ratio}`);
      }
    }
  }finally{await browser.close();}
});

test('v1 paging: more reports and more managers append; copy collects every numbers page before the clipboard',async()=>{
  const browser=await chromium.launch({executablePath:CHROME,headless:true,args:['--no-sandbox']});
  try{
    const page=await browser.newPage({viewport:{width:500,height:900}});
    await setup(page);await page.goto(url('tests/fixture.html'));
    await page.addScriptTag({url:url('shared-ui.js')});await page.addScriptTag({url:url('content.js')});
    await page.locator('#add1').evaluate(el=>{el.textContent='서울특별시 종로구 예시로 1';});
    const host=page.locator('#sr-address-panel-host');
    await host.locator('.sr-record-key').first().waitFor();
    const first=FIXTURES.first, next=FIXTURES.next;
    assert.equal(await host.locator('.sr-record').count(),first.reports.items.length);
    await host.locator('[data-action="more"]').click();
    await page.waitForFunction(n=>document.getElementById('sr-address-panel-host').shadowRoot.querySelectorAll('.sr-record').length===n,
      first.reports.items.length+next.reports.items.length);
    const more=await page.evaluate(()=>window.__calls.filter(c=>c.type==='SEARCH'&&c.cursor));
    assert.equal(more[0].cursor,first.reports.next_cursor);
    assert.ok(more.every(c=>!('offset' in c)&&!('expectedVersion' in c)));
    if(first.managers.next_cursor){
      await host.locator('summary.sr-officer-summary').click();
      await host.locator('[data-action="more-managers"]').click();
      await page.waitForFunction(n=>document.getElementById('sr-address-panel-host').shadowRoot.querySelectorAll('.sr-officer').length===n,
        first.managers.items.length+FIXTURES.managers.managers.items.length);
      const m=await page.evaluate(()=>window.__calls.find(c=>c.part==='managers'));
      assert.equal(m.cursor,first.managers.next_cursor);
    }
    // the real fixtures are pages 1 and 3 of 9 numbers: an incomplete set is never copied
    await host.locator('[data-action="copy"]').click();
    await page.waitForFunction(()=>document.getElementById('sr-address-panel-host').shadowRoot.querySelector('[data-action="copy"]')?.textContent.includes('자료가 바뀌었습니다'));
    assert.equal(await page.evaluate(()=>window.__clip),null);
    // a consistent two-page set (same unique_numbers on both pages) is copied whole
    const expected=[...FIXTURES.numbers1.items,...FIXTURES.numbers2.items];
    await page.evaluate(({a,b,n})=>{window.__numbers1={...a,unique_numbers:n};window.__numbers2={...b,unique_numbers:n};window.__calls.length=0;},
      {a:FIXTURES.numbers1,b:FIXTURES.numbers2,n:expected.length});
    await host.locator('[data-action="copy"]').click();
    await page.waitForFunction(()=>window.__clip!==null);
    const clip=await page.evaluate(()=>window.__clip);
    assert.equal(clip,expected.join('\n'));
    const copyText=await host.locator('[data-action="copy"]').textContent();
    assert.ok(copyText.includes(`${expected.length}건 복사됨`)&&copyText.includes('번호 없는'),copyText);
    const n=await page.evaluate(()=>window.__calls.filter(c=>c.type==='NUMBERS'));
    assert.deepEqual(n.map(c=>c.cursor??null),[null,FIXTURES.numbers1.next_cursor]);
  }finally{await browser.close();}
});

test('popup: 4열 KPI, 단일 처분 카드, 최근 3일 답변 커서 페이징',async()=>{
  const browser=await chromium.launch({executablePath:CHROME,headless:true,args:['--no-sandbox']});
  try{
    const page=await browser.newPage({viewport:{width:384,height:540}});
    await setup(page);await page.goto(url('popup.html'));
    await page.locator('.sr-record-key').first().waitFor();
    const s=FIXTURES.summary;
    const kpi=await page.locator('.sr-kpi-value').allTextContents();
    assert.equal(kpi.length,4);
    assert.ok(kpi[0].includes(String(s.summary.total)),JSON.stringify(kpi));
    assert.ok((await page.locator('.sr-tab-period').textContent()).includes('09.27~09.29'));
    assert.ok((await page.locator('.sr-disposition-card').textContent()).includes(`처분 분포 (완료 ${s.summary.total}건)`));
    assert.equal(await page.locator('.sr-record').count(),s.recent.items.length);
    await page.locator('#more').click();
    await page.waitForFunction(n=>document.querySelectorAll('.sr-record').length===n,s.recent.items.length+FIXTURES.summaryNext.recent.items.length);
    const call=await page.evaluate(()=>window.__calls.find(c=>c.type==='SUMMARY'&&c.cursor));
    assert.equal(call.cursor,s.recent.next_cursor);
  }finally{await browser.close();}
});

test('options shows only the button that fits the account state (login xor logout)',async()=>{
  const browser=await chromium.launch({executablePath:CHROME,headless:true,args:['--no-sandbox']});
  try{
    for(const signedIn of [false,true]){
      const page=await browser.newPage({viewport:{width:420,height:640}});
      await page.addInitScript(({base,signedIn})=>{
        window.chrome.runtime={getURL:n=>base+n,lastError:null,onMessage:{addListener(){}},
          sendMessage:(m,r)=>r({data:m.type==='STATUS'?(signedIn?{signedIn:true,name:'시험 사용자'}:{signedIn:false}):{}})};
        window.chrome.storage={sync:{get:(_k,cb)=>cb({theme:'light'}),set:async()=>{}},onChanged:{addListener(){}}};
      },{base:`${url('')}/`,signedIn});
      await page.goto(url('options.html'));
      await page.waitForFunction(()=>document.getElementById('status').textContent!=='계정 확인 중…');
      assert.equal(await page.locator('#login').isVisible(),!signedIn,`login visible, signedIn=${signedIn}`);
      assert.equal(await page.locator('#logout').isVisible(),signedIn,`logout visible, signedIn=${signedIn}`);
      await page.close();
    }
  }finally{await browser.close();}
});

test('address and vehicle panels show at the same time, sized to content and not overlapping, at 1366/1920 widths',async()=>{
  const browser=await chromium.launch({executablePath:CHROME,headless:true,args:['--no-sandbox']});
  try{
    for(const width of [1366,1920]){
      const page=await browser.newPage({viewport:{width,height:900}});
      await setup(page);await page.goto(url('tests/fixture.html'));
      await page.addScriptTag({url:url('shared-ui.js')});await page.addScriptTag({url:url('content.js')});
      await page.locator('#add1').evaluate(el=>{el.textContent='서울특별시 종로구 예시로 1';});
      await page.locator('#sr-address-panel-host .sr-record-key').first().waitFor();
      await page.locator('#VHRNO').fill('12가3456');await page.locator('#VHRNO').click();
      await page.locator('#sr-vehicle-panel-host .sr-record-key').first().waitFor();
      const info=await page.evaluate(()=>{
        const a=document.getElementById('sr-address-panel-host').getBoundingClientRect();
        const v=document.getElementById('sr-vehicle-panel-host').getBoundingClientRect();
        return {
          addressHidden:document.getElementById('sr-address-panel-host').hidden,
          vehicleHidden:document.getElementById('sr-vehicle-panel-host').hidden,
          a:a.toJSON(),v:v.toJSON(),
          overlap:a.left<v.right&&a.right>v.left&&a.top<v.bottom&&a.bottom>v.top,
        };
      });
      assert.equal(info.addressHidden,false,`address hidden at ${width}`);
      assert.equal(info.vehicleHidden,false,`vehicle hidden at ${width}`);
      assert.equal(info.overlap,false,`panels overlap at ${width}: ${JSON.stringify(info)}`);
      // both panels fit on screen (content-sized, clamped by viewport) instead of spilling past it
      assert.ok(info.a.bottom<=901&&info.v.bottom<=901,`panel overflows viewport at ${width}: ${JSON.stringify(info)}`);
      assert.ok(info.a.right<=width&&info.v.right<=width,JSON.stringify(info));
      await page.close();
    }
  }finally{await browser.close();}
});

test('address body stays expanded when vehicle needs the same space; only manual collapse hides it',async()=>{
  const browser=await chromium.launch({executablePath:CHROME,headless:true,args:['--no-sandbox']});
  try{
    const page=await browser.newPage({viewport:{width:600,height:700}});
    await setup(page);await page.goto(url('tests/fixture.html'));
    await page.addScriptTag({url:url('shared-ui.js')});await page.addScriptTag({url:url('content.js')});
    // Move the vehicle input right under where the address panel (top-right) would render, forcing a conflict.
    await page.locator('#VHRNO').evaluate(el=>{el.style.left='260px';el.style.top='200px';});
    await page.locator('#add1').evaluate(el=>{el.textContent='서울특별시 종로구 예시로 1';});
    await page.locator('#sr-address-panel-host .sr-record-key').first().waitFor();
    await page.locator('#VHRNO').fill('12가3456');
    await page.locator('#sr-vehicle-panel-host .sr-record-key').first().waitFor();
    await page.waitForTimeout(80); // let the rAF-scheduled position() pass settle
    const info=await page.evaluate(()=>{
      const addrHost=document.getElementById('sr-address-panel-host'),vHost=document.getElementById('sr-vehicle-panel-host');
      const a=addrHost.getBoundingClientRect(),v=vHost.getBoundingClientRect();
      return {
        addressHidden:addrHost.hidden,vehicleHidden:vHost.hidden,
        collapsedClass:addrHost.shadowRoot.querySelector('.sr-panel').classList.contains('sr-panel-collapsed'),
        a:a.toJSON(),v:v.toJSON(),
        overlap:a.left<v.right&&a.right>v.left&&a.top<v.bottom&&a.bottom>v.top,
      };
    });
    assert.equal(info.addressHidden,false);assert.equal(info.vehicleHidden,false);
    assert.equal(info.overlap,false,`still overlapping: ${JSON.stringify(info)}`);
    assert.equal(info.collapsedClass,false,JSON.stringify(info));
    assert.ok(info.a.height>140,`address must retain its body: ${info.a.height}`);
    // Only the user's manual toggle may hide the body.
    await page.locator('#sr-address-panel-host').evaluate(host=>host.shadowRoot.querySelector('[data-action="toggle-collapse"]').click());
    const expanded=await page.evaluate(()=>document.getElementById('sr-address-panel-host').shadowRoot.querySelector('.sr-panel').classList.contains('sr-panel-collapsed'));
    assert.equal(expanded,true,'manual toggle should collapse the address panel');
    await page.locator('#sr-address-panel-host').evaluate(host=>host.shadowRoot.querySelector('[data-action="toggle-collapse"]').click());
    assert.equal(await page.locator('#sr-address-panel-host .sr-panel-content').isVisible(),true);
    await page.close();
  }finally{await browser.close();}
});

test('zero results collapse to a single line instead of empty result/disposition tiles, for both address and vehicle',async()=>{
  const browser=await chromium.launch({executablePath:CHROME,headless:true,args:['--no-sandbox']});
  try{
    const page=await browser.newPage({viewport:{width:1366,height:900}});
    await setup(page);await page.goto(url('tests/fixture.html'));
    await page.evaluate(empty=>{window.__searchFirst={address:empty,vehicle:empty};},FIXTURES.empty);
    await page.addScriptTag({url:url('shared-ui.js')});await page.addScriptTag({url:url('content.js')});
    await page.locator('#add1').evaluate(el=>{el.textContent='부산광역시 중구 예시로 7';});
    await page.locator('#VHRNO').fill('99가9999');await page.locator('#VHRNO').click();
    const resolved=id=>{
      const el=document.getElementById(id)?.shadowRoot?.querySelector('.sr-note');
      return !!el && !el.textContent.includes('조회 중');
    };
    await page.waitForFunction(resolved,'sr-address-panel-host');
    await page.waitForFunction(resolved,'sr-vehicle-panel-host');
    const info=await page.evaluate(()=>{
      const read=id=>{
        const root=document.getElementById(id).shadowRoot;
        return {
          text:root.querySelector('.sr-panel-content').textContent.trim(),
          tiles:root.querySelectorAll('.sr-tile').length,
          officerSections:root.querySelectorAll('.sr-officer-section').length,
          recordLists:root.querySelectorAll('.sr-record-list').length,
          height:document.getElementById(id).getBoundingClientRect().height,
        };
      };
      return {address:read('sr-address-panel-host'),vehicle:read('sr-vehicle-panel-host')};
    });
    assert.equal(info.address.text,'이 주소로 내 신고가 없습니다.');
    assert.equal(info.vehicle.text,'이 차량으로 내 신고가 없습니다.');
    for(const panel of [info.address,info.vehicle]){
      assert.equal(panel.tiles,0,JSON.stringify(panel));
      assert.equal(panel.officerSections,0,JSON.stringify(panel));
      assert.equal(panel.recordLists,0,JSON.stringify(panel));
      assert.ok(panel.height<180,`zero-result panel should be compact: ${JSON.stringify(panel)}`);
    }
    await page.close();
  }finally{await browser.close();}
});

test('vehicle panel: 8 statuses, 6-way dispositions, inferred law, duplicate banner and scope tabs',async()=>{
  const browser=await chromium.launch({executablePath:CHROME,headless:true,args:['--no-sandbox']});
  try{
    const page=await browser.newPage({viewport:{width:1366,height:900}});
    await setup(page);await page.goto(url('tests/fixture.html'));
    await page.evaluate(active=>{window.__searchFirst={vehicle:active};},FIXTURES.active);
    await page.addScriptTag({url:url('shared-ui.js')});await page.addScriptTag({url:url('content.js')});
    await page.locator('#VHRNO').fill('12가3456');await page.locator('#VHRNO').click();
    await page.locator('#sr-vehicle-panel-host .sr-record-key').first().waitFor();
    const text=await page.locator('#sr-vehicle-panel-host').evaluate(host=>host.shadowRoot.textContent);
    for(const label of ['처리 중','보완 요청','취하','시정·정비명령','추정','중복 주의','과태료율'])assert.ok(text.includes(label),label);
    assert.ok(!text.includes('조사·확인 중'));
    const rateColor=await page.locator('#sr-vehicle-panel-host').evaluate(host=>{
      const root=host.shadowRoot,el=root.querySelector('.sr-rate--low,.sr-rate--mid,.sr-rate--high');
      if(!el)return null;
      const tone=el.className.match(/sr-rate--(high|mid|low)/)[1];
      const token=tone==='high'?'accept':tone==='mid'?'partial':'reject';
      const value=getComputedStyle(root.querySelector('.sr-panel')).getPropertyValue(`--sr-tone-${token}-fg`).trim();
      const probe=document.createElement('span');probe.style.color=value;
      root.querySelector('.sr-panel').append(probe);
      const expected=getComputedStyle(probe).color;probe.remove();
      return {actual:getComputedStyle(el).color,expected};
    });
    assert.ok(rateColor,'과태료율 신호등 class가 있어야 한다');
    assert.equal(rateColor.actual,rateColor.expected,'.sr-summary-rates b가 신호등 색을 덮어쓰면 안 된다');
    const scopes=await page.locator('#sr-vehicle-panel-host').evaluate(host=>[...host.shadowRoot.querySelectorAll('[data-action="scope"]')].map(b=>b.dataset.scope));
    assert.deepEqual(scopes,['all','active','completed']);
    await page.locator('#sr-vehicle-panel-host').evaluate(host=>host.shadowRoot.querySelector('[data-scope="active"]').click());
    await page.waitForFunction(()=>window.__calls.some(c=>c.type==='SEARCH'&&c.status_scope==='active'));
    const sent=await page.evaluate(()=>window.__calls.filter(c=>c.type==='SEARCH').map(c=>c.status_scope));
    assert.ok(sent.includes('all')&&sent.includes('active'),JSON.stringify(sent));
  }finally{await browser.close();}
});

test('popup: account UUID chip, active tab auto-selected when no recent answers, 3-button footer',async()=>{
  const browser=await chromium.launch({executablePath:CHROME,headless:true,args:['--no-sandbox']});
  try{
    const page=await browser.newPage({viewport:{width:384,height:540}});
    const summary=structuredClone(FIXTURES.summary);
    summary.recent={...summary.recent,items:[],total:0,next_cursor:null};
    summary.active_preview={items:FIXTURES.active.reports.items.slice(0,2),total:2,page_size:20,offset:0,next_cursor:null};
    await page.addInitScript(({base,summary})=>{
      window.chrome.runtime={getURL:name=>base+name,lastError:null,onMessage:{addListener(){}},openOptionsPage(){},
        sendMessage:(message,respond)=>respond({data:message.type==='STATUS'?{connected:true,signedIn:true,userId:'a1b2c3d4e5f6a7b89f0e'}:summary})};
      window.chrome.storage={sync:{get:(_key,respond)=>respond({theme:'light'}),onChanged:{addListener(){}}},onChanged:{addListener(){}}};
    },{base:`${url('')}/`,summary});
    await page.goto(url('popup.html'));
    await page.locator('#accountIdChip').waitFor();
    await page.waitForFunction(()=>document.querySelector('.sr-tab--active')?.dataset.tab==='active');
    assert.equal(await page.locator('#accountIdChip').textContent(),'a1b2c3d4…9f0e');
    const text=await page.locator('.sr-popup').evaluate(el=>el.textContent);
    assert.ok(!text.includes('시험 사용자'));
    assert.ok(text.includes('처리 중 대기 (2)'));
    assert.equal(await page.locator('.sr-record').count(),2);
    assert.deepEqual(await page.locator('.sr-popup-footer a').evaluateAll(els=>els.map(el=>el.textContent.trim())),['안전신문고','내 현황·통계','커뮤니티 지도']);
    await page.locator('[data-tab="recent"]').click();
    await page.waitForFunction(()=>document.querySelector('.sr-tab--active')?.dataset.tab==='recent');
    assert.ok((await page.locator('.sr-tab-period').textContent()).includes('~'));
  }finally{await browser.close();}
});

// 팝업 전용 하네스: 테마 저장 호출과 설정 페이지 이동을 직접 관측한다.
async function popupHarness(browser,{theme='light',summary=FIXTURES.summary,colorScheme='light'}={}){
  const page=await browser.newPage({viewport:{width:384,height:540}});
  await page.emulateMedia({colorScheme});
  await page.addInitScript(({base,summary,theme})=>{
    const sets=[];window.__themeSets=sets;window.__optionCalls=0;
    window.chrome={runtime:{id:'abcdefghijklmnopabcdefghijklmnop',lastError:null,getURL:name=>`${base}${name}`,
      onMessage:{addListener(){}},openOptionsPage(){window.__optionCalls++;},
      sendMessage:(m,cb)=>cb({data:m.type==='STATUS'?{signedIn:true,userId:'a1b2c3d4e5f6a7b89f0e'}:summary})},
      storage:{sync:{get:(_k,cb)=>cb({theme}),set:async value=>{sets.push(value);},onChanged:{addListener(){}}},onChanged:{addListener(){}}}};
  },{base:`${url('')}/`,summary,theme});
  await page.goto(url('popup.html'));
  await page.locator('.sr-record-key').first().waitFor();
  return page;
}

test('popup disposition renders a 2-column grid with tone dots, tabular counts and pill extras',async()=>{
  const browser=await chromium.launch({executablePath:CHROME,headless:true,args:['--no-sandbox']});
  try{
    const summary=structuredClone(FIXTURES.summary);
    // 6개 일반 항목(3행×2열) + 맨 뒤 전체 폭 한 줄을 모두 채운다.
    Object.assign(summary.summary.disposition_6,{admin_order:1,field_remedy:1,no_punish_closed:2});
    summary.watchlist_count=2;summary.duplicate_plate_count=3;
    const page=await popupHarness(browser,{summary});
    const grid=await page.locator('.sr-disposition-grid').evaluate(el=>{
      const rect=e=>e.getBoundingClientRect(), items=[...el.children], sub=el.querySelector('.sr-disposition-sub');
      return {
        columns:getComputedStyle(el).gridTemplateColumns.trim().split(/\s+/).length,
        labels:[...el.querySelectorAll('.sr-disposition-text')].map(n=>n.textContent.trim()),
        count:(()=>{const s=getComputedStyle(el.querySelector('.sr-disposition-count'));return {weight:s.fontWeight,variant:s.fontVariantNumeric,align:s.textAlign,white:s.whiteSpace};})(),
        dots:[...el.querySelectorAll('.sr-disposition-dot')].map(n=>getComputedStyle(n).backgroundColor),
        sub:sub?.textContent||'',
        items:items.map(n=>({label:n.querySelector('.sr-disposition-text').textContent.trim(),wide:n.classList.contains('sr-disposition-item--wide'),col:getComputedStyle(n).gridColumnStart,h:Math.round(rect(n).height),top:Math.round(rect(n).top)})),
        subLine:{text:sub?.textContent,top:Math.round(rect(sub).top),parentTop:Math.round(rect(sub.closest('.sr-disposition-item')).top),parentH:Math.round(rect(sub.closest('.sr-disposition-item')).height)},
      };
    });
    assert.equal(grid.columns,2,JSON.stringify(grid));
    assert.deepEqual(grid.labels,['과태료','범칙금','경고·계도','시정·정비명령','현장 조치','미확인','불수용·처분불가 (처분불가 종결 2)']);
    assert.ok(grid.sub.includes('처분불가 종결 2'),grid.sub);
    // 일반 셀 6개는 모두 같은 1줄 높이로 3행×2열, 종결 항목만 맨 뒤 전체 폭 1줄.
    const normal=grid.items.filter(x=>!x.wide), wide=grid.items.filter(x=>x.wide);
    assert.equal(normal.length,6,JSON.stringify(grid.items));
    assert.equal(wide.length,1,JSON.stringify(grid.items));
    assert.equal(new Set(normal.map(x=>x.h)).size,1,JSON.stringify(normal));
    assert.equal(new Set(normal.map(x=>x.top)).size,3,JSON.stringify(normal));
    assert.equal(grid.items.at(-1).wide,true,JSON.stringify(grid.items));
    assert.equal(wide[0].col,'1',JSON.stringify(grid.items));
    assert.equal(wide[0].h,normal[0].h,JSON.stringify(grid.items));
    assert.ok(Math.abs(grid.subLine.top-grid.subLine.parentTop)<=4,JSON.stringify(grid.subLine));
    assert.equal(grid.subLine.parentH,normal[0].h,JSON.stringify(grid.subLine));
    assert.equal(grid.count.variant,'tabular-nums');
    assert.equal(grid.count.align,'right');
    assert.equal(grid.count.white,'nowrap');
    assert.ok(Number(grid.count.weight)>=700,JSON.stringify(grid.count));
    assert.ok(new Set(grid.dots).size>=4,JSON.stringify(grid.dots));
    assert.ok(grid.dots.every(c=>c!=='rgba(0, 0, 0, 0)'),JSON.stringify(grid.dots));
    const overflow=await page.evaluate(()=>({root:document.documentElement.scrollWidth,content:document.getElementById('content').scrollWidth,client:document.getElementById('content').clientWidth}));
    assert.ok(overflow.root<=384&&overflow.content<=overflow.client+1,JSON.stringify(overflow));
    const extras=await page.locator('.sr-disposition-extras').evaluate(el=>({border:getComputedStyle(el).borderTopWidth,chips:[...el.querySelectorAll('.sr-extra-chip')].map(n=>n.textContent)}));
    assert.ok(Number.parseFloat(extras.border)>=1,JSON.stringify(extras));
    assert.equal(extras.chips.length,2);
    assert.ok(extras.chips[0].includes('★ 감시 2건')&&extras.chips[1].includes('중복차량 3대'),JSON.stringify(extras.chips));
    await page.close();
    const zero=structuredClone(FIXTURES.summary);
    zero.summary.disposition_6={fine:0,penalty:0,warning:0,admin_order:0,field_remedy:0,no_punish:0,no_punish_closed:0,investigation:0,unknown:0};
    const zeroPage=await popupHarness(browser,{summary:zero});
    assert.equal(await zeroPage.locator('.sr-disposition-grid').count(),0);
    await zeroPage.close();
  }finally{await browser.close();}
});

test('theme toggle flips instantly, saves theme and never opens options; settings opens options',async()=>{
  const browser=await chromium.launch({executablePath:CHROME,headless:true,args:['--no-sandbox']});
  try{
    const page=await popupHarness(browser,{theme:'light'});
    const toggle=()=>page.locator('#themeToggle').evaluate(el=>({title:el.title,label:el.getAttribute('aria-label'),pressed:el.getAttribute('aria-pressed'),svg:el.innerHTML}));
    assert.equal(await page.evaluate(()=>document.documentElement.dataset.srTheme),'light');
    let t=await toggle();
    assert.equal(t.title,'어두운 화면으로 전환');assert.equal(t.label,'어두운 화면으로 전환');assert.equal(t.pressed,'false');
    assert.ok(t.svg.includes('a6 6 0 0 0 9 9'),t.svg); // 밝은 화면에서는 달(어두운 화면으로 전환)
    await page.locator('#themeToggle').click();
    assert.equal(await page.evaluate(()=>document.documentElement.dataset.srTheme),'dark');
    assert.deepEqual(await page.evaluate(()=>window.__themeSets),[{theme:'dark'}]);
    assert.equal(await page.evaluate(()=>window.__optionCalls),0);
    t=await toggle();
    assert.equal(t.title,'밝은 화면으로 전환');assert.equal(t.label,'밝은 화면으로 전환');assert.equal(t.pressed,'true');
    assert.ok(t.svg.includes('<circle cx="12" cy="12" r="4"'),t.svg); // 어두운 화면에서는 해
    await page.locator('#themeToggle').click();
    assert.equal(await page.evaluate(()=>document.documentElement.dataset.srTheme),'light');
    assert.deepEqual(await page.evaluate(()=>window.__themeSets),[{theme:'dark'},{theme:'light'}]);
    t=await toggle();assert.ok(t.svg.includes('a6 6 0 0 0 9 9')&&t.pressed==='false',JSON.stringify(t));
    await page.locator('#settings').click();
    assert.equal(await page.evaluate(()=>window.__optionCalls),1);
    await page.close();
    for(const [scheme,expected,next] of [['dark','dark','light'],['light','light','dark']]){
      const sys=await popupHarness(browser,{theme:'system',colorScheme:scheme});
      assert.equal(await sys.evaluate(()=>document.documentElement.dataset.srTheme),expected);
      await sys.locator('#themeToggle').click();
      assert.equal(await sys.evaluate(()=>document.documentElement.dataset.srTheme),next);
      assert.deepEqual(await sys.evaluate(()=>window.__themeSets),[{theme:next}]);
      assert.equal(await sys.evaluate(()=>window.__optionCalls),0);
      await sys.close();
    }
  }finally{await browser.close();}
});

test('new disposition grid text meets 4.5:1 contrast in both themes',async()=>{
  const browser=await chromium.launch({executablePath:CHROME,headless:true,args:['--no-sandbox']});
  const luminance=color=>{
    const channels=color.startsWith('#')
      ? (()=>{const hex=color.slice(1),full=hex.length===3?hex.split('').map(c=>c+c).join(''):hex;return [0,2,4].map(i=>parseInt(full.slice(i,i+2),16)/255);})()
      : color.match(/[\d.]+/g).slice(0,3).map(Number).map(value=>value/255);
    const lin=channels.map(value=>value<=0.04045?value/12.92:((value+0.055)/1.055)**2.4);
    return lin[0]*0.2126+lin[1]*0.7152+lin[2]*0.0722;
  };
  try{
    const summary=structuredClone(FIXTURES.summary);
    summary.summary.disposition_6.no_punish_closed=2;summary.watchlist_count=2;
    const page=await popupHarness(browser,{summary});
    for(const theme of ['light','dark']){
      const samples=await page.evaluate(value=>{
        document.documentElement.dataset.srTheme=value;
        return ['.sr-disposition-count','.sr-disposition-label','.sr-disposition-sub','.sr-extra-chip','.sr-extra-chip b'].map(selector=>{
          const el=document.querySelector(selector);if(!el)return null;
          let bg=getComputedStyle(el).backgroundColor,p=el.parentElement;
          while(bg==='rgba(0, 0, 0, 0)'&&p){bg=getComputedStyle(p).backgroundColor;p=p.parentElement;}
          return {selector,pair:[getComputedStyle(el).color,bg]};
        }).filter(Boolean);
      },theme);
      assert.equal(samples.length,5,JSON.stringify(samples));
      for(const {selector,pair} of samples){
        const [a,b]=pair.map(luminance),ratio=(Math.max(a,b)+0.05)/(Math.min(a,b)+0.05);
        assert.ok(ratio>=4.5,`${theme} ${selector}: ${ratio} ${JSON.stringify(pair)}`);
      }
    }
  }finally{await browser.close();}
});

test('popup header keeps the full account chip and sync line inside 384px',async()=>{
  const browser=await chromium.launch({executablePath:CHROME,headless:true,args:['--no-sandbox']});
  try{
    const summary=structuredClone(FIXTURES.summary);
    summary.last_synced_at=new Date().toISOString();
    const page=await popupHarness(browser,{summary});
    const sizes=await page.evaluate(()=>{
      const chip=document.getElementById('accountIdChip');
      const caption=document.querySelector('.sr-header-caption');
      const sync=document.getElementById('syncLine');
      const header=document.querySelector('.sr-popup-header');
      return {chipText:chip.textContent,chipScroll:chip.scrollWidth,chipClient:chip.clientWidth,
        captionScroll:caption.scrollWidth,captionClient:caption.clientWidth,
        syncText:sync.textContent,syncRight:sync.getBoundingClientRect().right,
        headerRight:header.getBoundingClientRect().right,rootScroll:document.documentElement.scrollWidth};
    });
    assert.equal(sizes.chipText,'a1b2c3d4…9f0e',JSON.stringify(sizes));
    assert.ok(!sizes.chipText.includes('……'),sizes.chipText);
    assert.ok(sizes.chipScroll<=sizes.chipClient+1,JSON.stringify(sizes));
    assert.ok(sizes.captionScroll<=sizes.captionClient+1,JSON.stringify(sizes));
    assert.ok(sizes.syncText.includes('방금 전'),JSON.stringify(sizes));
    assert.ok(sizes.syncRight<=sizes.headerRight,JSON.stringify(sizes));
    assert.ok(sizes.rootScroll<=384,JSON.stringify(sizes));
    await page.close();
  }finally{await browser.close();}
});

test('312px address panel keeps plate + 3 badges on one line and moves ★ 감시 to the meta line',async()=>{
  const browser=await chromium.launch({executablePath:CHROME,headless:true,args:['--no-sandbox']});
  try{
    const data=structuredClone(fx('search-vehicle-active-first-page'));
    data.reports.items.forEach((item,i)=>{
      item.vehicle_number=i%2?'34나5678':'12가3456';
      item.manager_name=i%2?'김담당':'박담당';
      item.agency_name_current='예시 종로경찰서';item.agency_name_original='예시 종로경찰서';
    });
    const page=await browser.newPage({viewport:{width:1366,height:768}});
    await page.addInitScript(({base,data})=>{
      const attach=Element.prototype.attachShadow;
      Element.prototype.attachShadow=function(options){return attach.call(this,{...options,mode:'open'});};
      window.chrome={runtime:{getURL:n=>base+n,lastError:null,onMessage:{addListener(){}},sendMessage:(_m,cb)=>cb({data})},
        storage:{sync:{get:(_k,cb)=>cb({theme:'light'}),onChanged:{addListener(){}}},onChanged:{addListener(){}}}};
    },{base:`${url('')}/`,data});
    await page.goto(url('tests/fixture.html'));
    await page.addScriptTag({url:url('shared-ui.js')});await page.addScriptTag({url:url('content.js')});
    await page.locator('#add1').evaluate((el,address)=>{el.textContent=address;},'서울특별시 종로구 사직로 161');
    await page.locator('#sr-address-panel-host .sr-record-key').first().waitFor();
    await page.waitForTimeout(80);
    const m=await page.locator('#sr-address-panel-host').evaluate(host=>{
      const root=host.shadowRoot;
      const card=[...root.querySelectorAll('.sr-record')].find(c=>[...c.querySelectorAll('.sr-record-badges > *')].some(b=>b.textContent.includes('40,000원')));
      const rect=e=>{const r=e.getBoundingClientRect();return {top:Math.round(r.top),left:Math.round(r.left),h:Math.round(r.height)};};
      const line1=card.querySelector('.sr-record-line1'),key=card.querySelector('.sr-record-key'),badges=card.querySelector('.sr-record-badges'),meta=card.querySelector('.sr-record-meta');
      return {panelWidth:Math.round(root.querySelector('.sr-panel').getBoundingClientRect().width),
        key:rect(key),line1Height:Math.round(line1.getBoundingClientRect().height),
        badges:[...badges.children].map(n=>({text:n.textContent.trim(),...rect(n)})),
        badgeText:badges.textContent,metaText:meta?.textContent||''};
    });
    assert.equal(m.panelWidth,312,JSON.stringify(m));
    assert.deepEqual(m.badges.map(b=>b.text),['주정차위반','수용','과태료 40,000원'],JSON.stringify(m));
    assert.equal(new Set(m.badges.map(b=>b.top)).size,1,JSON.stringify(m));
    assert.equal(m.key.top,m.badges[0].top,JSON.stringify(m));
    assert.equal(m.line1Height,m.key.h,JSON.stringify(m));
    assert.ok(!m.badgeText.includes('감시'),m.badgeText);
    assert.ok(m.metaText.includes('★ 감시'),m.metaText);
    await page.close();
  }finally{await browser.close();}
});

test('an open options tab follows a theme change made in the popup',async()=>{
  const browser=await chromium.launch({executablePath:CHROME,headless:true,args:['--no-sandbox']});
  try{
    const page=await browser.newPage({viewport:{width:800,height:900}});
    await page.addInitScript(({base})=>{
      const listeners=[];
      window.__emitTheme=value=>listeners.forEach(fn=>fn({theme:{newValue:value}},'sync'));
      window.chrome={runtime:{id:'abcdefghijklmnopabcdefghijklmnop',lastError:null,getURL:n=>base+n,
        onMessage:{addListener(){}},sendMessage:(_m,cb)=>cb({data:{connected:true,signedIn:false}})},
        storage:{sync:{get:(_k,cb)=>cb({theme:'light'}),set:async()=>{},onChanged:{addListener(){}}},
          onChanged:{addListener:fn=>listeners.push(fn)}}};
    },{base:`${url('')}/`});
    await page.goto(url('options.html'));
    await page.waitForFunction(()=>document.getElementById('status')?.textContent!=='계정 확인 중…');
    assert.equal(await page.evaluate(()=>document.documentElement.dataset.srTheme),'light');
    assert.equal(await page.locator('#theme').inputValue(),'light');
    await page.evaluate(()=>window.__emitTheme('dark'));
    assert.equal(await page.evaluate(()=>document.documentElement.dataset.srTheme),'dark');
    assert.equal(await page.locator('#theme').inputValue(),'dark');
    await page.evaluate(()=>window.__emitTheme('system'));
    assert.equal(await page.evaluate(()=>document.documentElement.dataset.srTheme),'light');
    assert.equal(await page.locator('#theme').inputValue(),'system');
    await page.close();
  }finally{await browser.close();}
});
