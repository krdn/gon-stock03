import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Plus, Search, X } from 'lucide-react';
import type { MasterDataSnapshot } from '../../shared/market-data';
import { searchQuickAddCandidates } from '../pages/watchlist-helpers';

/**
 * `/watchlist` 전용 기본 접힘 빠른 종목 추가 드로어.
 * 이미 메모리에 로드된 `data.instruments` / `data.removed`만 검색해 추가 조회 API 호출 0건을 보장한다.
 * 최대 8건의 후보를 표시하며 클릭 1회로 `POST /api/watchlist` 등록을 요청한다.
 */
export function WatchlistQuickAdd({
  drawerId,
  data,
  watchlistSet,
  available,
  serverConfirmed,
  busy,
  loadingMaster,
  onAdd,
  onClose,
}: {
  drawerId: string;
  data: MasterDataSnapshot;
  watchlistSet: ReadonlySet<string>;
  available: boolean;
  serverConfirmed: boolean;
  busy: boolean;
  loadingMaster: boolean;
  onAdd: (code: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const candidates = useMemo(
    () => searchQuickAddCandidates(data, query, watchlistSet, 8),
    [data, query, watchlistSet],
  );

  function handleKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    }
  }

  const canWrite = serverConfirmed && available && !busy;

  return (
    <section
      id={drawerId}
      className="watchlist-quick-add"
      role="region"
      aria-label="관심종목 빠른 추가"
      onKeyDown={handleKeyDown}
    >
      <div className="watchlist-quick-add-head">
        <div>
          <h3>빠른 종목 추가</h3>
          <p className="muted tiny">
            이미 불러온 마스터({data.instruments.length.toLocaleString('ko-KR')}종목) 메모리 검색 · 추가 API 0건 · 최대 8건 표시
          </p>
        </div>
        <button type="button" className="button secondary small-button" onClick={onClose}>
          <X size={13} aria-hidden="true" />
          닫기
        </button>
      </div>

      <div className="watchlist-quick-add-bar">
        <label className="search-field watchlist-quick-add-field">
          <Search size={15} aria-hidden="true" />
          <input
            ref={inputRef}
            aria-label="빠른 추가 종목 검색"
            placeholder="추가할 종목명·코드·ISIN·섹터 입력 (예: 삼성전자, 005930)"
            value={query}
            onChange={event => setQuery(event.target.value)}
          />
        </label>
        {query && (
          <button
            type="button"
            className="button quiet small-button"
            onClick={() => {
              setQuery('');
              inputRef.current?.focus();
            }}
          >
            입력 지우기
          </button>
        )}
      </div>

      {!serverConfirmed && (
        <p className="muted tiny watchlist-quick-add-note">
          로컬 서버 첫 연결 확인 전에는 관심종목을 추가할 수 없습니다.
        </p>
      )}
      {serverConfirmed && !available && (
        <p className="muted tiny watchlist-quick-add-note">
          로컬 서버 오프라인 상태입니다. 연결 복구 후 관심종목을 추가할 수 있습니다.
        </p>
      )}

      {query.trim() === '' ? (
        <p className="muted tiny watchlist-quick-add-note">
          {loadingMaster && data.instruments.length === 0
            ? '종목 마스터를 불러오는 중입니다.'
            : '종목명이나 6자리 코드를 입력하면 마스터에서 최대 8건을 바로 찾아 1클릭으로 등록합니다.'}
        </p>
      ) : candidates.length === 0 ? (
        <p className="muted tiny watchlist-quick-add-note">
          일치하는 마스터 종목이 없습니다. 철자·코드를 확인하거나 마스터 갱신 후 다시 검색하세요.
        </p>
      ) : (
        <ul className="watchlist-quick-add-list" aria-label="빠른 추가 검색 결과">
          {candidates.map(item => {
            const { row, removed, alreadySaved, alphanumeric, category } = item;
            const disabled = !canWrite || removed || alreadySaved;
            return (
              <li key={row.code} className="watchlist-quick-add-item">
                <div className="watchlist-quick-add-info">
                  <strong>{row.name}</strong>
                  <small>
                    {row.code} · {category}
                    {!removed && row.sector ? ` · ${row.sector}` : ''}
                  </small>
                  <div className="market-row-badges">
                    {alreadySaved && <span className="market-badge demo">이미 등록됨</span>}
                    {removed && <span className="market-badge muted-tag">마스터 제외 · 추가 불가</span>}
                    {!removed && row.tradingHalted && <span className="market-badge danger">거래정지 (마스터)</span>}
                    {!removed && row.liquidation && <span className="market-badge warn">정리매매 (마스터)</span>}
                    {alphanumeric && <span className="market-badge alpha">영문코드</span>}
                  </div>
                </div>
                <button
                  type="button"
                  className={`button small-button ${alreadySaved || removed ? 'quiet' : 'primary'}`}
                  aria-label={`${row.name} 관심 빠른 추가`}
                  disabled={disabled}
                  onClick={() => onAdd(row.code)}
                >
                  {alreadySaved ? (
                    '이미 등록됨'
                  ) : removed ? (
                    '추가 불가'
                  ) : (
                    <>
                      <Plus size={13} aria-hidden="true" />
                      추가
                    </>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
