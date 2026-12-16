import { useEffect, useMemo, useRef, useState, type Dispatch, type FormEvent, type SetStateAction } from 'react';
import { useNavigate } from 'react-router-dom';
import { FlaskConical, Link2 } from 'lucide-react';
import { codeSchema, resolveStrategyRevision } from '../../../shared/contracts';
import { masterCodeSchema, type MasterDataSnapshot } from '../../../shared/market-data';
import { isPortfolioRule } from '../../../shared/portfolio-rules';
import { useWorkbench } from '../../context';
import { Panel } from '../ui';
import {
  badNumberMessage,
  buildKisPaperInstrumentPool,
  buildRuleAndOverlay,
  defaultEditorDraft,
  demoFormBlockReason,
  findBadNumberInput,
  isDemoRuleSupported,
  isKisBasicSmaSlowExceeded,
  isKisRealtimeFormSupported,
  isKisTickSmaForm,
  isMasterRowEligibleForStrategy,
  isPortfolioKind,
  isSameRuleForm,
  kisFormBlockReason,
  type RuleFormState,
  type StrategyEditorDraft,
  type StrategyEnvironment,
  type StrategyTransferDraft,
} from '../../pages/research-rule-form';
import { RuleConfigSection } from './RuleConfigSection';

/** 다중 전략 규칙·프리셋·오버레이 작성, 기존 전략 수정 및 `/backtest` 초안 전달 에디터. */
export function StrategyEditor({
  environment,
  onSaved,
  draft,
  setDraft,
  masterData,
  masterLoading = false,
}: {
  environment: StrategyEnvironment;
  onSaved: (id: string) => void;
  draft: StrategyEditorDraft;
  setDraft: Dispatch<SetStateAction<StrategyEditorDraft>>;
  masterData?: MasterDataSnapshot | null;
  masterLoading?: boolean;
}) {
  const { state, act, busy, available, server, status } = useWorkbench();
  const navigate = useNavigate();
  const formRef = useRef<HTMLFormElement>(null);
  const [masterQuery, setMasterQuery] = useState('');
  const {
    name,
    code,
    ruleForm,
    evidence,
    qty,
    attempted,
    formError,
    draftSourceCode,
    editingId,
    editingExpectedRevision,
    editingEnvironment,
  } = draft;

  const isKisEnv = environment === 'kis-paper';
  const isEditing = Boolean(editingId && (editingEnvironment ?? environment) === environment);
  const editingTarget = isEditing ? state.strategies.find(s => s.id === editingId) : undefined;
  const editingActiveBlocked = Boolean(isEditing && editingTarget?.active);

  useEffect(() => {
    if (editingId && editingEnvironment && editingEnvironment !== environment) {
      setDraft(prev => ({
        ...prev,
        editingId: undefined,
        editingExpectedRevision: undefined,
        editingEnvironment: undefined,
      }));
    }
  }, [editingId, editingEnvironment, environment, setDraft]);

  const portfolioMode = isPortfolioKind(ruleForm.kind);
  const portfolioPrimaryCode = ruleForm.portfolioAssets[0]?.trim().toUpperCase() ?? '';
  const instruments = server ? state.instruments : [];

  const kisPool = useMemo(
    () =>
      buildKisPaperInstrumentPool({
        stateInstruments: instruments,
        masterData,
        selectedCode: code,
        searchQuery: masterQuery,
      }),
    [instruments, masterData, code, masterQuery],
  );

  const eligibleMasterCount = useMemo(() => {
    if (!masterData?.instruments.length) return 0;
    const removedSet = new Set(masterData.removed.map(r => r.code));
    return masterData.instruments.filter(r => !removedSet.has(r.code) && isMasterRowEligibleForStrategy(r)).length;
  }, [masterData]);

  const hasSelectableInstruments = isKisEnv ? kisPool.allValidCodes.size > 0 : instruments.length > 0;
  const noSelection = !available
    ? status.phase === 'loading'
      ? '종목 목록 조회 중'
      : '종목 목록 미확인'
    : hasSelectableInstruments
      ? '종목을 선택하세요'
      : '저장 가능한 종목 없음';
  const validCode = portfolioMode
    ? true
    : isKisEnv
      ? Boolean(server && kisPool.allValidCodes.has(code))
      : instruments.some(i => i.code === code);

  const extraMasterMatches = useMemo(() => {
    if (!isKisEnv) return [];
    const coreCodeSet = new Set(kisPool.coreOptions.map(c => c.code));
    return kisPool.searchResults.filter(
      opt => !coreCodeSet.has(opt.code) && opt.code !== kisPool.selectedMasterOption?.code,
    );
  }, [isKisEnv, kisPool]);

  const ruleCodeOptions = useMemo(() => {
    if (!isKisEnv) return instruments.map(i => ({ code: i.code, name: i.name }));
    const seen = new Set<string>();
    const combined: { code: string; name?: string }[] = [];
    for (const item of [
      ...kisPool.coreOptions,
      ...(kisPool.selectedMasterOption ? [kisPool.selectedMasterOption] : []),
      ...kisPool.searchResults,
    ]) {
      if (seen.has(item.code)) continue;
      seen.add(item.code);
      combined.push({ code: item.code, name: item.name });
    }
    return combined;
  }, [isKisEnv, instruments, kisPool]);

  const invalidPeriods =
    attempted &&
    ruleForm.kind === 'ma_crossover' &&
    ruleForm.fast !== '' &&
    ruleForm.slow !== '' &&
    Number(ruleForm.fast) >= Number(ruleForm.slow);
  const unit = environment === 'kis-paper' && isKisTickSmaForm(ruleForm) ? '이벤트' : '봉';
  const demoUnsupported = environment === 'demo' && !isDemoRuleSupported(ruleForm);
  const kisSlowExceeded = environment === 'kis-paper' && isKisBasicSmaSlowExceeded(ruleForm);
  const kisUnsupported = environment === 'kis-paper' && !isKisRealtimeFormSupported(ruleForm) && !kisSlowExceeded;
  const alphanumericDraftCode = Boolean(!portfolioMode && draftSourceCode && !codeSchema.safeParse(draftSourceCode).success);

  function focusField(fieldName?: string) {
    if (!fieldName) return;
    formRef.current?.querySelector<HTMLElement>(`[name="${fieldName}"]`)?.focus();
  }

  function handleRuleChange(next: RuleFormState) {
    setDraft(prev => {
      if (isSameRuleForm(prev.ruleForm, next)) return prev;
      const syncedCode = isPortfolioKind(next.kind)
        ? next.portfolioAssets[0]?.trim().toUpperCase() || prev.code
        : prev.code;
      return { ...prev, code: syncedCode, ruleForm: next, formError: '', evidence: undefined };
    });
  }

  function handleCodeChange(nextCode: string) {
    setDraft(prev => ({
      ...prev,
      code: nextCode,
      formError: '',
      evidence: prev.evidence && prev.draftSourceCode !== nextCode ? undefined : prev.evidence,
    }));
  }

  function cancelEdit() {
    setMasterQuery('');
    setDraft(defaultEditorDraft());
  }

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setDraft(prev => ({ ...prev, attempted: true, formError: '' }));
    if (editingActiveBlocked) {
      setDraft(prev => ({
        ...prev,
        formError: '실행 중인 전략은 수정할 수 없습니다. 먼저 전략을 정지하세요.',
      }));
      return;
    }
    if (!name.trim()) {
      setDraft(prev => ({ ...prev, formError: '전략 이름을 입력하세요.' }));
      focusField('name');
      return;
    }
    const badInput = findBadNumberInput(e.currentTarget);
    if (badInput) {
      setDraft(prev => ({ ...prev, formError: badNumberMessage(badInput) }));
      badInput.focus();
      return;
    }
    if (
      ruleForm.kind === 'ma_crossover' &&
      ruleForm.fast !== '' &&
      ruleForm.slow !== '' &&
      Number(ruleForm.fast) >= Number(ruleForm.slow)
    ) {
      focusField('fast');
      return;
    }
    const built = buildRuleAndOverlay(ruleForm);
    if (!built.ok) {
      setDraft(prev => ({ ...prev, formError: built.error }));
      focusField(built.focusName);
      return;
    }
    if (environment === 'demo' && !isDemoRuleSupported(ruleForm)) {
      setDraft(prev => ({
        ...prev,
        formError: demoFormBlockReason(ruleForm),
      }));
      return;
    }
    const parsedQty = Number(qty);
    if (qty.trim() === '' || !Number.isInteger(parsedQty) || parsedQty < 1 || parsedQty > 10000) {
      setDraft(prev => ({ ...prev, formError: '회당 수량은 1-10000 사이의 정수로 입력하세요.' }));
      focusField('qty');
      return;
    }
    const submitCode = isPortfolioRule(built.rule) ? built.rule.assets[0] : code;
    const compatFast = built.rule.kind === 'ma_crossover' ? built.rule.fast : 5;
    const compatSlow = built.rule.kind === 'ma_crossover' ? built.rule.slow : 20;
    const payload: Record<string, unknown> = {
      name,
      code: submitCode,
      fast: compatFast,
      slow: compatSlow,
      qty: parsedQty,
      environment,
      rule: built.rule,
    };
    if (!isPortfolioRule(built.rule) && built.overlay) payload.overlay = built.overlay;
    if (evidence) payload.evidence = evidence;
    try {
      if (isEditing && editingId) {
        const expectedRev =
          editingExpectedRevision ??
          (editingTarget ? resolveStrategyRevision(editingTarget) : 1);
        const updated = await act<{ id: string }>('strategies/update', {
          ...payload,
          id: editingId,
          expectedRevision: expectedRev,
        });
        setMasterQuery('');
        setDraft(defaultEditorDraft());
        onSaved(updated.id);
      } else {
        const saved = await act<{ id: string }>('strategies', payload);
        setDraft(prev => ({
          ...prev,
          evidence: undefined,
          draftSourceCode: undefined,
          attempted: false,
          formError: '',
        }));
        onSaved(saved.id);
      }
    } catch {
      /* 워크스페이스 상단 알림이 서버 오류를 표시하고 초안을 유지합니다. */
    }
  }

  function openInBacktest() {
    setDraft(prev => ({ ...prev, attempted: true, formError: '' }));
    const badInput = findBadNumberInput(formRef.current);
    if (badInput) {
      setDraft(prev => ({ ...prev, formError: badNumberMessage(badInput) }));
      badInput.focus();
      return;
    }
    if (
      ruleForm.kind === 'ma_crossover' &&
      ruleForm.fast !== '' &&
      ruleForm.slow !== '' &&
      Number(ruleForm.fast) >= Number(ruleForm.slow)
    ) {
      focusField('fast');
      return;
    }
    const built = buildRuleAndOverlay(ruleForm);
    if (!built.ok) {
      setDraft(prev => ({ ...prev, formError: built.error }));
      focusField(built.focusName);
      return;
    }
    const fallbackCode = isKisEnv ? kisPool.coreOptions[0]?.code : instruments[0]?.code;
    const targetCode = isPortfolioRule(built.rule)
      ? built.rule.assets[0]
      : validCode
        ? code
        : masterCodeSchema.safeParse(code).success
          ? code
          : fallbackCode ?? code;
    const strategyDraft: StrategyTransferDraft = {
      code: targetCode,
      rule: built.rule,
      ...(!isPortfolioRule(built.rule) && built.overlay ? { overlay: built.overlay } : {}),
      ...(evidence ? { evidence } : {}),
    };
    navigate('/backtest', { state: { strategyDraft } });
  }

  const expectedRevDisplay =
    editingExpectedRevision ?? (editingTarget ? resolveStrategyRevision(editingTarget) : 1);

  return (
    <Panel className="studio-editor">
      <h2 id="strategy-editor" tabIndex={-1}>
        {isEditing ? '전략 수정' : '새 전략 만들기'}
      </h2>
      <p className="studio-meta">
        {isEditing
          ? `${environment === 'kis-paper' ? 'KIS 모의' : 'DEMO'} · 기존 전략(rev.${expectedRevDisplay})을 수정하면 revision ${expectedRevDisplay + 1}, 정지 상태로 저장됩니다.`
          : `${environment === 'kis-paper' ? 'KIS 모의' : 'DEMO'} · 새 전략은 revision 1, 정지 상태로 저장됩니다.`}
      </p>
      <form ref={formRef} onSubmit={save} noValidate>
        <label className="field">
          전략 이름
          <input
            name="name"
            value={name}
            onChange={e => setDraft(prev => ({ ...prev, name: e.target.value, formError: '' }))}
            required
            maxLength={60}
          />
        </label>
        {portfolioMode ? (
          <label className="field">
            대표 종목 (위험 자산 1 자동 동기화)
            <input name="code" type="text" value={portfolioPrimaryCode} readOnly aria-readonly="true" />
          </label>
        ) : (
          <>
            <label className="field">
              대상 종목
              <select
                required
                disabled={!available || busy}
                value={validCode ? code : ''}
                onChange={e => handleCodeChange(e.target.value)}
              >
                {!validCode && <option value="">{noSelection}</option>}
                {isKisEnv ? (
                  <>
                    {kisPool.selectedMasterOption && (
                      <optgroup label="선택된 KRX 마스터 종목">
                        <option value={kisPool.selectedMasterOption.code}>
                          {kisPool.selectedMasterOption.name} ({kisPool.selectedMasterOption.code})
                        </option>
                      </optgroup>
                    )}
                    {kisPool.coreOptions.some(opt => opt.isCore28) && (
                      <optgroup label="코어 28종목 (기본 동기화 유니버스)">
                        {kisPool.coreOptions
                          .filter(opt => opt.isCore28)
                          .map(opt => (
                            <option key={opt.code} value={opt.code}>
                              {opt.name} ({opt.code})
                            </option>
                          ))}
                      </optgroup>
                    )}
                    {kisPool.coreOptions.some(opt => !opt.isCore28) && (
                      <optgroup label="기본 시드 종목 (코어 외)">
                        {kisPool.coreOptions
                          .filter(opt => !opt.isCore28)
                          .map(opt => (
                            <option key={opt.code} value={opt.code}>
                              {opt.name} ({opt.code})
                            </option>
                          ))}
                      </optgroup>
                    )}
                    {extraMasterMatches.length > 0 && (
                      <optgroup label={`KRX 마스터 검색 결과 (${extraMasterMatches.length}건)`}>
                        {extraMasterMatches.map(opt => (
                          <option key={opt.code} value={opt.code}>
                            {opt.name} ({opt.code}){opt.exchange ? ` · ${opt.exchange}` : ''}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </>
                ) : (
                  instruments.map(i => (
                    <option key={i.code} value={i.code}>
                      {i.name}
                    </option>
                  ))
                )}
              </select>
            </label>
            {isKisEnv && (
              <div className="studio-master-search">
                <label className="field">
                  KRX 마스터 종목 검색
                  <input
                    name="masterSearch"
                    type="search"
                    placeholder="종목명 또는 6자리 코드 검색 (예: 한미반도체, 042700)"
                    value={masterQuery}
                    disabled={!available || busy}
                    onChange={e => setMasterQuery(e.target.value)}
                  />
                </label>
                <p className="studio-master-search-meta">
                  {eligibleMasterCount > 0
                    ? `코어 28종목 우선 제공 · KRX 마스터 정상 거래(ST/EF) ${eligibleMasterCount.toLocaleString('ko-KR')}종 검색·선택 가능`
                    : masterLoading
                      ? '코어 28종목 우선 제공 · KRX 마스터 목록을 불러오는 중입니다.'
                      : '코어 28종목 우선 제공 · 전체 KRX 종목 검색은 데이터 상태에서 마스터 수집 후 활성화됩니다.'}
                </p>
                {masterQuery.trim().length > 0 && (
                  kisPool.searchResults.length > 0 ? (
                    <div className="studio-master-results" role="group" aria-label="KRX 마스터 검색 결과 빠른 선택">
                      {kisPool.searchResults.map(opt => (
                        <button
                          key={opt.code}
                          type="button"
                          disabled={!available || busy}
                          className={`studio-master-chip${code === opt.code ? ' active' : ''}`}
                          onClick={() => handleCodeChange(opt.code)}
                        >
                          <span>{opt.name}</span>
                          <code>{opt.code}</code>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <p className="studio-master-search-meta" role="status">
                      일치하는 정상 거래(ST/EF) 종목이 없습니다.
                    </p>
                  )
                )}
              </div>
            )}
          </>
        )}
        {!portfolioMode && available && draftSourceCode && !validCode && (
          <p className="studio-warning" role="status">
            {alphanumericDraftCode
              ? `백테스트 종목(${draftSourceCode})은 영숫자 코드로 전략 저장(숫자 6자리 종목) 대상이 아닙니다. 규칙·오버레이 설정은 유지되므로 대상 종목을 선택해 저장하세요.`
              : `백테스트 종목(${draftSourceCode})이 현재 전략 목록에 없어 대상 종목을 다시 선택해야 합니다.`}
          </p>
        )}

        <RuleConfigSection
          form={ruleForm}
          onChange={handleRuleChange}
          disabled={busy}
          mode="strategy"
          unit={unit}
          periodError={invalidPeriods}
          periodErrorId="strategy-period-error"
          codeOptions={ruleCodeOptions}
          previewCode={portfolioMode ? portfolioPrimaryCode : validCode ? code : undefined}
        />

        {evidence && (
          <div className="studio-evidence" role="status">
            <Link2 size={14} />
            <span>
              <strong>검증 실험 연결</strong> · <code>{evidence.experimentId.slice(0, 8)}</code>
            </span>
            <button
              type="button"
              className="text-link"
              onClick={() => setDraft(prev => ({ ...prev, evidence: undefined }))}
            >
              연결 해제
            </button>
          </div>
        )}

        {demoUnsupported && (
          <p className="studio-warning" role="status">
            {demoFormBlockReason(ruleForm)} DEMO에 저장할 수 없으며, 아래 버튼으로 저장 일봉 백테스트에서 검증할 수
            있습니다.
          </p>
        )}
        {kisUnsupported && (
          <p className="studio-warning" role="status">
            {kisFormBlockReason(ruleForm)} KIS 모의에는 정지 상태로만 저장할 수 있으며 전략 시작·계약 고정은 차단됩니다.
          </p>
        )}
        {kisSlowExceeded && (
          <p className="studio-warning" role="status">
            실시간 체결가 기본 SMA의 장기 기간은 100 이하여야 합니다. 101-120 구간은 정지 상태로 저장하거나 저장 일봉
            백테스트로 검증할 수 있습니다.
          </p>
        )}
        {editingActiveBlocked && (
          <p className="studio-warning" role="status">
            실행 중인 전략은 수정할 수 없습니다. 먼저 카드에서 전략을 정지한 뒤 다시 저장하세요.
          </p>
        )}
        {formError && !invalidPeriods && (
          <p className="studio-warning" role="alert">
            {formError}
          </p>
        )}

        <label className="field">
          회당 수량 (주)
          <input
            name="qty"
            type="number"
            min="1"
            max="10000"
            value={qty}
            onChange={e => setDraft(prev => ({ ...prev, qty: e.target.value, formError: '' }))}
            required
          />
        </label>

        {isEditing ? (
          <div className="studio-edit-actions">
            <button
              disabled={!available || busy || !validCode || editingActiveBlocked}
              className="button primary wide"
            >
              수정 저장
            </button>
            <button
              type="button"
              disabled={busy}
              className="button secondary wide"
              onClick={cancelEdit}
            >
              취소
            </button>
          </div>
        ) : (
          <button disabled={!available || busy || !validCode} className="button primary wide">
            전략 저장
          </button>
        )}
        <button type="button" disabled={busy} className="button secondary wide" onClick={openInBacktest}>
          <FlaskConical size={15} />이 설정으로 백테스트
        </button>
      </form>
    </Panel>
  );
}
