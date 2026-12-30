import {
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  VOICE_CANCELLED,
  VOICE_CONVERSION_FAILED,
  VOICE_RECORDING_TOO_LARGE,
  VOICE_RECORDING_TOO_LONG,
  voiceErrorCode,
} from '../shared/voice-error-codes';
import type { DictationMeter } from './composer-dictation-engine';
import { stashComposerDraft, stashedComposerDraft } from './composer-draft';
import { holdsConnection } from './connection-hold';
import { deferredModule } from './deferred-module';
import { CONNECTION_REATTACHED_EVENT } from './desktop-connection';
import { t } from './i18n';
import { localCoreLink, subscribeLocalCoreLink } from './local-core-link';
import { NativeDictationRecorder, startNativeDictation, touchNativeDictation } from './native-dictation';
import { REMOTE_CONNECTION_READY_EVENT } from './remote-connection-state';
import { subscribeSetupChanges } from './setup-change-refresh';
import { useSurfaceActive } from './surface-activity';
import { TOUCH_LONG_PRESS_MS } from './touch-constants';
import { holdsUnsentInput } from './unsent-input';
import { useStableEvent } from './use-stable-event';

// `preparing` runs from the tap until audio is actually captured: a phone
// takes a noticeable moment to open the mic, and words spoken before capture
// starts are never recorded, so the UI must not claim "recording" early.
export type DictationState = 'idle' | 'preparing' | 'recording' | 'transcribing';

// Mobile browsers hand out a mic track that stays `muted` until audio flows.
// Bounded, so a track that never reports `unmute` still records.
const UNMUTE_WAIT_MS = 1_500;

// A take this short holds no word to transcribe: whisper only hallucinates on it.
const MIN_TAKE_MS = 500;
// Opus at this rate is near-transparent for mono speech, so codec loss does
// not cost the local model words; 120 s stays under 1.5 MB.
const RECORDING_BITS_PER_SECOND = 96_000;

const realClock = (): number => performance.now();
let clock = realClock;

export function _setDictationClockForTest(next?: () => number): void {
  clock = next ?? realClock;
}

type VoiceStatus = { installed?: boolean; enabled?: boolean };
type DictationRecorder = MediaRecorder | NativeDictationRecorder;
type DictationNotice = { message: string; tone: 'info' | 'error' };
type DictationEngine = typeof import('./composer-dictation-engine');

/** The meter and the transcription calls, which nothing needs before a take. */
const dictationEngine = deferredModule<DictationEngine>(() => import('./composer-dictation-engine'));

// Notices for takes that finished empty or failed after the user left that conversation,
// surfaced the next time the composer opens or switches back to it.
const parkedDictationNotices = new Map<string, DictationNotice>();

/** What transcribing a take needs of it. */
type TakeOrigin = {
  /** The conversation the take was started in: its words land in that one's draft. */
  home: string;
  sessionId?: string;
  projectPath?: string;
  submitOnStop: boolean;
};
type KeptTake = { take: TakeOrigin; audio: Blob; release(): void };

// Recordings whose words never came, per conversation and oldest first, until a new try brings them or the user
// discards them.
const keptTakes = new Map<string, KeptTake[]>();

function takeKept(home: string): KeptTake | undefined {
  const [oldest, ...rest] = keptTakes.get(home) ?? [];
  if (rest.length) keptTakes.set(home, rest);
  else keptTakes.delete(home);
  return oldest;
}

function takeParkedNotice(home: string): DictationNotice | undefined {
  const parked = parkedDictationNotices.get(home);
  parkedDictationNotices.delete(home);
  return parked;
}

export type CarriedTake = { audio: VoiceAudio } | { words: string };
type VoiceAudio = { data: string; mimeType: string };

/** A take from its recording until its words land or go out. */
type Take = TakeOrigin & {
  /** Its conversation goes to another window, and what was spoken with it: nothing lands or is told here. */
  left: boolean;
  /** Ends what runs of it: the recording, or the transcription. */
  stop(): void;
  /** Settled once its audio is read, or known to hold none. */
  captured: ReturnType<typeof settledLater>;
  /** Its audio, until it is kept (`keptTakes`). */
  recording?: Blob;
  /** Transcribed, and not landed yet: a send still waits with them. */
  words?: string;
};

