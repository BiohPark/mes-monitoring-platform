// Every text the app shows, in one place (Korean only for now; English after release). Database names and diagnostic
// codes (reason_code, login) are shown as they are. t('key', { n: 1 }) fills {n}; a missing key shows the key itself.
const ko = {
  'app.name': 'EMS', 'nav.summary': '요약', 'nav.signals': '신호', 'nav.alerts': '알림', 'nav.wall': '전시', 'nav.admin': '관리',
  'nav.logout': '로그아웃', 'nav.skip': '본문으로 건너뛰기', 'nav.main': '주 메뉴', 'nav.user': '{login} ({role})',
  'login.title': 'EMS 로그인', 'login.login': '계정', 'login.password': '비밀번호', 'login.submit': '로그인',
  'login.expired': '로그인이 끝났습니다(시간 만료 또는 서버 재시작). 다시 로그인하면 보던 화면으로 돌아갑니다.',
  'state.green': '정상', 'state.amber': '주의', 'state.red': '위험', 'state.gray': '모름', 'state.hold': '홀드',
  'dur.s': '{n}초', 'dur.m': '{n}분', 'dur.h': '{h}시간 {m}분', 'dur.d': '{d}일 {h}시간',
  'common.loading': '불러오는 중…', 'common.failed': '불러오기 실패', 'common.none': '—', 'common.all': '전체',
  'common.retrying': '다시 시도하는 중', 'common.forbidden': '이 화면을 볼 권한이 없습니다.',
  'band.stopped': '데이터가 멈춤 — 마지막 갱신 {at}', 'band.never': '없음',
  'page.summary': '요약', 'page.board': '보드 {uid}', 'page.signals': '신호', 'page.signal': '신호 {name}', 'page.alerts': '알림',
  'page.admin': '관리 — {tab}', 'page.wall': '전시', 'page.notfound': '없는 화면',
  'notfound.text': '이 주소에 해당하는 화면이 없습니다.', 'notfound.back': '요약으로',
  'board.cannot': '보드를 열 수 없습니다: {uid}', 'board.unknown_widget': '알 수 없는 위젯: {kind}',
  'wall.cannot': '전시 정의를 열 수 없습니다: {uid}', 'wall.exit': '전시 나가기',
  'w.category_tiles': '신호 분류', 'w.red_list': '위험 목록', 'w.unknown_gray_list': '모름 목록', 'w.platform_status': '플랫폼 자기 상태', 'w.signal_table': '신호 전체',
  'tile.empty': '신호 없음', 'tile.counts': '정상 {g} · 주의 {a} · 위험 {r} · 모름 {u} · 홀드 {h}',
  'red.none': '위험 없음', 'gray.none': '모름 없음', 'gray.hold_folded': '홀드 {n}건(접힘)',
  'platform.line': '마지막 수집 사이클 {at} ({ms}ms) · 오늘 전이(KST 날짜) {tr} · 열린 알림(확인 포함) {al} · 재기동 {rc}', 'platform.label': '플랫폼',
  'col.state': '상태', 'col.signal': '신호', 'col.category': '분류', 'col.target': '대상', 'col.value': '값', 'col.reason': '사유',
  'col.last_sample': '마지막 표본', 'col.since': '시작', 'col.duration': '지속', 'col.value_reason': '값·사유', 'col.from': '부터',
  'col.to': '까지', 'col.status': '상태', 'col.opened': '열림', 'col.ack': '확인', 'col.resolved': '해결', 'col.notify': '통보 횟수',
  'col.date': '날짜(KST)', 'col.min': '최소', 'col.avg': '평균', 'col.max': '최대', 'col.count': '표본', 'col.target_fail': '대상 실패', 'col.collector_fail': '수집 실패',
  'signals.filter': '거르기', 'signals.state': '상태', 'signals.category': '분류', 'signals.q': '이름·대상 찾기',
  'signals.caption': '신호 {shown}개 / 전체 {total}개', 'signals.none': '조건에 맞는 신호가 없습니다.',
  'signal.notfound': '신호 {id}이(가) 없습니다.', 'signal.periods': '상태 구간', 'signal.periods_caption': '최근 전이 최대 200건으로 만든 상태 구간(새것부터)',
  'signal.history_cut': '이력 확인 불가(최근 200건보다 오래됨)', 'signal.history_start': '기록 시작 전', 'signal.now': '지금',
  'signal.daily': '일별 집계', 'signal.daily_caption': '최근 {n}일 — KST 날짜, 끝난 시간의 시간별 집계로 만든 값',
  'signal.daily_none': '일별 집계가 아직 없습니다(한 시간이 끝난 뒤 생깁니다).', 'signal.no_data_day': '자료 없음',
  'signal.fail_only': '실패만', 'signal.tz_note': '날짜 경계는 서버 기준 KST입니다(표시 시간대 {tz}).',
  'signal.meta': '{category} · 대상 {target}', 'signal.back': '신호 목록',
  'alerts.caption': '최근 알림 200건 중 {n}건', 'alerts.status': '상태', 'alerts.open': '열림·확인', 'alerts.all': '전체',
  'alerts.none': '알림이 없습니다.', 'alert.open': '열림', 'alert.ack': '확인됨', 'alert.resolved': '해결',
  'admin.tabs': '관리 항목', 'admin.edit': '고치기', 'admin.new': '새로 만들기', 'admin.editing': '고치기: {k}',
  'admin.hint': '지우기 대신 enabled: false', 'admin.json': '설정(JSON)', 'admin.save': '저장', 'admin.reset': '새로',
  'admin.saved': '저장했습니다 — 다음 수집 사이클부터 반영', 'admin.bad_json': 'JSON 형식이 아닙니다',
  'admin.tab.targets': '대상', 'admin.tab.sources': '수집 원천', 'admin.tab.signals': '신호', 'admin.tab.policies': '임계 정책',
  'admin.tab.service_groups': '업무 서비스', 'admin.tab.maintenance': '점검 창', 'admin.tab.channels': '알림 채널', 'admin.tab.diagnostics': '진단',
  'diag.copy': '공유용 복사', 'diag.reload': '새로 읽기', 'diag.copied': '복사했습니다 — 대화에 붙여 넣으세요',
  'diag.copy_manual': '자동 복사가 막혀 있습니다. 아래 글을 직접 복사하세요', 'diag.share_text': '공유용 글',
  'diag.copy_hint': '공유용 글에는 대상·원천 이름, 주소, 계정, 폴더 경로가 없습니다(번호로 바뀜). 아래 화면에는 모두 보입니다 — 화면 캡처는 밖으로 보내지 마세요.',
  'diag.app': '프로그램', 'diag.version': '판', 'diag.built': '빌드 시각', 'diag.uptime': '가동 시간', 'diag.restarts': '재기동 수', 'diag.bind': '열린 주소',
  'diag.log_dir': '로그 폴더', 'diag.writable': '쓰기 가능', 'diag.not_writable': '쓰기 불가', 'diag.env_missing': '설정 안 된 환경 변수',
  'diag.db': '데이터베이스', 'diag.db_version': '버전', 'diag.db_rtt': '왕복 시간', 'diag.clock_skew': '시계 차이(DB − 서버)', 'diag.db_size': '데이터 크기',
  'diag.schema': '스키마', 'diag.access': '권한 검사', 'diag.rows': '행 수', 'diag.engine': '수집 엔진', 'diag.health': '건강 상태', 'diag.heartbeat_age': '마지막 심장박동(초 전)',
  'diag.queue': '진행 중 / 대기', 'diag.lock': '잠금', 'diag.signals': '신호', 'diag.alerts': '알림', 'diag.sources': '수집 원천', 'diag.events': '최근 사건',
  'diag.col.id': '번호', 'diag.col.type': '종류', 'diag.col.name': '이름·주소', 'diag.col.stats': '이번 기동 후 수집', 'diag.col.probe': '한 번 시험(저장 안 함)',
  'diag.stats': '{runs}회 · 실패 {fails} · 마지막 {last} · {ms} ms', 'diag.probe': '한 번 시험', 'diag.off': '꺼짐',
  'diag.confirm_post': '이 원천은 {method} 요청을 보냅니다. 대상에서 무언가 바뀔 수 있습니다. 그래도 한 번 보낼까요?', 'admin.tab.boards': '보드', 'admin.tab.users': '사용자',
};

export function t(key, vars) {
  const s = ko[key];
  if (s == null) return key;
  return vars ? s.replace(/\{(\w+)\}/g, (m, k) => (vars[k] == null ? m : String(vars[k]))) : s;
}
export const hasKey = key => key in ko;
