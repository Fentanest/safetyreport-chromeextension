import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const context={};vm.runInNewContext(readFileSync('shared-ui.js','utf8'),context);
const ui=context.SRUI;

test('only verified numeric source IDs produce official detail links',()=>{
  assert.equal(ui.officialUrl('80000001'),'https://www.safetyreport.go.kr/#mypage/mysafereport/80000001');
  for(const invalid of ['javascript:alert(1)','80000001/evil','',null])assert.equal(ui.officialUrl(invalid),null);
});

test('private report rendering excludes content fields and escapes untrusted values',()=>{
  const html=ui.record({source_report_id:'javascript:alert(1)',report_number:'SPP-2026-123456',
    vehicle_number:'<img src=x onerror=alert(1)>',status:'accepted',disposition:'fine',
    amount_kind:'unknown',confirmed_amount_won:999999,report_title:'SECRET_TITLE',
    report_body:'SECRET_BODY',answer_body:'SECRET_ANSWER',attachment:'SECRET_ATTACHMENT'});
  assert.ok(html.includes('&lt;img'));
  assert.ok(!html.includes('<img'));
  assert.ok(!html.includes('href='));
  assert.ok(!html.includes('999,999원'));
  for(const secret of ['SECRET_TITLE','SECRET_BODY','SECRET_ANSWER','SECRET_ATTACHMENT'])assert.ok(!html.includes(secret));
});

test('8 statuses use easy Korean labels and matching tones (no 조사·확인 중 / 처리중)',()=>{
  const cases=[
    ['accepted','accept','수용'],['partial','partial','일부 수용'],['rejected','reject','불수용'],['completed_unknown','unknown','결과 미상'],
    ['processing','progress','처리 중'],['supplement','progress','보완 요청'],['transferred','progress','이송'],['withdrawn','unknown','취하'],
  ];
  for(const [status,tone,label] of cases){
    assert.equal(ui.tone(status),tone,status);
    assert.equal(ui.statusName(status),label,status);
    const html=ui.record({status,report_date:'2026-12-16',vehicle_number:'12가3456',violation_law:'도로교통법'});
    assert.ok(html.includes(`sr-badge--${tone}`),`${status}: ${html}`);
    assert.ok(html.includes(label),status);
  }
  const processing=ui.record({status:'processing',vehicle_number:'12가3456'});
  assert.ok(processing.includes('처리 중'));
  assert.ok(!processing.includes('조사·확인 중'));
  assert.ok(!processing.includes('처리중'));
});

test('six confirmed dispositions plus investigation show exact labels and tones',()=>{
  const cases=[
    [{disposition_kind:'fine',amount_kind:'fine',confirmed_amount_won:40000},'sr-badge--fine','과태료 40,000원'],
    [{disposition_kind:'penalty',amount_kind:'penalty',confirmed_amount_won:20000},'sr-badge--penalty','범칙금 20,000원'],
    [{disposition_kind:'warning'},'sr-badge--partial','경고·계도'],
    [{disposition_kind:'admin_order'},'sr-badge--order','시정·정비명령'],
    [{disposition_kind:'field_remedy'},'sr-badge--remedy','현장 조치'],
    [{disposition_kind:'no_punish',disposition_subkind:'no_punish_closed'},'sr-badge--reject','처분불가(종결)'],
    [{disposition_kind:'no_punish',disposition_subkind:'reject_official'},'sr-badge--reject','불수용·처분불가'],
    [{disposition_kind:'in_progress',disposition_subkind:'investigation'},'sr-badge--progress','조사·출석요구'],
  ];
  for(const [item,cls,label] of cases){
    const html=ui.record({status:'accepted',report_date:'2026-12-16',vehicle_number:'12가3456',violation_law:'도로교통법',...item});
    assert.ok(html.includes(cls),label);
    assert.ok(html.includes(label),label);
  }
  for(const kind of ['in_progress','withdrawn','disposition_unknown']){
    const html=ui.record({status:'processing',disposition_kind:kind,vehicle_number:'12가3456'});
    assert.ok(!html.includes('sr-badge--fine'),kind);
    assert.ok(!html.includes('sr-badge--penalty'),kind);
  }
  assert.ok(ui.record({status:'accepted',disposition:'fine',amount_kind:'fine',confirmed_amount_won:40000,vehicle_number:'12가3456'}).includes('과태료 40,000원'));
  assert.equal(ui.dispositionKindName('no_punish','no_punish_closed'),'처분불가(종결)');
  assert.equal(ui.dispositionKindName('admin_order'),'시정·정비명령');
  assert.equal(ui.dispositionKindName('investigation'),'조사·출석요구');
});