function settledLater(): { promise: Promise<void>; resolve(): void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const newTake = (origin: TakeOrigin): Take => ({
  ...origin,
  left: false,
  stop: () => undefined,
  captured: settledLater(),
});

async function carriedAudio(recording: Blob): Promise<VoiceAudio> {
  const bytes = new Uint8Array(await recording.arrayBuffer());
  let binary = '';
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return { data: btoa(binary), mimeType: recording.type };
}

const carriedBlob = ({ data, mimeType }: VoiceAudio): Blob =>
  new Blob([Uint8Array.from(atob(data), (char) => char.charCodeAt(0))], { type: mimeType });

const liveTakes = new Set<Take>();
const arrivedTakes = new Map<string, CarriedTake[]>();
const arrivalListeners = new Set<() => void>();

/** Ends the takes of `home` and answers what was spoken, the recordings kept there included, for the window its conversation
 *  moves to. */
export async function leaveTakes(home: string): Promise<CarriedTake[]> {
  const waiting = arrivedTakes.get(home) ?? [];
  arrivedTakes.delete(home);
  const kept = keptTakes.get(home) ?? [];
  keptTakes.delete(home);
  for (const { release } of kept) release();
  const recordings = kept.map(async ({ audio }): Promise<CarriedTake[]> => [{ audio: await carriedAudio(audio) }]);
  const spoken = [...liveTakes]
    .filter((take) => take.home === home)
    .map(async (take): Promise<CarriedTake[]> => {
      take.left = true;
      take.stop();
      await take.captured.promise;
      liveTakes.delete(take);
      if (take.words) return [{ words: take.words }];
      return take.recording ? [{ audio: await carriedAudio(take.recording) }] : [];
    });
  return [...waiting, ...(await Promise.all([...recordings, ...spoken])).flat()];
}

/** The composer of `home` transcribes them into its draft, now or once it is mounted. */
export function arriveTakes(home: string, takes: readonly CarriedTake[]): void {
  if (!takes.length) return;
  arrivedTakes.set(home, [...takes]);
  for (const listener of [...arrivalListeners]) listener();
}

/** Stopping a recorder that has already stopped throws; every stop path here
 *  treats that as the state it asked for. */
function stopRecorder(recorder: DictationRecorder): void {
  try {
    recorder.stop();
  } catch {
    // The recorder already stopped.
  }
}

/** Ends a take whose words are not wanted; the phone app then encodes and sends nothing. */
function discardRecorder(recorder: DictationRecorder): void {
  if (recorder instanceof NativeDictationRecorder) recorder.discard();
  else stopRecorder(recorder);
}

function whenTrackLive(stream: MediaStream | null): Promise<void> {
  const track = stream?.getAudioTracks()[0];
  if (!track?.muted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      window.clearTimeout(timer);
      track.removeEventListener('unmute', done);
      resolve();
    };
    const timer = window.setTimeout(done, UNMUTE_WAIT_MS);
    track.addEventListener('unmute', done);
  });
}

export function withTranscript(draft: string, text: string): string {
  if (!draft) return text;
  return `${draft}${/\s$/.test(draft) ? '' : ' '}${text}`;
}

const UNKEEPABLE_VOICE_CODES: ReadonlySet<string> = new Set([
  VOICE_CANCELLED,
  VOICE_RECORDING_TOO_LONG,
  VOICE_RECORDING_TOO_LARGE,
  VOICE_CONVERSION_FAILED,
]);

/** Tracks whether voice transcription is installed and enabled (on mount, on
 *  setup and runtime changes, on reconnect). Losing it bumps `generation` so
 *  in-flight takes drop their results, and runs `onLost` to end the live take. */
