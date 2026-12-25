export const sourceRoot = 'https://github.com/koreainvestment/open-trading-api/blob/main/examples_llm/domestic_stock/';
export const sources = [
  { id: 'S1', title: '서비스 신청과 인증', url: 'https://apiportal.koreainvestment.com/about-howto', finding: 'REST 토큰과 WebSocket 접속키는 별도 발급하며 안내 유효시간은 각각 24시간이다.', effect: '키는 서버에만 주입하고 만료·인증 실패를 연결 화면에서 안내한다.' },
  { id: 'S2', title: '현재가와 실시간 시세', url: sourceRoot + 'inquire_price/inquire_price.py', finding: '현재가 REST와 WebSocket 실시간을 구분하며 KRX·NXT·통합 시장 코드를 제공한다.', effect: '첫 버전은 KRX. 수신 시각·데이터 출처를 표시하고 오래된 데이터로 주문하지 않는다.' },
  { id: 'S3', title: '현금 주문', url: sourceRoot + 'order_cash/order_cash.py', finding: '수량·가격은 문자열로 전달하고 모의/실전 TR을 구분한다. POST 본문은 대문자 키다.', effect: '원 단위 정수로 계산하고 서버에서 KIS 계약으로 변환한다. 실전 전송은 제외한다.' },
  { id: 'S4', title: '정정·취소', url: sourceRoot + 'order_rvsecncl/order_rvsecncl.py', finding: '기체결 건은 취소할 수 없다. 정정취소 가능수량을 조회한 후 요청한다.', effect: '주문번호·잔량·응답 불명 상태를 보존한다. 체결 확정과 접수를 구분한다.' },
  { id: 'S5', title: '잔고 연속 조회', url: sourceRoot + 'inquire_balance/inquire_balance.py', finding: '모의 20건, 실전 50건 이후 연속조회가 필요하며 0수량 잔고가 포함될 수 있다.', effect: '전체 페이지를 확인한 후 잔고를 확정하고 누락된 페이지를 0잔고로 해석하지 않는다.' },
  { id: 'S6', title: '일별 주문 체결', url: sourceRoot + 'inquire_daily_ccld/inquire_daily_ccld.py', finding: '기간·주문번호·체결 구분과 연속조회 키를 사용한다.', effect: '재시작·응답 유실 때 주문을 재전송하지 않고 주문 내역을 대조한다.' },
  { id: 'S7', title: '기간별 일봉', url: sourceRoot + 'inquire_daily_itemchartprice/inquire_daily_itemchartprice.py', finding: '한 번에 최대 100개이며 수정주가·원주가 옵션이 분리된다.', effect: '장기 백테스트는 기간 분할 수집·중복 제거·수정주가 정책이 선행한다.' },
  { id: 'S8', title: '당일 분봉', url: sourceRoot + 'inquire_time_itemchartprice/inquire_time_itemchartprice.py', finding: '당일 최대 30개이며 전일 분봉은 제공하지 않는다. 미래 시각 조회의 현재가 대체에 주의한다.', effect: '장기 분봉 데이터 확보를 별도 과제로 둔다. 합성 봉 결과를 투자 성과로 표시하지 않는다.' },
  { id: 'S9', title: '호출량·운영 공지', url: 'https://apiportal.koreainvestment.com/', finding: '호출량 변경과 신규 고객 제한 공지가 존재한다. 이 조사에서 계정별 정확한 한도를 확정하지 못했다.', effect: '연결 단계에서 한도를 재확인한다. 조회를 직렬화하고 주문은 자동 재시도하지 않는다.' },
  { id: 'S10', title: 'Infisical 연결 설정', url: 'https://infisical.com/docs/cli/project-config', finding: 'YAML에는 주소·프로젝트·환경·경로만 보관하고 실행 프로세스에 비밀을 주입할 수 있다.', effect: '프런트 번들·브라우저 저장소·Git에 비밀값을 넣지 않는다.' },
];
export interface ScreenSpec { id: string; title: string; group: string; subtitle: string; purpose: string; actions: string[]; data: string[]; failure: string[]; acceptance: string[]; api: string[]; phase: string; work: { issue: number; stage: string; current: string; boundary: string; evidence: string } }
export const screens: ScreenSpec[] = [
  { id: 'dashboard', work: {"issue": 18, "stage": "04 주문·위험", "current": "KIS 모의 기본 65:35 히어로·중복 제거 오늘 할 일(최대 3건)·금액 미노출 보조 환경 스트립·장전 계획 1줄 요약을 100% 읽기 전용으로 표시한다.", "boundary": "홈 POST 0건·KIS 업무 API 자동 호출 없음. 장전 계획 승인은 /portfolio?environment=kis-paper, 관심종목 편집은 /watchlist, 시장 관찰은 /market에 위임.", "evidence": "src/pages/Dashboard.tsx"}, title: '대시보드', group: '워크스페이스', subtitle: '오늘의 계좌와 할 일을 한눈에', purpose: 'KIS 모의 중심 65:35 히어로와 중복 제거 오늘 할 일로 3초 내 자산·보유·안전 경고를 파악하고, 보조 환경 1줄 스트립으로 DEMO와 안전하게 전환한다.', actions: ['KIS 모의 ↔ DEMO 합성 읽기 전용 전환', '트레이딩·KIS 주문 대조·포트폴리오 계획 검토 이동', '오늘 할 일·위험·알림 원인 화면 이동', '단일 진단·백업 상세 펼침 및 로컬 진단 백업'], data: ['총 평가자산 = 현금 + 보유종목 평가액 (totalEquity는 진단 상세 분리)', '평가손익·주문가능현금·보유 상위 3행(모바일 2행)', '잔고/주문 최종 전체 성공 시각(KST) 독립 표기', '중복 제거 오늘 할 일(최대 3건)·장전 운용 계획 1줄 요약·KIS 실행 전략'], failure: ['KIS 단절·오프라인 시 DEMO 자동 승격 금지, 이전 전체 성공값·시각 또는 잔고 미확인 표시', '0원·미확인·평가 불가 3상태 엄격 분리(현재가 누락은 평가 불가)', '주문 대조 60초 만료·부재는 미확인, 불명/전송 중 및 공통 긴급정지 1스크린 상시 노출', '보조 환경 스트립 금액 미노출 및 DEMO 전환 시 DEMO 합성 배지·KIS 안전 스트립 대칭 유지'], acceptance: ['환경별 현금+평가액 합계 일치·가격 누락은 평가 불가·totalEquity 히어로 미노출', '실패 시 이전 전체 성공값과 시각 유지·미연결은 0원 표시 금지', '홈 진입·새로고침·폴링·전환·도움말·백업 전 과정 POST 0건(100% 읽기 전용)', '원인 링크 이동은 KIS 전송 없음·진단 백업 민감정보 0바이트 유지', '1440×900·390×844 첫 화면 가시성·가로 오버플로 0px·모바일 전환 버튼 44px 이상'], api: ['GET /api/state (저장 상태만 조회, KIS 호출 없음)', 'GET /api/morning (장전 계획 1줄 읽기 요약, 홈 승인 POST 0건)', '잔고 출처: inquire-balance · 주문 대조 출처: inquire-daily-ccld'], phase: '조회·상태 집계' },
  { id: 'market', work: {"issue": 10, "stage": "02 데이터·조회", "current": "공개 마스터 검색·필터와 표시 종목의 KIS REST 현재가 조회를 제공한다.", "boundary": "공개 마스터 수집과 계정별 현재가 응답은 별도 근거다. 장중 통합 수용은 #25에서 확인한다.", "evidence": "src/pages/MarketExplorer.tsx"}, title: '시장 탐색', group: '워크스페이스', subtitle: '국내 주식·ETF를 찾고 수신 상태를 확인하세요', purpose: '공식 마스터에서 국내 주식·ETF를 찾고 KIS 모의 REST 가격·거래량·거래 상태를 비교한다.', actions: ['이름·코드와 KOSPI/KOSDAQ/ETF 조합 검색', '마스터 갱신과 페이지 이동', '표시 최대8종목 순차 조회·수동 갱신', '관심 등록·해제와 해당 종목 상세 확인'], data: ['공식 마스터·시장·종류·수집 시각', '현재가·등락률·거래량·업종·수신 시각', '거래정지·정리매매·마스터 제외 이력'], failure: ['검색 결과 없음과 미등록 코드', '마스터 갱신 실패·이전 목록 보존', '미수신·30초 경과 또는 갱신 실패에 따른 지연', '마스터 제외·상장폐지 확인 필요와 거래정지 구분'], acceptance: ['문자열 코드의 선행 0·영문 보존', '필터와 검색 함께 적용', '현재 페이지 최대8종목만 순차 갱신·숨김/이탈 중단', '실패 시 이전 수신값·시각 보존, 합성 가격으로 대체하지 않음', '관심 저장과 상세 종목코드 일치', '해당 변경 사용자 수용 답변과 SHA 기록; 장중 수용은 V01'], api: ['기존 종목 마스터 수집·조회', '/api/market/quote → inquire-price (KRX)', '기존 로컬 관심목록 API'], phase: '시장 조회' },
  { id: 'watchlist', work: {"issue": 20, "stage": "03 조회·주문 계약", "current": "SQLite 관심목록을 시장 탐색과 공유하고 최대8종목의 KIS REST 시세를 순차 조회한다.", "boundary": "/paper 이동은 종목코드만 전달한다. 자동 조회·주문이나 실제 체결 증거가 아니다.", "evidence": "src/pages/MarketExplorer.tsx"}, title: '관심종목', group: '워크스페이스', subtitle: '저장한 국내 주식·ETF를 이어서 관찰하세요', purpose: '시장 탐색과 같은 관심목록을 보존하고 실제 마스터·KIS REST 현재가를 비교한다.', actions: ['시장 탐색에서 추가·목록에서 해제', '이름·코드·시장 검색과 페이지 이동', '표시 종목 시세 갱신·상세 확인', '선택코드로 KIS 주문 화면 이동'], data: ['SQLite에 저장한 문자열 종목코드 배열', '실제 마스터·현재가·등락률·거래량·수신 시각'], failure: ['최초 연결 전에는 관심목록 미확인 표시·예시 종목 조회 없음', '빈 목록에서 시장 탐색 이동', '저장 실패 시 마지막 확인 목록과 실패 안내', '마스터 미확인·제외 코드 보존과 해제', '미수신·지연·조회 실패 표시', '영문 포함 코드는 주문 화면에서 기존 지원 제한 안내'], acceptance: ['최초 로딩·실패와 확인된 빈 목록 구분, 단절 후 마지막 목록 보존', '동일 종목 상세 재선택·닫기 시 초점 이동', '새로고침·서버 재시작 후 같은 목록, 중복 없음', '시장 탐색·관심종목의 저장 결과 일치', '현재 페이지 최대8종목 순차 조회·공통 캐시 재사용·숨김/이탈 중단', '수신값·시각 보존, 합성 가격으로 대체하지 않음', '선택코드를 /paper에 전달하고 자동 조회·주문 없음', '해당 변경 사용자 수용 형태와 SHA 기록; 장중 수용은 V01'], api: ['기존 /api/watchlist·/api/state와 SQLite Store', '/api/data/master', '/api/market/quote → inquire-price (KRX)'], phase: '관심목록 조회·저장' },
  { id: 'trade', work: {issue: 12, stage: '04 주문·위험', current: 'KIS 실제 시세·일봉을 기본 표시하고 DEMO 연습을 분리한다.', boundary: '시세 자동 조회와 주문 전송을 분리한다. KIS 주문은 /paper, 합성 체결은 mode=demo에서만 수행한다.', evidence: 'src/pages/LiveTrading.tsx'}, title: '트레이딩', group: '매매', subtitle: '실제 주가와 차트, 모의 주문으로 이어지는 흐름', purpose: 'KIS 실제 현재가·수정 일봉을 조회하고 선택 종목의 KIS 모의 주문 화면으로 이동한다. DEMO 연습은 별도 합성 자산을 사용한다.', actions: ['종목 선택·6자리 코드 조회·일봉 구간 선택', '조회 완료15초 후 자동 갱신; 숨김 탭 중지', '실패 시 수동 재조회와 이전 수신값 구분', '선택 종목코드를 유지한 /paper 이동', 'DEMO 탭에서 지정가 확인·접수와 미확인 요청 대조'], data: ['KIS 현재가·등락률·거래량·수신 시각', '실제 거래일별 수정 종가 최대100개', 'DEMO는 합성 시세·현금·보유·주문 원장 별도'], failure: ['최초 실패 시 합성 가격 대체 없음', '응답 종목 불일치·잘못된 가격·중복/역순 일봉 거부', '갱신 실패·오래됨·연결 끊김은 이전값 표시', '종목 변경 중 늦은 응답 폐기', 'DEMO 한도·현금·매도량 사전 안내와 저장소 오류 시 신규 접수 차단'], acceptance: ['기본 /trade에 실제 조회값과 거래일 차트 표시', '합성 원장·체결 엔진에 실제 시세를 덮어쓰지 않음', '숨김/언마운트/종목 전환에서 조회 중지·경합 방지', '자동 주문·취소·계좌 조회 없음', 'DEMO 기존 중복 방지·응답 미확인 복구 유지'], api: ['GET /api/state', 'POST /api/kis/market (조회만)', '/paper?code=종목코드 (이동)', 'POST /api/orders (명시 DEMO)'], phase: '실제 시세 · DEMO 연습 분리' },
  { id: 'orders', work: {"issue": 13, "stage": "04 주문·위험", "current": "KIS 모의 원장(현재·지난 실행) 기본 진입과 DEMO 연습 주문 관리를 2축으로 분리한다.", "boundary": "KIS 로컬 읽기는 최신 REST 대조가 아니다. KIS 주문 조작은 /paper(#14), WebSocket 갱신은 #19, 장중 실증은 #25다.", "evidence": "src/pages/Orders.tsx"}, title: '주문·체결', group: '매매', subtitle: '접수와 체결을 구분하고 주문을 관리하세요', purpose: 'KIS 저장 원장(현재·지난 실행)과 DEMO 연습 주문을 환경별로 분리하고 상태·출처·기간·식별자로 찾는다.', actions: ['KIS 모의(현재·지난 실행) / DEMO 2축 환경 선택', '종목명·코드·식별자·상태·방향·출처·유형·KST 기간·정렬 조합', 'DEMO 미체결 지정가 인라인 정정·취소·다음 봉 평가', 'KIS 로컬 원장 다시 읽기·단건 감사 타임라인 조회·종목을 유지한 /paper 이동', '현재 필터 결과 로컬 CSV·JSON 안전 내보내기'], data: ['주문·체결·잔량·진행률과 원래 주문일·로컬 요청 ID', 'DEMO 지정가·시장가·평균 체결가·수수료·거래세·출처', 'KIS 증권사 주문번호·접수/부분체결/체결/취소/불명·근거 기반 평균 체결단가·장전/전략 출처', '로컬 원장 읽기·주문별 KIS 확인·체결 근거 확인 3종 KST 시각 분리'], failure: ['취소·정정 경합 시 서버 거부(400/404/409) 후 최신 상태 표시, 응답 유실 시 결과 미확인 표시·자동 재전송 0회', '완료 주문 취소·정정 금지·미체결 취소 시 예약 반환', '원장 읽기 실패·잘못된 응답은 이전값 보존, 빈값과 구분·최초 미조회 내보내기 차단', '불명 자동 재전송 없음; KIS 변경은 /paper에서 명시 실행', 'KIS 수수료는 현재 원장 미제공(평균 체결단가는 검증된 체결금액 근거가 있는 주문만 표시, 근거 없으면 미확인)'], acceptance: ['종목·상태·방향·출처·기간 조건 결합, 빈 결과·조회 실패 구분', 'DEMO 취소/정정 경합(409 2종)·응답 유실 및 재시작·원래 주문일 대조 회귀', 'KIS 원장 GET·감사 타임라인·내보내기·원인 링크는 업무 API나 POST를 전송하지 않음', '실시간 수신 중단·대조 필요·지연 시세 표시; 실제 장중 수용은 #25', '사용자 수용 형태·대상 SHA 기록'], api: ['GET /api/state', 'POST /api/orders/revise · POST /api/orders/cancel (DEMO)', 'GET /api/kis/ledger · GET /api/kis/history (로컬 저장 원장만)', 'GET /api/kis/audit?requestId=...&view=timeline (현재 KIS 단건 온디맨드)', 'KIS 주문·취소·불명 복구는 /paper 경로'], phase: '환경별 주문 관리·저장 원장 조회' },
  { id: 'portfolio', work: {"issue": 16, "stage": "02 데이터·조회", "current": "DEMO와 KIS 모의 잔고를 분리하고 전체 응답·이전 성공값·미완전 상태를 표시한다.", "boundary": "화면 fixture 검증은 실제 계좌·장중 수용을 대신하지 않는다. 장중 통합은 #25다.", "evidence": "src/pages/Workspace.tsx"}, title: '포트폴리오', group: '매매', subtitle: '자산의 구성과 손익을 명확하게', purpose: 'KIS 모의와 DEMO를 분리해 현금·보유·평가손익·종목 비중과 데이터 완전성을 확인한다.', actions: ['환경 선택과 KIS 잔고 수동 새로고침', '보유종목 평가손익·비중 비교', '같은 환경의 종목 상세로 이동'], data: ['전체 페이지의 양수 보유량·평균매입가·현재가', '평가액 = 수량 × 현재가, 손익 = 평가액 − 매입금액', '화면 합계 = 예수금 + 보유 평가액, KIS 계좌 총평가액은 별도 참고값', '관측·최종 전체 성공 시각·조회 페이지'], failure: ['페이지 실패·로딩·오래됨은 이전 전체 성공값으로 표시', '조회 전 금액은 0원으로 표시하지 않음', '현재가 누락/0은 평가 불가, 전체 합계·비중 산출 불가', '총자산 0은 비중 산출 불가'], acceptance: ['전체 페이지 합계·비중·손익 수식 일치', '0수량 제외·현재가 누락·총자산0 처리', 'DEMO/KIS 자산 분리·상세 이동은 자동 주문 없음', '화면 수용 형태·대상 SHA 기록, 장중 통합 수용은 V01'], api: ['POST /api/kis/check', 'inquire-balance (VTTC8434R)', 'GET /api/state (공통 상태)'], phase: '계좌 조회' },
  { id: 'strategies', work: { issue: 22, stage: '05 자동매매', current: 'RSI 무인 등반·자율 전략/적응형 리스크 제한 진화 7탭 전략 스튜디오(개요·진화 랩·게놈 빌더·가드레일 Ablation·검증 랩·아레나·승격·운영 전략)와 기존 DEMO/KIS 운영 전략 저장·실행을 함께 제공한다.', boundary: 'Plane R 무제한 탐색·Plane A DEMO Shadow Arena·PromotionGuard 심사는 주문 API(/api/kis/order, /api/kis/strategies/run)를 호출하지 않는다. Plane L 실거래는 코드 경로 부재로 영구 잠금이며, KIS 모의 계약은 /settings/trading에서만 별도 승인한다.', evidence: 'src/pages/Research.tsx' }, title: '전략 스튜디오', group: '전략 연구', subtitle: 'RSI 무인 등반 · 자율 전략·적응형 가드레일 진화 연구실', purpose: 'Plane R 무제한 탐색, 실패 기반 가드레일 유도, U/H/E Paired Ablation, Purged WFO/CPCV, DEMO Shadow Arena, PromotionGuard 심사 및 기존 DEMO·KIS 운영 전략 관리를 7개 탭으로 통합한다.', actions: ['원클릭 진화 라운드 실행·일시정지·재개·중단·스테핑 스톤 분기', '20종 신호·5종 사이징·무제한↔15종 적응형 가드레일 게놈 빌더 및 Diff 비교', 'U/H/E 3팔 Paired Ablation·95% CI·LOO 기여도·Purged WFO·CPCV·비용 스트레스 검증', 'DEMO Shadow Arena 토너먼트·PromotionGuard 승격 후보 판정 및 /settings/trading 이동', '기존 DEMO 합성 봉·KIS 모의 저장 전략 관리 및 평가 이유 추적'], data: ['누적 시행 수(N_cumulative)·등록 게놈·로컬 bwrap RSI 등반 기록·데이터 표본 진단', '파레토 6대 지표 벡터·계통수·U/H/E 3팔 자산곡선·블록 부트스트랩 95% CI', 'Purged WFO 폴드 OOS·CPCV 진단 전용 표·PSR/이중 DSR·비용 ×1/×2/×3 스트레스', 'Arena 리더보드·finalLedgerHash·PromotionGuard 사유 코드·읽기 전용 compatibleContractDto'], failure: ['관측 일봉 756거래일 미만은 INSUFFICIENT_DATA 정직 배지 표시·합성 데이터셋 승격 영구 거부', '전역 긴급정지(risk.halted) ON 시 오프라인 연구만 허용, Arena·승격·주문 전면 차단', 'Plane L 실거래 영구 잠금(aria-disabled=true) 및 주문 버튼 0건 유지', 'CAS expectedRevision 충돌·422 DATASET_UNIVERSE_MISMATCH·기존 운영 전략 검증 오류 정직 표시'], acceptance: ['기존 DEMO/KIS 전략 스튜디오·다중 규칙·포트폴리오·백테스트 E2E 100% 무회귀 통과', '고정 시드 결정론 챔피언 해시 일치·새로고침 보존·중단 시 부분 결과 보존', '계통수 키보드 탐색 및 스테핑 스톤 분기·U/H/E Ablation SVG·Arena/승격 사유 코드 실증', '전역 긴급정지 연동·Live 영구 잠금·390px 모바일 오버플로 0·터치 타깃 44px 이상'], api: ['POST /api/strategies', 'GET /api/research/overview · /datasets · /rsi-runs', 'POST /api/research/runs · /pause · /resume · /cancel · /branch · /candidates', 'GET /api/research/genomes · /ablation/:id · /candidates', 'POST /api/research/arena/start · /step · /cancel'], phase: 'RSI 자율 진화·적응형 가드레일·자동매매' },
  { id: 'backtest', work: {"issue": 21, "stage": "03 조회·주문 계약", "current": "저장 일봉의 기간·출처·정책을 고정하고 실험 저장·재현을 제공한다. DEMO 실험은 별도다.", "boundary": "저장 fixture의 재현은 실제 KIS 일봉 수집·공식 거래일 달력·수익성 검증을 뜻하지 않는다.", "evidence": "src/pages/Research.tsx"}, title: '백테스트', group: '전략 연구', subtitle: '비용과 가정을 드러내는 실험', purpose: '저장 일봉의 기간·출처·정책을 고정하고 과거 순서대로 계산해 구현과 비용 영향을 검토한다.', actions: ['KIS 저장 일봉 또는 DEMO 합성 선택', '수집 ID·기간·수정주가 정책·규칙·자금·비용 설정', '실험 입력·결과 저장 및 불러오기', '고정 입력 재현 검증·곡선·거래내역 확인'], data: ['수집 기준일·입력 달력·봉 수·조정 정책', '입력 SHA256·엔진 버전·저장 결과', '수익률·최대낙폭·수수료·슬리피지·체결 횟수'], failure: ['부분 수집·달력 미대조·누락·중복·정책 불일치 거부', '기간 오류·장기+2봉 미만·0 가격/거래량 거부', '목록 조회·실험 저장·불러오기 실패와 빈 상태 구분', '입력 해시 불일치·재현 불일치 표시'], acceptance: ['종가 신호는 다음 봉 시가 체결; DEMO 다음 종가 가정과 분리', '미래 봉 변경이 과거 거래·자산에 영향 없음', '비용 차감·낙폭 수식과 SQLite 재시작 재현 검증', '세금·배당·기업행사·유동성 제외 및 수정주가 비PIT 한계 표시', '화면 수용 형태·대상 SHA 기록; 장중 통합은 V01'], api: ['GET /api/data/daily', 'POST /api/backtest/daily', 'GET /api/backtest/experiments[/id]', 'POST /api/backtest/replay', 'DEMO POST /api/backtest; 원천 C02 inquire-daily-itemchartprice'], phase: '저장 입력 실험' },
  { id: 'risk', work: {"issue": 11, "stage": "04 주문·위험", "current": "공유 한도 저장·긴급정지와 DEMO 기준 사용량·손실을 표시한다.", "boundary": "환경별 한도 설명과 재개 조건은 #11, KIS 전략 경로 검증은 #22의 범위다.", "evidence": "src/pages/Operations.tsx"}, title: '위험관리', group: '운영', subtitle: '매매 전에 작동하는 한도', purpose: 'DEMO·KIS 모의의 공통 한도와 환경별 사용량·손실 기준을 구분하고 안전한 정지·재개를 제어한다.', actions: ['한도 저장·폴링과 저장 대기 중 편집 보존', '신규 주문 긴급정지', '미체결 확인·불명 해소 후 재개', 'DEMO/KIS 사용량과 차단 이유 확인'], data: ['주문 1건 금액·보유 평가액·미체결 예약액', '환경별 손실 기준·조회시각·미확인 상태', '불명/전송 중 건수·위험관리 이벤트'], failure: ['클라이언트 우회 재개도 서버에서 불명/전송 중 차단', '기접수 주문은 자동 취소하지 않음', 'KIS 미조회·오래됨·평가 불가를 0으로 표시하지 않음'], acceptance: ['DEMO 수동·전략 공통 한도와 매도 예약 수량', '긴급정지 저장·재시작 후 유지', '불명 해소 전 재개 금지', '저장 중 새 편집 보존', 'KIS 전략도 수동과 같은 위험 검사 적용 · 장중 통합 실증은 #25'], api: ['GET /api/state (로컬 위험 스냅샷·업무API 호출 없음)', 'POST /api/risk', 'POST /api/risk/halt'], phase: '주문 통제' },
  { id: 'journal', work: {"issue": 23, "stage": "01 기반", "current": "종목·메모를 로컬 SQLite에 저장·검색하고 입력 본문을 텍스트로 표시한다.", "boundary": "일지 기록은 주문 승인·실제 체결 증거가 아니다. 첨부·편집은 범위 밖이다.", "evidence": "src/pages/Operations.tsx"}, title: '매매일지', group: '운영', subtitle: '판단과 결과를 함께 기록', purpose: '거래한 이유와 다음에 바꿀 행동을 로컬에 보존한다.', actions: ['종목·메모 추가', '본문·종목코드로 지난 기록 검색'], data: ['기록 시각·종목·본문', '체결 이력과 별도 보존'], failure: ['빈/공백·2,000자 초과·미지원 종목 거부', '저장 실패 안내·작성 메모 보존', '최초 빈 기록과 검색 결과 없음 구분'], acceptance: ['새로고침·서버 재시작 후 저장 기록 보존', 'HTML 문자열을 코드로 실행하지 않음', '저장 실패 시 성공 표시 없음', '저장 응답 대기 중 새로 작성한 메모 보존'], api: ['POST /api/journal', 'GET /api/state의 journal · 로컬 SQLite'], phase: '기록' },
  { id: 'alerts', work: {issue: 17, stage: '04 주문·위험', current: 'DEMO·공통 위험·KIS REST 연결/감사 이력을 중요도별로 표시하고 읽음과 원인 화면 이동을 제공한다.', boundary: 'WebSocket 연결·수신 중단·REST 대조 이벤트는 #19에서 연결한다. 외부 발송과 실제 장중 실증은 수행하지 않는다.', evidence: 'src/pages/Operations.tsx'}, title: '알림·이벤트', group: '운영', subtitle: '주문과 운영 상태의 변화를 확인하세요', purpose: '주문·차단·대조·불명 복구·연결·위험 이벤트를 시간순으로 확인하고 원인 화면으로 이동한다.', actions: ['중요도 필터', '모두 읽음', '원인 화면 이동과 요청 ID 대조'], data: ['최근 최대1000건의 안정된 이벤트 ID·시각·중요도·환경', 'KIS 감사 action·전후 상태·내부 요청 UUID', '서버 원문과 계좌 식별값을 제외한 안전한 분류'], failure: ['읽음 저장 실패 시 미읽음 보존', '빈 기록과 필터 결과 없음 구분', '로컬 상태 실패 시 변경 차단', '외부 알림 발송 없음; 실시간 중단 시 REST 대조 필요 표시'], acceptance: ['동일 감사 ID의 반복 조회는 같은 이벤트', '반복 연결 결과 중복 없음, 실패/복구 전환은 보존', '읽음 상태 SQLite 재시작 보존, 새 감사는 미읽음', '원인 링크는 화면 이동만 수행', '사용자 수용 형태·대상 SHA 기록; 장중 통합은 #25'], api: ['GET /api/state의 realtime·events', 'POST /api/events/read', '기존 paper_audit 투영; 읽기에서 KIS 호출 없음'], phase: '운영 이력 조회' },
  { id: 'data', work: {"issue": 15, "stage": "02 데이터·조회", "current": "공개 마스터·저장 KIS 일봉·DEMO 데이터를 분리하고 수집 범위·품질 한계를 표시한다.", "boundary": "공개 마스터3962 실조회와 실제 KIS 일봉·공식 달력 검증은 별개다. 저장 fixture로 실수집 성공을 주장하지 않는다.", "evidence": "src/pages/DataInventory.tsx"}, title: '데이터 상태', group: '운영', subtitle: '분석 전에 저장 범위와 품질부터 확인', purpose: '공개 마스터·KIS 모의 일봉·DEMO 합성을 분리하고 저장 범위와 품질의 한계를 확인한다.', actions: ['실시간 시세 신선도·통보 수신·REST 대조 상태 확인', '저장 상태 조회·실패 후 재조회', '수집 ID·종목·정책별 기록 선택', '실제 저장 거래일·누락·빈 구간 펼치기', '시장 탐색·화면 계약·공식 출처로 이동'], data: ['요청·응답 저장·미수집 범위와 실제 거래일', '수정주가/원주가·수집 기준일·출처', '누락·평일 후보·예상 밖 거래일·중복 제거·빈 응답', '최근 시도·기록 전체 성공·동일 종목정책 마지막 전체 성공'], failure: ['부분 수집·수집 실패와 조회 실패 구분', '실패 시 이전 자료·성공 시각 보존, 최신 확인으로 표시하지 않음', '달력 미제공·불일치와 구간 수집 종료 구분', '빈 저장소·잘못된 응답·선택 전환 중 지연 응답', '입력 달력 출처 진위를 공식 인증으로 표시하지 않음'], acceptance: ['합성 120봉을 실제 과거로 표시하지 않음', '공개 마스터·KIS 저장 일봉·합성 분리', '누락 구간·중복·정책·마지막 성공 확인', '저장 조회에서 수집·주문을 자동 실행하지 않음', '해당 화면 수용 형태·대상 SHA 기록; 장중 통합은 V01'], api: ['GET /api/state의 realtime (수신시각·대조시각·비밀값 제외)', 'GET /api/data/master', 'GET /api/data/daily', 'GET /api/data/daily/:id', 'C02 저장: inquire-daily-itemchartprice; 당일분봉은 범위 밖'], phase: '데이터 품질 조회' },
  { id: 'settings', work: {"issue": 8, "stage": "02 데이터·조회", "current": "필수 설정·토큰·전체 잔고의 단계별 상태와 실패 복구 안내를 제공한다.", "boundary": "변수 존재는 Infisical 출처·권한 증명이 아니다. 비밀값은 서버만 사용하며 실제 연결 증거는 이슈에서 확인한다.", "evidence": "src/pages/Operations.tsx"}, title: '연결·설정', group: '운영', subtitle: '한국투자증권 모의 계좌의 연결과 잔고를 확인합니다.', purpose: '서버 필수 값·KIS 토큰 발급·전체 잔고 조회를 단계별로 확인하고 실패를 복구한다. 환경변수 존재와 Infisical 출처·권한 검증을 구분한다.', actions: ['서버 상태 새로고침', '모의 잔고 조회와 실패 후 재조회', 'Infisical 연결 설정 방법 확인'], data: ['필수 변수 존재·계좌 형식과 미주입 항목 이름만 공개', '토큰 최근 성공·재확인·인증 갱신 대기 시각', '잔고 페이지 수·최종 전체 성공 시각·모의 잔고'], failure: ['미주입·설정 형식·만료·인증 권한·호출제한·네트워크·서비스·응답 계약·기타 거부를 구분하고 복구 안내', '주입 출처 미확인과 로컬 서버 상태 불명을 성공으로 표시하지 않음', '부분실패·오래됨·재조회 중에는 이전 전체 성공값으로 표시', '실전 환경·평문 비밀 파일로 자동 대체 금지'], acceptance: ['비밀값이 HTML/API/로그에 없음', '토큰 실제 응답 전 인증 성공과 잔고 전체 응답 전 조회 성공 표시 없음', '토큰 재사용·만료 갱신과 GET 재시도 1회 상한 유지', '화면 사용자 수용 답변과 대상 SHA를 이슈에 기록', '전 화면 DEMO/KIS 출처·관측·최종 성공·긴급정지 표시'], api: ['GET /api/state (KIS 호출 없음)', 'POST /api/kis/check', '/oauth2/tokenP', 'inquire-balance (VTTC8434R)'], phase: 'KIS 모의 연결' },
  { id: 'design', work: {"issue": 24, "stage": "01 기반", "current": "15개 화면의 설계·이슈·단계·구현 근거와 프로젝트 지도 초안을 탐색한다.", "boundary": "진행 상태와 수용 증거는 GitHub에서 확인한다. 초안 저장·복사·다운로드는 AI 실행·승인이 아니다.", "evidence": "src/pages/Design.tsx"}, title: '설계실', group: '프로젝트', subtitle: '무엇을, 왜, 어떤 순서로 만드는가', purpose: '15개 화면의 목표 계약과 현재 동작을 이슈·단계·API·완료 기준·근거로 연결한다.', actions: ['전체 화면과 연결 이슈·구현 근거 탐색', '키보드·모바일로 설계 주제·주문 단계 선택', '공식 출처·개발 계획·GitHub 진행 상태 확인', '프로젝트 지도에서 로컬 수정 요청 초안 저장'], data: ['사용자 확정 요구', '공식 조사·설계 판단·현재 코드의 동작 범위', '화면별 GitHub 이슈·단계·후속 검증 경계'], failure: ['목표 계약·코드 존재를 KIS 실증이나 완료로 오인하지 않음', '진행 상태는 GitHub에서만 확인', '잘못된 주제·단계 URL은 기본 선택으로 복구', '지도 저장 제한 시 입력을 유지하고 다운로드 안내'], acceptance: ['15개 화면과 15개 이슈·단계·API·완료 기준·근거 연결', 'DEMO/KIS/후속 작업과 현재 동작을 구분', '초안 저장·복사·다운로드는 AI 실행·승인 아님', '키보드·모바일 선택과 새로고침 탐색 유지', '화면 수용 형태와 대상 SHA는 #24, 장중 통합 수용은 #25에 기록'], api: ['정적 설계 레지스트리', 'GitHub 이슈·Project 외부 링크', '프로젝트 지도 localStorage (AI·주문 API 호출 없음)'], phase: '설계·추적' },
  { id: 'paper', work: { issue: 14, stage: '04 주문·위험', current: 'KIS 모의 주문 확인·요청 보존·저장 원장·명시적 불명 복구를 제공한다.', boundary: '웹 정정취소는409 차단 유지. 실제 장중 접수·체결·부분체결·불명 복구와 사용자 수용은 #25에서 별도 확인한다.', evidence: 'src/pages/Paper.tsx' }, title: 'KIS 모의 매매', group: 'KIS 연결', subtitle: '실제 모의 계좌와 시세를 별도로 연결', purpose: 'DEMO와 분리한 KIS 모의 주문 입력·접수·원장 대조 및 불명 복구의 확인 화면이다.', actions: ['종목 맥락을 유지한 수동 시세·계좌·주문 조회', '고유 요청 ID와 고정 주문 내용을 확인 후 전송', '응답 미확인 요청의 저장 원장 대조·동일 요청 확인', '원래 거래일의 유일 후보를 앱과 확인한 뒤 명시적 불명 복구', '서버 당일 설정 후 실시간 수신 시작·정지·REST 대조'], data: ['시세 수신 시각·일봉 거래일·계좌 성공값', '요청 ID·주문번호·거래일·접수/부분체결/체결/취소/거부/불명', '복구 근거 시각·후보 주문 내용·체결/잔량'], failure: ['조회 중 편집 가격·수량 보존, 이전 종목 응답 폐기', '응답 미확인 요청은 탭 저장소에 내용과 ID 보존, 새 주문 차단', '자동 재전송 없음; 명시적 동일 요청은 서버 멱등 처리', '원장 오류·저장소 오류 시 새 주문 차단', '복구 후보 없음·다수·만료·불일치는 불명 유지', '웹 정정취소409·실전 전환 없음·기존 고정 승인 유지', '실시간 시작 후 끊김·재시작·지연·대조 중 신규 주문 차단', '구독 종목 불일치·거래정지 시 주문 확인/전송 비활성화; 큐에서 만료된 신호 전송 차단'], acceptance: ['격리 브라우저에서 요청 내용·ID 새로고침 보존 및 입력 보존', 'fake transport/격리DB로 동일 ID 중복 방지·재시작·상태 전이·복구 확인', '모바일 확인 조작·오류와 빈 결과 구분', '실제 KIS 대조·체결 증거 및 사용자 수용은 별도 기록'], api: ['GET /api/kis/ledger (로컬 저장 원장)', 'POST /api/kis/market, /api/kis/orders, /api/kis/order', 'POST /api/kis/recovery/inspect, /api/kis/recovery/confirm', 'C03 모의 서비스; 웹 cancel/revise409 유지', 'POST /api/kis/realtime/start·stop·reconcile; GET /api/state의 realtime'], phase: 'KIS 모의 주문·대조·복구' },
];

