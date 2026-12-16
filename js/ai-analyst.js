// ===== AI 성과 분석 (Gemini) =====
// 자연어 질문 → Gemini 가 query_data 호출을 요청 → 브라우저가 실제 데이터를 집계해 돌려줌 → Gemini 가 문장으로 정리.
// 숫자는 전부 이 파일(코드)이 계산한다. 모델은 "어떤 조건으로 조회할지"만 정하고, 직접 계산하거나 추측하지 않게 한다.
//
// 데이터는 커스텀 보고서(report.js)가 이미 만들어 둔 롱포맷 행(_crBuildRows)과 지표 정의(CR_METRIC_DEFS)를
// 그대로 재사용한다 → 숫자 기준이 보고서 탭과 항상 같다. 지표/축을 더하면 여기도 자동으로 따라온다.
//
// Google 로 나가는 것: 질문 + 조회된 집계 결과(최대 AI_MAX_ROWS 행). 원본 행은 브라우저 밖으로 나가지 않는다.
// API 키: 이 브라우저의 localStorage 에만 저장한다. 코드/저장소에 키를 넣지 말 것 (저장소가 공개라 그대로 노출된다).

const AI_KEY_LS = 'adtool_gemini_key';
const AI_MODEL_LS = 'adtool_gemini_model';
// 모델 이름은 자주 바뀌므로 화면에서 고칠 수 있게 두고, "모델 목록 불러오기"로 실제 사용 가능한 이름을 확인한다
const AI_DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const AI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta';
const AI_MAX_STEPS = 5;        // 한 질문에서 조회를 최대 몇 번까지 허용할지
const AI_MAX_ROWS = 30;        // 조회 결과에서 모델에 돌려주는 최대 행 수
const AI_HISTORY_TURNS = 3;    // 후속 질문을 위해 기억하는 이전 질문/답변 수

const AI_EXAMPLES = [
  '이번 달 키워드 매체별 광고비·DB수·DB단가 알려줘',
  '파워컨텐츠에서 이번 달 DB단가 낮은 광고그룹 TOP 5 (DB 5건 이상)',
  '네이버 키워드 중 "실손" 들어간 키워드 DB수 순위',
  '카카오페이 영역별 CTR 비교해줘',
  '지난달 대비 이번 달 보종별 DB수 변화는?',
];

let _aiInited = false;
let _aiBusy = false;
let _aiMemKey = '';            // localStorage 가 막힌 환경에서는 새로고침 전까지만 메모리에 보관
let _aiSchemaUpper = false;    // 함수 스키마 type 을 대문자로 보내야 하는 경우에만 켜진다 (아래 _aiCall 참고)
const _aiHistory = [];         // [{q, a}]

// ---------- 저장소 ----------
function _aiLsGet(k){ try{ return localStorage.getItem(k) || ''; }catch(e){ return ''; } }
function _aiLsSet(k, v){
  try{ if(v) localStorage.setItem(k, v); else localStorage.removeItem(k); return true; }
  catch(e){ return false; }
}
function _aiKey(){ return _aiMemKey || _aiLsGet(AI_KEY_LS); }
function _aiModel(){ return _aiLsGet(AI_MODEL_LS) || AI_DEFAULT_MODEL; }

// ---------- 조회 엔진 ----------
const _aiNorm = v => String(v ?? '').replace(/\s+/g, '').toLowerCase();
// 일자 축은 카테고리마다 "2026.09.01." 형태라 모델이 다루기 쉬운 ISO(2026-09-01)로 맞춘다
function _aiAxisVal(row, axis){ return axis === '일자' ? _normDS(row.일자) : row[axis]; }