function useVoiceStatus(
  setStatus: (status: VoiceStatus | undefined) => void,
  availableRef: MutableRefObject<boolean>,
  generation: MutableRefObject<number>,
  onLost: () => void
): void {
  useEffect(() => {
    let live = true;
    let latest = 0;
    let applied = 0;
    const adopt = (status?: VoiceStatus) => {
      const available = status?.installed === true && status.enabled === true;
      if (!available && availableRef.current) {
        generation.current += 1;
        onLost();
      }
      availableRef.current = available;
      setStatus(status);
    };
    const refresh = () => {
      const seq = ++latest;
      // A read that failed says nothing about the voice: only an answer changes what the composer shows.
      void Promise.resolve()
        .then(() => window.mixdogDesktop.invokeCapability<VoiceStatus>({ capability: 'getVoiceStatus', args: [] }))
        .then(
          (answer) => {
            if (!live || seq < applied) return;
            applied = seq;
            adopt(answer?.value);
          },
          () => undefined
        );
    };
    const onRuntimeChanged = (event: Event) => {
      const status = (event as CustomEvent<VoiceStatus>).detail;
      if (typeof status?.installed === 'boolean' && typeof status.enabled === 'boolean') {
        applied = ++latest;
        adopt(status);
      } else refresh();
    };
    // The desktop's core link opening again: a read made before then may have failed.
    const stopCoreLink = subscribeLocalCoreLink(() => {
      if (localCoreLink() === 'open') refresh();
    });
    refresh();
    const stopSetup = subscribeSetupChanges(refresh);
    window.addEventListener('mixdog:voice-runtime-changed', onRuntimeChanged);
    window.addEventListener(REMOTE_CONNECTION_READY_EVENT, refresh);
    window.addEventListener(CONNECTION_REATTACHED_EVENT, refresh);
    return () => {
      live = false;
      stopCoreLink();
      stopSetup();
      window.removeEventListener('mixdog:voice-runtime-changed', onRuntimeChanged);
      window.removeEventListener(REMOTE_CONNECTION_READY_EVENT, refresh);
      window.removeEventListener(CONNECTION_REATTACHED_EVENT, refresh);
    };
  }, [availableRef, generation, onLost, setStatus]);
}

