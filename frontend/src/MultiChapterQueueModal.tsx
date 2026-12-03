import React, {useCallback, useEffect, useRef, useState} from 'react';
import {Overlay} from './Overlay';
import {BatchProgressBar} from './BatchPanel';

export type QueueStage = 'extract' | 'clean' | 'render' | 'export';

export type EligibleChapter = {
  id: string;
  name: string;
  chapterNumber?: number;
  totalPages?: number;
};

export type BatchQueueStatus = {
  jobId?: string;
  projectId: string;
  projectName?: string;
  stage: QueueStage;
  status?: 'idle' | 'queued' | 'running' | 'completed' | 'cancelled' | 'failed';
  queued?: boolean;
  running: boolean;
  cancelRequested: boolean;
  total: number;
  completedIds: string[];
  failed: Array<{chapterId: string; name: string; error: string}>;
  currentChapterId: string | null;
  currentChapterName: string;
  pageDone: number;
  pageTotal: number;
  fraction: number;
  detail: string;
  error: string;
  eligible?: {
    extract: EligibleChapter[];
    clean: EligibleChapter[];
    render: EligibleChapter[];
    export?: EligibleChapter[];
  };
};

type Props = {
  open: boolean;
  projectId: string;
  jobId?: string | null;
  projectName?: string;
  onClose: () => void;
  onChaptersUpdated: () => void;
  onRunningChange?: (running: boolean, detail?: string) => void;
  onJobsChanged?: () => void;
};

const STAGE_TABS: Array<{id: QueueStage; label: string; emptyHint: string}> = [
  {
    id: 'extract',
    label: 'مرحلهٔ ۴: استخراج متن',
    emptyHint: 'همهٔ چپترهای دارای تصویر قبلاً استخراج متن شده‌اند.',
  },
  {
    id: 'clean',
    label: 'مرحلهٔ ۶: پاک‌سازی',
    emptyHint: 'چپتری که ترجمهٔ فارسی‌اش ذخیره شده و هنوز پاک‌سازی نشده باشد وجود ندارد.',
  },
  {
    id: 'render',
    label: 'مرحلهٔ ۷: درج ترجمه',
    emptyHint: 'چپتری که پاک‌سازی شده و هنوز درج ترجمه نشده باشد وجود ندارد.',
  },
  {
    id: 'export',
    label: 'خروجی ZIP',
    emptyHint: 'چپتر آمادهٔ دانلودِ ZIP که هنوز خروجی گرفته نشده باشد وجود ندارد.',
  },
];

