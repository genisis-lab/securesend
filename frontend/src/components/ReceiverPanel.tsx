import { useEffect, useMemo, useState } from "react";
import { SessionState } from "../lib/session";
import { saveAllAsZip } from "../lib/download";
import { formatBytes } from "../lib/format";
import type { StoredPreview } from "../lib/store-transfer";
import { TransferProgressView } from "./TransferProgress";
import { ReceivedFileItem } from "./ReceivedFileItem";
import { ConnectionBadge } from "./ConnectionBadge";
import { SafetyCode } from "./SafetyCode";
import { PassphraseInput } from "./PassphraseInput";
import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { DownloadSimple } from "@phosphor-icons/react/DownloadSimple";
import { FileText } from "@phosphor-icons/react/FileText";
import { Fire } from "@phosphor-icons/react/Fire";
import { LinkBreak } from "@phosphor-icons/react/LinkBreak";
import { Tray } from "@phosphor-icons/react/Tray";
import { AppIcon } from "./AppIcon";

interface Props {
  state: SessionState | null;
  mode: "live" | "store";
  roomId: string;
  linkSecret?: string;
  requiresPassphrase: boolean;
  onJoin: (roomId: string, linkSecret?: string, passphrase?: string) => void;
  onStoreJoin: (storeId: string, linkSecret?: string, passphrase?: string) => void;
  /**
   * Store mode: decrypt only the manifest, so the recipient sees file names
   * and sizes before downloading. Read-only; never burns the transfer.
   */
  onStorePreview?: (
    storeId: string,
    linkSecret: string,
    passphrase?: string,
  ) => Promise<StoredPreview>;
  onDownloadToDisk: () => void;
  /** Live mode: pick a save location to stream a large file straight to disk. */
  onChooseLiveSave?: () => void;
  /** Live mode: skip streaming-to-disk and receive into memory instead. */
  onSkipLiveSave?: () => void;
  /** Called when the recipient confirms a save (fires deferred burn-after-download). */
  onSaved?: () => void;
  /** Stop a transfer in progress. Falls back to onReset when not provided. */
  onCancel?: () => void;
  onReset: () => void;
}

type PreviewState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; preview: StoredPreview; passphrase?: string }
  | { status: "error"; message: string };

const MIN_PASSPHRASE = 4;