export function useComposerDictation({
  identityScope,
  sessionId,
  projectScope,
  transitioningRef,
  textarea,
  setDraft,
  onWords,
  showNotice,
  requestVoiceInstall,
  onTranscriptSubmit,
  keysActive = true,
}: {
  /** This composer is the focused pane's: only then do Enter and Esc reach
   *  its take (a window capture listener would otherwise take them from the
   *  pane the user is typing in). */
  keysActive?: boolean;
  /** The conversation the composer shows when it mounts; `moveTo` follows it from then on. */
  identityScope: string;
  /** Active thread id when dictating inside an existing session (forwarded for vocabulary hints). */
  sessionId?: string;
  /** Workspace folder path, used as fallback vocabulary context before a draft becomes a session. */
  projectScope?: string;
  transitioningRef: MutableRefObject<boolean>;
  textarea: MutableRefObject<HTMLTextAreaElement | null>;
  setDraft: Dispatch<SetStateAction<string>>;
  /** The words join the draft next. `sent`: they were to go out with what the editor shows, and stay with it. */
  onWords?(sent: boolean): void;
  showNotice(message: string, tone?: 'info' | 'error'): void;
  requestVoiceInstall(): void;
  /** A take ended by `stopDictationAndSend` produced `text`: the composer sends it, joined to its draft, and calls
   *  `settle` in the run that sends it (`true`) or once it cannot go out (`false`: the words then join the draft). The take
   *  stays in `transcribing` until then; cancelling it meanwhile (`cancelled()`) stops the send. Without this, the words join
   *  the draft. */
  onTranscriptSubmit?(text: string, take: { settle(sent: boolean): void; cancelled(): boolean }): void;
}) {
  const [dictationState, setDictationState] = useState<DictationState>('idle');
  // Off screen (a retained or parked conversation) the composer owns no mic.
  const surfaceActive = useSurfaceActive();
  const surfaceActiveRef = useRef(surfaceActive);
  surfaceActiveRef.current = surfaceActive;
  // Why the last take failed, carried by the mic disc until the next take starts.
  const [dictationError, setDictationError] = useState('');
  // The shown conversation has a recording whose words never came: the mic sends it again, the discard drops it.
  const [recordingKept, setRecordingKept] = useState(() => keptTakes.has(identityScope));
  // Smoothed 0..1 input level, read by the send disc's wave on its own animation frame.
  const dictationLevelRef = useRef(0);
  // The take whose microphone is still being opened; cancelling it releases
  // the stream the moment getUserMedia hands it over.
  const dictationAttempt = useRef<{ cancelled: boolean } | null>(null);
  const [voiceStatus, setVoiceStatus] = useState<VoiceStatus>();
  const dictationAvailable = voiceStatus?.installed === true && voiceStatus.enabled === true;
  const voiceAvailableRef = useRef(false);
  const voiceGeneration = useRef(0);
  const conversation = useRef(identityScope);
  const activeSessionId = useRef(sessionId);
  activeSessionId.current = sessionId;
  const activeProjectScope = useRef(projectScope);
  activeProjectScope.current = projectScope;
  const mounted = useRef(true);
  const showNoticeRef = useRef(showNotice);
  showNoticeRef.current = showNotice;
  const deliverNotice = useCallback((home: string, message: string, tone: 'info' | 'error') => {
    if (mounted.current && home === conversation.current) {
      parkedDictationNotices.delete(home);
      if (tone === 'error') setDictationError(message);
      showNoticeRef.current(message, tone);
    } else {
      parkedDictationNotices.set(home, { message, tone });
    }
  }, []);
  const showKept = useCallback(() => {
    if (mounted.current) setRecordingKept(keptTakes.has(conversation.current));
  }, []);
  const keepTake = useCallback(
    ({ home, sessionId, projectPath, submitOnStop }: TakeOrigin, audio: Blob) => {
      const take = { home, sessionId, projectPath, submitOnStop };
      const kept = { take, audio, release: holdsUnsentInput(() => true) };
      keptTakes.set(home, [...(keptTakes.get(home) ?? []), kept]);
      showKept();
    },
    [showKept]
  );
  const dictationSession = useRef<
    | (Take & {
        recorder: DictationRecorder;
        /** The browser mic; `null` while the phone app records natively. */
        stream: MediaStream | null;
        cancelled: boolean;
        stopTimer: number;
        meter: DictationMeter | null;
        /** Audio is actually being captured (state `recording`). */
        live: boolean;
        /** `clock()` when the take went live. */
        liveAt: number;
        generation: number;
      })
    | null
  >(null);
  // The latest take, kept until its words land (the recording session above ends when the recorder stops).
  const latestTake = useRef<{ home: string } | null>(null);
  // The upload and transcription in flight. Cancelling aborts the RPC end-to-end so server inference and
  // any phone background-grace hold stop immediately instead of running to completion.
  const transcription = useRef<{ cancelled: boolean; setAside: boolean; abort(): void; keep(): void } | null>(null);

  // A take the phone began as the finger landed on the mic, until the tap claims it.
  const touched = useRef<{ start: Promise<NativeDictationRecorder | null>; timer: number } | null>(null);
  const claimTouch = useCallback((): Promise<NativeDictationRecorder | null> | null => {
    const touch = touched.current;
    touched.current = null;
    if (touch) window.clearTimeout(touch.timer);
    return touch?.start ?? null;
  }, []);

  /** The touch is no tap: its take is dropped. */
  const releaseTouch = useCallback((): void => {
    void claimTouch()?.then((recorder) => recorder?.discard());
  }, [claimTouch]);

  /** Discards a take whose microphone is still opening, a touch's included; true when a tapped one was. */
  const cancelPendingAttempt = useCallback((): boolean => {
    releaseTouch();
    const pending = dictationAttempt.current;
    if (!pending) return false;
    pending.cancelled = true;
    dictationAttempt.current = null;
    setDictationState('idle');
    return true;
  }, [releaseTouch]);

  /** `setAside`: the recording is kept for another try; otherwise the user threw it away. */
  const cancelTranscription = useCallback((setAside: boolean): boolean => {
    const running = transcription.current;
    if (!running) return false;
    running.cancelled = true;
    running.setAside = setAside;
    if (setAside) running.keep();
    transcription.current = null;
    running.abort();
    setDictationState('idle');
    return true;
  }, []);

  /** Something other than the user's discard ends the take (voice turned off, an undo): a finished recording is kept. */
  const interruptDictation = useCallback(() => {
    cancelPendingAttempt();
    cancelTranscription(true);
    const active = dictationSession.current;
    if (!active) return;
    active.cancelled = true;
    discardRecorder(active.recorder);
    for (const track of active.stream?.getTracks() ?? []) track.stop();
  }, [cancelPendingAttempt, cancelTranscription]);
  useVoiceStatus(setVoiceStatus, voiceAvailableRef, voiceGeneration, interruptDictation);

  /** A finger landed on the mic: the phone app starts capturing now, since the click comes only once the finger is up
   *  again. Nothing is shown or asked for until the click; without the mic permission the phone refuses. */
  const touchDictation = useCallback((): void => {
    if (dictationState !== 'idle' || transitioningRef.current || !voiceAvailableRef.current) return;
    if (dictationSession.current || dictationAttempt.current || touched.current) return;
    if (keptTakes.has(conversation.current)) return;
    const start = touchNativeDictation();
    // A touch held this long, or slid away, sends no click.
    if (start) {
      void dictationEngine.load().catch(() => undefined);
      touched.current = { start, timer: window.setTimeout(releaseTouch, TOUCH_LONG_PRESS_MS) };
    }
  }, [dictationState, releaseTouch, transitioningRef]);

  /** Turns a recorded take into words. A take whose words do not arrive is kept (`keptTakes`) unless the user threw it
   *  away. */
  const transcribe = useCallback(
    async (
      take: Take,
      recorded: Blob | Promise<Blob | null>,
      own: boolean,
      generation: number
    ): Promise<void> => {
      const controller = new AbortController();
      let audio: Blob | null = null;
      /** Its recording is wanted no more: the words came, or it is kept already. */
      let done = false;
      const keep = () => {
        if (done || !audio || take.left) return;
        done = true;
        take.recording = undefined;
        keepTake(take, audio);
      };
      const run = { cancelled: false, setAside: false, abort: () => controller.abort(), keep };
      if (own) {
        setDictationState('transcribing');
        transcription.current = run;
      }
      const release = () => {
        if (transcription.current !== run) return;
        transcription.current = null;
        setDictationState('idle');
      };
      take.stop = () => {
        run.cancelled = true;
        controller.abort();
        release();
      };
      const dropped = () => take.left || run.cancelled || generation !== voiceGeneration.current;
      /** The words join the draft of the conversation they were spoken in, parked when another is shown or the
       *  composer is gone. */
      const land = (text: string, sent = false) => {
        if (take.left) return;
        take.words = take.recording = undefined;
        if (mounted.current && take.home === conversation.current) {
          onWords?.(sent);
          setDraft((current) => withTranscript(current, text));
        } else stashComposerDraft(take.home, withTranscript(stashedComposerDraft(take.home), text));
      };
      let handedOff = false;
      try {
        const blob = await recorded;
        audio = blob;
        take.recording = blob ?? undefined;
        take.captured.resolve();
        if (run.setAside || (!run.cancelled && generation !== voiceGeneration.current)) keep();
        if (dropped()) return;
        // The take was live, so the phone captured audio: none back means its encoding or the reply failed.
        if (!blob) {
          deliverNotice(take.home, t('Recorded audio could not be read.'), 'error');
          return;
        }
        // One that does not load fails as the transcription does: the recording is kept, and a new try loads it again.
        const engine = dictationEngine.peek() ?? (await dictationEngine.load());
        const text = dropped()
          ? null
          : await engine.transcribeDictationBlob(blob, {
              sessionId: take.sessionId,
              projectPath: take.projectPath,
              signal: controller.signal,
              isCancelled: dropped,
            });
        if (text === null || dropped()) {
          if (!run.cancelled) keep();
          return;
        }
        if (!text) {
          deliverNotice(take.home, t('No speech was detected.'), 'info');
          return;
        }
        parkedDictationNotices.delete(take.home);
        // No longer the composer's own take (moved away, closed): the words wait in its draft, and nothing is sent.
        if (transcription.current !== run) {
          land(text);
          return;
        }
        // Only a take that produced words is allowed to send itself. A
        // silent or failed transcription falls back to the ordinary
        // draft, so nothing is ever posted blind. The words of a take sent
        // go to the send, never through the editor first.
        if (take.submitOnStop && onTranscriptSubmit) {
          handedOff = true;
          take.words = text;
          const releaseWords = holdsUnsentInput(() => true);
          let settled = false;
          onTranscriptSubmit(text, {
            settle: (sent) => {
              if (settled) return;
              settled = true;
              releaseWords();
              if (sent) take.words = undefined;
              else land(text, true);
              liveTakes.delete(take);
              release();
            },
            // Cancelled, moved away from or closed while the send waited.
            cancelled: () => transcription.current !== run,
          });
        } else {
          land(text);
          // Editing a transcript needs the caret; sending it directly does
          // not (and must not reopen the mobile keyboard).
          if (!take.submitOnStop) {
            window.setTimeout(() => {
              if (surfaceActiveRef.current) textarea.current?.focus();
            }, 0);
          }
        }
      } catch (reason) {
        // A discarded or superseded take stays silent; an active or away take tells the user in its composer.
        if (run.cancelled || take.left) return;
        const code = voiceErrorCode(reason);
        if (!code || !UNKEEPABLE_VOICE_CODES.has(code)) keep();
        if (generation !== voiceGeneration.current) return;
        const engine = dictationEngine.peek() ?? (await dictationEngine.load().catch(() => null));
        if (dropped()) return;
        const message = engine ? engine.transcriptionFailureText(reason) : t('Transcription failed. Try again.');
        if (message) deliverNotice(take.home, message, 'error');
      } finally {
        if (!handedOff) release();
      }
    },
    [deliverNotice, keepTake, onTranscriptSubmit, onWords, setDraft, textarea]
  );

  const toggleDictation = useCallback(async () => {
    if (dictationState === 'transcribing' || transitioningRef.current) return;
    const active = dictationSession.current;
    if (active) {
      // Stopped while still preparing, the take holds no speech: onstop
      // discards it instead of transcribing.
      stopRecorder(active.recorder);
      return;
    }
    if (dictationAttempt.current) return;
    setDictationError('');
    const kept = voiceAvailableRef.current ? takeKept(conversation.current) : undefined;
    if (kept) {
      showKept();
      releaseTouch();
      // Its words join the draft: what they were meant to go out with may have changed since.
      const take = newTake({ ...kept.take, submitOnStop: false });
      liveTakes.add(take);
      latestTake.current = take;
      const releaseConnection = holdsConnection();
      try {
        await transcribe(take, kept.audio, true, voiceGeneration.current);
      } finally {
        liveTakes.delete(take);
        kept.release();
        releaseConnection();
      }
      return;
    }
    const attempt = { cancelled: false };
    dictationAttempt.current = attempt;
    const releaseAttempt = holdsUnsentInput(() => true);
    let opened: MediaStream | null = null;
    try {
      // Installation status is already refreshed on mount and runtime changes.
      // Never put a server round trip ahead of microphone capture: on remote
      // connections that wait silently discarded the start of the utterance.
      if (!voiceAvailableRef.current) {
        if (voiceStatus?.installed === false) {
          requestVoiceInstall();
          showNotice(t('Install voice transcription from Extensions first.'));
        } else if (voiceStatus?.enabled === false) {
          showNotice(t('Turn on voice transcription in Extensions to dictate.'));
        } else showNotice(t('Voice transcription is unavailable on this host.'));
        return;
      }
      const generation = voiceGeneration.current;
      setDictationState('preparing');
      // Beside the mic, never ahead of it: the user gesture must not wait for a download.
      void dictationEngine.load().catch(() => undefined);
      // The phone app records natively from the touch or the tap: the WebView's
      // getUserMedia spends up to seconds opening the mic, and every word said
      // meanwhile was lost. Elsewhere, and in an app that cannot record yet, the
      // browser mic.
      const nativeStart = claimTouch() ?? startNativeDictation();
      const native = nativeStart && (await nativeStart);
      if (attempt.cancelled || generation !== voiceGeneration.current) {
        native?.discard();
        return;
      }
      let stream: MediaStream | null = null;
      let media: MediaRecorder | null = null;
      const chunks: Blob[] = [];
      let recorder: DictationRecorder;
      if (native) recorder = native;
      else {
        const microphone = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: { ideal: 1 },
            sampleRate: { ideal: 16_000 },
            // Keeps speaker playback out of the take.
            echoCancellation: true,
            // The browser's suppressor carves speech the local model was trained
            // to hear through noise; it is left to the model.
            noiseSuppression: false,
            autoGainControl: true,
          },
        });
        if (attempt.cancelled || generation !== voiceGeneration.current) {
          for (const track of microphone.getTracks()) track.stop();
          return;
        }
        opened = stream = microphone;
        const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
          ? 'audio/webm;codecs=opus'
          : 'audio/webm';
        recorder = media = new MediaRecorder(microphone, { mimeType, audioBitsPerSecond: RECORDING_BITS_PER_SECOND });
        media.ondataavailable = (event) => {
          if (event.data && event.data.size > 0) chunks.push(event.data);
        };
      }
      const session = {
        recorder,
        stream,
        cancelled: false,
        left: false,
        stop: () => stopRecorder(recorder),
        captured: settledLater(),
        submitOnStop: false,
        words: undefined as string | undefined,
        stopTimer: 0,
        meter: null as DictationMeter | null,
        live: false,
        liveAt: 0,
        home: conversation.current,
        generation,
        sessionId: activeSessionId.current,
        projectPath: activeProjectScope.current,
      };
      // A native recorder starts once audio flows; it has no browser track to wait on.
      recorder.onstart = () => {
        void whenTrackLive(session.stream).then(() => {
          if (session.cancelled || recorder.state === 'inactive' || dictationSession.current !== session) return;
          session.live = true;
          session.liveAt = clock();
          setDictationState('recording');
          void dictationEngine
            .load()
            .then((engine) => engine.warmTranscription())
            .catch(() => undefined);
        });
      };
      recorder.onstop = () => {
        void (async () => {
          window.clearTimeout(session.stopTimer);
          dictationLevelRef.current = 0;
          if (session.meter) dictationEngine.peek()?.stopLevelMeter(session.meter, dictationLevelRef);
          session.meter = null;
          // A take the composer moved away from (`moveTo`) is no longer its own: it transcribes out of sight, and the
          // composer's state stays the shown conversation's.
          const own = dictationSession.current === session;
          if (own) dictationSession.current = null;
          for (const track of session.stream?.getTracks() ?? []) track.stop();
          // A native take's audio is still being encoded: the state leaves recording now, as a browser take's does.
          if (session.cancelled || !session.live) {
            if (own) setDictationState('idle');
            return;
          }
          if (clock() - session.liveAt < MIN_TAKE_MS) {
            if (own) setDictationState('idle');
            deliverNotice(session.home, t('No speech was detected.'), 'info');
            return;
          }
          if (!native && chunks.length === 0) {
            if (own) setDictationState('idle');
            deliverNotice(session.home, t('Recorded audio could not be read.'), 'error');
            return;
          }
          await transcribe(
            session,
            native ? native.audio : new Blob(chunks, { type: media?.mimeType || 'audio/webm' }),
            own,
            generation
          );
        })().finally(() => {
          if (!session.words) liveTakes.delete(session);
          session.captured.resolve();
          releaseTake();
        });
      };
      recorder.start();
      const releaseInput = holdsUnsentInput(() => true);
      const releaseConnection = holdsConnection();
      const releaseTake = (): void => {
        releaseInput();
        releaseConnection();
      };
      dictationSession.current = session;
      latestTake.current = session;
      liveTakes.add(session);
      const attachMeter = (engine: DictationEngine): void => {
        if (dictationSession.current !== session || session.cancelled) return;
        if (native) native.onlevel = (rms) => engine.easeLevel(dictationLevelRef, rms);
        else if (stream) session.meter = engine.startLevelMeter(stream, dictationLevelRef);
      };
      const loadedEngine = dictationEngine.peek();
      if (loadedEngine) attachMeter(loadedEngine);
      else
        void dictationEngine
          .load()
          .then(attachMeter)
          .catch(() => undefined);
      session.stopTimer = window.setTimeout(() => stopRecorder(recorder), 120_000);
    } catch (reason) {
      // Recording never started: the mic it opened is released, so the next tap starts a new take.
      for (const track of opened?.getTracks() ?? []) track.stop();
      // A cancelled attempt already went idle; a newer take may own the state.
      if (attempt.cancelled) return;
      const engine = dictationEngine.peek() ?? (await dictationEngine.load().catch(() => null));
      if (attempt.cancelled) return;
      const message = engine
        ? engine.microphoneFailureText(reason)
        : reason instanceof Error
          ? reason.message
          : String(reason);
      setDictationError(message);
      showNotice(message, 'error');
      setDictationState('idle');
    } finally {
      releaseAttempt();
      if (dictationAttempt.current === attempt) dictationAttempt.current = null;
    }
  }, [
    claimTouch,
    voiceStatus,
    dictationState,
    deliverNotice,
    releaseTouch,
    requestVoiceInstall,
    showKept,
    showNotice,
    transcribe,
    transitioningRef,
  ]);

  const stopDictationAndSend = useCallback(() => {
    const active = dictationSession.current;
    if (!active || active.cancelled) return;
    active.submitOnStop = true;
    stopRecorder(active.recorder);
  }, []);

  // Discarding is its own path: `toggleDictation` always transcribes what it
  // stopped, so a take started by mistake had no way back (Esc).
  const cancelDictation = useCallback(() => {
    if (cancelPendingAttempt() || cancelTranscription(false)) return;
    const active = dictationSession.current;
    if (active) {
      active.cancelled = true;
      discardRecorder(active.recorder);
      return;
    }
    const kept = takeKept(conversation.current);
    if (!kept) return;
    kept.release();
    setDictationError('');
    showKept();
  }, [cancelPendingAttempt, cancelTranscription, showKept]);

  /** Ends the take in the conversation it was started in: the mic is released and its words wait in that draft, never
   *  sent, while the composer gets an idle mic at once. */
  const detachTake = useCallback(() => {
    cancelPendingAttempt();
    const active = dictationSession.current;
    dictationSession.current = null;
    transcription.current = null;
    setDictationState('idle');
    if (active) stopRecorder(active.recorder);
  }, [cancelPendingAttempt]);

  /** The composer now shows `next`. A draft that became that session (`sameConversation`) keeps its take; any other
   *  move detaches it. */
  const moveTo = useCallback(
    (next: string, sameConversation: boolean) => {
      const left = conversation.current;
      conversation.current = next;
      if (sameConversation) {
        if (latestTake.current?.home === left) latestTake.current.home = next;
        const parked = takeParkedNotice(left);
        if (parked) parkedDictationNotices.set(next, parked);
        const kept = keptTakes.get(left);
        if (kept) {
          keptTakes.delete(left);
          for (const { take } of kept) take.home = next;
          keptTakes.set(next, [...(keptTakes.get(next) ?? []), ...kept]);
        }
        showKept();
        return;
      }
      detachTake();
      showKept();
      setDictationError('');
      const parked = takeParkedNotice(next);
      if (parked) showNoticeRef.current(parked.message, parked.tone);
    },
    [detachTake, showKept]
  );

  useEffect(() => {
    if (!keysActive || !surfaceActive) return undefined;
    if (dictationState === 'idle') return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancelDictation();
        return;
      }
      if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }
      // A focused control's Enter is its own (the take's discard, Stop and send).
      if ((event.target as Element | null)?.closest?.('button, a[href], [role="button"]')) return;
      if (dictationState === 'transcribing') return;
      event.preventDefault();
      event.stopPropagation();
      if (dictationState === 'recording') void toggleDictation();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [cancelDictation, dictationState, keysActive, surfaceActive, toggleDictation]);

  useEffect(() => {
    if (surfaceActive) return;
    cancelPendingAttempt();
    const session = dictationSession.current;
    if (session) stopRecorder(session.recorder);
  }, [surfaceActive, cancelPendingAttempt]);

  /** What was spoken in the window this conversation comes from: it lands in the draft, never sent. */
  const resumeTakes = useStableEvent((home: string) => {
    const takes = arrivedTakes.get(home) ?? [];
    arrivedTakes.delete(home);
    for (const spoken of takes) {
      if ('words' in spoken) {
        onWords?.(false);
        setDraft((current) => withTranscript(current, spoken.words));
        continue;
      }
      const take = newTake({
        home,
        sessionId: activeSessionId.current,
        projectPath: activeProjectScope.current,
        submitOnStop: false,
      });
      liveTakes.add(take);
      const releaseInput = holdsUnsentInput(() => true);
      const own = !dictationSession.current && !transcription.current && !dictationAttempt.current;
      void transcribe(take, carriedBlob(spoken.audio), own, voiceGeneration.current).finally(() => {
        liveTakes.delete(take);
        releaseInput();
      });
    }
  });
  useEffect(() => {
    const resume = () => resumeTakes(identityScope);
    resume();
    arrivalListeners.add(resume);
    return () => {
      arrivalListeners.delete(resume);
    };
  }, [identityScope, resumeTakes]);

  // A closed composer detaches its take as a switch does; mounting drains any notice parked while away.
  useEffect(() => {
    mounted.current = true;
    showKept();
    const parked = takeParkedNotice(conversation.current);
    if (parked) showNoticeRef.current(parked.message, parked.tone);
    return () => {
      mounted.current = false;
      detachTake();
    };
  }, [detachTake, showKept]);

  return {
    dictationState,
    dictationAvailable,
    toggleDictation,
    touchDictation,
    releaseTouch,
    stopDictationAndSend,
    cancelDictation,
    interruptDictation,
    recordingKept,
    moveTo,
    dictationError,
    dictationLevelRef,
  };
}