test('inferred law uses a dashed 추정 badge; estimates are never shown as confirmed amounts',()=>{
  const inferred=ui.record({status:'accepted',vehicle_number:'12가3456',inferred_law:'자동차관리법 제34조',law_source:'inferred',fine_estimate_won:50000,disposition_kind:'admin_order'});
  assert.ok(inferred.includes('sr-badge--inferred'));
  assert.ok(inferred.includes('추정'));
  assert.ok(!inferred.includes('50,000원'));
  const both=ui.record({status:'accepted',vehicle_number:'12가3456',violation_law:'도로교통법 제32조',inferred_law:'자동차관리법 제34조'});
  assert.ok(both.includes('도로교통법 제32조'));
  assert.ok(!both.includes('sr-badge--inferred'));
  assert.ok(!ui.record({status:'processing',vehicle_number:'12가3456'}).includes('sr-record-law'));
});

test('context-aware cards omit repeated address and exact plate, but keep partial plates',()=>{
  const item={status:'accepted',vehicle_number:'12가3456',report_date:'2026-12-16',completed_date:'2026-12-18',address:'서울특별시 종로구 예시로 1',agency_name_current:'종로구청',manager_name:'김담당',violation_law:'도로교통법'};
  const addr=ui.record(item,{contextKind:'address',queryNorm:'서울특별시 종로구 예시로 1'});
  assert.ok(!addr.includes('서울특별시 종로구 예시로 1'));
  assert.ok(addr.includes('12가3456'));
  const exact=ui.record(item,{contextKind:'vehicle',queryNorm:'12가3456'});
  assert.ok(exact.includes('sr-record-date'));
  assert.ok(exact.includes('26.12.16'));
  assert.ok(!exact.includes('sr-plate'));
  const partial=ui.record({...item,vehicle_number:'34나5902'},{contextKind:'vehicle',queryNorm:'5902'});
  assert.ok(partial.includes('sr-plate'));
  assert.ok(partial.includes('34나5902'));
  assert.ok(!partial.includes('sr-record-date'));
  const popup=ui.record(item,{contextKind:'popup'});
  assert.ok(popup.includes('sr-plate'));
  assert.ok(popup.includes('서울특별시 종로구 예시로 1'));
});

test('fineRateTone uses 60/50 thresholds and traffic-light classes',()=>{
  assert.equal(ui.fineRateTone(60),'high');
  assert.equal(ui.fineRateTone(72.4),'high');
  assert.equal(ui.fineRateTone(50),'mid');
  assert.equal(ui.fineRateTone(59.9),'mid');
  assert.equal(ui.fineRateTone(49.9),'low');
  assert.equal(ui.fineRateTone(0),'low');
  for(const bad of [null,undefined,NaN,'abc'])assert.equal(ui.fineRateTone(bad),'');
  assert.ok(ui.compactSummary({total:10,fine_rate:62.5,accept_rate:80}).includes('sr-rate--high'));
  assert.ok(ui.compactSummary({total:10,fine_rate:55,accept_rate:80}).includes('sr-rate--mid'));
  assert.ok(ui.compactSummary({total:10,fine_rate:40,accept_rate:80}).includes('sr-rate--low'));
});

test('duplicate banner renders only real counts in one slim warning line',()=>{
  assert.equal(ui.duplicateBanner(null,null),'');
  assert.equal(ui.duplicateBanner({in_progress:0,recent_7d_count:0},null),'');
  const html=ui.duplicateBanner({in_progress:2,recent_7d_count:3,latest_report_date:'2026-12-17'});
  assert.ok(html.includes('현재 처리 중 2건'));
  assert.ok(html.includes('최근 7일 내 신고 3건'));
  assert.ok(html.includes('2026.12.17'));
  assert.ok(html.includes('중복 주의'));
  assert.ok(ui.duplicateBanner(null,{in_progress:1}).includes('현재 처리 중 1건'));
});

test('compactSummary renders scope tabs, rates, 6-way bar, mini chips and foldable details',()=>{
  const s={total:16,accept_rate:87.5,fine_rate:62.5,
    active_counts:{total:2,in_progress:2,processing:1,supplement:1,transferred:0,withdrawn:0},
    status:{accepted:14,partial:1,rejected:1,completed_unknown:0},
    disposition_6:{fine:10,penalty:0,warning:2,admin_order:3,field_remedy:1,no_punish:0,no_punish_closed:0,investigation:0,unknown:0},
    fine_amount:{fine_count:10,confirmed_count:9,confirmed_sum_won:400000,unconfirmed_count:1,other_count:0}};
  const html=ui.compactSummary(s,{scope:'active',interactive:true});
  for(const attr of ['data-action="scope"','data-scope="all"','data-scope="active"','data-scope="completed"','aria-pressed="true"'])assert.ok(html.includes(attr),attr);
  for(const text of ['전체 18','처리 중 2','완료 16','과태료율','62.5%','수용률','87.5%'])assert.ok(html.includes(text),text);
  assert.ok(html.includes('sr-rate--high'));
  assert.ok(html.includes('sr-compact-bar'));
  assert.ok(!html.includes('sr-bar-seg--penalty'));
  for(const chip of ['과 10','시정 3','현장 1','경 2','400,000원'])assert.ok(html.includes(chip),chip);
  assert.ok(html.includes('<details class="sr-summary-details"'));
  assert.ok(html.includes('보완 요청 1'));
  assert.ok(ui.compactSummary({...s,fine_rate:null}).includes('62.5%'));
});

