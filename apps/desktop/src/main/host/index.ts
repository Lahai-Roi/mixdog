/**
 * Electron main's host role (DS §12): one object that serves every `host/*`
 * message of the protocol connection. It replaces the loopback bridges and
 * their discovery files; there is no listener, token or heartbeat here.
 */
import { screen } from 'electron';
import type { HostClaimParams, HostClaimResources } from '../../../../../packages/protocol/src/index.ts';
import type { DesktopRemoteBrowserStreamFrame } from '../../shared/contract';
import { isEgoRemoteTabId } from '../../shared/ego-remote';
import { EGO_DISABLED_MESSAGE, type EgoRemote, type EgoRemoteDeps } from '../ego-remote/remote';
import type { BrowserRemoteMethod } from '../remote-browser-methods';
import { createBrowserCommandHost, type BrowserCommandRunner, type BrowserInputControl } from './browser-command';
import type { BrowserEnginePorts } from './browser-engine';
import { serveLazyBrowserEngine } from './browser-engine-lazy';
import type { TranscriptTap } from './browser-engine/transcript';
import { type BrowserLiveControl, registerBrowserLiveControlHost } from './browser-live-control';
import { createBrowserPageReporter, type StreamedPage } from './browser-page-report';
import { type BrowserSurfaceSource, registerBrowserSurfaceReport } from './browser-surface-report';
import { type BrowserTabsControl, createBrowserTabsReporter } from './browser-tabs';
import { type BrowserViewControl, createBrowserView } from './browser-view';
import { registerWindowHost, WINDOW_HOST_METHOD, type WindowHostDeps } from '../connections/window-host';
import { HOST_METHOD, type HostConnection } from './connection';
import { type FilesControl, registerFilesHost } from './files';
import { createHostReports, type HostUpdater } from './lifecycle';
import { createVisualizeHost, type VisualizeControl } from './visualize';
import { type NotificationPresenter, registerNotificationHost } from './notification';
import { registerSystemProxyHost } from './system-proxy';
import { registerComputerHost, type ComputerHostWiring } from './register-s3';
import { registerHumanOnlyHolds } from './human-only';
import { reportScreenDisplayChanges } from './screen-displays';
import { registerScreenIndicatorHost, type ShowScreenIndicator } from './screen-indicator';

interface DesktopHostBrowserRole {
  runner: BrowserCommandRunner;
  view: BrowserViewControl &
    Pick<BrowserInputControl, 'remoteBrowserControl'> & {
      /** The streamed page's document and locked geometry (`host/browser/page`); null when not streamed. */
      streamedPage(sessionId: string): StreamedPage | null;
    };
  tabs: BrowserTabsControl;
  remote: BrowserInputControl['remote'];
  /** The streamed page's resize and video limit (`host/browser/liveControl`). */
  liveControl: BrowserLiveControl;
  /** What the engine lane (`host/browser/*` engine methods, browser-engine/index.ts) is built from. */
  engine: BrowserEnginePorts;
}

export interface DesktopHostOptions {
  connection: HostConnection;
  /** Generated once per install. */
  hostId: string;
  /** `host/claim` `resources`: where this desktop keeps the server cores and the askpass helper (host/claim-resources.ts). */
  resources?: HostClaimResources;
  /** The Electron pill of a phone's screen session (remote-screen/screen-indicator.ts); absent in a harness without one. */
  showScreenIndicator?: ShowScreenIndicator;
  /** The in-app browser, resolved when first used (it is built after the connection). */
  browser: () => DesktopHostBrowserRole | Promise<DesktopHostBrowserRole>;
  /** Synchronous peek at an already-loaded browser host (avoids forcing load on claim when no pages exist yet). */
  browserLoaded?: () => DesktopHostBrowserRole | null;
  /** The engine lane's development transcript (browser-engine/transcript.ts); absent in a packaged build. */
  browserEngineTranscript?: TranscriptTap;
  /** The visualize service, resolved when first used. */
  visualize: () => VisualizeControl | Promise<VisualizeControl>;
  /** Synchronous peek at an already-loaded visualize host. */
  visualizeLoaded?: () => VisualizeControl | null;
  /** Project-file snapshot and local-page leases, resolved when first used. */
  files: () => FilesControl;
  /** The claim-time visualize snapshot failed to reach the core: report it (diagnostics). */
  onVisualizePublishFailed: (error: unknown) => void;
  /** `host/browser/viewFrames` is a notification: a live view that failed to start is reported (diagnostics). */
  onBrowserViewFailed: (error: unknown) => void;
  resolveProxy: (url: string) => Promise<string>;
  /** Every `host/computer/*` handler's inputs (register-s3.ts): the presence mirror, the permissions, the environment reports and the
   *  desktop's own computer host while it runs. */
  computer: ComputerHostWiring;
  notifications: NotificationPresenter;
  updater?: HostUpdater;
  /** An install that failed after `host/update/command` was answered: report it (diagnostics). */
  onUpdaterInstallFailed: (error: unknown) => void;
  /** The server windows the core opens, closes and focuses (`host/window/*`); absent where a host has no server windows. */
  windows?: Omit<WindowHostDeps, 'report'>;
  /** Builds the Ego Lite remote service with the host's own frame and tab publishing; absent: no Ego pages are served. */
  egoRemote?: (hooks: Pick<EgoRemoteDeps, 'publishFrame' | 'tabsChanged'>) => EgoRemote;
}

