'use strict';
(() => {
  const STUDIO_URL='https://safemap.worklazy.net/studio';
  const content=document.getElementById('content');
  const account=document.getElementById('accountState');
  const statusDot=document.getElementById('statusDot');
  const chip=document.getElementById('accountIdChip');
  const syncLine=document.getElementById('syncLine');
  document.getElementById('refresh').innerHTML=SRUI.icon('refresh');
  document.getElementById('settings').innerHTML=SRUI.icon('gear');
  const send=message=>new Promise((resolve,reject)=>chrome.runtime.sendMessage(message,response=>{
    if(chrome.runtime.lastError)reject(new Error('REQUEST_FAILED'));
    else if(response?.error)reject(new Error(response.error));
    else resolve(response?.data);
  }));
  let generation=0, data=null, status=null, tab=null, copyTimer=null;

  const num=(value,fallback)=>{
    const a=value===null||value===undefined?NaN:Number(value);
    if(Number.isFinite(a))return a;
    const b=fallback===null||fallback===undefined?NaN:Number(fallback);
    return Number.isFinite(b)?b:0;
  };
  const rateText=value=>(value===null||value===undefined||!Number.isFinite(Number(value))?'—':`${Number(value)}%`);
  function setDot(state){statusDot.className=`sr-status-led sr-status-led--${state}`;}
  function effectiveTheme(choice){
    if(choice==='system')return matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';
    return choice==='dark'?'dark':'light';
  }
  function renderTheme(resolved){
    document.documentElement.dataset.srTheme=resolved;
    const toggle=document.getElementById('themeToggle');
    if(!toggle)return;
    const dark=resolved==='dark';
    toggle.innerHTML=SRUI.icon(dark?'sun':'moon');
    const label=dark?'밝은 화면으로 전환':'어두운 화면으로 전환';
    toggle.title=label;
    toggle.setAttribute('aria-label',label);
    toggle.setAttribute('aria-pressed',String(dark));
  }
  function applyTheme(){chrome.storage.sync.get('theme',value=>renderTheme(effectiveTheme(value?.theme||'system')));}
  applyTheme();
  chrome.storage.onChanged.addListener((changes,area)=>{if(area==='sync'&&changes.theme)renderTheme(effectiveTheme(changes.theme.newValue||'system'));});
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change',applyTheme);

  function setAccount(userId){
    chip.hidden=!userId;
    chip.textContent=userId?SRUI.shortUuid(userId):'';
    chip.dataset.userId=userId||'';
    syncLine.textContent='';
  }
  chip.addEventListener('click',async()=>{
    const id=chip.dataset.userId;
    if(!id)return;
    try{await navigator.clipboard?.writeText?.(id);chip.textContent='ID 복사됨';clearTimeout(copyTimer);copyTimer=setTimeout(()=>{chip.textContent=SRUI.shortUuid(id);},1400);}catch{/* clipboard unavailable */}
  });

  function loginPrompt(message='모바일 앱에서 커뮤니티 공유를 켠 카카오 계정으로 로그인하면, 처리 중인 신고와 처분 결과를 안전신문고 화면과 여기서 바로 볼 수 있습니다.',available=true){
    account.textContent='로그인 필요';
    content.innerHTML=`<section class="sr-account-box"><h2>내 신고 현황 보기</h2><p>${SRUI.esc(message)}</p><button id="login" class="sr-kakao" aria-label="카카오로 로그인" ${available?'':'hidden'}><img src="assets/kakao_login_kr_medium.svg" alt="" width="224" height="46"></button></section>`;
    document.getElementById('login')?.addEventListener('click',async event=>{
      const button=event.currentTarget;button.disabled=true;account.textContent='로그인 중…';
      try{await send({type:'LOGIN'});await load();}
      catch{account.textContent='로그인 실패';button.disabled=false;}
    });
  }
  function contributorText(){
    const contributor=data?.account?.contributor;
    if(contributor==='none')return '아직 공유된 내 신고가 없습니다. 모바일 앱에서 커뮤니티 공유를 켜면 자동으로 연동됩니다.';
    if(contributor==='revoked')return '커뮤니티 공유 동의를 철회한 계정입니다. 다시 보려면 모바일 앱에서 공유를 켜 주세요.';
    return '표시할 신고가 없습니다.';
  }

  function kpis(){
    const s=data.summary||{}, active=s.active_counts||{};
    const completed=num(s.total), withdrawn=num(active.withdrawn);
    const allTotal=completed+num(active.total), inProgress=num(active.in_progress), supplement=num(active.supplement);
    let fine=s.fine_rate;
    if(fine===null||fine===undefined||!Number.isFinite(Number(fine))){
      fine=completed>0?Math.round(num(s.disposition_6?.fine,s.disposition?.fine)*1000/completed)/10:null;
    }
    let accept=s.accept_rate;
    if(accept===null||accept===undefined||!Number.isFinite(Number(accept)))accept=completed>0?Math.round(num(s.status?.accepted)*1000/completed)/10:null;
    const fineTone=SRUI.fineRateTone(fine), fineCount=num(s.disposition_6?.fine,s.disposition?.fine);
    const allSub=withdrawn>0?`취하 ${SRUI.count(withdrawn)}건`:`완료 ${SRUI.count(completed)}건`;
    const activeSub=supplement>0?`<span class="sr-kpi-sub sr-kpi-sub--warn">보완 ${SRUI.count(supplement)}건</span>`:'진행 대기';
    return `<section class="sr-kpi-grid" aria-label="신고 현황"><div class="sr-kpi"><span class="sr-kpi-label">전체 신고</span><strong class="sr-kpi-value sr-numeric">${SRUI.count(allTotal)}<small>건</small></strong><span class="sr-kpi-sub">${allSub}</span></div>
      <div class="sr-kpi"><span class="sr-kpi-label">처리 중</span><strong class="sr-kpi-value sr-numeric">${SRUI.count(inProgress)}<small>건</small></strong><span class="sr-kpi-sub">${activeSub}</span></div>
      <div class="sr-kpi"><span class="sr-kpi-label">과태료율</span><strong class="sr-kpi-value sr-numeric${fineTone?` sr-rate--${fineTone}`:''}">${rateText(fine)}</strong><span class="sr-kpi-sub">과태료 ${SRUI.count(fineCount)}건</span></div>
      <div class="sr-kpi"><span class="sr-kpi-label">수용률</span><strong class="sr-kpi-value sr-numeric">${rateText(accept)}</strong><span class="sr-kpi-sub">완료 ${SRUI.count(completed)}건</span></div></section>`;
  }
  function dispositionCard(){
    const s=data.summary||{}, d6=s.disposition_6||{}, old=s.disposition||{}, completed=num(s.total);
    const segments=[
      {label:'과태료',tone:'fine',n:num(d6.fine,old.fine)},
      {label:'범칙금',tone:'penalty',n:num(d6.penalty,old.penalty)},
      {label:'경고·계도',tone:'partial',n:num(d6.warning,old.warning)},
      {label:'시정·정비명령',tone:'order',n:num(d6.admin_order)},
      {label:'현장 조치',tone:'remedy',n:num(d6.field_remedy)},
      {label:'불수용·처분불가',tone:'reject',n:num(d6.no_punish,old.none),closed:num(d6.no_punish_closed)},
      {label:'조사·출석요구',tone:'progress',n:num(d6.investigation)},
      {label:'미확인',tone:'unknown',n:num(d6.unknown,old.unknown)},
    ];
    const barTotal=segments.reduce((sum,x)=>sum+x.n,0);
    const bar=barTotal>0?`<div class="sr-compact-bar">${segments.filter(x=>x.n>0).map(x=>`<span class="sr-bar-seg sr-bar-seg--${x.tone}" style="width:${(x.n/barTotal*100).toFixed(3)}%" title="${SRUI.esc(x.label)} ${SRUI.count(x.n)}건"></span>`).join('')}</div>`:'';
    const visible=segments.filter(x=>x.n>0);
    // 종결 건이 있는 불수용·처분불가만 전체 폭 한 줄로 맨 뒤에 둔다. 나머지는 모두 같은 1줄 높이로 2열에 채운다.
    const isWide=x=>x.tone==='reject'&&x.closed>0;
    const ordered=[...visible.filter(x=>!isWide(x)),...visible.filter(isWide)];
    const item=x=>`<div class="sr-disposition-item sr-disposition-item--${x.tone}${isWide(x)?' sr-disposition-item--wide':''}"><span class="sr-disposition-label"><i class="sr-disposition-dot" aria-hidden="true"></i><span class="sr-disposition-text">${SRUI.esc(x.label)}${isWide(x)?` <small class="sr-disposition-sub">(처분불가 종결 ${SRUI.count(x.closed)})</small>`:''}</span></span><b class="sr-disposition-count sr-numeric">${SRUI.count(x.n)}</b></div>`;
    const grid=ordered.length?`<div class="sr-disposition-grid">${ordered.map(item).join('')}</div>`:'';
    const f=s.fine_amount||{};
    const sum=f.confirmed_sum_won===null||f.confirmed_sum_won===undefined?'확인된 금액 없음':SRUI.money(f.confirmed_sum_won);
    const watch=num(data.watchlist_count), dup=num(data.duplicate_plate_count);
    const extras=(watch>0||dup>0)?`<div class="sr-disposition-extras">${watch>0?`<span class="sr-extra-chip">★ 감시 <b class="sr-numeric">${SRUI.count(watch)}건</b></span>`:''}${dup>0?`<span class="sr-extra-chip">중복차량 <b class="sr-numeric">${SRUI.count(dup)}대</b></span>`:''}</div>`:'';
    return `<section class="sr-section sr-disposition-card"><div class="sr-disposition-head"><span>처분 분포 (완료 ${SRUI.count(completed)}건)</span><b>확정 과태료 ${sum}</b></div>${bar}${grid}${extras}</section>`;
  }
  function activeTotal(){
    return num(data.active_preview?.total,num(data.summary?.active_counts?.in_progress));
  }
  function renderRecent(){
    const recent=data.recent||{items:[],total:0,next_cursor:null};
    const period=String(data.recent_start||'').slice(5).replace('-','.');
    const end=String(data.recent_end||'').slice(5).replace('-','.');
    const items=recent.items.length?recent.items.map(item=>SRUI.record(item,{contextKind:'popup'})).join(''):`<p class="sr-section sr-note">${SRUI.esc(contributorText())}</p>`;
    return `<p class="sr-tab-period">${SRUI.esc(period&&end?`${period}~${end}`:'')}</p><div class="sr-list-heading"><span>최근 3일 답변</span><span>${SRUI.count(recent.total)}건</span></div><div class="sr-record-list">${items}</div>${recent.next_cursor?'<button id="more" class="sr-button sr-more">신고 더 보기</button>':''}`;
  }
  function renderActive(){
    const items=data.active_preview?.items||[];
    const list=items.length?items.map(item=>SRUI.record(item,{contextKind:'popup'})).join(''):'<p class="sr-section sr-note">현재 처리 중인 신고가 없습니다.</p>';
    return `<div class="sr-list-heading"><span>처리 중 대기</span><span>${SRUI.count(activeTotal())}건</span></div><div class="sr-record-list">${list}</div>`;
  }
  function render(){
    if(!data)return;
    if(tab===null)tab=(num(data.recent?.total)===0&&activeTotal()>=1)?'active':'recent';
    const recentCount=num(data.recent?.total), activeCount=activeTotal();
    content.innerHTML=`${kpis()}${dispositionCard()}<section class="sr-tabs-section"><div class="sr-tab-bar" role="tablist"><button type="button" class="sr-tab${tab==='recent'?' sr-tab--active':''}" data-tab="recent" role="tab" aria-selected="${tab==='recent'}">최근 3일 답변 (${SRUI.count(recentCount)})</button><button type="button" class="sr-tab${tab==='active'?' sr-tab--active':''}" data-tab="active" role="tab" aria-selected="${tab==='active'}">처리 중 대기 (${SRUI.count(activeCount)})</button></div>${tab==='recent'?renderRecent():renderActive()}</section>`;
    content.querySelectorAll('[data-tab]').forEach(button=>button.addEventListener('click',()=>{if(tab!==button.dataset.tab){tab=button.dataset.tab;render();}}));
    document.getElementById('more')?.addEventListener('click',async event=>{
      const button=event.currentTarget, run=generation;
      button.disabled=true;
      try{
        const next=await send({type:'SUMMARY',cursor:data.recent.next_cursor});
        if(run!==generation)return;
        data={...data,recent:{...next.recent,items:[...(data.recent.items||[]),...(next.recent.items||[])]}};render();
      }catch(error){
        if(run!==generation)return;
        if(error.message==='DATASET_CHANGED'){load(true);return;}
        button.textContent='다시 시도';button.disabled=false;
      }
    });
  }
  async function load(fresh=false){
    const run=++generation;data=null;tab=null;
    account.textContent='계정 확인 중…';setDot('unknown');setAccount(null);
    content.innerHTML='<p class="sr-status-message" role="status">내 신고를 확인하는 중…</p>';
    try{status=await send({type:'STATUS',fresh});}catch{content.innerHTML='<p class="sr-status-message" role="alert">확장 상태를 확인하지 못했습니다.</p>';return;}
    if(run!==generation)return;
    if(!status.signedIn){setDot('warn');loginPrompt(status.error==='NOT_CONFIGURED'?'확장 연결 설정이 필요합니다. 배포용 공개 설정을 확인해 주세요.':undefined,status.error!=='NOT_CONFIGURED');return;}
    setDot('ok');account.textContent='연결됨';setAccount(status.userId);
    try{
      const result=await send({type:'SUMMARY',fresh});
      if(run!==generation)return;
      data=result;account.textContent='조회 연결됨';
      if(data.last_synced_at)syncLine.textContent=`동기화 ${SRUI.formatSyncTime(data.last_synced_at)}`;
      render();
    }catch(error){
      if(run!==generation)return;
      account.textContent='조회 연결 실패';setDot('bad');
      if(error.message==='AUTH_REQUIRED')loginPrompt('로그인이 만료됐습니다. 다시 로그인해 주세요.');
      else content.innerHTML=`<p class="sr-status-message" role="alert">${SRUI.esc(SRUI.errorText(error.message))}</p>`;
    }
  }
  chrome.runtime.onMessage.addListener(message=>{if(message?.type==='AUTH_CHANGED'||message?.type==='WORKER_RESTARTED'||message?.type==='STATUS_CHANGED')load();});
  document.getElementById('refresh').addEventListener('click',()=>load(true));
  document.getElementById('themeToggle').addEventListener('click',()=>{
    const current=document.documentElement.dataset.srTheme==='dark'?'dark':'light';
    const next=current==='dark'?'light':'dark';
    renderTheme(next);
    try{chrome.storage?.sync?.set?.({theme:next});}catch{/* 저장 API가 없는 최소 mock에서도 토글은 동작한다 */}
  });
  document.getElementById('settings').addEventListener('click',()=>chrome.runtime.openOptionsPage());
  document.getElementById('openStudio').addEventListener('click',()=>{
    if(chrome.tabs?.create){chrome.tabs.create({url:STUDIO_URL});return;}
    send({type:'OPEN_STUDIO'}).catch(()=>{account.textContent='편집 화면을 열지 못했습니다';});
  });
  load();
})();
