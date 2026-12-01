export class TranslationSaveError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface SaveJobTranslationParams {
  jobId: string;
  sourceRevision: string;
  text: string;
  promo: string;
}

/**
 * ترجمهٔ یک صفحه/کار را با نسخهٔ منبعش به سرور می‌فرستد.
 * در صورت تعارض (۴۰۹) یا خطای شبکه، TranslationSaveError را پرتاب می‌کند.
 */
export async function saveJobTranslation({
  jobId,
  sourceRevision,
  text,
  promo,
}: SaveJobTranslationParams): Promise<any> {
  const res = await fetch(`/api/jobs/${jobId}/translations`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({sourceRevision, text, promo}),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = typeof body?.detail === 'string' ? body.detail : 'ذخیرهٔ ترجمه ناموفق بود.';
    throw new TranslationSaveError(res.status, msg);
  }
  return body;
}
