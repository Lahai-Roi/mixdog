// The question a person's quit asks before the app leaves: the programs they started from terminals end with the core.
// Asked on main's own confirm card (developer-risk-confirm.ts), which needs no live interface, or in the system's dialog when that card
// cannot be shown.
import type { BrowserWindow } from 'electron';
import { askOnSurface, type OpenHostConfirmSurface, openRealSurface } from './developer-risk-confirm';
import type { HostConfirmText } from './host-confirm-page';
import type { CoreProcess } from './protocol/local-core';
import type { CoreControl } from './updater-core';

/** The programs started from terminals that end with `core`, the one the quit stops. Throws while it runs and does not say: it cannot be
 *  found or asked, or its answer has no such list. */
export async function programsEndedWith(
  core: CoreProcess | null,
  control: Pick<CoreControl, 'status'>
): Promise<readonly string[]> {
  const ended = () => !core?.pid || core.exitCode !== null || core.signalCode !== null;
  if (ended()) return [];
  const found = await control.status().catch(() => null);
  if (ended()) return [];
  const programs = found?.discovery.pid === core?.pid ? found?.status.terminalPrograms : null;
  if (!programs) throw new Error('The core did not say which programs run in its terminals.');
  return programs;
}

export interface QuitQuestionDeps {
  /** A quit is under way, whoever began it: it is asked about no more. */
  quitting(): boolean;
  /** The programs that end with this app. A read that fails or gives no answer within `timeoutMs` leaves them unknown, which is asked
   *  about as well. */
  programs(): Promise<readonly string[]>;
  timeoutMs: number;
  /** The window the question stands over, brought to the front; null when there is none to ask on. */
  window(): BrowserWindow | null;
  /** Asks `text` in the system's own dialog; true for the person's yes. */
  askNatively(text: HostConfirmText): Promise<boolean>;
  nativeT(key: string): string;
  /** Quits for good: `quitting` is true from here on. */
  quit(): void;
  /** The person kept the app. */
  kept(): void;
  openSurface?: OpenHostConfirmSurface;
}

interface PreventableEvent {
  readonly defaultPrevented: boolean;
  preventDefault(): void;
}

export interface QuitQuestion {
  /** The app's `before-quit`: true when this quit waits for the answer, false when it is under way. */
  holdsQuit(event: PreventableEvent): boolean;
  /** The `close` of the app's last window, which ends the app: asked while that window is still there. */
  onLastClose(event: PreventableEvent, window: Pick<BrowserWindow, 'isDestroyed' | 'close' | 'once'>): void;
}

export function createQuitQuestion(deps: QuitQuestionDeps): QuitQuestion {
  const { nativeT, openSurface = openRealSurface } = deps;
  /** Null when the core cannot say. */
  const programs = async (): Promise<readonly string[] | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unanswered = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), deps.timeoutMs);
    });
    try {
      return await Promise.race([deps.programs(), unanswered]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  const ask = async (): Promise<boolean> => {
    const names = await programs();
    if (names?.length === 0 || deps.quitting()) return true;
    const text: HostConfirmText = {
      title: names
        ? nativeT('Quit the app while programs started from a terminal are running?')
        : nativeT('Quit the app?'),
      description: names
        ? `${nativeT('Quitting also ends these programs, and anything not saved in them is lost.')}\n\n${names.join(', ')}`
        : nativeT(
            'The app could not check whether programs started from a terminal are still running. Quitting ends them too, and anything not saved in them is lost.'
          ),
      confirmLabel: nativeT('Quit and end them'),
      cancelLabel: nativeT('Cancel'),
      danger: true,
    };
    const window = deps.window();
    const answer = window ? await askOnSurface(window, text, openSurface) : null;
    if (answer !== null || deps.quitting()) return answer ?? true;
    // A system that shows neither question must not keep the app from quitting.
    return deps.askNatively(text).catch(() => true);
  };
  let open: Promise<boolean> | null = null;
  /** `leave` once the quit goes on. Asked again while the question is open, it is that same question. */
  const askThen = (leave: () => void): void => {
    if (open) return;
    open = ask();
    void open.then((goesOn) => {
      open = null;
      if (deps.quitting()) return;
      if (goesOn) leave();
      else deps.kept();
    });
  };
  const closing = new WeakSet<object>();
  /** The window whose close the person agreed to quit with: it closes as closed by them, and the app quits once it is gone. */
  let agreed: Pick<BrowserWindow, 'isDestroyed'> | null = null;
  return {
    holdsQuit(event) {
      if (deps.quitting() || agreed?.isDestroyed()) return false;
      event.preventDefault();
      askThen(deps.quit);
      return true;
    },
    onLastClose(event, window) {
      if (closing.delete(window) || event.defaultPrevented || deps.quitting()) return;
      event.preventDefault();
      askThen(() => {
        if (window.isDestroyed()) return deps.quit();
        closing.add(window);
        agreed = window;
        // Another window opened meanwhile does not keep the app.
        window.once('closed', () => {
          if (!deps.quitting()) deps.quit();
        });
        // Last to hear of its close: kept from it (the app was set to run in the background meanwhile), the window goes with the app.
        window.once('close', (event) => {
          if (event.defaultPrevented && !deps.quitting()) deps.quit();
        });
        window.close();
      });
    },
  };
}