export function MultiChapterQueueModal({
  open, projectId, jobId, projectName, onClose, onChaptersUpdated, onRunningChange, onJobsChanged,
}: Props) {
  const [stage, setStage] = useState<QueueStage>('extract');
  const [status, setStatus] = useState<BatchQueueStatus | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [exportingZip, setExportingZip] = useState(false);
  const [exportDoneMsg, setExportDoneMsg] = useState('');
  const [error, setError] = useState('');
  const prevDoneRef = useRef(0);
  const wasRunningRef = useRef(false);

  const fetchStatus = useCallback(async () => {
    if (!projectId) return;
    try {
      const qs = jobId ? `?jobId=${encodeURIComponent(jobId)}` : '';
      const res = await fetch(`/api/projects/${projectId}/batch-queue${qs}`);
      if (!res.ok) return;
      const data = await res.json() as BatchQueueStatus;
      setStatus(data);
      const isActive = Boolean(data.running || data.queued);
      onRunningChange?.(isActive, data.detail);

      const doneNow = data.completedIds?.length ?? 0;
      if (doneNow > prevDoneRef.current || (wasRunningRef.current && !isActive)) {
        onChaptersUpdated();
        onJobsChanged?.();
      }
      prevDoneRef.current = doneNow;
      wasRunningRef.current = isActive;
    } catch {
      // خطای موقت شبکه نادیده گرفته می‌شود تا پولینگ ادامه یابد.
    }
  }, [projectId, jobId, onChaptersUpdated, onRunningChange, onJobsChanged]);

  useEffect(() => {
    if (!projectId) return;
    void fetchStatus();
  }, [projectId, jobId, open, fetchStatus]);

  useEffect(() => {
    const isActive = Boolean(status?.running || status?.queued);
    if ((!open && !isActive) || exportingZip) return;
    const id = window.setInterval(() => {
      void fetchStatus();
    }, 1200);
    return () => window.clearInterval(id);
  }, [open, status?.running, status?.queued, exportingZip, fetchStatus]);

  const eligibleList = status?.eligible?.[stage] ?? [];

  // با تغییر تب یا فهرست، انتخاب‌های نامعتبر پاک می‌شوند.
  useEffect(() => {
    const valid = new Set(eligibleList.map(c => c.id));
    setSelectedIds(prev => prev.filter(id => valid.has(id)));
  }, [stage, status?.eligible]);

  if (!open) return null;

  const running = Boolean(status?.running);
  const queued = Boolean(status?.queued);
  const hasActiveJob = running || queued;
  const activeTab = STAGE_TABS.find(t => t.id === stage)!;
  const allSelected = eligibleList.length > 0 && selectedIds.length === eligibleList.length;

  const toggleOne = (id: string) => {
    setSelectedIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  };

  const toggleAll = () => {
    setSelectedIds(allSelected ? [] : eligibleList.map(c => c.id));
  };

  const startQueue = async () => {
    if (!selectedIds.length || loading) return;
    setError('');
    setLoading(true);
    try {
      const res = await fetch(`/api/projects/${projectId}/batch-queue`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({stage, chapterIds: selectedIds}),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body?.detail || 'شروع صف عملیات گروهی ناموفق بود.');
      }
      const data = await res.json() as BatchQueueStatus;
      prevDoneRef.current = 0;
      wasRunningRef.current = true;
      setStatus(prev => (prev ? {...data, eligible: prev.eligible} : data));
      setSelectedIds([]);
      onRunningChange?.(true, data.detail);
      onJobsChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'خطا در شروع صف');
    } finally {
      setLoading(false);
    }
  };

  const cancelQueue = async () => {
    try {
      const targetUrl = status?.jobId
        ? `/api/background-jobs/${status.jobId}/cancel`
        : `/api/projects/${projectId}/batch-queue/cancel`;
      const res = await fetch(targetUrl, {method: 'POST'});
      if (res.ok) {
        const data = await res.json() as BatchQueueStatus;
        setStatus(prev => (prev ? {...prev, ...data, eligible: prev.eligible} : data));
        onJobsChanged?.();
      }
    } catch {
      // ignore
    }
  };

  const exportGroupZip = async (chapterIds?: string[]) => {
    const ids = chapterIds ?? status?.completedIds ?? [];
    if (!ids.length || exportingZip) return;
    setError('');
    setExportDoneMsg('');
    setExportingZip(true);
    try {
      const res = await fetch(`/api/projects/${projectId}/batch-queue/export-zip`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({chapterIds: ids, quality: 90}),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body?.detail || 'ساخت فایل ZIP گروهی ناموفق بود.');
      }
      const data = await res.json() as {archives?: Array<{url: string; filename: string}>};
      const archives = data.archives ?? [];
      for (let i = 0; i < archives.length; i += 1) {
        const item = archives[i];
        const a = document.createElement('a');
        a.href = item.url;
        a.download = item.filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        if (i < archives.length - 1) {
          await new Promise(resolve => window.setTimeout(resolve, 1000));
        }
      }
      await fetchStatus();
      onChaptersUpdated();
      setExportDoneMsg(`همهٔ ${archives.length} فایل ZIP با موفقیت آماده و دانلود شدند ✓`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'خطا در ساخت ZIP گروهی');
    } finally {
      setExportingZip(false);
    }
  };

  return (
    <Overlay label="عملیات گروهی چپترها" onBackdropClick={onClose}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: '100%',
          height: '100%',
        }}
      >
        <div
          style={{
            background: '#0b1220',
            border: '1px solid rgba(0, 255, 204, 0.3)',
            borderRadius: '14px',
            padding: '20px 22px',
            maxWidth: '560px',
            width: '92vw',
            maxHeight: '85vh',
            display: 'flex',
            flexDirection: 'column',
            gap: '14px',
            boxShadow: '0 24px 60px rgba(0, 0, 0, 0.7)',
          }}
        >
          <div style={{display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px'}}>
            <h3 style={{margin: 0, fontSize: '16px', color: '#9bf3cc'}}>
              عملیات گروهی روی چپترها{projectName || status?.projectName ? ` (${projectName || status?.projectName})` : ''}
            </h3>
            <button
              type="button"
              className="batch-btn-compact ghost"
              onClick={onClose}
              style={{fontSize: '12px', padding: '3px 10px'}}
            >
              مخفی کردن
            </button>
          </div>

          {hasActiveJob && status && (
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
                padding: '12px',
                borderRadius: '10px',
                background: 'rgba(15, 23, 42, 0.85)',
                border: '1px solid rgba(56, 189, 248, 0.3)',
              }}
            >
              <div style={{fontSize: '12.5px', color: '#cbd5e1'}}>
                {queued
                  ? `این صف در نوبت اجراست (${status.total} چپتر) — می‌توانید مودال را مخفی کنید.`
                  : `در حال اجرای خودکار صف (${status.completedIds.length} از ${status.total} چپتر تکمیل شده) — با مخفی کردن مودال متوقف نمی‌شود.`}
              </div>
              <BatchProgressBar
                progress={{
                  fraction: status.fraction,
                  label: queued
                    ? `در صف انتظار (${status.total} چپتر)`
                    : `چپتر ${Math.min(status.total, status.completedIds.length + 1)} از ${status.total}${status.currentChapterName ? `: ${status.currentChapterName}` : ''}`,
                }}
                detail={status.detail}
                ariaLabel="پیشرفت صف عملیات گروهی"
              />
              {status.failed.length > 0 && (
                <div style={{fontSize: '12px', color: '#f87171'}}>
                  چپترهای ناموفق: {status.failed.map(f => `${f.name} (${f.error})`).join('، ')}
                </div>
              )}
              <div style={{display: 'flex', justifyContent: 'flex-end', gap: '8px'}}>
                <button
                  type="button"
                  className="batch-btn-compact ghost"
                  disabled={status.cancelRequested}
                  onClick={() => void cancelQueue()}
                >
                  {status.cancelRequested ? 'در حال لغو…' : 'لغو صف'}
                </button>
              </div>
            </div>
          )}

          <>
              <div style={{display: 'flex', gap: '6px', flexWrap: 'wrap'}}>
                {STAGE_TABS.map(tab => {
                  const count = status?.eligible?.[tab.id]?.length ?? 0;
                  const active = stage === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      className={`batch-btn-compact ${active ? 'ocr' : 'ghost'}`}
                      onClick={() => setStage(tab.id)}
                      style={{fontSize: '12px', padding: '5px 10px'}}
                    >
                      {tab.label} ({count})
                    </button>
                  );
                })}
              </div>

              {status && !status.running && status.total > 0 && (status.completedIds.length > 0 || status.failed.length > 0) && (
                <div
                  style={{
                    fontSize: '12px',
                    padding: '8px 10px',
                    borderRadius: '8px',
                    background: 'rgba(16, 185, 129, 0.1)',
                    border: '1px solid rgba(16, 185, 129, 0.25)',
                    color: '#a7f3d0',
                  }}
                >
                  {status.detail || `${status.completedIds.length} چپتر انجام شد.`}
                </div>
              )}

              {exportDoneMsg && (
                <div
                  style={{
                    fontSize: '12px',
                    padding: '8px 10px',
                    borderRadius: '8px',
                    background: 'rgba(16, 185, 129, 0.12)',
                    border: '1px solid rgba(16, 185, 129, 0.35)',
                    color: '#34d399',
                  }}
                >
                  {exportDoneMsg}
                </div>
              )}

              {error && (
                <div style={{fontSize: '12px', color: '#f87171'}}>{error}</div>
              )}

              {eligibleList.length === 0 ? (
                <div style={{padding: '18px 12px', textAlign: 'center', color: '#94a3b8', fontSize: '13px', border: '1px dashed rgba(255,255,255,0.12)', borderRadius: '10px'}}>
                  {activeTab.emptyHint}
                </div>
              ) : (
                <div style={{display: 'flex', flexDirection: 'column', gap: '8px', minHeight: 0}}>
                  <div style={{display: 'flex', alignItems: 'center', justifyContent: 'space-between'}}>
                    <span style={{fontSize: '12px', color: '#94a3b8'}}>
                      {selectedIds.length} از {eligibleList.length} چپتر انتخاب شده
                    </span>
                    <button
                      type="button"
                      className="batch-btn-compact ghost"
                      onClick={toggleAll}
                      style={{fontSize: '11px', padding: '2px 8px'}}
                    >
                      {allSelected ? 'لغو انتخاب همه' : 'انتخاب همه'}
                    </button>
                  </div>
                  <div
                    style={{
                      overflowY: 'auto',
                      maxHeight: '280px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '4px',
                      border: '1px solid rgba(255,255,255,0.08)',
                      borderRadius: '10px',
                      padding: '8px',
                    }}
                  >
                    {eligibleList.map(ch => {
                      const checked = selectedIds.includes(ch.id);
                      return (
                        <label
                          key={ch.id}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '8px',
                            padding: '6px 8px',
                            borderRadius: '7px',
                            background: checked ? 'rgba(0, 255, 204, 0.08)' : 'rgba(255,255,255,0.02)',
                            cursor: 'pointer',
                            fontSize: '13px',
                          }}
                        >
                          <span style={{display: 'flex', alignItems: 'center', gap: '8px'}}>
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleOne(ch.id)}
                            />
                            <span style={{color: '#e2e8f0'}}>{ch.name}</span>
                          </span>
                          {ch.totalPages ? (
                            <small style={{color: '#94a3b8'}}>{ch.totalPages} تصویر</small>
                          ) : null}
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="wizard-nav" style={{marginTop: '4px'}}>
                <button type="button" className="ghost" onClick={onClose}>
                  مخفی کردن
                </button>
                <button
                  type="button"
                  className="ocr"
                  disabled={selectedIds.length === 0 || loading || exportingZip}
                  onClick={() => {
                    if (stage === 'export') {
                      void exportGroupZip(selectedIds);
                    } else {
                      void startQueue();
                    }
                  }}
                >
                  {stage === 'export'
                    ? (exportingZip ? 'در حال ساخت ZIP…' : `دانلود یک‌جای ZIP (${selectedIds.length} چپتر)`)
                    : (loading
                        ? 'در حال ثبت…'
                        : hasActiveJob
                          ? `افزودن به صف (${selectedIds.length})`
                          : `شروع عملیات گروهی (${selectedIds.length})`)}
                </button>
              </div>
            </>
        </div>
      </div>
    </Overlay>
  );
}
