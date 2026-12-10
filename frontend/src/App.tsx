import { useEffect, useRef, useState } from "react";
import { useTransferSession } from "./hooks/useTransferSession";
import { useInstallPrompt } from "./hooks/useInstallPrompt";
import { useServiceWorker } from "./hooks/useServiceWorker";
import { useOnlineStatus } from "./hooks/useOnlineStatus";
import { parseInviteFromHash, SessionPhase } from "./lib/session";
import { previewStored } from "./lib/store-transfer";
import { parseSharedContent } from "./lib/share-target";
import {
  clearSharedPayload,
  readSharedPayload,
  sharedTextFromPayload,
  CacheStorageLike,
} from "./lib/share-cache";
import { SenderPanel } from "./components/SenderPanel";
import { ReceiverPanel } from "./components/ReceiverPanel";
import { PasteLink } from "./components/PasteLink";
import { InstallPrompt } from "./components/InstallPrompt";
import { InAppBrowserNotice } from "./components/InAppBrowserNotice";
import { UpdateToast } from "./components/UpdateToast";
import { Hero } from "./components/Hero";
import { HowItWorks } from "./components/HowItWorks";
import { AppIcon } from "./components/AppIcon";
import { Broadcast } from "@phosphor-icons/react/Broadcast";
import { Warning } from "@phosphor-icons/react/Warning";

/** Phases where a transfer is under way and extra cards would only distract. */
const ACTIVE_PHASES: ReadonlySet<SessionPhase> = new Set<SessionPhase>([
  "creating-room",
  "waiting-for-peer",
  "peer-connected",
  "key-exchange",
  "connecting-webrtc",
  "transferring",
  "uploading",
  "downloading",
  "ready-to-save",
]);

type Route =
  | { kind: "home" }
  | {
      kind: "receive";
      mode: "live" | "store";
      roomId: string;
      linkSecret?: string;
      requiresPassphrase: boolean;
    };

function readRoute(): Route {
  const parsed = parseInviteFromHash(window.location.hash);
  if (parsed) {
    return {
      kind: "receive",
      mode: parsed.kind,
      roomId: parsed.roomId,
      linkSecret: parsed.linkSecret,
      requiresPassphrase: parsed.requiresPassphrase,
    };
  }
  return { kind: "home" };
}