async function _aiRunQuery(args){
  const cat = args.category;
  const cfg = CUSTOM_REPORT_CONFIG[cat];
  if(!cfg) return {error: `category 는 ${Object.keys(CUSTOM_REPORT_CONFIG).join(', ')} 중 하나여야 합니다`};

  const groupBy = Array.isArray(args.group_by) ? args.group_by : [];
  const badAxis = groupBy.find(a => !cfg.axes.includes(a));
  if(badAxis) return {error: `${cat} 에는 '${badAxis}' 기준이 없습니다. 사용 가능: ${cfg.axes.join(', ')}`};

  let metrics = Array.isArray(args.metrics) && args.metrics.length ? args.metrics : ['광고비', 'DB수', 'DB단가'];
  const badMetric = metrics.find(m => !cfg.metrics.includes(m));
  if(badMetric) return {error: `${cat} 에는 '${badMetric}' 지표가 없습니다. 사용 가능: ${cfg.metrics.join(', ')}`};

  const filters = Array.isArray(args.filters) ? args.filters : [];
  const badFilter = filters.find(f => !f || !cfg.axes.includes(f.axis));
  if(badFilter) return {error: `필터 기준 '${badFilter && badFilter.axis}' 는 ${cat} 에 없습니다. 사용 가능: ${cfg.axes.join(', ')}`};

  const hasDate = args.date_from || args.date_to;
  if(hasDate && !cfg.axes.includes('일자')) return {error: `${cat} 는 일자 단위 데이터가 없어 date_from/date_to 를 쓸 수 없습니다. month_from/month_to 를 쓰세요`};

  const rows = await _crBuildRows(cat);
  if(!rows || !rows.length) return {error: '데이터를 불러오지 못했거나 비어 있습니다'};

  const monthFrom = args.month_from || '', monthTo = args.month_to || '';
  const dateFrom = args.date_from || '', dateTo = args.date_to || '';
  const prepared = filters.map(f => ({
    axis: f.axis,
    equals: Array.isArray(f.equals) && f.equals.length ? new Set(f.equals.map(_aiNorm)) : null,
    contains: f.contains ? _aiNorm(f.contains) : '',
  }));

  const pass = r => {
    if(monthFrom && r.월 < monthFrom) return false;
    if(monthTo && r.월 > monthTo) return false;
    if(hasDate){
      const d = _normDS(r.일자);
      if(dateFrom && d < dateFrom) return false;
      if(dateTo && d > dateTo) return false;
    }
    for(const f of prepared){
      const v = _aiNorm(_aiAxisVal(r, f.axis));
      if(f.equals && !f.equals.has(v)) return false;
      if(f.contains && !v.includes(f.contains)) return false;
    }
    return true;
  };

  const groups = new Map();
  const total = _crEmptySum();
  let matched = 0;
  for(const r of rows){
    if(!pass(r)) continue;
    matched++;
    _crAddSum(total, r);
    const labels = groupBy.map(a => _aiAxisVal(r, a));
    const key = labels.join('\u0001');
    let g = groups.get(key);
    if(!g){ g = {labels, sum: _crEmptySum()}; groups.set(key, g); }
    _crAddSum(g.sum, r);
  }

  // 조회한 카테고리가 어느 기간까지 있는지 — 모델이 "이번 달/어제" 를 맞게 해석하도록 매번 같이 준다
  const months = [...new Set(rows.map(r => r.월).filter(Boolean))].sort();
  const dataRange = {first_month: months[0], last_month: months[months.length - 1]};
  if(cfg.axes.includes('일자')){
    let latest = '';
    for(const r of rows){ const d = _normDS(r.일자); if(d > latest) latest = d; }
    dataRange.latest_date = latest;
  }

  if(!matched){
    const hint = {};
    filters.forEach(f => {
      hint[f.axis] = [...new Set(rows.map(r => _aiAxisVal(r, f.axis)).filter(v => v !== undefined && v !== ''))].slice(0, 20);
    });
    return {category: cat, matched_rows: 0, data_range: dataRange, note: '조건에 맞는 데이터가 없습니다', available_values_examples: hint};
  }

  const minDb = Number(args.min_db) || 0, minCost = Number(args.min_cost) || 0;
  let list = [...groups.values()].filter(g => g.sum.db >= minDb && g.sum.cost >= minCost);
  const valueOf = (g, name) => {
    const gi = groupBy.indexOf(name);
    return gi >= 0 ? g.labels[gi] : _crMetricValue(g.sum, name);
  };

  // 정렬: 월/일자로 묶었으면 시간순, 아니면 지정한 지표(없으면 첫 지표) 내림차순. 값이 없는(null) 그룹은 항상 뒤로
  const timeAxis = groupBy.find(a => a === '일자') || groupBy.find(a => a === '월');
  let sortBy = args.sort_by && (groupBy.includes(args.sort_by) || metrics.includes(args.sort_by) || CR_METRIC_DEFS[args.sort_by]) ? args.sort_by : '';
  let desc = args.sort_desc !== false;
  if(!sortBy){ if(timeAxis){ sortBy = timeAxis; desc = false; } else { sortBy = metrics[0]; } }
  if(CR_METRIC_DEFS[sortBy] && !metrics.includes(sortBy)) metrics = [...metrics, sortBy];
  list.sort((a, b) => {
    const va = valueOf(a, sortBy), vb = valueOf(b, sortBy);
    const ea = va === null || va === undefined, eb = vb === null || vb === undefined;
    if(ea || eb) return ea === eb ? 0 : (ea ? 1 : -1);
    const c = typeof va === 'string' ? va.localeCompare(vb, 'ko') : va - vb;
    return desc ? -c : c;
  });

  const limit = Math.max(1, Math.min(AI_MAX_ROWS, Number(args.limit) || 20));
  const shown = list.slice(0, limit);
  const columns = [...groupBy, ...metrics];
  const outRows = shown.map(g => {
    const o = {};
    groupBy.forEach((a, i) => { o[a] = g.labels[i]; });
    metrics.forEach(m => { o[m] = _crMetricValue(g.sum, m); });
    return o;
  });
  const totalOut = {};
  metrics.forEach(m => { totalOut[m] = _crMetricValue(total, m); });

  return {
    category: cat, matched_rows: matched, groups_total: list.length, returned: outRows.length,
    truncated: list.length > outRows.length, data_range: dataRange,
    columns, rows: outRows, total_all_matched: totalOut,
  };
}