/** The "receive" flow: join room -> exchange keys -> receive -> save. */
export function ReceiverPanel({
  state,
  mode,
  roomId,
  linkSecret,
  requiresPassphrase,
  onJoin,
  onStoreJoin,
  onStorePreview,
  onDownloadToDisk,
  onChooseLiveSave,
  onSkipLiveSave,
  onSaved,
  onCancel,
  onReset,
}: Props) {
  const [passphrase, setPassphrase] = useState("");
  const [joined, setJoined] = useState(false);
  const [bundling, setBundling] = useState(false);
  const [bundleNote, setBundleNote] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewState>({ status: "idle" });

  const phase = state?.phase ?? "idle";
  const statusText = useMemo(() => receiverStatus(phase), [phase]);
  const received = state?.receivedFiles ?? [];
  const incompleteInvite = !linkSecret;
  const usesPreview = mode === "store" && !!onStorePreview && !incompleteInvite;

  const loadPreview = async (pass?: string) => {
    if (!onStorePreview || !linkSecret) return;
    setPreview({ status: "loading" });
    try {
      const result = await onStorePreview(roomId, linkSecret, pass);
      setPreview({ status: "ready", preview: result, passphrase: pass });
    } catch (err) {
      setPreview({
        status: "error",
        message: err instanceof Error ? err.message : "Couldn't open this transfer.",
      });
    }
  };

  // Store links without a passphrase: read the encrypted manifest right away
  // so the recipient sees what's coming. This is read-only, so link scanners
  // that run scripts still can't consume or burn the transfer.
  useEffect(() => {
    if (!usesPreview || requiresPassphrase) return;
    void loadPreview();
    // Runs once per link; loadPreview only reads props listed here.
  }, [usesPreview, requiresPassphrase, roomId, linkSecret]);

  const join = (pass?: string) => {
    if (mode === "store") onStoreJoin(roomId, linkSecret, pass);
    else onJoin(roomId, linkSecret, pass);
  };

  // Joining is always an explicit tap. Link scanners and previewers open
  // invite URLs automatically; auto-joining let them consume a live invite
  // (or a burn-after-download copy) before the real recipient arrived.
  const handleJoin = () => {
    if (incompleteInvite) return;
    if (requiresPassphrase && passphrase.length < MIN_PASSPHRASE) return;
    setJoined(true);
    join(requiresPassphrase ? passphrase : undefined);
  };

  const handleDownloadPreviewed = () => {
    if (preview.status !== "ready") return;
    setJoined(true);
    join(preview.passphrase);
  };

  const cancel = onCancel ?? onReset;

  if (incompleteInvite) {
    return (
      <div className="card">
        <h2 className="card__title">Incomplete invite link</h2>
        <p className="error-text" role="alert">
          This invite is missing its secret key. Ask the sender to copy the full
          SecureSend link again.
        </p>
        <button className="btn btn--block u-mt-16" onClick={onReset}>
          Back to home
        </button>
      </div>
    );
  }

  // A link that expired, was deleted, or never existed. Expected, not a fault,
  // so it reads as neutral information rather than an error.
  if (
    phase === "expired" ||
    (phase === "error" && isGoneMessage(state?.error)) ||
    (preview.status === "error" && isGoneMessage(preview.message))
  ) {
    return <LinkUnavailable onReset={onReset} />;
  }

  // ---- Ready to save (streaming-to-disk; needs a user gesture) ----
  if (phase === "ready-to-save") {
    // Live mode streams an incoming P2P file; store mode fetches a stored blob.
    const live = mode === "live";
    return (
      <div className="card">
        <div className="success-icon">
          <AppIcon icon={DownloadSimple} size={40} weight="duotone" />
        </div>
        <h2 className="card__title u-center">
          {live ? "Large file incoming" : "Ready to download"}
        </h2>
        <p className="card__hint u-center">
          This file streams straight to your disk as it {live ? "arrives" : "decrypts"},
          so even very large files won't fill your device's memory. Click below
          and choose where to save it.
        </p>
        {!live && (
          <p className="card__hint u-center">
            If the network drops, the encrypted download will resume automatically
            from the last verified byte.
          </p>
        )}
        <button
          className="btn btn--block"
          onClick={live ? onChooseLiveSave : onDownloadToDisk}
        >
          <AppIcon icon={DownloadSimple} size={18} weight="bold" /> Choose location
          &amp; save
        </button>
        {live && onSkipLiveSave && (
          <button
            className="btn btn--ghost btn--block u-mt-10"
            onClick={onSkipLiveSave}
          >
            Receive into memory instead
          </button>
        )}
        <button
          className="btn btn--ghost btn--block u-mt-10"
          onClick={cancel}
        >
          Cancel
        </button>
      </div>
    );
  }

  // ---- Completed, streamed straight to disk (no in-memory preview) ----
  if (phase === "complete" && state?.savedToDisk) {
    return (
      <div className="card">
        <div className="success-icon">
          <AppIcon icon={CheckCircle} size={44} weight="duotone" />
        </div>
        <h2 className="card__title u-center">
          Saved to your device
        </h2>
        <p className="card__hint u-center">
          The file was decrypted and written straight to the location you chose.
        </p>
        {mode === "live" && <SafetyCode code={state.fingerprint} peer="sender" />}
        <button className="btn btn--block u-mt-18" onClick={onReset}>
          Done
        </button>
      </div>
    );
  }

  // ---- Completed: offer downloads ----
  if (phase === "complete" && received.length > 0) {
    const single = received.length === 1;
    const downloadable = received.filter((item) => item.blob);
    const canBundle = downloadable.length > 1;

    const handleDownloadAll = async () => {
      if (bundling) return;
      setBundling(true);
      setBundleNote(null);
      try {
        const result = await saveAllAsZip(
          downloadable.map((item) => ({
            blob: item.blob as Blob,
            name: item.meta.name,
          })),
        );
        if (result === "shared") {
          setBundleNote("Shared a ZIP with all files.");
          onSaved?.();
        } else if (result === "downloaded") {
          setBundleNote("Saved a ZIP with all files.");
          onSaved?.();
        }
      } catch {
        setBundleNote("Couldn't build the ZIP. Save the files individually below.");
      } finally {
        setBundling(false);
      }
    };

    return (
      <div className="card">
        <div className="success-icon">
          <AppIcon icon={Tray} size={42} weight="duotone" />
        </div>
        <h2 className="card__title u-center">
          {single ? "Received & decrypted" : `${received.length} items received`}
        </h2>
        {canBundle && (
          <>
            <button
              className="btn btn--block u-mt-8"
              onClick={handleDownloadAll}
              disabled={bundling}
              aria-busy={bundling}
            >
              <AppIcon icon={DownloadSimple} size={18} weight="bold" />
              {bundling ? "Preparing ZIP..." : `Download all (${downloadable.length})`}
            </button>
            {bundleNote && (
              <p className="card__hint u-center u-mt-10" role="status" aria-live="polite">
                {bundleNote}
              </p>
            )}
          </>
        )}
        <div className="received-list">
          {received.map((item, i) => (
            <ReceivedFileItem
              key={`${item.meta.name}:${i}`}
              item={item}
              autoSave={single}
              onSaved={onSaved}
              primary={!canBundle}
            />
          ))}
        </div>
        {mode === "live" && <SafetyCode code={state?.fingerprint ?? null} peer="sender" />}
        {state?.burnPending && (
          <p className="card__hint u-mt-14">
            Save your files first. Tapping Done deletes the stored copy from the
            server, so this link won't work again.
          </p>
        )}
        <button
          className="btn btn--ghost btn--block u-mt-14"
          onClick={() => {
            // Done is the recipient's confirmation that they have the files.
            onSaved?.();
            onReset();
          }}
        >
          Done
        </button>
      </div>
    );
  }

  // ---- Error / peer-left / cancelled ----
  if (phase === "error" || phase === "peer-left" || phase === "cancelled") {
    const title =
      phase === "peer-left"
        ? "Sender disconnected"
        : phase === "cancelled"
          ? "Transfer cancelled"
          : "Something went wrong";
    return (
      <div className="card">
        <h2 className="card__title">{title}</h2>
        <p className={phase === "cancelled" ? "card__hint" : "error-text"} role="alert">
          {phase === "cancelled"
            ? "You stopped this transfer. Open the link again to start over."
            : state?.error ??
              "The sender left before the transfer finished. They may need to create a new invite."}
        </p>
        <button className="btn btn--block u-mt-16" onClick={onReset}>
          Back to home
        </button>
      </div>
    );
  }

  const receiving = phase === "transferring" || phase === "downloading";
  const totalItems = state?.progress?.totalItems ?? state?.itemCount ?? 0;
  const ready = preview.status === "ready" ? preview.preview : null;

  const heading = receiving
    ? totalItems > 1
      ? `Receiving ${totalItems} files`
      : "Receiving your file"
    : joined
      ? mode === "store"
        ? "Getting your files"
        : "Connecting to the sender"
      : ready
        ? ready.files.length > 1
          ? `${ready.files.length} files are waiting for you`
          : "A file is waiting for you"
        : "You've been invited to receive files";

  const passphraseError =
    preview.status === "error" && requiresPassphrase && /decrypt/i.test(preview.message)
      ? "That passphrase didn't unlock this transfer. Check it with the sender and try again."
      : null;

  return (
    <div className="card">
      <h2 className="card__title">{heading}</h2>

      {!joined && (
        <p className="card__hint">
          {mode === "store"
            ? "Files are decrypted in your browser, so only you can read them."
            : "Files come straight from the sender's browser over an encrypted connection and are decrypted on your device. You both need to keep the page open until it finishes."}
        </p>
      )}

      {/* Store mode: what's waiting, then an explicit Download. */}
      {!joined && ready && (
        <>
          <ul className="incoming-list" aria-label="Files in this transfer">
            {ready.files.map((f, i) => (
              <li className="incoming-list__item" key={`${f.name}:${i}`}>
                <AppIcon icon={FileText} size={18} />
                <span className="incoming-list__name">{f.name}</span>
                <span className="incoming-list__size">{formatBytes(f.size)}</span>
              </li>
            ))}
          </ul>
          {ready.files.length > 1 && (
            <p className="field-note">Total {formatBytes(ready.totalBytes)}</p>
          )}
          {ready.burn && (
            <p className="field-note icon-line">
              <AppIcon icon={Fire} size={16} weight="duotone" />
              This link works once. The stored copy is deleted after you save
              your files.
            </p>
          )}
          <button className="btn btn--block u-mt-18" onClick={handleDownloadPreviewed}>
            <AppIcon icon={DownloadSimple} size={18} weight="bold" />
            Download {ready.files.length > 1 ? "files" : "file"}
          </button>
        </>
      )}

      {!joined && usesPreview && !requiresPassphrase && preview.status === "loading" && (
        <div className="status u-mt-14" role="status" aria-live="polite">
          <span className="dot dot--live" /> Checking the link…
        </div>
      )}

      {!joined && usesPreview && !requiresPassphrase && preview.status === "error" && (
        <>
          <p className="error-text" role="alert">{preview.message}</p>
          <button className="btn btn--block u-mt-14" onClick={() => void loadPreview()}>
            Try again
          </button>
        </>
      )}

      {!requiresPassphrase && !joined && !usesPreview && (
        <button className="btn btn--block u-mt-18" onClick={handleJoin}>
          Receive files
        </button>
      )}

      {requiresPassphrase && !joined && !ready && (
        <>
          <label className="label label--sentence" htmlFor="receive-passphrase">
            Enter the passphrase the sender gave you
          </label>
          <PassphraseInput
            id="receive-passphrase"
            value={passphrase}
            onChange={(v) => {
              setPassphrase(v);
              if (preview.status === "error") setPreview({ status: "idle" });
            }}
            onEnter={() => {
              if (passphrase.length < MIN_PASSPHRASE) return;
              if (usesPreview) void loadPreview(passphrase);
              else handleJoin();
            }}
            describedBy="receive-passphrase-hint"
          />
          <p
            id="receive-passphrase-hint"
            className={passphraseError ? "error-text u-mt-6" : "field-note"}
            role={passphraseError ? "alert" : undefined}
          >
            {passphraseError ??
              (preview.status === "error"
                ? preview.message
                : `This invite is passphrase-protected. At least ${MIN_PASSPHRASE} characters.`)}
          </p>
          <button
            className="btn btn--block u-mt-18"
            onClick={() => (usesPreview ? void loadPreview(passphrase) : handleJoin())}
            disabled={passphrase.length < MIN_PASSPHRASE || preview.status === "loading"}
            aria-busy={preview.status === "loading"}
          >
            {preview.status === "loading"
              ? "Unlocking…"
              : usesPreview
                ? "Unlock"
                : "Unlock and receive"}
          </button>
        </>
      )}

      {receiving ? (
        <>
          <TransferProgressView
            progress={state?.progress ?? null}
            label={phase === "downloading" ? "Downloading & decrypting…" : "Receiving & decrypting…"}
          />
          {mode === "live" && (
            <SafetyCode code={state?.fingerprint ?? null} peer="sender" />
          )}
          {phase === "transferring" && (
            <ConnectionBadge type={state?.connectionType ?? null} />
          )}
          <button className="btn btn--danger-outline btn--block u-mt-18" onClick={cancel}>
            Cancel
          </button>
        </>
      ) : (
        joined && (
          <>
            {mode === "live" && (
              <SafetyCode code={state?.fingerprint ?? null} peer="sender" />
            )}
            <div className="status u-mt-14" role="status" aria-live="polite">
              <span className="dot dot--live" /> {statusText}
            </div>
            <button className="btn btn--ghost btn--block u-mt-18" onClick={cancel}>
              Cancel
            </button>
          </>
        )
      )}
    </div>
  );
}

/** Neutral screen for a link that expired, was deleted, or never existed. */
function LinkUnavailable({ onReset }: { onReset: () => void }) {
  return (
    <div className="card">
      <div className="success-icon success-icon--muted">
        <AppIcon icon={LinkBreak} size={40} weight="duotone" />
      </div>
      <h2 className="card__title u-center">This link isn't available</h2>
      <p className="card__hint u-center" role="status">
        It has expired or isn't valid. Ask the sender for a new one.
      </p>
      <button className="btn btn--block u-mt-14" onClick={onReset}>
        Send files
      </button>
    </div>
  );
}

/** Errors that mean the link is gone rather than that something failed. */
function isGoneMessage(message: string | null | undefined): boolean {
  return !!message && /no longer exists|has expired|expired/i.test(message);
}

function receiverStatus(phase: string): string {
  switch (phase) {
    case "downloading":
      return "Downloading your files…";
    case "waiting-for-peer":
      return "Connecting to the sender…";
    case "peer-connected":
      return "Connected. Exchanging keys…";
    case "key-exchange":
      return "Performing ECDH key exchange…";
    case "connecting-webrtc":
      return "Establishing peer-to-peer connection…";
    default:
      return "Working…";
  }
}