export function App() {
  const [route, setRoute] = useState<Route>(readRoute);
  const { state, startSend, startReceive, startStoreReceive, downloadToDisk, chooseLiveSaveLocation, skipLiveSaveLocation, confirmSaved, deleteStoredTransfer, cancel, reset } =
    useTransferSession();

  const sw = useServiceWorker();
  const online = useOnlineStatus();

  // Content shared INTO the app via the OS share sheet.
  //   - GET text/URL shares arrive as query params (parseSharedContent).
  //   - POST file shares are stashed by the SW; we read them from the cache
  //     when the URL carries ?shared=1 (set by the SW redirect).
  const [sharedText, setSharedText] = useState<string | null>(null);
  const [sharedFiles, setSharedFiles] = useState<File[] | null>(null);
  const sharedConsumed = useRef(false);
  useEffect(() => {
    if (sharedConsumed.current) return;
    sharedConsumed.current = true;

    const params = new URLSearchParams(window.location.search);
    const cleanUrl = () => {
      const clean = window.location.pathname + window.location.hash;
      history.replaceState("", document.title, clean);
    };

    // GET text/URL share.
    const shared = parseSharedContent(window.location.search);
    if (shared) {
      setSharedText(shared.text);
      cleanUrl();
      return;
    }

    // POST file share (SW stashed files, redirected with ?shared=1).
    if (params.get("shared") === "1" && typeof caches !== "undefined") {
      void (async () => {
        try {
          const payload = await readSharedPayload(caches as unknown as CacheStorageLike);
          if (payload) {
            if (payload.files.length > 0) setSharedFiles(payload.files);
            const t = sharedTextFromPayload(payload);
            if (t) setSharedText(t);
            await clearSharedPayload(caches as unknown as CacheStorageLike);
          }
        } catch {
          /* ignore — fall through to a normal launch */
        } finally {
          cleanUrl();
        }
      })();
      return;
    }

    if (params.has("shared")) cleanUrl();
  }, []);

  // The install banner waits until a transfer has worked once this session:
  // offering it before the person has done anything pushed the send form
  // down on phones. The header Install button is always available.
  const [hasSucceeded, setHasSucceeded] = useState(false);
  const phase = state?.phase ?? "idle";
  useEffect(() => {
    if (phase === "complete" || phase === "stored") setHasSucceeded(true);
  }, [phase]);
  const transferActive = ACTIVE_PHASES.has(phase);

  const install = useInstallPrompt({ hasSucceeded, requireSuccess: true });

  // Keep route in sync with hash changes (e.g. user pastes a link).
  useEffect(() => {
    const onHash = () => setRoute(readRoute());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const goHome = () => {
    reset();
    if (window.location.hash) {
      history.pushState("", document.title, window.location.pathname);
    }
    setRoute({ kind: "home" });
  };

  // Open a pasted invite link by applying its fragment and routing to receive.
  const openPastedLink = (hash: string) => {
    window.location.hash = hash;
    setRoute(readRoute());
  };

  const secureContext =
    typeof window !== "undefined" && window.isSecureContext;

  return (
    <div className={`app app--${route.kind}`}>
      <div className="app__shell">
        <Hero
          onHome={goHome}
          isHome={route.kind === "home"}
          showInstall={install.showHeaderButton}
          justInstalled={install.justInstalled}
          onInstall={() => {
            install.requestShow();
            void install.promptInstall();
          }}
        />

        <main className="app__workspace">
          {!secureContext && (
            <div className="warn">
              <AppIcon icon={Warning} />
              <span>
                This app requires a secure context (HTTPS). WebRTC and Web Crypto are
                unavailable over plain HTTP except on localhost.
              </span>
            </div>
          )}

          {!online && (
            <div className="warn" role="status">
              <AppIcon icon={Broadcast} />
              <span>
                You're offline. SecureSend needs a connection to create invites,
                signal peers, and fetch stored transfers. We'll reconnect
                automatically when you're back online.
              </span>
            </div>
          )}

          {state?.reconnecting && (
            <div className="reconnect-banner">
              <span className="dot dot--live" />
              <span>Reconnecting… keep this tab open. Your transfer will resume automatically.</span>
            </div>
          )}

          {route.kind === "home" ? (
            <>
              <SenderPanel
                state={state}
                onStart={startSend}
                onCancel={cancel}
                onReset={goHome}
                onDeleteStored={deleteStoredTransfer}
                initialText={sharedText}
                initialFiles={sharedFiles}
              />
              {phase === "idle" && <PasteLink onOpen={openPastedLink} />}
            </>
          ) : (
            <>
              <InAppBrowserNotice />
              <ReceiverPanel
                state={state}
                mode={route.mode}
                roomId={route.roomId}
                linkSecret={route.linkSecret}
                requiresPassphrase={route.requiresPassphrase}
                onJoin={startReceive}
                onStoreJoin={startStoreReceive}
                onStorePreview={previewStored}
                onDownloadToDisk={downloadToDisk}
                onChooseLiveSave={chooseLiveSaveLocation}
                onSkipLiveSave={skipLiveSaveLocation}
                onSaved={confirmSaved}
                onCancel={cancel}
                onReset={goHome}
              />
            </>
          )}

          {/* Offered after a transfer works, below the result, so it never
              pushes the link or the files down. */}
          <InstallPrompt
            visible={install.visible && online && !transferActive}
            canPromptInstall={install.canPromptInstall}
            manualGuide={install.manualGuide}
            isIosNeedsSafari={install.isIosNeedsSafari}
            autoExpandSteps={install.autoExpandSteps}
            onInstall={install.promptInstall}
            onDismiss={install.dismiss}
          />
        </main>
      </div>

      {route.kind === "home" && <HowItWorks />}

      <UpdateToast
        needRefresh={sw.needRefresh}
        onUpdate={sw.update}
        onDismiss={sw.dismiss}
      />
    </div>
  );
}
