'use strict';
// Pure rendering helpers shared by the popup and the two ShadowRoot panels. API fields are allowlisted here.
globalThis.SRUI = (() => {
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const count = value => Number.isFinite(Number(value)) ? Number(value).toLocaleString('ko-KR') : '0';
  const money = value => Number.isFinite(Number(value)) ? `${Number(value).toLocaleString('ko-KR')}원` : '';
  // server rule (contracts/my-reports types.ts SOURCE_REPORT_ID); the server's official_url is re-checked before use
  const officialUrl = id => /^[0-9A-Za-z_-]{1,40}$/.test(String(id ?? ''))
    ? `https://www.safetyreport.go.kr/#mypage/mysafereport/${encodeURIComponent(id)}` : null;
  const OFFICIAL = /^https:\/\/www\.safetyreport\.go\.kr\/#mypage\/mysafereport\/[0-9A-Za-z_-]{1,40}$/;
  const linkOf = item => (typeof item.official_url === 'string' && OFFICIAL.test(item.official_url) ? item.official_url : null);
  const rate = value => (value === null || value === undefined || !Number.isFinite(Number(value)) ? '—' : `${Number(value)}%`);
  const isCount = value => Number.isInteger(value) && value >= 0;
  // Use the full manager aggregate, never the loaded report/manager page length or confirmed amount count.
  const managerRate = (n, total) => isCount(n) && isCount(total) && total > 0
    ? `${(Math.round(n * 1000 / total) / 10).toFixed(1)}% (${count(n)}/${count(total)}건)` : '—';
  const managerRates = (accepted, fine, total) => `<div class="sr-officer-results sr-officer-rates"><span class="sr-numeric">수용률 ${managerRate(accepted, total)}</span><span class="sr-numeric">과태료처분율 ${managerRate(fine, total)}</span></div>`;

  // 8종 상태: 미종결(processing/supplement/transferred)·취하까지 포함. 웹과 같은 '처리 중' 문구를 쓴다.
  const STATUS_MAP = {
    accepted: { tone: 'accept', name: '수용' },
    partial: { tone: 'partial', name: '일부 수용' },
    rejected: { tone: 'reject', name: '불수용' },
    completed_unknown: { tone: 'unknown', name: '결과 미상' },
    processing: { tone: 'progress', name: '처리 중' },
    supplement: { tone: 'progress', name: '보완 요청' },
    transferred: { tone: 'progress', name: '이송' },
    withdrawn: { tone: 'unknown', name: '취하' },
  };
  const tone = status => STATUS_MAP[status]?.tone || 'unknown';
  const statusName = status => STATUS_MAP[status]?.name || '결과 미상';

  // 6종 처분 + 보조(조사·출석요구). 진행 중·취하·미확인은 상태 배지와 중복되므로 카드에서 생략한다.
  const DISPOSITION_KIND = {
    fine: { label: '과태료', tone: 'fine' },
    penalty: { label: '범칙금', tone: 'penalty' },
    warning: { label: '경고·계도', tone: 'partial' },
    admin_order: { label: '시정·정비명령', tone: 'order' },
    field_remedy: { label: '현장 조치', tone: 'remedy' },
    no_punish: { label: '불수용·처분불가', tone: 'reject' },
    investigation: { label: '조사·출석요구', tone: 'progress' },
  };
  const OMIT_DISPOSITION = new Set(['in_progress', 'withdrawn', 'disposition_unknown']);
  function dispositionKindInfo(item) {
    const kind = typeof item === 'string' ? item : item?.disposition_kind;
    const subkind = typeof item === 'string' ? '' : item?.disposition_subkind;
    if (!kind) return null;
    if (kind === 'no_punish') {
      return { label: subkind === 'no_punish_closed' ? '처분불가(종결)' : '불수용·처분불가', tone: 'reject' };
    }
    if (kind === 'investigation' || subkind === 'investigation') return DISPOSITION_KIND.investigation;
    if (OMIT_DISPOSITION.has(kind)) return null;
    return DISPOSITION_KIND[kind] || null;
  }
  function dispositionKindName(kind, subkind) {
    return dispositionKindInfo({ disposition_kind: kind, disposition_subkind: subkind })?.label || '';
  }
  function dispositionBadge(item) {
    let info = dispositionKindInfo(item);
    const kind = item.disposition_kind;
    // 구버전 서버에는 disposition_kind가 없다: 기존 disposition으로 과태료·범칙금·경고만 표시한다.
    if (!info && !kind && item.disposition && !['none', 'unknown'].includes(item.disposition)) {
      info = { fine: DISPOSITION_KIND.fine, penalty: DISPOSITION_KIND.penalty, warning: DISPOSITION_KIND.warning }[item.disposition] || null;
    }
    if (!info) return '';
    const base = kind || item.disposition;
    const confirmed = item.confirmed_amount_won !== null && item.confirmed_amount_won !== undefined && Number.isFinite(Number(item.confirmed_amount_won));
    // 추정 금액(fine_estimate_won)은 확정 금액으로 절대 병기하지 않는다.
    const showAmount = confirmed && ((base === 'fine' && item.amount_kind === 'fine') || (base === 'penalty' && item.amount_kind === 'penalty'));
    return `<span class="sr-badge sr-badge--${info.tone}">${esc(info.label)}${showAmount ? ` ${money(item.confirmed_amount_won)}` : ''}</span>`;
  }

  // 과태료율 3구간 신호등: ≥60 초록, ≥50 주황, <50 빨강. 값이 없으면 색 class 없음.
  function fineRateTone(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return '';
    const n = Number(value);
    return n >= 60 ? 'high' : n >= 50 ? 'mid' : 'low';
  }
  const num = (value, fallback) => {
    const a = value === null || value === undefined ? NaN : Number(value);
    if (Number.isFinite(a)) return a;
    const b = fallback === null || fallback === undefined ? NaN : Number(fallback);
    return Number.isFinite(b) ? b : 0;
  };
  const shortDate = value => {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''));
    return m ? `${m[1].slice(2)}.${m[2]}.${m[3]}` : '';
  };

  // 5분류(observation-v5, 2026-10-11): traffic·parking·safety·living·other. 코드표: map contracts/report-categories.json.
  // 서버가 아직 보내지 않는 분류(구버전)이거나 모르는 값이면 칩을 만들지 않거나 원문 그대로 보여준다(가짜 분류를 만들지 않는다).
  const CATEGORY_LABEL = { traffic: '교통위반', parking: '주정차위반', safety: '안전신고', living: '생활불편', other: '기타' };
  const categoryName = value => (typeof value === 'string' && value ? (CATEGORY_LABEL[value] || value) : null);

  // 아이콘: 장식용 inline SVG만 사용(외부 폰트·CDN 금지). stroke는 .sr-ui svg 기본값(currentColor)을 그대로 쓴다.
  const ICONS = {
    car: '<path d="M3 13.2l1.5-4.6A2 2 0 0 1 6.4 7.2h11.2a2 2 0 0 1 1.9 1.4l1.5 4.6"/><rect x="3" y="13.2" width="18" height="5.1" rx="1.6"/><circle cx="7.4" cy="18.5" r="1.6"/><circle cx="16.6" cy="18.5" r="1.6"/>',
    pin: '<path d="M12 21s7-6.3 7-11.6A7 7 0 0 0 5 9.4C5 14.7 12 21 12 21z"/><circle cx="12" cy="9.4" r="2.3"/>',
    building: '<path d="M5 21V4.8c0-.44.36-.8.8-.8h6.4c.44 0 .8.36.8.8V21"/><path d="M13 10.6h5.2c.44 0 .8.36.8.8V21"/><path d="M3 21h18"/><path d="M7.6 7.5h1M7.6 11h1M7.6 14.5h1"/>',
    calendar: '<rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 9.5h17"/><path d="M8 3v3M16 3v3"/>',
    calendarCheck: '<rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 9.5h17"/><path d="M8 3v3M16 3v3"/><path d="M8.3 14l2 2 4.2-4.2"/>',
    refresh: '<path d="M20 11A8 8 0 0 0 6.3 6.3L4 8.6"/><path d="M4 4v4.6h4.6"/><path d="M4 13a8 8 0 0 0 13.7 4.7L20 15.4"/><path d="M20 20v-4.6h-4.6"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>',
    moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
    gear: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
    check: '<path d="M20 6L9 17l-5-5"/>',
    pulse: '<path d="M3 12h4l2 7 4-14 2 7h6"/>',
    logout: '<path d="M15 3.5h3.5a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H15"/><path d="M10 16.5L4.8 12 10 7.5"/><path d="M4.8 12h12.7"/>',
    user: '<circle cx="12" cy="8.3" r="3.3"/><path d="M5 20c0-3.6 3.1-6.2 7-6.2s7 2.6 7 6.2"/>',
    info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 10.6v5.9"/><circle cx="12" cy="7.3" r="1" fill="currentColor" stroke="none"/>',
    chevronUp: '<path d="M5.5 15.5L12 9l6.5 6.5"/>',
    chevronDown: '<path d="M5.5 8.5L12 15l6.5-6.5"/>',
    alertTriangle: '<path d="M12 3.3 2.8 19a1.4 1.4 0 0 0 1.2 2.1h16a1.4 1.4 0 0 0 1.2-2.1L12 3.3z"/><path d="M12 9v4.6"/><circle cx="12" cy="17" r=".9" fill="currentColor" stroke="none"/>',
    externalLink: '<path d="M13 5h6v6"/><path d="M19 5l-8 8"/><path d="M18 13.5V18a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 18V7.5A1.5 1.5 0 0 1 6 6h4.5"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5.3l3.4 2"/>',
  };
  const icon = (name, cls = '') => ICONS[name] ? `<svg class="sr-icon${cls ? ' ' + cls : ''}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${ICONS[name]}</svg>` : '';
  // 차량 query는 번호판 뱃지로, 주소 query는 핀 아이콘 + 말줄임(title로 전체 주소 확인)으로 보여준다.
  const queryBadge = (kind, query) => kind === 'vehicle'
    ? `<span class="sr-query-plate sr-numeric">${esc(query)}</span>`
    : `<span class="sr-query-address" title="${esc(query)}">${icon('pin', 'sr-icon-sm')}<span class="sr-query-address-text">${esc(query)}</span></span>`;

  // 상태/처분 분포를 얇은 막대 + 점·건수 범례로 보여준다. 합계가 0이면 막대 없이 범례만(없는 값을 0으로 꾸미지 않는다).
  function distribution(segments) {
    const total = segments.reduce((sum, s) => sum + s.n, 0);
    const bar = total ? `<div class="sr-bar">${segments.filter(s => s.n > 0).map(s =>
      `<span class="sr-bar-seg sr-bar-seg--${s.tone}" style="width:${(s.n / total * 100).toFixed(3)}%"></span>`).join('')}</div>` : '';
    const legend = `<div class="sr-legend">${segments.map(s =>
      `<span class="sr-legend-item"><i class="sr-status-dot sr-status-dot--${s.tone}"></i>${esc(s.label)}<b class="sr-numeric">${count(s.n)}건</b></span>`).join('')}</div>`;
    return bar + legend;
  }
  // s = my-reports-v1 Summary (contracts/my-reports README §5). 기존 문자열은 그대로 유지한다.
  function summary(s) {
    s = s || {};
    const total = Number(s.total) || 0, st = s.status || {}, d = s.disposition || {}, f = s.fine_amount || {};
    const statusRows = [['accepted', '수용', 'accept'], ['partial', '일부 수용', 'partial'], ['rejected', '불수용', 'reject']];
    if (Number(st.completed_unknown)) statusRows.push(['completed_unknown', '결과 미상', 'unknown']);
    const statusSegments = statusRows.map(([key, label, t]) => ({ tone: t, label, n: Number(st[key]) || 0 }));
    const dispositionRows = [['fine', '과태료', 'fine'], ['warning', '경고', 'partial'], ['penalty', '범칙금', 'penalty'], ['none', '처분 없음', 'unknown'], ['unknown', '처분 미확인', 'unknown']];
    const dispositionSegments = dispositionRows.map(([key, label, t]) => ({ tone: t, label, n: Number(d[key]) || 0 }));
    const sum = f.confirmed_sum_won === null || f.confirmed_sum_won === undefined ? '확인된 금액 없음' : money(f.confirmed_sum_won);
    return `<section class="sr-section sr-tile"><div class="sr-section-heading"><span class="sr-section-title">처리 결과</span><span class="sr-section-description">완료 신고 ${count(total)}건 · 수용률 ${rate(s.accept_rate)}</span></div>${distribution(statusSegments)}</section>
      <section class="sr-section sr-tile"><div class="sr-section-heading"><span class="sr-section-title">처분</span></div>${distribution(dispositionSegments)}<div class="sr-amount-line"><span>확정 과태료 합계</span><strong class="sr-numeric">${sum}</strong></div><p class="sr-note">확정 금액 ${count(f.confirmed_count)}건 기준${Number(f.unconfirmed_count) ? ` · 금액 미확인 ${count(f.unconfirmed_count)}건` : ''}</p></section>`;
  }

  // 단일 상단 요약 스트립: 필터 탭 + 과태료율 신호등 + 6종 처분 막대·칩 + 접이식 상세.
  function compactSummary(s, opts = {}) {
    s = s || {};
    const completed = Number(s.total) || 0;
    const active = s.active_counts || {};
    const inProgress = num(active.in_progress), withdrawn = num(active.withdrawn);
    const allTotal = completed + num(active.total);
    const scope = opts.scope === 'active' || opts.scope === 'completed' ? opts.scope : 'all';
    const inert = opts.interactive === false ? ' aria-disabled="true"' : '';

    let fine = Number(s.fine_rate);
    if (s.fine_rate === null || s.fine_rate === undefined || !Number.isFinite(fine)) {
      const fineCount = num(s.disposition_6?.fine, s.disposition?.fine);
      fine = completed > 0 ? Math.round(fineCount * 1000 / completed) / 10 : null;
    }
    let accept = Number(s.accept_rate);
    if (s.accept_rate === null || s.accept_rate === undefined || !Number.isFinite(accept)) {
      accept = completed > 0 ? Math.round(num(s.status?.accepted) * 1000 / completed) / 10 : null;
    }
    const fineTone = fineRateTone(fine);
    const rateText = `<span class="sr-summary-rates"><span>과태료율 <b class="sr-numeric${fineTone ? ` sr-rate--${fineTone}` : ''}">${rate(fine)}</b></span><span>수용률 <b class="sr-numeric">${rate(accept)}</b></span></span>`;
    const tabs = `<div class="sr-scope-tabs">${[['all', '전체', allTotal], ['active', '처리 중', inProgress], ['completed', '완료', completed]].map(([key, label, n]) =>
      `<button type="button" class="sr-scope-tab${scope === key ? ' sr-scope-tab--active' : ''}" data-action="scope" data-scope="${key}" aria-pressed="${scope === key}"${inert}>${label} ${count(n)}</button>`).join('')}${rateText}</div>`;

    const d6 = s.disposition_6 || {}, old = s.disposition || {};
    const segments = [
      { short: '과', label: '과태료', tone: 'fine', n: num(d6.fine, old.fine) },
      { short: '범', label: '범칙금', tone: 'penalty', n: num(d6.penalty, old.penalty) },
      { short: '경', label: '경고·계도', tone: 'partial', n: num(d6.warning, old.warning) },
      { short: '시정', label: '시정·정비명령', tone: 'order', n: num(d6.admin_order) },
      { short: '현장', label: '현장 조치', tone: 'remedy', n: num(d6.field_remedy) },
      { short: '불', label: '불수용·처분불가', tone: 'reject', n: num(d6.no_punish, old.none) },
      { short: '조사', label: '조사·출석요구', tone: 'progress', n: num(d6.investigation) },
      { short: '미확인', label: '처분 미확인', tone: 'unknown', n: num(d6.unknown, old.unknown) },
    ];
    const barTotal = segments.reduce((sum, x) => sum + x.n, 0);
    const bar = barTotal > 0 ? `<div class="sr-compact-bar">${segments.filter(x => x.n > 0).map(x =>
      `<span class="sr-bar-seg sr-bar-seg--${x.tone}" style="width:${(x.n / barTotal * 100).toFixed(3)}%" title="${esc(x.label)} ${count(x.n)}건"></span>`).join('')}</div>` : '';
    const chips = segments.filter(x => x.n > 0).map(x =>
      `<span class="sr-mini-chip sr-mini-chip--${x.tone}"><i></i>${esc(x.short)} ${count(x.n)}</span>`).join('');

    const f = s.fine_amount || {};
    const sum = f.confirmed_sum_won === null || f.confirmed_sum_won === undefined ? '확인된 금액 없음' : money(f.confirmed_sum_won);
    const amount = `<span class="sr-summary-amount">확정 과태료 합계 <b class="sr-numeric">${sum}</b></span>`;

    const st = s.status || {};
    const details = `<details class="sr-summary-details"><summary>처리 결과·처분 자세히 보기</summary><div>수용 ${count(num(st.accepted))} · 일부 수용 ${count(num(st.partial))} · 불수용 ${count(num(st.rejected))} · 결과 미상 ${count(num(st.completed_unknown))}</div><div>처리 중 ${count(num(active.processing))} · 보완 요청 ${count(num(active.supplement))} · 이송 ${count(num(active.transferred))} · 취하 ${count(withdrawn)}</div><div>확정 과태료 ${sum} · 확정 ${count(num(f.confirmed_count))}건${num(f.unconfirmed_count) > 0 ? ` · 금액 미확인 ${count(num(f.unconfirmed_count))}건` : ''}</div></details>`;
    return `<section class="sr-compact-summary" aria-label="신고 요약">${tabs}${bar}<div class="sr-mini-chips">${chips}${amount}</div>${details}</section>`;
  }

  // 차량 중복 주의 슬림 배너: 실제 수치가 있을 때만 한 줄로 표시한다.
  function duplicateBanner(plateStats, activeCounts) {
    const inProgressPlate = num(plateStats?.in_progress);
    const recent7 = num(plateStats?.recent_7d_count);
    const inProgressFallback = num(activeCounts?.in_progress);
    const inProgress = inProgressPlate || inProgressFallback;
    if (!plateStats && !inProgress) return '';
    if (!inProgress && !recent7) return '';
    const parts = [];
    if (inProgress) parts.push(`현재 처리 중 ${count(inProgress)}건`);
    if (recent7) parts.push(`최근 7일 내 신고 ${count(recent7)}건`);
    const latest = plateStats?.latest_report_date;
    if (recent7 && latest) parts.push(`최근 ${String(latest).replace(/-/g, '.')}`);
    parts.push('중복 주의');
    return `<div class="sr-dup-banner" role="status">${icon('alertTriangle', 'sr-icon-sm')}<span>${esc(parts.join(' · '))}</span></div>`;
  }

  // page = my-reports-v1 ManagerPage (items accumulated by the caller across "더 보기")
  function managers(page, open = false) {
    const people = Array.isArray(page?.items) ? page.items : [];
    if (!people.length) return '';
    const more = page.next_cursor ? '<button class="sr-button sr-more" data-action="more-managers">담당자 더 보기</button>' : '';
    const unassigned = Number(page.unassigned_count) ? `<p class="sr-note">담당자 정보 없는 신고 ${count(page.unassigned_count)}건</p>` : '';
    return `<section class="sr-section sr-officer-section"><details ${open ? 'open' : ''}><summary class="sr-officer-summary">담당자별 ${count(page.total_managers ?? people.length)}명 <span>수용률·과태료 보기</span></summary><p class="sr-note">고유 완료 신고 기준 · 결과 미상 포함</p>${people.map(p => {
      const st = p.status || {}, f = p.fine_amount || {}, d6 = p.disposition_6 || {};
      // 완료 분모(p.total)는 절대 바꾸지 않는다. 아래 칩과 처리 중 건수는 보조 표기일 뿐이다.
      const aux = [['admin_order', '시정', 'order'], ['field_remedy', '현장', 'remedy'], ['investigation', '조사', 'progress'], ['no_punish', '불', 'reject']]
        .filter(([key]) => num(d6[key]) > 0)
        .map(([key, label, t]) => `<span class="sr-badge sr-manager-chip sr-badge--${t}">${label} ${count(num(d6[key]))}</span>`);
      const active = num(p.active_count);
      if (active > 0) aux.push(`<span class="sr-manager-active">처리 중 ${count(active)}건</span>`);
      return `<div class="sr-officer"><div class="sr-officer-top"><span class="sr-officer-name">${esc(p.manager_name || '이름 없음')}</span><b>${count(p.total)}건</b></div><div class="sr-officer-agency">${esc(p.agency_name_current || p.agency_name_original || '')}</div>${managerRates(st.accepted, p.disposition?.fine, p.total)}<div class="sr-officer-results"><span>일부 수용 ${isCount(st.partial) ? `${count(st.partial)}건` : '—'}</span><span>확정 과태료 ${f.confirmed_sum_won === null || f.confirmed_sum_won === undefined ? '금액 없음' : money(f.confirmed_sum_won)}</span>${aux.join('')}</div></div>`;
    }).join('')}${more}${unassigned}</details></section>`;
  }

  // item = my-reports-v1 ReportRow, ctx = { contextKind: 'vehicle'|'address'|'popup', queryNorm }
  function record(item, ctx = {}) {
    const contextKind = ctx.contextKind === 'vehicle' || ctx.contextKind === 'address' ? ctx.contextKind : 'popup';
    const queryNorm = String(ctx.queryNorm || '').replace(/\s/gu, '');
    const plate = String(item.vehicle_number || '');
    const plateNorm = plate.replace(/\s/gu, '');
    const omitPlate = contextKind === 'vehicle' && !!plateNorm && !!queryNorm && plateNorm === queryNorm;
    const url = linkOf(item);
    const label = item.report_number || '신고번호 미확인';

    const categoryLabel = categoryName(item.category);
    const categoryChip = categoryLabel ? `<span class="sr-badge sr-badge--category">${esc(categoryLabel)}</span>` : '';
    const st = STATUS_MAP[item.status] || null;
    const statusTone = st ? st.tone : 'unknown';
    const statusText = item.status_label || (st ? st.name : '결과 미상');
    const statusBadge = `<span class="sr-badge sr-badge--${statusTone}${item.status === 'supplement' ? ' sr-badge--supplement' : ''}">${esc(statusText)}</span>`;
    const watch = item.is_watched === true ? '<span class="sr-record-watch" title="감시 중">★ 감시</span>' : '';
    // 감시 표시는 상단 배지 줄을 넘기지 않도록 카드 하단 메타 줄로 옮긴다.
    const rating = Number.isInteger(item.rating) && item.rating >= 1 && item.rating <= 5
      ? `<span class="sr-rating"><span aria-hidden="true">${'★'.repeat(item.rating)}${'☆'.repeat(5 - item.rating)}</span><span class="sr-sr-only">별점 ${item.rating}/5</span></span>` : '';

    // 2줄(법규): 확정과 추정을 절대 섞지 않는다. 둘 다 없으면 줄 자체를 생략한다.
    const confirmedLaw = String(item.violation_law || '').trim();
    const inferredLaw = String(item.inferred_law || '').trim();
    let lawLine = '';
    if (confirmedLaw) lawLine = `<div class="sr-record-law"><span>${esc(confirmedLaw)}</span>${rating}</div>`;
    else if (inferredLaw) lawLine = `<div class="sr-record-law"><span>${esc(inferredLaw)} <span class="sr-badge sr-badge--inferred sr-record-inferred">추정</span></span>${rating}</div>`;

    const key = omitPlate
      ? `<span class="sr-record-key sr-record-date">${esc(shortDate(item.report_date) || item.report_number || '신고번호 미확인')}</span>`
      : `<span class="sr-record-key sr-plate">${esc(plate || '차량번호 없음')}</span>`;

    const metaParts = [];
    const agency = item.agency_name_current || item.agency_name_original;
    if (agency) metaParts.push(esc(agency));
    if (item.manager_name) metaParts.push(esc(item.manager_name));
    const reported = shortDate(item.report_date), answered = shortDate(item.completed_date);
    if (reported && answered) metaParts.push(omitPlate ? esc(answered) : `${esc(reported)} → ${esc(answered)}`);
    else if (reported && !omitPlate) metaParts.push(esc(reported));
    else if (answered) metaParts.push(omitPlate ? esc(answered) : `답변 ${esc(answered)}`);
    // 주소 박스에서는 헤더에 이미 주소가 있으므로 카드에서 반복하지 않는다.
    if (contextKind !== 'address' && item.address) metaParts.push(esc(item.address));
    if (watch) metaParts.push(watch);

    const past = item.agency_name_original && item.agency_name_current && item.agency_name_original !== item.agency_name_current
      ? `<p class="sr-record-past">당시 ${esc(item.agency_name_original)}</p>` : '';
    const badges = categoryChip + statusBadge + dispositionBadge(item) + (lawLine ? '' : rating);
    const inner = `<div class="sr-record-line1">${key}<div class="sr-record-badges">${badges}</div></div>${lawLine}${metaParts.length ? `<div class="sr-record-meta sr-record-meta-inline">${metaParts.join('<span class="sr-meta-sep"> · </span>')}</div>` : ''}${past}`;
    return `<article class="sr-record sr-record--${statusTone}">${url ? `<a class="sr-record-main" href="${url}" target="_blank" rel="noopener noreferrer" aria-label="${esc(label)} 안전신문고 원문">${inner}</a>` : `<div class="sr-record-main">${inner}</div>`}</article>`;
  }
  // page = my-reports-v1 ReportPage (items accumulated by the caller)
  const records = (page, ctx = {}) => {
    const isActive = ctx.scope === 'active';
    const heading = isActive ? '처리 중 신고' : ctx.scope === 'all' ? '신고 내역' : '완료 신고';
    const empty = isActive ? '처리 중인 신고가 없습니다.' : '조회된 신고가 없습니다.';
    return `<div class="sr-list-heading"><span>${heading}</span><span>${count(page?.total)}건</span></div><div class="sr-record-list">${page?.items?.length ? page.items.map(item => record(item, ctx)).join('') : `<p class="sr-section sr-note">${empty}</p>`}</div>`;
  };

  const shortUuid = uuid => {
    const s = String(uuid ?? '');
    return s.length > 12 ? `${s.slice(0, 8)}…${s.slice(-4)}` : s;
  };
  const formatSyncTime = (iso, nowMs) => {
    const t = Date.parse(String(iso || ''));
    if (!Number.isFinite(t)) return '';
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const minutes = Math.floor(Math.max(0, now - t) / 60000);
    if (minutes < 1) return '방금 전';
    if (minutes < 60) return `${minutes}분 전`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}시간 전`;
    const d = new Date(t), p2 = n => String(n).padStart(2, '0');
    return `${p2(d.getMonth() + 1)}.${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
  };

  const errorText = code => ({
    AUTH_REQUIRED:'확장 아이콘에서 카카오 로그인 후 조회해 주세요.',
    ACCESS_DENIED:'이 계정의 공유 동의 또는 접근 상태를 확인해 주세요.',
    NOT_CONFIGURED:'배포용 클라우드 공개 설정이 필요합니다.',
    CLOUD_SHORT_VEHICLE_UNSUPPORTED:'차량번호 길이가 서버 기준과 맞지 않습니다. 조금 더 길게 입력해 주세요.',
    RATE_LIMITED:'요청이 많습니다. 잠시 후 다시 시도해 주세요.',
    UNAVAILABLE:'서버가 잠시 응답하지 않습니다. 잠시 후 다시 시도해 주세요.',
    STALE_SESSION:'계정 상태가 바뀌었습니다. 다시 조회해 주세요.',
  })[code] || '요청에 실패했습니다. 다시 시도해 주세요.';

  return { esc, count, money, officialUrl, icon, queryBadge, summary, managers, record, records, errorText,
    tone, statusName, dispositionKindInfo, dispositionKindName, fineRateTone, compactSummary, duplicateBanner,
    shortUuid, formatSyncTime, ICONS };
})();