/** 초보자용 쉬운 전략(`/strategies-easy`) 독립 화면 명세(기존 15개 설계실 기준 `screens` 배열은 불변 유지). */
export const easyStrategiesScreenSpec: ScreenSpec = {
  id: 'strategies-easy',
  title: '쉬운 전략',
  group: '전략 연구',
  subtitle: '자동차 계기판처럼 한눈에 보고, 쉬운 말로 이해하고, 모의 계좌에 안전하게 담아 보세요',
  purpose: '전문 퀀트 용어 없이 신호등·균형형 100점 점수·원금 시뮬레이터로 전략을 이해하고, 2단계 확인으로 연습용 DEMO와 KIS 모의계좌에 전략을 등록·관리한다.',
  actions: [
    '연습용 DEMO ↔ KIS 모의계좌 환경 전환 및 URL 동기화',
    '즉시 반응형 원금 시뮬레이터(500만/1,000만/3,000만 원 프리셋 및 직접 입력)',
    '2단계 확인 모달 기반 DEMO 전략 ON/OFF 및 초보용 프리셋·검증 후보 모의 등록',
    '오른쪽 슬라이드 상세 패널(3줄 번역·매매 이유 타임라인·전문가 수치 접힘 영역)',
    '전문가 스튜디오(`/strategies`) 상호 전환',
  ],
  data: [
    'GET /api/state 등록 전략·긴급정지·종목 기준가',
    'GET /api/research/overview · /candidates · /genomes · /paper-feedback · /ai-alpha/head-to-head',
  ],
  failure: [
    '전역 긴급정지(risk.halted) 활성 시 경고 배너 표시 및 모든 ON/OFF·추가 버튼 잠금',
    '성적 표본이 없을 때 임의 수치 날조 없이 정직한 표본 수집 안내 표시',
    '실거래 승격(Plane L) 영구 잠금 배지 및 전문가 스튜디오 링크 안내',
  ],
  acceptance: [
    '기존 `/strategies` 8개 탭·API 계약 100% 무회귀 유지',
    '20종 신호·16종 규칙 3줄 일상 한국어 번역 누락 0건',
    '2단계 확인 취소 시 POST 0건·확인 시에만 호출',
    '1440px 데스크톱·390px 모바일 가로 넘침 0px 및 콘솔 오류 0건',
  ],
  api: [
    'GET /api/state',
    'GET /api/research/overview · /candidates · /genomes · /paper-feedback · /ai-alpha/head-to-head',
    'POST /api/strategies/toggle',
    'POST /api/strategies',
  ],
  phase: '초보자용 쉬운 전략 대시보드',
  work: {
    issue: 22,
    stage: '05 자동매매',
    current: '자동차 계기판·원금 시뮬레이터·초보용 프리셋·검증 통과 추천 후보·슬라이드 3줄 해설을 제공한다.',
    boundary: '실거래(Plane L) 조작 및 KIS 실시간 주문 실행 API 호출을 금지하며, 모의 환경(DEMO/KIS 모의) 등록과 DEMO ON/OFF만 수행한다.',
    evidence: 'src/pages/EasyStrategies.tsx',
  },
};

