import { VOICE_CONVERSION_FAILED } from '../shared/voice-error-codes';
import { t } from './i18n';

export function blobDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () =>
      reject(
        Object.assign(new Error(reader.error?.message || t('Recorded audio could not be read.')), {
          code: VOICE_CONVERSION_FAILED,
        })
      );
    reader.onload = () => resolve(String(reader.result || ''));
    reader.readAsDataURL(blob);
  });
}
