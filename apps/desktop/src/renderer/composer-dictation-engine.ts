import {
  VOICE_CANCELLED,
  VOICE_CONVERSION_FAILED,
  VOICE_DISABLED,
  VOICE_RECORDING_TOO_LARGE,
  VOICE_RECORDING_TOO_LONG,
  VOICE_RUNTIME_NOT_INSTALLED,
  VOICE_TRANSCRIPTION_TIMED_OUT,
  voiceErrorCode,
} from '../shared/voice-error-codes';
import { createVoiceTakeId } from '../shared/voice-take';
import { t } from './i18n';
import { isRemoteCallTimeoutError } from './remote-call-deadline';
import { isRemoteConnectionInterruptedError } from './remote-connection-state';
import { isRemoteHostRenderer } from './remote-ui-projection';

export type DictationMeter = {
  context: AudioContext;
  source: MediaStreamAudioSourceNode;
  analyser: AnalyserNode;
  frame: number;
};

// The send disc's wave reads the level from a ref, never from React state: a
// per-frame level in state would re-render the whole composer (model pickers
// included) for as long as the user keeps speaking.
export function easeLevel(level: { current: number }, rms: number): void {
  const loudness = Math.min(1, rms * 7);
  level.current += (loudness - level.current) * (loudness > level.current ? 0.5 : 0.15);
}

export function startLevelMeter(stream: MediaStream, level: { current: number }): DictationMeter | null {
  const Context =
    window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Context) return null;
  try {
    const context = new Context();
    void Promise.resolve(context.resume()).catch(() => {
      // Autoplay policy may hold the graph suspended; the bars stay flat.
    });
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.7;
    source.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const meter: DictationMeter = { context, source, analyser, frame: 0 };
    const sample = (): void => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (let index = 0; index < samples.length; index += 1) sum += samples[index] * samples[index];
      easeLevel(level, Math.sqrt(sum / samples.length));
      meter.frame = window.requestAnimationFrame(sample);
    };
    meter.frame = window.requestAnimationFrame(sample);
    return meter;
  } catch {
    // Metering is decoration: recording itself must still work without it.
    return null;
  }
}

export function stopLevelMeter(meter: DictationMeter | null, level: { current: number }): void {
  level.current = 0;
  if (!meter) return;
  window.cancelAnimationFrame(meter.frame);
  try {
    meter.source.disconnect();
  } catch {
    /* already disconnected */
  }
  try {
    meter.analyser.disconnect();
  } catch {
    /* already disconnected */
  }
  void Promise.resolve(meter.context.close()).catch(() => {
    // Closing the graph is best-effort during teardown.
  });
}

// Starts the transcription server while the user is still speaking, so the
// upload does not also pay its cold start. Purely an optimisation: an older
// daemon or a failed warm-up leaves transcribeAudio to start it as before.
export function warmTranscription(): void {
  void Promise.resolve()
    .then(() => window.mixdogDesktop.invokeCapability({ capability: 'prepareTranscription', args: [] }))
    .catch(() => {
      // Ignored on purpose; see above.
    });
}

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

export function microphoneFailureText(reason: unknown): string {
  const name = reason instanceof DOMException ? reason.name : '';
  if (name === 'NotAllowedError') {
    return isRemoteHostRenderer()
      ? t('Microphone access is blocked. Allow microphone access for this site in your browser settings and reload.')
      : t(
          'Microphone access is blocked. Allow microphone access for desktop apps in Windows Settings → Privacy & security → Microphone.'
        );
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return t('No microphone was detected. Connect one and try again.');
  }
  if (name === 'NotReadableError') return t('The microphone is busy in another app. Close it and try again.');
  return reason instanceof Error ? reason.message : String(reason);
}

export function transcriptionFailureText(reason: unknown): string | null {
  if (isRemoteCallTimeoutError(reason)) return t('Transcription timed out. Try again.');
  if (isRemoteConnectionInterruptedError(reason)) {
    return t('Connection lost during transcription. Try again.');
  }
  switch (voiceErrorCode(reason)) {
    case VOICE_TRANSCRIPTION_TIMED_OUT:
      return t('Transcription timed out. Try again.');
    case VOICE_RECORDING_TOO_LONG:
      return t('Recording is too long to transcribe.');
    case VOICE_RECORDING_TOO_LARGE:
      return t('Recording is too large to transcribe.');
    case VOICE_CONVERSION_FAILED:
      return t('Recorded audio could not be read.');
    case VOICE_RUNTIME_NOT_INSTALLED:
      return t('Install voice transcription from Extensions first.');
    case VOICE_DISABLED:
      return t('Turn on voice transcription in Extensions to dictate.');
    case VOICE_CANCELLED:
      return null;
    default:
      return t('Transcription failed. Try again.');
  }
}

export async function transcribeDictationBlob(
  blob: Blob,
  options: {
    sessionId?: string;
    projectPath?: string;
    signal: AbortSignal;
    isCancelled(): boolean;
  }
): Promise<string | null> {
  const dataUrl = await blobDataUrl(blob);
  if (options.isCancelled()) return null;
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const payload: { data: string; mimeType: string; takeId: string; projectPath?: string } = {
    data: base64,
    mimeType: blob.type,
    takeId: createVoiceTakeId(),
    ...(!options.sessionId && options.projectPath ? { projectPath: options.projectPath } : {}),
  };
  const result = await window.mixdogDesktop.invokeCapability<string>(
    {
      capability: 'transcribeAudio',
      args: [payload],
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    },
    { signal: options.signal }
  );
  if (options.isCancelled()) return null;
  return String(result?.value ?? '').trim();
}