/** 팔란티어 3D/4D 라이브 디지털 트윈(`/ontology`) 독립 화면 명세(기존 `screens` 15개 불변 유지). */
export const ontologyScreenSpec: ScreenSpec = {
  id: 'ontology',
  title: '온톨로지 3D/4D',
  group: '프로젝트',
  subtitle: '5층 아키텍처·실시간 텔레메트리·4D 장애 파급과 안전 게이트를 한눈에 탐색하는 라이브 디지털 트윈',
  purpose: '전략·리스크·주문 상태머신·KIS 4레인 IPC·원장 DB·4대 Hard Gate·4평면의 인과 구조와 실시간 상태를 3D/4D로 시각화하고, 각 노드의 실제 운영 화면으로 즉시 이동한다.',
  actions: [
    '5층 유리 데크 3D/2.5D 탐색, 원근 3D ↔ 직교 CAD 전환, 층간 분해(1.0x~2.2x)',
    '원클릭 프레젠테이션 모드(금액·수량·보유 종목명 즉시 마스킹)',
    '4D 하루 장 운영 타임라인(6단계)·실전 장애 파급 시뮬레이션(4종)·자유 영향 반경(Blast)·최단 경로',
    '이중 3D 위성 전개(실시간 개체 위성 ↔ 아키텍처 모듈 위성) 및 실제 운영 화면 원클릭 이동',
    '전체화면 브리핑 모드(Escape 종료·포커스 복귀)',
  ],
  data: [
    'WorkbenchContext 실시간 상태 재사용(중복 /api/state 폴링 0건)',
    '마운트 한정 읽기 전용 GET 보조 요약(/api/kis/ledger 상태 건수·/api/research/ai-alpha/latest-scores·/api/research/alpha-forward-paper)',
  ],
  failure: [
    'WebGL 미지원·컨텍스트 유실 시 무의존성 2.5D Canvas 폴백 자동 전환(콘솔 오류 0건)',
    '계좌 식별값·주문 식별자·토큰 등 민감 정보 노출 0건 화이트리스트 필터링',
    '100% 읽기 전용(POST/PUT/DELETE 호출 0건 · 실거래 Plane L 영구 잠금 유지)',
  ],
  acceptance: [
    'server/ 무변경(0바이트) 및 screens(15개)·GUIDE_SCREEN_CARDS(16개)·/strategies-easy 1순위 순서 불변',
    '메인 번들 index-*.js에 three 0바이트 지연 분리 및 devDependencies 배치로 Docker 런타임 무비대화',
    '1440px 데스크톱·390px 모바일 가로 넘침 0px, 프레젠테이션 마스킹, 4D 시뮬레이션·위성·화면 이동 검증',
  ],
  api: [
    'GET /api/state (WorkbenchContext 재사용)',
    'GET /api/kis/ledger (상태 건수 집계 전용)',
    'GET /api/research/ai-alpha/latest-scores',
    'GET /api/research/alpha-forward-paper',
  ],
  phase: '3D/4D 라이브 디지털 트윈',
  work: {
    issue: 547,
    stage: '05 자동매매',
    current: '5층 3D/4D 라이브 디지털 트윈·이중 3D 위성·4종 장애 파급·프레젠테이션 마스킹·2.5D 폴백을 제공한다.',
    boundary: '100% 프론트엔드 읽기 전용 화면이며 백엔드·주문·KIS 실행 경로 변경이 없다.',
    evidence: 'src/pages/Ontology.tsx',
  },
};