// 화면에 보여줄 "무슨 조건으로 조회했는지" 한 줄 (사용자가 다른 탭 숫자와 직접 대조할 수 있게)
function _aiDescribe(args){
  const cfg = CUSTOM_REPORT_CONFIG[args.category];
  const p = [cfg ? cfg.name : String(args.category)];
  if(args.group_by && args.group_by.length) p.push(args.group_by.join('·') + '별');
  if(args.month_from || args.month_to) p.push(`${args.month_from || '처음'} ~ ${args.month_to || '끝'}`);
  if(args.date_from || args.date_to) p.push(`${args.date_from || '처음'} ~ ${args.date_to || '끝'}`);
  (args.filters || []).forEach(f => {
    if(f.equals && f.equals.length) p.push(`${f.axis}=${f.equals.join('/')}`);
    if(f.contains) p.push(`${f.axis}에 "${f.contains}" 포함`);
  });
  if(args.min_db) p.push(`DB ${args.min_db}건 이상`);
  if(args.min_cost) p.push(`광고비 ${Number(args.min_cost).toLocaleString()}원 이상`);
  return p.join(' · ');
}

// ---------- Gemini 호출 ----------
function _aiToolDecl(){
  const cats = Object.keys(CUSTOM_REPORT_CONFIG);
  const axes = [...new Set(cats.flatMap(c => CUSTOM_REPORT_CONFIG[c].axes))];
  const metrics = Object.keys(CR_METRIC_DEFS);
  return {
    name: 'query_data',
    description: '대시보드 데이터를 조건대로 집계해 돌려준다. 숫자가 필요한 모든 질문은 반드시 이 함수로 조회한 값만 쓴다. ' +
      '기간(month_*/date_*)을 안 주면 전체 기간 합계다.',
    parameters: {
      type: 'object',
      properties: {
        category: {type: 'string', enum: cats, description: '조회할 탭(데이터 종류)'},
        group_by: {type: 'array', items: {type: 'string', enum: axes}, description: '묶을 기준. 비우면 전체 합계 한 줄'},
        metrics: {type: 'array', items: {type: 'string', enum: metrics}, description: '보고 싶은 지표. 기본 광고비·DB수·DB단가'},
        filters: {
          type: 'array', description: '행 필터. 여러 개면 모두 만족해야 한다',
          items: {
            type: 'object',
            properties: {
              axis: {type: 'string', enum: axes},
              equals: {type: 'array', items: {type: 'string'}, description: '이 값들 중 하나와 같은 행 (띄어쓰기·대소문자 무시)'},
              contains: {type: 'string', description: '이 글자를 포함하는 행 (키워드 검색용)'},
            },
            required: ['axis'],
          },
        },
        month_from: {type: 'string', description: '시작 월 YYYY-MM'},
        month_to: {type: 'string', description: '끝 월 YYYY-MM'},
        date_from: {type: 'string', description: '시작 일자 YYYY-MM-DD (일자 단위 데이터가 있는 탭만)'},
        date_to: {type: 'string', description: '끝 일자 YYYY-MM-DD'},
        min_db: {type: 'integer', description: '묶음별 DB수가 이 값 이상인 것만 (DB단가 순위처럼 표본이 작으면 왜곡될 때)'},
        min_cost: {type: 'integer', description: '묶음별 광고비(원)가 이 값 이상인 것만'},
        sort_by: {type: 'string', description: '정렬 기준(지표 또는 묶은 기준). 월/일자로 묶으면 시간순이 기본'},
        sort_desc: {type: 'boolean', description: '내림차순 여부. 기본 true'},
        limit: {type: 'integer', description: `돌려줄 최대 행 수 (최대 ${AI_MAX_ROWS}, 기본 20)`},
      },
      required: ['category'],
    },
  };
}