test('shortUuid and formatSyncTime cover relative and absolute times',()=>{
  assert.equal(ui.shortUuid('a1b2c3d4e5f6a7b89f0e'),'a1b2c3d4…9f0e');
  assert.equal(ui.shortUuid('abc'),'abc');
  const now=Date.parse('2026-12-18T12:10:00Z');
  assert.equal(ui.formatSyncTime('2026-12-18T12:09:30Z',now),'방금 전');
  assert.equal(ui.formatSyncTime('2026-12-18T12:05:00Z',now),'5분 전');
  assert.equal(ui.formatSyncTime('2026-12-18T10:00:00Z',now),'2시간 전');
  assert.equal(ui.formatSyncTime('',now),'');
  const old='2026-12-16T10:00:00Z',d=new Date(Date.parse(old)),p2=n=>String(n).padStart(2,'0');
  assert.equal(ui.formatSyncTime(old,now),`${p2(d.getMonth()+1)}.${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`);
});

test('sun, moon and gear icons are distinct; gear is a closed cog, not an 8-spoke sun',()=>{
  const sun=ui.icon('sun'), moon=ui.icon('moon'), gear=ui.icon('gear');
  for(const svg of [sun,moon,gear])assert.ok(svg.startsWith('<svg')&&svg.endsWith('</svg>'),svg);
  assert.equal(new Set([sun,moon,gear]).size,3);
  assert.ok(sun.includes('<circle cx="12" cy="12" r="4"'),sun);       // 중앙 원 + 8갈래 광선
  assert.ok(moon.includes('a6 6 0 0 0 9 9'),moon);                    // 초승달
  assert.ok(gear.includes('<circle cx="12" cy="12" r="3"'),gear);     // 닫힌 톱니바퀴의 중앙 원
  assert.ok(gear.includes('2z"/>'),gear);                             // 연속 외곽 경로(닫힘)
  assert.ok(!gear.includes('M12 3v2.6'),gear);                        // 예전 8갈래 해 경로 아님
});

test('new helpers escape untrusted strings and never expose private content',()=>{
  const evil='<img src=x onerror=alert(1)>';
  const html=ui.record({status:'processing',vehicle_number:evil,inferred_law:evil,agency_name_current:evil,manager_name:evil,address:evil,report_title:'SECRET_TITLE',report_body:'SECRET_BODY',answer_body:'SECRET_ANSWER'});
  assert.ok(html.includes('&lt;img'));
  assert.ok(!html.includes('<img'));
  for(const secret of ['SECRET_TITLE','SECRET_BODY','SECRET_ANSWER'])assert.ok(!html.includes(secret));
  const banner=ui.duplicateBanner({in_progress:1,recent_7d_count:1,latest_report_date:evil});
  assert.ok(!banner.includes('<img'));
  assert.ok(ui.errorText('STALE_SESSION').includes('계정 상태가 바뀌었습니다'));
  assert.ok(!ui.errorText('STALE_SESSION').includes('모드'));
  assert.ok(ui.errorText('CLOUD_SHORT_VEHICLE_UNSUPPORTED').includes('차량번호 길이가 서버 기준과 맞지 않습니다'));
});

test('★ 감시 stays out of the top badge row and rides the bottom meta line',()=>{
  const html=ui.record({status:'accepted',disposition:'fine',amount_kind:'fine',confirmed_amount_won:40000,
    vehicle_number:'34나5678',violation_law:'도로교통법 제32조',report_date:'2026-12-16',is_watched:true});
  const badgeStart=html.indexOf('class="sr-record-badges"'), badgeEnd=html.indexOf('</div>',badgeStart);
  assert.ok(badgeStart>=0&&badgeEnd>badgeStart,html);
  assert.ok(!html.slice(badgeStart,badgeEnd).includes('sr-record-watch'),html.slice(badgeStart,badgeEnd));
  assert.ok(html.includes('class="sr-record-meta sr-record-meta-inline"'),html);
  assert.ok(html.includes('sr-record-watch'),html);
  assert.ok(html.indexOf('sr-record-watch')>badgeEnd,html);
});