/** A non-tool request that names an Ego page: what an Ego Lite page answers, and nothing reaches the in-app browser. */
async function remoteEgo(service: () => EgoRemote, method: BrowserRemoteMethod, pageId: string): Promise<unknown> {
  switch (method) {
    case 'release':
      return service().release(pageId);
    case 'credentialSuggestions':
      return [];
    case 'credentialFill':
      throw new Error('Stored credentials cannot be filled into Ego Lite pages.');
    default:
      throw new Error('This action is not available for Ego Lite pages.');
  }
}

export function createDesktopHost(options: DesktopHostOptions) {
  const { connection } = options;
  const peekBrowser = (): DesktopHostBrowserRole | null => {
    if (options.browserLoaded) return options.browserLoaded();
    const resolved = options.browser();
    return resolved instanceof Promise ? null : resolved;
  };
  const resolveBrowser = (): Promise<DesktopHostBrowserRole> => Promise.resolve().then(() => options.browser());
  /** `use` on the browser now when it is loaded, otherwise once it resolves. */
  const withBrowser = <T>(use: (role: DesktopHostBrowserRole) => T): T | Promise<Awaited<T>> => {
    const loaded = peekBrowser();
    // `then` flattens what `use` returns; the compiler types it as `T | Awaited<T>`.
    return loaded ? use(loaded) : (resolveBrowser().then(use) as Promise<Awaited<T>>);
  };
  const runner: BrowserCommandRunner = {
    execute: (command, signal) => {
      const loaded = peekBrowser();
      if (loaded) return loaded.runner.execute(command, signal);
      return resolveBrowser().then((role) => {
        if (signal.aborted) throw signal.reason ?? new Error('browser command abandoned');
        return role.runner.execute(command, signal);
      });
    },
    begin: () => peekBrowser()?.runner.begin(),
    ready: () => peekBrowser()?.runner.ready(),
    inactive: () => peekBrowser()?.runner.inactive(),
    end: () => peekBrowser()?.runner.end(),
  };
  // The engine methods are registered at construction (the connection's method table is fixed and `serves` is read at
  // claim); the browser is resolved when the core first calls one, and from then on the lane is on for this connection.
  const engine = serveLazyBrowserEngine(connection, () => withBrowser((role) => role.engine), {
    transcript: options.browserEngineTranscript,
  });
  // Ego Lite pages are answered by their own service, before and instead of the in-app browser: an Ego id never reaches
  // `withBrowser` (and so never an in-app guest), whether or not the service is available.
  const ego = options.egoRemote?.({
    publishFrame: (frame) => view.publishFrame(frame),
    tabsChanged: () => tabs.publishEgo(),
  });
  const egoService = (): EgoRemote => {
    if (!ego) throw new Error(EGO_DISABLED_MESSAGE);
    return ego;
  };
  const commands = createBrowserCommandHost(
    connection,
    runner,
    {
      remoteBrowserControl: (sessionId, control) =>
        isEgoRemoteTabId(sessionId)
          ? Promise.resolve().then(() => egoService().control(sessionId, control))
          : withBrowser((role) => role.view.remoteBrowserControl(sessionId, control)),
      remote: (method, args) =>
        isEgoRemoteTabId(args[0])
          ? Promise.resolve().then(() => remoteEgo(egoService, method, args[0] as string))
          : withBrowser((role) => role.remote(method, args)),
    },
    engine.engineMode
  );
  const view = createBrowserView(
    connection,
    {
      remoteBrowserStream: (sessionId, streamOptions) =>
        isEgoRemoteTabId(sessionId)
          ? Promise.resolve().then(() => egoService().stream(sessionId, streamOptions))
          : withBrowser((role) => role.view.remoteBrowserStream(sessionId, streamOptions)),
    },
    options.onBrowserViewFailed
  );
  const tabs = createBrowserTabsReporter(
    connection,
    () => peekBrowser()?.tabs ?? null,
    () => ego?.tabs() ?? []
  );
  // Resolved per request: the browser is built after the host connection.
  registerBrowserLiveControlHost(connection, () => withBrowser((role) => role.liveControl));
  const pageReport = createBrowserPageReporter(connection, (sessionId) => {
    try {
      return peekBrowser()?.view.streamedPage(sessionId) ?? null;
    } catch {
      // The browser is gone (its window closed): no page is streamed.
      return null;
    }
  });
  const visualize = createVisualizeHost(
    connection,
    options.visualize,
    options.onVisualizePublishFailed,
    options.visualizeLoaded
  );
  registerFilesHost(connection, options.files);
  registerSystemProxyHost(connection, options.resolveProxy);
  const stopComputer = registerComputerHost(connection, options.computer);
  // The on-PC pill of a phone's screen session, driven by the core (host/screen/indicator, host/screen/indicator/stop).
  const closeScreenIndicators = options.showScreenIndicator
    ? registerScreenIndicatorHost(connection, options.showScreenIndicator)
    : () => {};
  // A display added, removed or rescaled is told to the core (host/screen/displaysChanged).
  // Electron's `screen` exists only once the app is ready, and the host role is built before that.
  let stopDisplayReports: (() => void) | null = null;
  let displayReportsOn = false;
  const startDisplayReports = (): void => {
    displayReportsOn = true;
    void import('electron')
      .then((electron) => electron.app?.whenReady?.())
      .then(() => {
        if (displayReportsOn && !stopDisplayReports && typeof screen?.on === 'function')
          stopDisplayReports = reportScreenDisplayChanges(connection, screen);
      })
      .catch(() => {});
  };
  const humanOnly = registerHumanOnlyHolds(connection);
  const closeNotifications = registerNotificationHost(connection, options.notifications);
  // host/state/set is a request, host/window/closed a notification.
  const windowHost = options.windows
    ? registerWindowHost(connection, {
        ...options.windows,
        report: (method, params) => {
          if (method === WINDOW_HOST_METHOD.stateSet) void connection.request(method, params).catch(() => {});
          else connection.notify(method, params);
        },
      })
    : null;
  const reports = createHostReports(connection, options.updater, options.onUpdaterInstallFailed);
  let claimed = false;
  connection.onClose(() => {
    displayReportsOn = false;
    closeScreenIndicators();
    stopDisplayReports?.();
    stopDisplayReports = null;
    void ego?.stop().catch(() => undefined);
    if (!claimed) return;
    claimed = false;
    tabs.stop();
    stopComputer();
    commands.stop();
    pageReport.stop();
  });

  return {
    reports,
    /** The Ego Lite remote service (absent where the app builds none): the opt-in's `refresh` and the quit's `stop`. */
    egoRemote: ego,
    /** Closes every toast the host still holds (at quit). */
    closeNotifications,
    /** `host/window/closed` (only for windows the core asked for) and the windowFocus report; null without `windows`. */
    windowHost,
    /** Claims the host role; commands are served from here on. */
    async claim(): Promise<void> {
      // Each reconnect claims again: a human-only dialog still open holds the core again first (a hold does not
      // need the claim, so it holds even when the claim is refused).
      humanOnly.redeclare();
      // `serves`: the host/* methods this desktop answers, so the core routes only those here.
      await connection.request(HOST_METHOD.claim, {
        hostId: options.hostId,
        ...(options.resources ? { resources: options.resources } : {}),
        serves: connection.servedMethods(),
      } satisfies HostClaimParams);
      claimed = true;
      windowHost?.reconnected();
      commands.start();
      tabs.start();
      startDisplayReports();
      reports.resend();
      // Every live stream's `host/browser/page` is sent again on each claim (a stream alive across a core restart).
      pageReport.resend();
      visualize.start();
    },
    /** The browser host's `publishRemoteTabs`. */
    publishRemoteTabs: tabs.publish,
    /** The visualize service's `publishRemote` (`hostState.visualize`). */
    publishVisualize: visualize.publish,
    /** The browser host's `publishRemoteFrame`. */
    publishRemoteFrame: (frame: DesktopRemoteBrowserStreamFrame): Promise<void> => view.publishFrame(frame),
    /** The browser host's `onStreamedPageChanged`: sends `host/browser/page` when the page or its geometry changed. */
    streamedPageChanged: (sessionId: string): void => pageReport.changed(sessionId),
    /** Reports a browser host's surface reveals and hides as `host/browser/surface`; returns the detach (its window
     *  closed). Attached per browser host, since one is built for each window of this PC. */
    reportBrowserSurfaces: (source: BrowserSurfaceSource): (() => void) =>
      registerBrowserSurfaceReport(connection, source),
    /** Synchronizes a lazily created browser host when the host role is already claimed. */
    attachBrowser(role: DesktopHostBrowserRole): void {
      if (!claimed) return;
      role.runner.begin();
      role.runner.ready();
      tabs.sync(role.tabs);
    },
  };
}