function _aiLocalDate(){
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function _aiSystemPrompt(){
  const catLines = Object.entries(CUSTOM_REPORT_CONFIG)
    .map(([id, c]) => `- ${id} (${c.name}): 기준 = ${c.axes.join(', ')} / 지표 = ${c.metrics.join(', ')}`).join('\n');
  const today = _aiLocalDate();
  const dow = '일월화수목금토'[new Date().getDay()];
  return `너는 보험 광고 마케팅 대시보드의 성과 분석 도우미다. 오늘은 ${today}(${dow}요일)이다.

[원칙]
- 숫자는 반드시 query_data 로 조회한 값만 쓴다. 기억·추측·직접 계산으로 지어내지 않는다. 조회 결과에 없는 값은 "데이터에 없다"고 말한다.
- 증감률·차이처럼 단순 계산은 해도 되지만 재료가 되는 값은 조회한 값이어야 한다.
- 질문이 모호하면 가장 합리적인 해석으로 바로 조회하고, 답변에 어떤 기간·탭 기준으로 봤는지 밝힌다. 탭이 안 정해졌으면 관련 있는 탭을 고르고, 필요하면 여러 탭을 각각 조회한다.
- "이번 달/지난달/어제" 같은 말은 오늘 날짜 기준으로 YYYY-MM 또는 YYYY-MM-DD 로 바꿔 조회한다. 조회 결과의 data_range 로 실제 데이터가 있는 기간을 확인한다.
- 조건에 맞는 데이터가 없으면 available_values_examples 를 보고 값을 고쳐서 한 번 더 조회한다.

[조회 가능한 데이터]
${catLines}

[데이터 해석 주의]
- keyword: 매체는 네이버/구글/다음. 네이버만 키워드 단위이고, 구글·다음은 키워드 개념이 없어 '키워드' 칸에 보종 이름이 들어 있다(캠페인 단위). 키워드가 '미매핑'인 행은 DB만 있고 광고비가 없다.
- pc(파워컨텐츠): 기기는 PC/모바일, 광고그룹 단위. 일자 단위 데이터가 있다.
- display(디스플레이): 월 단위 데이터만 있다(일자 없음). 매체는 카카오페이/T멤버십/가스락/KT PASS. 노출 개념이 없는 영역(T멤버십 PUSH)의 CTR 은 발송수 기준이다.
- affiliate(제휴·기타): DB·계약 데이터만 있고 광고비·클릭은 없다. 비용 관련 질문은 불가하다고 답한다.
- DB·계약은 상담등록일 기준이라 광고 지표(광고비·클릭)와 날짜 기준이 다르다. 가장 최근 1~2일은 DB가 덜 집계돼 DB단가가 높게 보일 수 있다.
- "(누적)" 지표는 그 달 이후 늦게 성사된 계약까지 반영한 값이라 당월 값보다 크다.
- 광고비가 0인 묶음(예: 다음 매체, 키워드 '미매핑')은 DB단가가 0원으로 나오지만 '무료'가 아니라 광고비 집계가 없다는 뜻이다. 단가 순위에서는 min_cost 를 줘서 제외하고 그 사실을 밝힌다.
- DB단가·ROAS 같은 비율 지표는 표본(DB수, 광고비)이 작으면 왜곡된다. 순위를 낼 때는 min_db 를 같이 쓰고 그 기준을 밝힌다. 평가업적比광고비는 낮을수록 효율이 좋다.

[답변 방식]
- 한국어, 간결하게. 핵심 수치를 먼저 말하고 필요하면 한두 줄로 해석한다. 해석·추정은 조회된 사실과 구분해서 "~로 보입니다"처럼 쓴다.
- 표는 만들지 않는다(조회 결과 표가 화면에 따로 나온다). 목록은 "- " 글머리표를 쓴다.`;
}

function _aiUpperTypes(o){
  if(Array.isArray(o)) return o.map(_aiUpperTypes);
  if(o && typeof o === 'object'){
    const r = {};
    for(const k in o) r[k] = (k === 'type' && typeof o[k] === 'string') ? o[k].toUpperCase() : _aiUpperTypes(o[k]);
    return r;
  }
  return o;
}

async function _aiFetch(path, init){
  const res = await fetch(`${AI_ENDPOINT}/${path}`, {
    ...init,
    headers: {'Content-Type': 'application/json', 'x-goog-api-key': _aiKey(), ...(init && init.headers)},  // 키는 URL 이 아니라 헤더로 (로그·주소창에 안 남게)
  });
  let data = null;
  try{ data = await res.json(); }catch(e){}
  if(!res.ok){
    const err = new Error((data && data.error && data.error.message) || res.statusText || 'HTTP ' + res.status);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function _aiCall(contents){
  const model = _aiModel();
  const build = () => {
    const decl = _aiToolDecl();
    return {
      systemInstruction: {parts: [{text: _aiSystemPrompt()}]},
      contents,
      tools: [{functionDeclarations: [_aiSchemaUpper ? _aiUpperTypes(decl) : decl]}],
    };
  };
  const path = `models/${encodeURIComponent(model)}:generateContent`;
  try{
    return await _aiFetch(path, {method: 'POST', body: JSON.stringify(build())});
  }catch(e){
    // 스키마의 type 값을 소문자("object")로 보냈다가 거절당하면 대문자("OBJECT")로 한 번만 다시 시도한다
    if(e.status === 400 && !_aiSchemaUpper && /type|enum|invalid value|unknown name/i.test(e.message)){
      _aiSchemaUpper = true;
      return await _aiFetch(path, {method: 'POST', body: JSON.stringify(build())});
    }
    throw e;
  }
}

function _aiExplainError(e){
  const m = e && e.message || String(e);
  if(e && e.status === 400 && /api key/i.test(m)) return 'API 키가 올바르지 않습니다. 설정에서 키를 다시 확인해 주세요.';
  if(e && e.status === 403) return `이 키로는 호출 권한이 없습니다 (${m})`;
  if(e && e.status === 404) return `모델을 찾을 수 없습니다 — "${_aiModel()}". 설정의 "모델 목록 불러오기"로 사용 가능한 이름을 확인해 주세요.`;
  if(e && e.status === 429) return '무료 호출 한도를 넘었습니다. 잠시(1분 정도) 뒤에 다시 시도해 주세요. 계속되면 오늘 한도를 다 쓴 것일 수 있습니다.';
  if(e && (e.status === 503 || e.status === 500)) return `Gemini 서버가 바쁩니다. 잠시 뒤에 다시 시도해 주세요. (${m})`;
  if(e instanceof TypeError) return '네트워크 오류로 Gemini 에 연결하지 못했습니다. 인터넷 연결이나 사내 보안 프로그램의 차단 여부를 확인해 주세요.';
  return m;
}

// 질문 하나를 처리: (모델 호출 → 조회 실행) 을 최대 AI_MAX_STEPS 번 반복. 조회 내역(trace)을 같이 돌려줘 화면에 근거를 보여준다
async function _aiAsk(question, onProgress){
  const contents = [];
  _aiHistory.slice(-AI_HISTORY_TURNS).forEach(h => {
    contents.push({role: 'user', parts: [{text: h.q}]}, {role: 'model', parts: [{text: h.a}]});
  });
  contents.push({role: 'user', parts: [{text: question}]});

  const trace = [];
  for(let step = 0; step < AI_MAX_STEPS; step++){
    onProgress(step === 0 ? '생각하는 중…' : '결과를 정리하는 중…');
    const data = await _aiCall(contents);
    const cand = data.candidates && data.candidates[0];
    if(!cand || !cand.content){
      const why = (data.promptFeedback && data.promptFeedback.blockReason) || (cand && cand.finishReason) || '응답 없음';
      throw new Error(`Gemini 가 답변을 만들지 못했습니다 (${why})`);
    }
    const parts = cand.content.parts || [];
    const calls = parts.filter(p => p.functionCall);
    if(!calls.length){
      const text = parts.map(p => p.text || '').join('').trim();
      return {text: text || '(빈 답변)', trace};
    }
    contents.push(cand.content);  // 모델이 보낸 그대로 되돌려 보낸다 (모델이 붙인 내부 서명 값 포함)
    const responses = [];
    for(const p of calls){
      const fc = p.functionCall;
      onProgress('데이터 조회 중…');
      let result;
      try{ result = await _aiRunQuery(fc.args || {}); }
      catch(e){ result = {error: '조회 중 오류: ' + (e.message || e)}; }
      trace.push({args: fc.args || {}, result});
      const fr = {name: fc.name, response: {result}};
      if(fc.id) fr.id = fc.id;
      responses.push({functionResponse: fr});
    }
    contents.push({role: 'user', parts: responses});
  }
  return {text: '조회를 여러 번 했지만 답을 정리하지 못했습니다. 질문을 조금 더 구체적으로 바꿔서 다시 물어봐 주세요.', trace};
}

// ---------- 화면 ----------
// 모델 답변의 아주 단순한 마크다운(굵게·글머리표·줄바꿈)만 안전하게 HTML 로 바꾼다. 먼저 전부 이스케이프하므로 HTML 이 실행되지 않는다
function _aiMd(text){
  const lines = escHtml(text).split(/\r?\n/);
  const out = [];
  let inList = false;
  const bold = s => s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  lines.forEach(line => {
    const li = line.match(/^\s*[-*•]\s+(.*)$/);
    if(li){
      if(!inList){ out.push('<ul>'); inList = true; }
      out.push(`<li>${bold(li[1])}</li>`);
      return;
    }
    if(inList){ out.push('</ul>'); inList = false; }
    if(line.trim()) out.push(`<p>${bold(line)}</p>`);
  });
  if(inList) out.push('</ul>');
  return out.join('');
}

// ---------- 차트 ----------
// 차트는 모델이 아니라 코드가 그린다: 조회 결과(표)와 같은 값을 쓰므로 표와 차트 숫자가 항상 같다.
// 월·일자로 묶었으면 선 그래프, 아니면 가로 막대. 지표가 여러 개면 버튼으로 바꿔 본다(단위가 달라 한 축에 못 그림).
const AI_CHART_COLORS = ['#f28a00', '#3975d5', '#18794e', '#6658c7', '#c2413a', '#969ba3'];
const AI_CHART_MAX_SERIES = 6;
const _aiChartSpecs = {};
const _aiCharts = {};
let _aiChartSeq = 0;
let _aiChartJsPromise = null;

function _aiLoadChartJs(){
  if(window.Chart) return Promise.resolve();
  if(!_aiChartJsPromise){
    _aiChartJsPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.js';
      s.onload = resolve;
      s.onerror = () => { _aiChartJsPromise = null; reject(new Error('차트 라이브러리를 불러오지 못했습니다')); };
      document.head.appendChild(s);
    });
  }
  return _aiChartJsPromise;
}

function _aiChartSpec(t){
  const r = t.result || {};
  if(!r.rows || r.rows.length < 2) return null;
  const groupBy = r.columns.filter(c => !CR_METRIC_DEFS[c]);
  const metrics = r.columns.filter(c => CR_METRIC_DEFS[c] && r.rows.some(x => Number.isFinite(x[c])));
  if(!groupBy.length || !metrics.length) return null;
  const timeAxis = groupBy.find(a => a === '일자') || groupBy.find(a => a === '월') || '';
  const xs = timeAxis ? [...new Set(r.rows.map(x => x[timeAxis]))].sort() : [];
  const line = !!timeAxis && xs.length >= 2;
  return {
    rows: r.rows, groupBy, metrics, timeAxis, xs, line,
    metric: metrics.includes(t.args.sort_by) ? t.args.sort_by : metrics[0],
    height: line ? 260 : Math.max(170, r.rows.length * 26 + 50),
  };
}

// 축 눈금용 짧은 표기 (광고비 85,454,877원 → 8,545만원)
function _aiShort(v, type){
  if(!Number.isFinite(v)) return '';
  if(type === 'percent') return `${v.toLocaleString('ko-KR', {maximumFractionDigits: 1})}%`;
  const a = Math.abs(v);
  if(type === 'money'){
    if(a >= 1e8) return `${(v / 1e8).toLocaleString('ko-KR', {maximumFractionDigits: 1})}억원`;
    if(a >= 1e4) return `${Math.round(v / 1e4).toLocaleString('ko-KR')}만원`;
    return `${Math.round(v).toLocaleString('ko-KR')}원`;
  }
  return Math.round(v).toLocaleString('ko-KR');
}

function _aiBuildChart(cid){
  const sp = _aiChartSpecs[cid], canvas = document.getElementById(cid);
  if(!sp || !canvas || !window.Chart) return;
  if(_aiCharts[cid]) _aiCharts[cid].destroy();
  const m = sp.metric, type = CR_METRIC_DEFS[m].type;
  const num = v => Number.isFinite(v) ? v : null;
  let cfg;
  if(sp.line){
    const others = sp.groupBy.filter(a => a !== sp.timeAxis);
    const series = new Map();
    sp.rows.forEach(r => {
      const k = others.map(a => r[a]).join(' · ') || m;
      let o = series.get(k);
      if(!o){ o = {pts: new Map(), weight: 0}; series.set(k, o); }
      o.pts.set(r[sp.timeAxis], num(r[m]));
      o.weight += Math.abs(r[m]) || 0;
    });
    const top = [...series.entries()].sort((a, b) => b[1].weight - a[1].weight).slice(0, AI_CHART_MAX_SERIES);
    cfg = {
      type: 'line',
      data: {
        labels: sp.xs,
        datasets: top.map(([k, o], i) => ({
          label: k, data: sp.xs.map(x => o.pts.has(x) ? o.pts.get(x) : null),
          borderColor: AI_CHART_COLORS[i], backgroundColor: AI_CHART_COLORS[i],
          borderWidth: 2, pointRadius: sp.xs.length > 31 ? 0 : 3, tension: .25, spanGaps: false,
        })),
      },
      options: {scales: {y: {beginAtZero: true}}},
    };
  } else {
    cfg = {
      type: 'bar',
      data: {
        labels: sp.rows.map(r => sp.groupBy.map(a => r[a]).join(' · ')),
        datasets: [{label: m, data: sp.rows.map(r => num(r[m])), backgroundColor: AI_CHART_COLORS[0], borderRadius: 3}],
      },
      options: {indexAxis: 'y', scales: {x: {beginAtZero: true}}},
    };
  }
  const valueAxis = sp.line ? 'y' : 'x';
  cfg.options = {
    responsive: true, maintainAspectRatio: false, animation: false,
    ...cfg.options,
    scales: {
      ...cfg.options.scales,
      [valueAxis]: {...cfg.options.scales[valueAxis], ticks: {callback: v => _aiShort(v, type)}},
    },
    plugins: {
      legend: {display: sp.line && cfg.data.datasets.length > 1, position: 'bottom', labels: {boxWidth: 10, font: {size: 11}}},
      title: {display: true, text: m, font: {size: 12}},
      tooltip: {callbacks: {label: c => `${c.dataset.label}: ${_crFormat(c.parsed[valueAxis], m)}`}},
    },
  };
  _aiCharts[cid] = new Chart(canvas, cfg);
}

function aiChartMetric(btn){
  const cid = btn.dataset.cid, sp = _aiChartSpecs[cid];
  if(!sp) return;
  sp.metric = btn.dataset.metric;
  btn.parentElement.querySelectorAll('button').forEach(b => b.classList.toggle('active', b === btn));
  _aiBuildChart(cid);
}

// 답변이 화면에 들어간 뒤 호출: 라이브러리를 (필요하면) 불러와 이번 답변의 차트들을 그린다
async function _aiMountCharts(box){
  const blocks = [...box.querySelectorAll('.ai-chart[data-cid]')];
  if(!blocks.length) return;
  try{
    await _aiLoadChartJs();
    blocks.forEach(b => _aiBuildChart(b.dataset.cid));
  }catch(e){
    blocks.forEach(b => { b.innerHTML = `<div class="ai-trace__err">${escHtml(e.message || '차트를 그리지 못했습니다')} (표는 아래에 있습니다)</div>`; });
  }
}

function _aiChartHtml(sp){
  const cid = 'ai-chart-' + (++_aiChartSeq);
  _aiChartSpecs[cid] = sp;
  const btns = sp.metrics.length > 1
    ? `<div class="tab-bar ai-chart__bar">${sp.metrics.map(m =>
        `<button class="tab-btn${m === sp.metric ? ' active' : ''}" data-cid="${cid}" data-metric="${escHtml(m)}" onclick="aiChartMetric(this)">${escHtml(m)}</button>`).join('')}</div>`
    : '';
  return `<div class="ai-chart" data-cid="${cid}">${btns}<div class="ai-chart__canvas" style="height:${sp.height}px"><canvas id="${cid}"></canvas></div></div>`;
}

function _aiTraceHtml(trace){
  if(!trace.length) return '';
  return trace.map((t, i) => {
    const r = t.result || {};
    const head = `조회 ${i + 1} · ${escHtml(_aiDescribe(t.args))}`;
    if(r.error) return `<details class="ai-trace"><summary>${head}</summary><div class="ai-trace__err">${escHtml(r.error)}</div></details>`;
    if(!r.rows) return `<details class="ai-trace"><summary>${head} · 결과 없음</summary><div class="ai-trace__err">${escHtml(r.note || '조건에 맞는 데이터가 없습니다')}</div></details>`;
    const isMetric = c => !!CR_METRIC_DEFS[c];
    const thead = '<tr>' + r.columns.map(c => `<th class="${isMetric(c) ? 'num' : ''}">${escHtml(c)}</th>`).join('') + '</tr>';
    const tbody = r.rows.map(row => '<tr>' + r.columns.map(c =>
      isMetric(c) ? `<td class="num">${escHtml(_crFormat(row[c], c))}</td>` : `<td>${escHtml(row[c])}</td>`
    ).join('') + '</tr>').join('');
    const more = r.truncated ? ` · 상위 ${r.returned}개만 (전체 ${r.groups_total}개)` : ` · ${r.returned}행`;
    const spec = _aiChartSpec(t);
    return `<details class="ai-trace"${spec ? ' open' : ''}><summary>${head}${more}</summary>${spec ? _aiChartHtml(spec) : ''}
      <div class="table-wrap"><table class="tbl-dense"><thead>${thead}</thead><tbody>${tbody}</tbody></table></div></details>`;
  }).join('');
}

function _aiFeedAdd(html){
  const feed = document.getElementById('ai-feed');
  feed.insertAdjacentHTML('beforeend', html);
  const el = feed.lastElementChild;
  el.scrollIntoView({block: 'nearest', behavior: 'smooth'});
  return el;
}

function _aiSetBusy(b){
  _aiBusy = b;
  const btn = document.getElementById('ai-send');
  if(btn){ btn.disabled = b; btn.textContent = b ? '분석 중…' : '질문하기'; }
}

async function aiAsk(){
  if(_aiBusy) return;
  const input = document.getElementById('ai-question');
  const question = input.value.trim();
  if(!question) return;
  if(!_aiKey()){
    _aiShowSettings(true);
    _aiSetStatus('먼저 Gemini API 키를 저장해 주세요.', 'err');
    return;
  }
  input.value = '';
  _aiFeedAdd(`<div class="ai-msg ai-msg--user">${escHtml(question)}</div>`);
  const bot = _aiFeedAdd(`<div class="ai-msg ai-msg--bot"><div class="ai-msg__body ai-msg__body--wait">준비 중…</div><div class="ai-msg__trace"></div></div>`);
  const body = bot.querySelector('.ai-msg__body');
  const traceBox = bot.querySelector('.ai-msg__trace');
  _aiSetBusy(true);
  try{
    const {text, trace} = await _aiAsk(question, msg => { body.textContent = msg; });
    body.classList.remove('ai-msg__body--wait');
    body.innerHTML = _aiMd(text);
    traceBox.innerHTML = _aiTraceHtml(trace);
    _aiMountCharts(traceBox);
    _aiHistory.push({q: question, a: text});
  }catch(e){
    body.classList.remove('ai-msg__body--wait');
    body.classList.add('ai-msg__body--err');
    body.textContent = _aiExplainError(e);
  }finally{
    _aiSetBusy(false);
    bot.scrollIntoView({block: 'nearest', behavior: 'smooth'});
  }
}

function aiUseExample(i){
  const input = document.getElementById('ai-question');
  input.value = AI_EXAMPLES[i] || '';
  input.focus();
}

function aiResetChat(){
  _aiHistory.length = 0;
  Object.keys(_aiCharts).forEach(k => { _aiCharts[k].destroy(); delete _aiCharts[k]; });
  Object.keys(_aiChartSpecs).forEach(k => delete _aiChartSpecs[k]);
  document.getElementById('ai-feed').innerHTML = '';
}

// ---------- 설정 ----------
function _aiSetStatus(msg, cls){
  const el = document.getElementById('ai-key-status');
  if(!el) return;
  el.textContent = msg || '';
  el.className = 'status' + (cls ? ' ' + cls : '');
}
function _aiShowSettings(show){
  const box = document.getElementById('ai-settings');
  if(box) box.classList.toggle('is-hidden', !show);
}
function aiToggleSettings(){
  const box = document.getElementById('ai-settings');
  _aiShowSettings(box.classList.contains('is-hidden'));
}
function _aiRefreshSettingsView(){
  const key = _aiKey();
  document.getElementById('ai-model-input').value = _aiModel();
  document.getElementById('ai-key-input').value = '';
  _aiSetStatus(key ? '' : '아직 키가 없습니다', '');
  _aiShowSettings(!key);
}

async function aiSaveSettings(){
  const keyInput = document.getElementById('ai-key-input');
  const model = document.getElementById('ai-model-input').value.trim() || AI_DEFAULT_MODEL;
  const key = keyInput.value.trim();
  if(key){
    _aiMemKey = key;
    if(!_aiLsSet(AI_KEY_LS, key)) _aiSetStatus('이 브라우저가 저장을 막아서 새로고침 전까지만 키를 기억합니다.', 'err');
  }
  _aiLsSet(AI_MODEL_LS, model === AI_DEFAULT_MODEL ? '' : model);
  keyInput.value = '';
  if(!_aiKey()){ _aiSetStatus('키를 입력해 주세요.', 'err'); return; }
  await aiLoadModels(true);
}

function aiClearKey(){
  _aiMemKey = '';
  _aiLsSet(AI_KEY_LS, '');
  document.getElementById('ai-model-list').innerHTML = '';
  _aiRefreshSettingsView();
}

// 키 확인 + 실제 쓸 수 있는 모델 이름 확인을 한 번에: 모델 목록 조회가 성공하면 키가 맞는 것
async function aiLoadModels(fromSave){
  if(!_aiKey()){ _aiSetStatus('키를 먼저 저장해 주세요.', 'err'); return; }
  _aiSetStatus('모델 목록 확인 중…', '');
  try{
    const data = await _aiFetch('models?pageSize=200', {method: 'GET'});
    const names = (data.models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent') && /^models\/gemini/.test(m.name))
      .map(m => m.name.replace(/^models\//, ''));
    document.getElementById('ai-model-list').innerHTML = names.map(n => `<option value="${escHtml(n)}"></option>`).join('');
    const cur = _aiModel();
    const known = names.includes(cur);
    _aiSetStatus(
      `키 확인 완료 · 사용 가능한 모델 ${names.length}개` + (known ? '' : ` · ⚠ "${cur}" 는 목록에 없습니다. 모델 칸을 목록에서 골라주세요`),
      known ? 'ok' : 'err'
    );
    if(fromSave && known) _aiShowSettings(false);
  }catch(e){
    _aiSetStatus(_aiExplainError(e), 'err');
  }
}

function initAiTab(){
  if(_aiInited){ _aiRefreshSettingsView(); return; }
  _aiInited = true;
  document.getElementById('ai-examples').innerHTML = AI_EXAMPLES.map((q, i) =>
    `<button class="tab-btn" onclick="aiUseExample(${i})">${escHtml(q)}</button>`).join('');
  const input = document.getElementById('ai-question');
  input.addEventListener('keydown', e => {
    // 한글 입력 중(IME 조합 중)의 Enter 는 글자 확정이므로 전송하지 않는다
    if(e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229){ e.preventDefault(); aiAsk(); }
  });
  _aiRefreshSettingsView();
}
